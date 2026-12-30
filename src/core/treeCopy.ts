import { sameLocation, type DatasetSpec, type PaneLocation, type TransferOptions } from '../shared/protocol';
import type { Entry, NewFile, PaneProvider } from './provider';
import type { TransferRequest } from './transferQueue';
import { resolveMode } from './text';
import { describeError } from './errors';
import { log } from './log';

export type ConflictAnswer = { answer: 'overwrite' | 'skip'; all: boolean };

export interface CopyRequest {
  source: PaneProvider;
  sourceLoc: PaneLocation;
  target: PaneProvider;
  targetLoc: PaneLocation;
  entries: Entry[];
  options: TransferOptions;
  binaryExtensions: readonly string[];
  move: boolean;
  /**
   * Asked about each name that is already at the target when `onConflict` is
   * `ask`. `many` says whether "all" answers make sense: they do once there is
   * more than one thing being copied. No answer means skip.
   */
  ask(name: string, where: PaneLocation, many: boolean): Promise<ConflictAnswer | undefined>;
  /**
   * Shown a data set the copy is about to allocate for a file, when its shape
   * is not the expected one; resolves with what to allocate, or nothing to
   * leave the file out. Left out, the suggestion is taken as it is.
   */
  allocate?(name: string, where: PaneLocation, file: NewFile): Promise<DatasetSpec | undefined>;
  signal: AbortSignal;
}

export interface CopyPlan {
  /** One per file, into folders that already exist by now. */
  requests: TransferRequest[];
  /** What was left out, and why — one line each, for the user to read. */
  problems: string[];
  /** Folders made directly in the target location, which the pane there now has to show. */
  foldersMade: number;
  /**
   * For a move: the source folders whose content was queued, outermost first.
   * Each goes once the transfers have run, if they have left it empty — see
   * `removeMovedFolders`.
   */
  moved: MovedFolder[];
}

/** A source folder a move has emptied, or meant to. */
export interface MovedFolder {
  /** Where the folder itself is listed, and its entry there — what `remove` takes. */
  parentLoc: PaneLocation;
  entry: Entry;
  /** The folder as a location, for listing what is left in it. */
  inside: PaneLocation;
}

/**
 * Turns F5 on a selection into the file transfers the queue runs.
 *
 * Files map to one transfer each. A folder — a directory, a PDS, a job — is
 * walked: made at the target, then its content added the same way, all the
 * way down. The folders are made here, before anything is queued, so a
 * transfer only ever writes a file into a place that exists.
 *
 * Nothing in here is allowed to stop the rest: a folder that cannot be made or
 * listed, a name that cannot be stored, a file that would land on another one
 * — each is left out with a line saying why, and the copy goes on without it.
 *
 * A move (F6) is the same copy, with each file deleted once it has landed. The
 * folders it walked are deleted afterwards by `removeMovedFolders`, and only
 * those left empty: whatever was skipped, left out or failed keeps its folder.
 */
export async function planCopy(request: CopyRequest): Promise<CopyPlan> {
  const planner = new Planner(request);
  const many = request.entries.length > 1 || request.entries.some((e) => e.dto.kind === 'dir');
  for (const entry of request.entries) {
    const name = applyPattern(request.options.destination, request.source.describe(request.sourceLoc, entry).name);
    await planner.add(entry, request.sourceLoc, request.targetLoc, name, true, many);
  }
  return planner.plan;
}

/** `*` keeps the source name; anything else is used verbatim. */
export function applyPattern(pattern: string, sourceName: string): string {
  if (!pattern || pattern === '*') return sourceName;
  return pattern.replace(/\*/g, sourceName);
}

class Planner {
  readonly plan: CopyPlan = { requests: [], problems: [], foldersMade: 0, moved: [] };
  /** An "all" answer, which stands for the rest of this copy. */
  private decided?: 'overwrite' | 'skip';
  /** Per target folder: the names this copy has already put there, by key. */
  private readonly claimed = new Map<string, Map<string, string>>();
  /** Per target folder: what was in it when the first file was looked up, or why that cannot be told. */
  private readonly listed = new Map<string, Promise<ReadonlySet<string>>>();
  private readonly sameWorld: boolean;

  constructor(private readonly request: CopyRequest) {
    const { source, sourceLoc, target, targetLoc } = request;
    this.sameWorld = source.kind === target.kind
      && (source.kind === 'local' || sourceLoc.profile === targetLoc.profile);
  }

