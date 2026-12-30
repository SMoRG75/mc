import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Capabilities, ColumnDef, PaneLocation, TransferOptions } from '../shared/protocol';
import type {
  Destination, Entry, Listing, ListOptions, PaneProvider, SourceItem, TextShape,
} from '../core/provider';
import { checkText, measureText } from '../core/text';

interface LocalRef { fullPath: string; isDirectory: boolean }

const COLUMNS: ColumnDef[] = [
  { id: 'name', title: 'Name', width: 34 },
  { id: 'ext', title: 'Ext', width: 12 },
  { id: 'size', title: 'Size', width: 16, align: 'right' },
  { id: 'date', title: 'Date', width: 26 },
  { id: 'attr', title: 'Attr', width: 12 },
];

/** The local disk pane — the other half of every upload and download. */
export class LocalProvider implements PaneProvider {
  readonly kind = 'local' as const;

  constructor(private readonly pageSize: () => number) {}

  label(): string {
    return 'This PC';
  }

  capabilities(): Capabilities {
    return { write: true, delete: true, rename: true, create: true, submit: false };
  }

  async list(loc: PaneLocation, signal: AbortSignal, options?: ListOptions): Promise<Listing> {
    const dir = loc.path || path.parse(process.cwd()).root;
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    signal.throwIfAborted();

    const limit = options?.all ? Infinity : this.pageSize();
    const entries: Entry<LocalRef>[] = [];
    let bytes = 0;

    for (const dirent of dirents.slice(0, limit)) {
      const fullPath = path.join(dir, dirent.name);
      const stat = await fs.stat(fullPath).catch(() => undefined);
      const isDirectory = dirent.isDirectory();
      const ext = isDirectory ? '' : path.extname(dirent.name).replace(/^\./, '');
      const base = isDirectory ? dirent.name : path.basename(dirent.name, ext ? `.${ext}` : '');
      if (stat && !isDirectory) bytes += stat.size;

      entries.push({
        ref: { fullPath, isDirectory },
        dto: {
          id: fullPath,
          name: base,
          renameName: dirent.name,
          kind: isDirectory ? 'dir' : dirent.isSymbolicLink() ? 'link' : 'file',
          size: isDirectory ? undefined : stat?.size,
          sortKey: `${isDirectory ? '0' : '1'}${base.toLowerCase()}`,
          cells: {
            name: base,
            ext: isDirectory ? '—' : ext,
            size: isDirectory ? '<DIR>' : formatBytes(stat?.size),
            date: formatDate(stat?.mtime),
            attr: `${isDirectory ? 'd' : '-'}${stat && !isDirectory ? 'a' : '-'}--`,
          },
        },
      });
    }

    return {
      title: dir,
      columns: COLUMNS,
      entries,
      status: `${formatBytes(bytes)} in folder`,
      truncated: dirents.length > limit,
    };
  }

  parent(loc: PaneLocation): PaneLocation | undefined {
    const parent = path.dirname(loc.path);
    return parent === loc.path ? undefined : { ...loc, path: parent };
  }

  enter(loc: PaneLocation, entry: Entry): PaneLocation | undefined {
    const ref = entry.ref as LocalRef;
    return ref.isDirectory ? { ...loc, path: ref.fullPath } : undefined;
  }

  /** `path.resolve` already knows about drive letters, UNC paths and `..`. */
  resolve(loc: PaneLocation, argument: string): Destination {
    const target = argument.trim();
    if (!target) return { location: loc };
    return { location: { ...loc, path: path.resolve(loc.path || process.cwd(), target) } };
  }

  describe(_loc: PaneLocation, entry: Entry): SourceItem {
    const ref = entry.ref as LocalRef;
    return { name: path.basename(ref.fullPath), size: entry.dto.size, text: false };
  }

  async read(_loc: PaneLocation, entry: Entry): Promise<Buffer> {
    return fs.readFile((entry.ref as LocalRef).fullPath);
  }

  async write(loc: PaneLocation, name: string, data: Buffer, _options: TransferOptions): Promise<void> {
    await fs.writeFile(path.join(loc.path, name), data);
  }

