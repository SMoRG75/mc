import { pipeline, type Readable, type Writable } from 'node:stream';
import type { Capabilities, ColumnDef, PaneLocation, TransferOptions } from '../shared/protocol';
import type {
  Destination, Entry, FileVersion, Listing, ListOptions, OpenedFile, PaneProvider, SourceItem,
} from '../core/provider';
import type { SessionManager } from '../zowe/sessions';
import type { ZosHost } from '../zowe/zosApi';
import { pacedDownload, pacedUpload } from '../zowe/flow';
import { openVersion, saveVersion } from '../zowe/version';
import { byteCodec, textOf, Utf8Stream } from '../core/charset';
import { describeError, UserFacingError } from '../core/errors';
import { log } from '../core/log';
import { resolveMode } from '../core/text';

interface UssRef { path: string; isDirectory: boolean }

/** How a file's text is stored, which is also how it has to be written back. */
interface Stored {
  /** The bytes go across as they are, rather than being converted by the host. */
  binary?: boolean;
  /** The code set the host converts from and to — or, beside `binary`, only tags the file with. */
  encoding?: string;
  /** Set when the bytes are in an ASCII code set other than UTF-8, which is converted here. */
  convert?: boolean;
  /** Why it can be looked at but not written back. */
  readOnly?: string;
}

const COLUMNS: ColumnDef[] = [
  { id: 'name', title: 'Name', width: 40 },
  { id: 'size', title: 'Size', width: 14, align: 'right' },
  { id: 'mtime', title: 'Modified', width: 24 },
  { id: 'mode', title: 'Perm', width: 12 },
  { id: 'user', title: 'Owner', width: 10 },
];

export class UssProvider implements PaneProvider {
  readonly kind = 'uss' as const;

  constructor(
    private readonly sessions: SessionManager,
    private readonly settings: { pageSize: () => number; binaryExtensions: () => readonly string[] },
  ) {}

  label(loc: PaneLocation): string {
    return loc.profile || '(default)';
  }

  capabilities(): Capabilities {
    return { write: true, delete: true, rename: true, create: true, submit: true };
  }

  async list(loc: PaneLocation, signal: AbortSignal, options?: ListOptions): Promise<Listing> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    const dir = loc.path || '/';
    const limit = options?.all ? Infinity : this.settings.pageSize();
    // Asked for no more than the pane will show. z/OSMF puts a listing
    // together entry by entry in the user's TSO address space, and gives up
    // after 30 seconds: at around 30 ms an entry on some systems, a directory
    // like /z with every user's home in it does not come back at all when
    // asked for in full. Two more for '.' and '..', one more to see whether
    // there was more than the pane shows.
    const response = await this.sessions.fileService(session, () =>
      api.List.fileList(session, dir, capped(limit, 3)), signal);
    signal.throwIfAborted();

    // z/OSMF returns '.' and '..'; the pane draws its own '..' row.
    const items = ((response.apiResponse?.items ?? []) as ZosmfUssItem[])
      .filter((item) => item.name !== '.' && item.name !== '..');
    let bytes = 0;

    const entries: Entry<UssRef>[] = items
      .slice(0, limit)
      .map((item) => {
        const isDirectory = item.mode?.startsWith('d') ?? false;
        const isLink = item.mode?.startsWith('l') ?? false;
        if (!isDirectory) bytes += item.size ?? 0;
        return {
          ref: { path: join(dir, item.name), isDirectory },
          dto: {
            id: join(dir, item.name),
            name: item.name,
            kind: isDirectory ? 'dir' : isLink ? 'link' : 'file',
            size: isDirectory ? undefined : item.size,
            sortKey: `${isDirectory ? '0' : '1'}${item.name.toLowerCase()}`,
            cells: {
              name: item.name,
              size: isDirectory ? '<DIR>' : (item.size ?? 0).toLocaleString('en-US'),
              mtime: item.mtime ?? '',
              mode: item.mode ?? '',
              user: item.user ?? String(item.uid ?? ''),
            },
          },
        };
      });