  async add(
    entry: Entry, sourceLoc: PaneLocation, targetLoc: PaneLocation,
    name: string, merging: boolean, many: boolean,
  ): Promise<void> {
    try {
      if (entry.dto.kind === 'dir') {
        await this.folder(entry, sourceLoc, targetLoc, name, many);
      } else {
        await this.file(entry, sourceLoc, targetLoc, name, merging, many);
      }
    } catch (err) {
      this.leaveOut(entry.dto.name, describeError(err).message);
    }
  }

  private async file(
    entry: Entry, sourceLoc: PaneLocation, targetLoc: PaneLocation,
    name: string, merging: boolean, many: boolean,
  ): Promise<void> {
    const { source, target, options: defaults, binaryExtensions } = this.request;
    const item = source.describe(sourceLoc, entry);
    if (this.sameWorld && (source.sameFile
      ? await source.sameFile(entry, targetLoc, name)
      : sameLocation(sourceLoc, targetLoc) && this.key(targetLoc, item.name) === this.key(targetLoc, name))) {
      // Not a question of overwriting: the source is read while the target is
      // written, and here they are the same file.
      this.leaveOut(entry.dto.name, 'it would be copied onto itself.');
      return;
    }
    if (item.offline) {
      // One recall per file of a folder full of them is not something to
      // start on the way past; the user can ask for the ones they want.
      this.leaveOut(entry.dto.name, 'it is migrated — recall it first: Enter on it offers to.');
      return;
    }
    if (!this.claim(entry, targetLoc, name)) return;

    // A rename must not switch conversion halfway through the pipe.
    const options = { ...defaults, mode: resolveMode(defaults, item.name, binaryExtensions) };
    // A file that will be made rather than written over may need a shape:
    // knowing that takes knowing whether it is there, even when overwriting.
    const shaping = !options.allocate && Boolean(target.newFile && source.measure) && options.mode !== 'binary';
    // Nothing needs asking about in a folder this copy has just made.
    const there = merging && (options.onConflict !== 'overwrite' || shaping)
      && await this.exists(targetLoc, name);
    if (there && options.onConflict !== 'overwrite') {
      if (options.onConflict === 'skip') return;
      if (await this.decide(name, targetLoc, many) === 'skip') return;
    }
    // Read through before anything is queued: a file whose characters cannot be
    // converted is left out here, not found out about halfway into the target.
    // Onto a disk nothing is converted, and the bytes go across as they are.
    const measured = shaping && !there;
    const text = measured ? await source.measure!(sourceLoc, entry, this.request.signal) : undefined;
    const checked = measured || target.kind === 'local' || options.mode === 'binary'
      ? text
      : await source.checkText?.(sourceLoc, entry, this.request.signal);
    if (checked?.assumedAnsi) log.info(`${item.name} is not UTF-8; it is read as Windows-1252.`);
    let allocate: DatasetSpec | undefined;
    if (measured) {
      const file = text && target.newFile!(targetLoc, name, text);
      if (file) {
        allocate = file.ask && this.request.allocate
          ? await this.request.allocate(name, targetLoc, file)
          : file.dataset;
        if (!allocate) {
          this.leaveOut(entry.dto.name, 'its data set was not allocated.');
          return;
        }
      }
    }
    this.plan.requests.push({
      source, sourceLoc, target, targetLoc, entry, name,
      options: allocate ? { ...options, allocate } : options,
      move: this.request.move,
    });
  }

  private async folder(
    entry: Entry, sourceLoc: PaneLocation, targetLoc: PaneLocation, name: string, many: boolean,
  ): Promise<void> {
    const { source, target, signal } = this.request;
    if (!target.folder) {
      this.leaveOut(entry.dto.name, `${target.label(targetLoc)} cannot hold folders.`);
      return;
    }
    const inside = source.enter(sourceLoc, entry);
    if (!inside) {
      this.leaveOut(entry.dto.name, 'it cannot be opened as a folder.');
      return;
    }
    if (this.sameWorld && this.within(targetLoc, inside)) {
      // It would find its own copy on the way down, and never finish.
      this.leaveOut(entry.dto.name, 'a folder cannot be copied into itself.');
      return;
    }
    if (!this.claim(entry, targetLoc, name)) return;

    // Listed before the target is made, so a new data set can be sized for
    // what is coming, and in full: a pane may stop at `mc.list.pageSize`, a
    // copy must not.
    const listing = await source.list(inside, signal, { all: true });
    const files = listing.entries.filter((e) => e.dto.kind !== 'dir');
    const made = await target.folder(targetLoc, name, {
      from: source.kind,
      dataset: source.describe(sourceLoc, entry).dataset,
      files: files.length,
      bytes: files.reduce((sum, e) => sum + (source.describe(inside, e).size ?? 0), 0),
    });
    if (this.sameWorld && sameLocation(made.location, inside)) {
      this.leaveOut(entry.dto.name, 'it would be copied onto itself.');
      return;
    }
    if (made.created && sameLocation(targetLoc, this.request.targetLoc)) this.plan.foldersMade += 1;
    if (this.request.move) this.plan.moved.push({ parentLoc: sourceLoc, entry, inside });

    for (const child of listing.entries) {
      const childName = source.describe(inside, child).name;
      await this.add(child, inside, made.location, childName, !made.created, many);
    }
  }