  /** Read here, where it costs nothing next to the upload that follows. */
  async measure(_loc: PaneLocation, entry: Entry, signal: AbortSignal): Promise<TextShape | undefined> {
    const ref = entry.ref as LocalRef;
    if (ref.isDirectory) return undefined;
    return measureText(createReadStream(ref.fullPath), signal);
  }

  async checkText(
    _loc: PaneLocation, entry: Entry, signal: AbortSignal,
  ): Promise<Pick<TextShape, 'assumedAnsi'>> {
    return checkText(createReadStream((entry.ref as LocalRef).fullPath), signal);
  }

  async readTo(
    _loc: PaneLocation, entry: Entry, _options: TransferOptions, sink: Writable, signal: AbortSignal,
  ): Promise<void> {
    await pipeline(createReadStream((entry.ref as LocalRef).fullPath), sink, { signal });
  }

  /**
   * Writes next to the target and renames over it at the end. A transfer that
   * fails halfway would otherwise leave half a file under the real name — or,
   * worse, half of a new version over a complete old one.
   */
  async writeFrom(
    loc: PaneLocation, name: string, source: Readable, _options: TransferOptions, signal: AbortSignal,
  ): Promise<void> {
    const target = path.join(loc.path, name);
    const partial = `${target}.${randomBytes(4).toString('hex')}.part`;
    try {
      await pipeline(source, createWriteStream(partial, { flags: 'wx' }), { signal });
      await fs.rename(partial, target);
    } catch (err) {
      await fs.rm(partial, { force: true });
      throw err;
    }
  }

  async exists(loc: PaneLocation, name: string): Promise<boolean> {
    return fs.access(path.join(loc.path, name)).then(() => true, () => false);
  }

  async remove(_loc: PaneLocation, entries: Entry[]): Promise<void> {
    for (const entry of entries) {
      const ref = entry.ref as LocalRef;
      await fs.rm(ref.fullPath, { recursive: ref.isDirectory, force: false });
    }
  }

  async removeEmptyFolder(_loc: PaneLocation, entry: Entry): Promise<void> {
    await fs.rmdir((entry.ref as LocalRef).fullPath);
  }

  async sameFile(entry: Entry, target: PaneLocation, name: string): Promise<boolean> {
    const from = (entry.ref as LocalRef).fullPath;
    const to = path.join(target.path, name);
    if (this.nameKey(target, path.resolve(from)) === this.nameKey(target, path.resolve(to))) return true;
    // A pane may reach the same directory through a symlink or a junction.
    const dest = await statIfPresent(to);
    if (!dest) return false;
    const src = await fs.lstat(from, { bigint: true });
    return src.dev === dest.dev && src.ino === dest.ino;
  }

  async rename(
    _loc: PaneLocation, entry: Entry, newName: string, confirmOverwrite?: (name: string) => Promise<boolean>,
  ): Promise<void> {
    const from = (entry.ref as LocalRef).fullPath;
    const to = path.join(path.dirname(from), newName);
    if (from === to) return;
    if (await statIfPresent(to) && !await confirmOverwrite?.(newName)) return;
    await fs.rename(from, to);
  }

  async folder(loc: PaneLocation, name: string): Promise<{ location: PaneLocation; created: boolean }> {
    const location = { ...loc, path: path.join(loc.path, name) };
    try {
      await fs.mkdir(location.path);
      return { location, created: true };
    } catch (err) {
      const exists = (err as NodeJS.ErrnoException).code === 'EEXIST'
        && (await fs.stat(location.path)).isDirectory();
      if (!exists) throw err;
      return { location, created: false };
    }
  }

  /** Windows keeps the case it is given but finds a file by any case. */
  nameKey(_loc: PaneLocation, name: string): string {
    return process.platform === 'win32' || process.platform === 'darwin' ? name.toLowerCase() : name;
  }

  async create(loc: PaneLocation, name: string): Promise<string> {
    await fs.mkdir(path.join(loc.path, name), { recursive: false });
    return name;
  }
}

/** A dangling symlink is still an existing directory entry. */
async function statIfPresent(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return undefined;
  }
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return '';
  return bytes.toLocaleString('en-US');
}

function formatDate(date: Date | undefined): string {
  if (!date) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
