import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import type { PaneLocation, TransferOptions } from '../shared/protocol';
import { findEntry, type FileVersion, type PaneProvider, type ProviderRegistry } from './provider';
import { ChangedOnHost, describeError, UserFacingError } from './errors';
import { log } from './log';
import { ebcdicToText } from './ebcdic';
import { forEditor, resolveMode } from './text';

export const SCHEME_EDIT = 'mc';
export const SCHEME_VIEW = 'mc-view';
/** Shift+F3: raw bytes, decoded here rather than by z/OSMF. Read-only, like mc-view. */
export const SCHEME_EBCDIC = 'mc-ebcdic';

export type OpenMode = 'view' | 'edit' | 'ebcdic';

/** What Shift+F3 needs and a transfer does not: which page, and how long a record. */
export interface EbcdicSettings {
  codepage: () => string;
  recordLength: () => number;
}

interface Target {
  location: PaneLocation;
  entryId: string;
  name: string;
}

/** A version of a file as it was read, to save on top of and to know again. */
interface Base {
  version: FileVersion;
  /** Its text, as a hash that a document showing it has too. */
  text: string;
  /** Its content, as a hash: all there is to compare when the host has no ETags. */
  content: string;
}

/**
 * Lets F3/F4 open mainframe content in a real VS Code editor.
 *
 * Everything the pane can list gets a URI, so syntax highlighting, diffing,
 * search and Ctrl+S all work on a PDS member or a spool file exactly as they
 * do on a local file — no temp files to clean up, and no separate "save to
 * mainframe" command for the user to forget.
 */