    return {
      title: dir,
      columns: COLUMNS,
      entries,
      status: `${(bytes / 1024 / 1024).toFixed(1)} MB in directory`,
      truncated: items.length > limit,
    };
  }

  parent(loc: PaneLocation): PaneLocation | undefined {
    if (loc.path === '/' || loc.path === '') return undefined;
    const cut = loc.path.replace(/\/$/, '').lastIndexOf('/');
    return { ...loc, path: cut <= 0 ? '/' : loc.path.slice(0, cut) };
  }

  enter(loc: PaneLocation, entry: Entry): PaneLocation | undefined {
    const ref = entry.ref as UssRef;
    return ref.isDirectory ? { ...loc, path: ref.path } : undefined;
  }

  /** `cd /u`, `cd u`, `cd ../tmp` and a bare `cd` for the root. */
  resolve(loc: PaneLocation, argument: string): Destination {
    const target = argument.trim();
    if (!target) return { location: { ...loc, path: '/' } };
    return {
      location: {
        ...loc,
        path: normalize(target.startsWith('/') ? target : join(loc.path || '/', target)),
      },
    };
  }

  describe(_loc: PaneLocation, entry: Entry): SourceItem {
    const ref = entry.ref as UssRef;
    return { name: basename(ref.path), size: entry.dto.size, text: false };
  }

  async read(
    loc: PaneLocation, entry: Entry, transfer: TransferOptions, signal: AbortSignal,
  ): Promise<Buffer> {
    const ref = entry.ref as UssRef;
    if (!this.isBinary(basename(ref.path), transfer)) return (await this.open(loc, entry, transfer, signal)).content;
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    return api.Get.USSFile(session, ref.path, { binary: true });
  }

  /**
   * An editor takes the content for UTF-8, so what the host leaves as it is —
   * a file tagged ISO8859-1 — is converted here, and back again by `save`.
   */
  async open(
    loc: PaneLocation, entry: Entry, transfer: TransferOptions, signal: AbortSignal,
  ): Promise<OpenedFile> {
    const host = await this.sessions.host(this.kind, loc.profile);
    const ref = entry.ref as UssRef;
    const stored = await this.stored(host, ref.path, transfer);
    const { content, etag } = await openVersion(signal, (stream) =>
      host.api.Download.ussFile(host.session, ref.path, { ...hostOptions(stored), stream, returnEtag: true }));
    const text = stored.convert ? byteCodec(stored.encoding!)!.decode(content) : undefined;
    return {
      content: text === undefined ? content : Buffer.from(text, 'utf8'),
      version: { etag, stored },
    };
  }

  async readTo(
    loc: PaneLocation, entry: Entry, transfer: TransferOptions, sink: Writable, signal: AbortSignal,
  ): Promise<void> {
    const host = await this.sessions.host(this.kind, loc.profile);
    const { session, api } = host;
    const ref = entry.ref as UssRef;
    const options = this.isBinary(basename(ref.path), transfer)
      ? { binary: true }
      : hostOptions(await this.stored(host, ref.path, transfer));
    await pacedDownload(sink, signal, (stream) => api.Download.ussFile(session, ref.path, { ...options, stream }));
  }

  private isBinary(name: string, transfer: TransferOptions): boolean {
    return resolveMode(transfer, name, this.settings.binaryExtensions()) === 'binary';
  }

  /**
   * A binary read is the caller saying "the bytes, untouched" — Shift+F3 and an
   * extension on the binary list both mean it, and the file's tag must not
   * convert them back out from under it. Otherwise the file's own tag knows
   * better than any default we could pick — but an untagged file has to be
   * read as something, and the configured codepage is a far better guess than
   * the service default.
   */
  private async stored(host: ZosHost, path: string, transfer: TransferOptions): Promise<Stored> {
    let tag: string | undefined;
    let unknown = false;
    try {
      tag = await this.sessions.fileService(host.session, () => host.fileTag(path));
    } catch (err) {
      log.debug(`${path}: its tag could not be read: ${describeError(err).message}`);
      unknown = true;
    }
    if (this.isBinary(basename(path), transfer)) {
      return tag && tag !== 'binary' ? { binary: true, encoding: tag } : { binary: true };
    }
    if (unknown) {
      return {
        encoding: transfer.codepage,
        readOnly: "The host did not say which code set the file is tagged with, so it cannot be written back safely. "
          + 'Close it, and open it again with F4.',
      };
    }
    if (!tag) return { encoding: transfer.codepage };
    if (tag === 'binary') return { binary: true };
    if (/^IBM-/i.test(tag)) return { encoding: tag };
    if (/^UTF-8$/i.test(tag)) return { binary: true, encoding: tag };
    if (byteCodec(tag)) return { binary: true, encoding: tag, convert: true };
    const readOnly = `The file is tagged ${tag}, which mc cannot write as text. `
      + 'Copy it down as Binary with F5 to edit it.';
    return /^(ISO8859-|UCS-|UTF-)/i.test(tag)
      ? { binary: true, readOnly }
      : { encoding: transfer.codepage, readOnly };
  }

  /** As `stored` in the version says, so a save cannot change the file's code set. */
  async save(
    loc: PaneLocation, name: string, data: Buffer, options: TransferOptions, version: FileVersion,
  ): Promise<string | undefined> {
    const stored: Stored = (version.stored as Stored | undefined) ?? this.writeOptions(name, options);
    if (stored.readOnly) throw new UserFacingError(`${stored.readOnly} Nothing was saved.`);
    const { binary, encoding, convert } = stored;
    const body = convert ? byteCodec(encoding!)!.encode(textOf(data))
      : binary ? data : Buffer.from(textOf(data), 'utf8');
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    return saveVersion(() => api.Upload.bufferToUssFile(session, join(loc.path, name), body, {
      binary, encoding, etag: version.etag, returnEtag: true,
    }));
  }

  async write(loc: PaneLocation, name: string, data: Buffer, options: TransferOptions): Promise<void> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    await api.Upload.bufferToUssFile(session, join(loc.path, name), data, this.writeOptions(name, options));
  }

  async writeFrom(
    loc: PaneLocation, name: string, source: Readable, options: TransferOptions, signal: AbortSignal,
  ): Promise<void> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    const settings = this.writeOptions(name, options);
    const content = settings.binary ? source : pipeline(source, new Utf8Stream(), () => undefined);
    await pacedUpload(content, signal, (body) =>
      api.Upload.streamToUssFile(session, join(loc.path, name), body, settings));
  }

  private writeOptions(name: string, options: TransferOptions): { binary?: boolean; encoding?: string } {
    return this.isBinary(name, options) ? { binary: true } : { encoding: options.codepage };
  }

  async exists(loc: PaneLocation, name: string): Promise<boolean> {
    return (await this.names(loc)).has(name);
  }

  async names(loc: PaneLocation): Promise<ReadonlySet<string>> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    const response = await this.sessions.fileService(session, () => api.List.fileList(session, loc.path || '/', {}));
    return new Set(((response.apiResponse?.items ?? []) as ZosmfUssItem[]).map((item) => item.name));
  }

  sameFile(entry: Entry, target: PaneLocation, name: string): boolean {
    return normalize((entry.ref as UssRef).path) === normalize(join(target.path, name));
  }

  async removeEmptyFolder(loc: PaneLocation, entry: Entry): Promise<void> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    await this.sessions.fileService(session, () => api.Delete.ussFile(session, (entry.ref as UssRef).path, false));
  }

  async remove(loc: PaneLocation, entries: Entry[]): Promise<void> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    for (const entry of entries) {
      const ref = entry.ref as UssRef;
      await this.sessions.fileService(session, () => api.Delete.ussFile(session, ref.path, ref.isDirectory));
    }
  }

  async rename(loc: PaneLocation, entry: Entry, newName: string): Promise<void> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    const ref = entry.ref as UssRef;
    await this.sessions.fileService(session, () =>
      api.Utilities.renameUSSFile(session, ref.path, join(dirname(ref.path), newName)));
  }

  async folder(loc: PaneLocation, name: string): Promise<{ location: PaneLocation; created: boolean }> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    const location = { ...loc, path: join(loc.path || '/', name) };
    const response = await this.sessions.fileService(session, () =>
      api.List.fileList(session, loc.path || '/', {}));
    const there = ((response.apiResponse?.items ?? []) as ZosmfUssItem[]).find((item) => item.name === name);
    if (there && !there.mode?.startsWith('d')) {
      throw new UserFacingError(`'${location.path}' exists, and it is a file, not a directory.`);
    }
    if (!there) await this.sessions.fileService(session, () =>
      api.Create.uss(session, location.path, 'directory'));
    return { location, created: !there };
  }

  /** F7 makes a directory; a trailing name without '/' still means a directory here. */
  async create(loc: PaneLocation, name: string): Promise<string> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    await this.sessions.fileService(session, () => api.Create.uss(session, join(loc.path, name), 'directory'));
    return name;
  }

  async submit(loc: PaneLocation, entries: Entry[]): Promise<string[]> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    const ids: string[] = [];
    for (const entry of entries) {
      const job = await api.SubmitJobs.submitUSSJob(session, (entry.ref as UssRef).path);
      ids.push(job.jobid);
    }
    return ids;
  }
}

/** What the host is asked for: the bytes, or text converted from a code set. */
function hostOptions(stored: Stored): { binary?: boolean; encoding?: string } {
  return stored.binary ? { binary: true } : { encoding: stored.encoding };
}

/**
 * The `maxLength` that asks for `limit` entries plus `extra` — or for all of
 * them, which is what z/OSMF takes an absent one to mean.
 */
function capped(limit: number, extra: number): { maxLength?: number } {
  return Number.isFinite(limit) ? { maxLength: limit + extra } : {};
}

function join(dir: string, name: string): string {
  return `${dir.replace(/\/$/, '')}/${name}`;
}

/** Resolves `.` and `..` and collapses repeated slashes; always absolute. */
function normalize(path: string): string {
  const parts: string[] = [];
  for (const segment of path.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return `/${parts.join('/')}`;
}

function dirname(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

interface ZosmfUssItem {
  name: string; mode?: string; size?: number; uid?: number;
  user?: string; gid?: number; group?: string; mtime?: string;
}