  /**
   * Reserves `name` in `targetLoc` for `entry`, or says why it cannot have it:
   * two members of a local folder, `a.jcl` and `a.txt`, are both member A in a
   * PDS, and the second must not quietly replace the first.
   */
  private claim(entry: Entry, targetLoc: PaneLocation, name: string): boolean {
    const key = this.key(targetLoc, name);
    const where = locationKey(targetLoc);
    const names = this.claimed.get(where) ?? new Map<string, string>();
    this.claimed.set(where, names);
    const first = names.get(key);
    if (first !== undefined) {
      this.leaveOut(entry.dto.name, `it would land on the same name as '${first}' in ${this.describeLocation(targetLoc)}.`);
      return false;
    }
    names.set(key, entry.dto.name);
    return true;
  }

  private async exists(loc: PaneLocation, name: string): Promise<boolean> {
    const { target } = this.request;
    if (!target.names) return target.exists(loc, name);
    const where = locationKey(loc);
    const names = this.listed.get(where) ?? target.names(loc);
    this.listed.set(where, names);
    return (await names).has(name);
  }

  private key(loc: PaneLocation, name: string): string {
    return this.request.target.nameKey?.(loc, name) ?? name;
  }

  /** True when `loc` is `folder` or somewhere below it. */
  private within(loc: PaneLocation, folder: PaneLocation): boolean {
    for (let at: PaneLocation | undefined = loc; at; at = this.request.target.parent(at)) {
      if (sameLocation(at, folder)) return true;
    }
    return false;
  }

  private async decide(name: string, where: PaneLocation, many: boolean): Promise<'overwrite' | 'skip'> {
    if (this.decided) return this.decided;
    const reply = await this.request.ask(name, where, many);
    if (!reply) return 'skip';
    if (reply.all) this.decided = reply.answer;
    return reply.answer;
  }

  private describeLocation(loc: PaneLocation): string {
    return loc.path || this.request.target.label(loc);
  }

  private leaveOut(name: string, why: string): void {
    this.plan.problems.push(`${name}: ${why}`);
  }
}

/**
 * The second half of moving folders: once every transfer of the move has run,
 * deletes the source folders it emptied, innermost first. A folder with
 * anything still in it — a file skipped at a conflict, left out, or whose
 * transfer failed — stays where it was, and so does everything around it.
 *
 * The listing explains what was left behind. Only a non-recursive removal
 * can enforce emptiness at deletion time. Returns a line for each folder kept with
 * something in it, not for the ones around it that are kept only because they
 * hold a kept folder.
 */
export async function removeMovedFolders(
  source: PaneProvider, moved: MovedFolder[], signal: AbortSignal,
): Promise<string[]> {
  const problems: string[] = [];
  const kept: PaneLocation[] = [];
  for (const folder of [...moved].reverse()) {
    const name = folder.entry.dto.name;
    try {
      const listing = await source.list(folder.inside, signal, { all: true });
      const left = listing.entries.filter((child) => {
        const at = source.enter(folder.inside, child);
        return !(at && kept.some((k) => sameLocation(k, at)));
      });
      if (listing.entries.length > 0) {
        kept.push(folder.inside);
        if (left.length > 0) {
          problems.push(`${name}: kept, with ${left.length} thing${left.length === 1 ? '' : 's'} in it that ${left.length === 1 ? 'was' : 'were'} not moved.`);
        }
        continue;
      }
      if (!source.removeEmptyFolder) {
        kept.push(folder.inside);
        problems.push(`${name}: kept because the host cannot guarantee it is still empty at deletion time.`);
        continue;
      }
      await source.removeEmptyFolder(folder.parentLoc, folder.entry);
    } catch (err) {
      kept.push(folder.inside);
      problems.push(`${name}: kept, as it could not be deleted: ${describeError(err).message}`);
    }
  }
  return problems;
}

function locationKey(loc: PaneLocation): string {
  return `${loc.kind}\u0000${loc.profile}\u0000${loc.path}`;
}