export class EditorBridge implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;

  /**
   * Where a Ctrl+S just landed.
   *
   * The listing behind it is stale the moment the save returns — the size and
   * the ISPF statistics are z/OS's answer, not ours, and a member saved from
   * here may have no statistics at all. The pane showing that place refreshes
   * itself rather than making the user think to press F2.
   */
  private readonly wrote = new vscode.EventEmitter<PaneLocation>();
  readonly onDidWrite = this.wrote.event;

  /**
   * The version each open document was made from, by URI: what Ctrl+S may
   * replace. Anything newer on the host is somebody else's work.
   */
  private readonly bases = new Map<string, Base>();
  /**
   * Versions read while the document showed something else. VS Code reads again
   * to reload a document, but so can a search or another extension, and those
   * must not make a newer version pass for the one being edited. It becomes
   * the base once the document shows it.
   */
  private readonly unseen = new Map<string, Base>();

  constructor(
    private readonly providers: ProviderRegistry,
    private readonly transferDefaults: () => TransferOptions,
    private readonly ebcdic: EbcdicSettings,
    private readonly binaryExtensions: () => readonly string[],
  ) {}

  static register(
    context: vscode.ExtensionContext,
    providers: ProviderRegistry,
    transferDefaults: () => TransferOptions,
    ebcdic: EbcdicSettings,
    binaryExtensions: () => readonly string[],
  ): EditorBridge {
    const bridge = new EditorBridge(providers, transferDefaults, ebcdic, binaryExtensions);
    context.subscriptions.push(
      vscode.workspace.registerFileSystemProvider(SCHEME_EDIT, bridge, { isCaseSensitive: true }),
      vscode.workspace.registerFileSystemProvider(SCHEME_VIEW, bridge, {
        isCaseSensitive: true, isReadonly: true,
      }),
      vscode.workspace.registerFileSystemProvider(SCHEME_EBCDIC, bridge, {
        isCaseSensitive: true, isReadonly: true,
      }),
      vscode.workspace.onDidChangeTextDocument(({ document }) => bridge.shown(document)),
    );
    return bridge;
  }

  /**
   * A URI carries the whole coordinate, so reopening one from History works
   * even after the pane has moved on: `mc://LPAR1/IBMUSER.PROD.JCL(BACKUP01)`
   * with the pane location in the query.
   */
  static uri(location: PaneLocation, entryId: string, name: string, mode: OpenMode): vscode.Uri {
    return vscode.Uri.from({
      scheme: mode === 'edit' ? SCHEME_EDIT : mode === 'view' ? SCHEME_VIEW : SCHEME_EBCDIC,
      authority: location.profile || '_',
      path: `/${name}`,
      query: JSON.stringify({ kind: location.kind, path: location.path, entryId } satisfies QueryShape),
    });
  }

  private parse(uri: vscode.Uri): Target {
    const query = JSON.parse(uri.query || '{}') as Partial<QueryShape>;
    if (!query.kind || query.entryId === undefined) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return {
      location: {
        kind: query.kind,
        profile: uri.authority === '_' ? '' : uri.authority,
        path: query.path ?? '',
      },
      entryId: query.entryId,
      name: uri.path.replace(/^\//, ''),
    };
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const target = this.parse(uri);
    const provider = this.providers.get(target.location.kind);
    const options = this.transferDefaults();
    try {
      const entry = await findEntry(provider, target.location, target.entryId, new AbortController().signal);
      if (!entry) throw vscode.FileSystemError.FileNotFound(uri);

      if (uri.scheme === SCHEME_EDIT && provider.editForm) {
        return Buffer.from(await provider.editForm.read(target.location, entry, new AbortController().signal), 'utf8');
      }

      if (uri.scheme === SCHEME_EBCDIC) {
        // 'binary' is the whole point here: the bytes have to arrive unconverted
        // for there to be anything left to decode.
        const raw = await provider.read(
          target.location, entry, { ...options, mode: 'binary' }, new AbortController().signal,
        );
        const lrecl = provider.recordLength?.(target.location, entry);
        return Buffer.from(
          ebcdicToText(raw, this.ebcdic.codepage(), lrecl ?? this.ebcdic.recordLength()),
          'utf8',
        );
      }

      const binary = resolveMode(options, target.name, this.binaryExtensions()) === 'binary';
      if (uri.scheme === SCHEME_EDIT && provider.open) {
        const opened = await provider.open(target.location, entry, options, new AbortController().signal);
        const content = forEditor(opened.content, target.name, 'edit', binary);
        this.remember(uri, baseOf(opened));
        return content;
      }

      // The same options as F5, so what is shown is what a copy would give.
      const content = await provider.read(
        target.location, entry, options, new AbortController().signal,
      );
      return forEditor(content, target.name, uri.scheme === SCHEME_VIEW ? 'view' : 'edit', binary);
    } catch (err) {
      throw toFileSystemError(err, uri);
    }
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const target = this.parse(uri);
    const provider = this.providers.get(target.location.kind);
    try {
      if (provider.editForm) {
        // Found again by its id in a listing made now, not the one F4 opened
        // from: what Ctrl+S acts on has to be what is there at this moment.
        const signal = new AbortController().signal;
        const entry = await findEntry(provider, target.location, target.entryId, signal);
        if (!entry) {
          throw new UserFacingError(
            `${target.name} is no longer there, so nothing was saved.`,
            'It went after the editor was opened. F2 in the pane shows what is there now.',
          );
        }
        await provider.editForm.write(target.location, entry, Buffer.from(content).toString('utf8'), signal);
      } else if (provider.open && provider.save) {
        await this.save(uri, target, provider, Buffer.from(content));
      } else {
        await provider.write(
          target.location, target.name, Buffer.from(content),
          this.transferDefaults(), new AbortController().signal,
        );
      }
      this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
      this.wrote.fire(target.location);
    } catch (err) {
      throw toFileSystemError(err, uri);
    }
  }

  /** Notes the version just read, as the document's own or as one it does not show yet. */
  private remember(uri: vscode.Uri, read: Base): void {
    const key = uri.toString();
    const document = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    if (!document || textHash(document.getText()) === read.text) {
      this.bases.set(key, read);
      this.unseen.delete(key);
    } else {
      this.unseen.set(key, read);
    }
  }

  /** A document changed: when it now shows a version that was read, that is its base. */
  shown(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const read = this.unseen.get(key);
    // Not while it has changes of its own, which spares hashing it on every key.
    if (!read || document.isDirty || textHash(document.getText()) !== read.text) return;
    this.bases.set(key, read);
    this.unseen.delete(key);
  }

  /**
   * Writes `data` over the version it was edited from, and asks before it
   * replaces any other.
   *
   * The host does the comparing, in the same request that writes: a check of
   * our own beforehand would leave a gap for somebody to save in. Only for a
   * server without ETags is that the best there is.
   */
  private async save(uri: vscode.Uri, target: Target, provider: PaneProvider, data: Buffer): Promise<void> {
    const key = uri.toString();
    const signal = new AbortController().signal;
    const base = this.bases.get(key);
    const write = (version: FileVersion) =>
      provider.save!(target.location, target.name, data, this.transferDefaults(), version, signal);

    let written: { etag?: string } | undefined;
    if (base && (base.version.etag || (await this.current(target, provider, signal))?.content === base.content)) {
      written = await write(base.version).then((etag) => ({ etag }), unlessChanged);
    }
    while (!written) {
      const now = await this.current(target, provider, signal);
      if (now && now.text === textHash(data.toString('utf8'))) {
        // Already there: from a save whose answer was lost, or somebody made the
        // same change. There is nothing to replace, and nothing to ask.
        this.bases.set(key, now);
        this.unseen.delete(key);
        return;
      }
      await this.askToReplace(uri, target, provider, !base ? 'unknown' : now ? 'changed' : 'gone');
      // On top of the version just looked at, so one arriving meanwhile is asked
      // about too, and still in the code set the document was opened in.
      const version = { etag: now?.version.etag, stored: base?.version.stored ?? now?.version.stored };
      written = await write(version).then((etag) => ({ etag }), unlessChanged);
    }

    this.unseen.delete(key);
    // The next save goes on top of this one. Without an ETag for it, it takes
    // reading back what the host made of the text.
    const stored = base?.version.stored;
    const saved = written.etag && stored
      ? { version: { etag: written.etag, stored }, text: textHash(data.toString('utf8')), content: '' }
      : await this.current(target, provider, signal).catch(() => undefined);
    if (saved) this.bases.set(key, saved);
    else this.bases.delete(key);
  }

  /** What the host has now; undefined when the file is not there any more. */
  private async current(target: Target, provider: PaneProvider, signal: AbortSignal): Promise<Base | undefined> {
    const entry = await findEntry(provider, target.location, target.entryId, signal);
    return entry && baseOf(await provider.open!(target.location, entry, this.transferDefaults(), signal));
  }

  /** Returns when the user chose to overwrite; throws, with nothing saved, for anything else. */
  private async askToReplace(
    uri: vscode.Uri, target: Target, provider: PaneProvider, why: 'changed' | 'gone' | 'unknown',
  ): Promise<void> {
    const where = provider.label(target.location);
    const what = {
      changed: `${target.name} was changed on ${where} after you opened it.`,
      gone: `${target.name} is no longer on ${where}.`,
      unknown: `${target.name} may have been changed on ${where} since you opened it: `
        + 'mc no longer knows which version you started from, for instance because the window was reloaded.',
    }[why];
    const compare = 'Compare';
    const overwrite = why === 'gone' ? 'Save Anyway' : 'Overwrite';
    const answer = await vscode.window.showWarningMessage(
      what,
      {
        modal: true,
        detail: why === 'gone'
          ? 'Nothing has been saved. Saving anyway creates it again.'
          : 'Nothing has been saved. Overwriting replaces the version that is there now with yours.',
      },
      ...(why === 'gone' ? [overwrite] : [compare, overwrite]),
    );
    if (answer === overwrite) return;
    if (answer === compare) {
      const theirs = EditorBridge.uri(target.location, target.entryId, target.name, 'view');
      // F3 may have shown an older version, which VS Code would show again.
      this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri: theirs }]);
      // Not awaited: the diff shows the document this save is holding on to.
      void vscode.commands.executeCommand('vscode.diff', theirs, uri, `${target.name}: ${where} ↔ yours`);
    }
    throw new UserFacingError(`Not saved. ${what} Save again to choose what to do.`);
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    this.parse(uri);
    // Size is unknown until the content is fetched; VS Code only needs a shape.
    return { type: vscode.FileType.File, ctime: 0, mtime: Date.now(), size: 0 };
  }

  watch(): vscode.Disposable {
    // Nothing on z/OS pushes change notifications; the pane refreshes explicitly.
    return new vscode.Disposable(() => undefined);
  }

  readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
  createDirectory(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
  delete(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
  rename(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
}

interface QueryShape {
  kind: PaneLocation['kind'];
  path: string;
  entryId: string;
}

function toFileSystemError(err: unknown, uri: vscode.Uri): Error {
  if (err instanceof vscode.FileSystemError) return err;
  const { message, detail } = describeError(err);
  log.error(`${uri.path}: ${message}`, detail);
  return vscode.FileSystemError.Unavailable(`${uri.path}: ${message}`);
}

function baseOf(opened: { content: Buffer; version: FileVersion }): Base {
  return {
    version: opened.version,
    text: textHash(opened.content.toString('utf8')),
    content: createHash('sha256').update(opened.content).digest('hex'),
  };
}

/** The same for a file and a document showing it, which has one kind of line break and no BOM. */
function textHash(text: string): string {
  return createHash('sha256').update(text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n')).digest('hex');
}

/** For a save the host turned down because it has another version: nothing written, so ask. */
function unlessChanged(err: unknown): undefined {
  if (err instanceof ChangedOnHost) return undefined;
  throw err;
}
