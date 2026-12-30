import type { Readable, Writable } from 'node:stream';
import { traced } from './trace';
import type { Records } from './records';
import type {
  Capabilities, ColumnDef, DatasetSpec, EntryDto, FilterDto, PaneKind, PaneLocation,
  TransferOptions, ViewDto,
} from '../shared/protocol';

/**
 * A pane entry plus whatever the provider needs to act on it later. The `dto`
 * half crosses to the webview; `ref` never leaves the extension host.
 */
export interface Entry<TRef = unknown> {
  dto: EntryDto;
  ref: TRef;
}

export interface Listing {
  title: string;
  columns: ColumnDef[];
  entries: Entry[];
  status: string;
  truncated: boolean;
  /**
   * Named ways of looking at the same location. Only providers that have more
   * than one — JES and its status queues — fill this in.
   */
  views?: ViewDto[];
  /**
   * What Ctrl+F offers to change here.
   *
   * Built during the listing rather than asked for separately, because only the
   * listing knows the resolved values: the owner a JES pane fell back to is the
   * session user, which the path says nothing about.
   */
  filter?: FilterDto;
}

/** Everything a transfer needs to know about one item without re-listing it. */
export interface SourceItem {
  /** Name as it should arrive at the destination, extension included. */
  name: string;
  /**
   * Bytes, when the listing knows them — what the progress bar measures
   * against. Left out where the pane's size column counts something else, like
   * the records in a member or a spool file.
   */
  size?: number;
  /** True when the provider knows this is text (a PDS member always is). */
  text: boolean;
  /**
   * For a PDS: the attributes a copy of it has to be allocated with — the
   * record format and length above all, since the members' text is fitted to
   * them. Absent when the listing came back without attributes.
   */
  dataset?: DatasetSpec;
  /**
   * Why the content is not at hand, when it is not — `migrated` for a data set
   * DFSMShsm has moved off, which reading would start a recall of. A search
   * leaves such entries unread rather than set that off for each one.
   */
  offline?: string;
}

export interface ListOptions {
  /**
   * Every entry, past `mc.list.pageSize`. A pane can show a truncated listing
   * and say so; a copy of a whole folder must not quietly leave the rest behind.
   */
  all?: boolean;
  /** `l` on the command line: list part of the location, from `locate`. */
  locate?: Locate;
}

/**
 * Part of a location, the way ISPF's `L` narrows a member or data set list:
 * from a name onwards, or only the names matching a pattern. Asked of the host,
 * so a library of twenty thousand members is as quick to search as to open.
 */
export interface Locate {
  /** The first name to list: this one, or the one that would follow it. */
  from?: string;
  /** Only the names matching it, `*` and `%` as in ISPF. */
  pattern?: string;
  /** What the pane's title says about it — `from PAYCPY`, `matching PAY*`. */
  label: string;
}

/** What a text file's lines need of a record: what a new data set for it is shaped by. */
export interface TextShape {
  /** The longest line, in characters, without its line break. */
  longest: number;
  /** Lines — records, once it is a data set. */
  lines: number;
  bytes: number;
  /** It was read as Windows-1252, for want of being UTF-8. */
  assumedAnsi?: boolean;
}

/**
 * What a save has to know about the version it replaces: which one it was, and
 * how it was stored. Both come from the read it began with, so a file cannot be
 * read in one code page and written back in another.
 */
export interface FileVersion {
  /** The host's own mark for the content. Not every server sends one. */
  etag?: string;
  /** How the content was stored, as the provider that read it puts it. */
  stored?: unknown;
}

export interface OpenedFile {
  content: Buffer;
  version: FileVersion;
}

/** How a file that is not there yet has to be made before it can be written. */
export interface NewFile {
  dataset: DatasetSpec;
  /**
   * Why the user should see it before it is allocated — a shape other than
   * the one they would expect. Left out, it is allocated without asking.
   */
  ask?: string;
}

/** Where `cd` lands, and the entry id the cursor belongs on there, if one. */
export interface Destination {
  location: PaneLocation;
  cursor?: string;
}

/** What `folder` is told about the folder a copy is about to fill. */
export interface FolderShape {
  /**
   * Which world it comes from. A data set's name is already complete, while a
   * directory's is relative to the user's high-level qualifier, as in TSO.
   */
  from: PaneKind;
  /** The source PDS's attributes, when it is one. */
  dataset?: DatasetSpec;
  /** The files directly in it, and their bytes where known, for sizing a new data set. */
  files: number;
  bytes: number;
}

/**
 * The one abstraction the whole extension turns on: local disk, MVS datasets,
 * USS and JES all implement this, so every keystroke in the UI has exactly one
 * implementation regardless of which world the pane is showing.
 *
 * Implementations must be stateless between calls — a pane may be re-pointed
 * at a different profile at any time.
 */
/** See `PaneProvider.editForm`. */
export interface EditForm {
  /** The editor tab's name; throws, with why, for an entry that has no form to edit. */
  name(loc: PaneLocation, entry: Entry): string;
  read(loc: PaneLocation, entry: Entry, signal: AbortSignal): Promise<string>;
  /** Ctrl+S, with `entry` found again in a fresh listing. */
  write(loc: PaneLocation, entry: Entry, text: string, signal: AbortSignal): Promise<void>;
}

export interface PaneProvider {
  readonly kind: PaneKind;

  /**
   * Transfers into this world run one at a time, in the order they were
   * asked for — a queue keeps messages in the order they were put, and a
   * copy of several should arrive as they were. Everywhere else, they run a
   * few at once.
   */
  readonly ordered?: boolean;

  /**
   * F4 for entries whose editable form is not their content: an MQ message,
   * whose properties are edited as text and whose body is not. Where it is
   * there, F4 opens what `read` gives under the name `name` gives, Ctrl+S
   * hands the text to `write`, and Enter shows the entry rather than edit it.
   * Left out, F4 edits the content itself, through `read` and `write`.
   */
  readonly editForm?: EditForm;

  /** Human-readable label for the pane header, e.g. `LPAR1` or `This PC`. */
  label(loc: PaneLocation): string;

  capabilities(loc: PaneLocation): Capabilities;

  list(loc: PaneLocation, signal: AbortSignal, options?: ListOptions): Promise<Listing>;

  /** Direct lookup for entries that can be reached beyond the first page. */
  lookup?(loc: PaneLocation, id: string, signal: AbortSignal): Promise<Entry | undefined>;

  /** The location one level up, or undefined when already at the root. */
  parent(loc: PaneLocation): PaneLocation | undefined;

  /**
   * Where `cd <argument>` from the command line lands.
   *
   * Only the provider knows whether its paths nest: USS and local disk join a
   * relative name onto the current directory, while a dataset filter or a JES
   * job filter is always absolute. Left out, `cd` replaces the path verbatim.
   *
   * It may have to ask the host: a data set name says nothing about whether it
   * is a PDS to go into, something to stand on in a listing, or no data set
   * at all but a level of qualifiers.
   */
  resolve?(loc: PaneLocation, argument: string): Destination | Promise<Destination>;

  /**
   * What `l <text>` lists here, or a UserFacingError for text that cannot be
   * looked for. Left out, the pane has no `l`: only a provider whose host can
   * start a listing part-way has anything to add to Ctrl+S.
   */
  locate?(loc: PaneLocation, text: string): Locate | Promise<Locate>;

  /**
   * Where the filter dialog's answers point. `values` is keyed by the field ids
   * from the `filter` this provider put on its last listing, so the mapping from
   * "owner and job name" to a pane path stays in the one place that owns it.
   */
  applyFilter?(loc: PaneLocation, values: Record<string, string>): PaneLocation;

  /**
   * Where Enter on this entry leads. `undefined` means the entry is a leaf and
   * should be opened in an editor instead of navigated into.
   */
  enter(loc: PaneLocation, entry: Entry): PaneLocation | undefined;

  /** Describes the entry for transfer purposes. */
  describe(loc: PaneLocation, entry: Entry): SourceItem;

  /**
   * The entry's record length, where the world it lives in has one.
   *
   * Only Shift+F3 asks: bytes read raw out of a fixed-record dataset carry no
   * newline to split on, so the record length is the only thing that says where
   * one line ends. USS and local disk have none and leave this out.
   */
  recordLength?(loc: PaneLocation, entry: Entry): number | undefined;

  /**
   * The entry's record format — `FB`, `VB`, `U` — where the world it lives in
   * has one. Alt+F3 asks, because only fixed-length records can be told apart
   * in the bytes a binary read returns.
   */
  recordFormat?(loc: PaneLocation, entry: Entry): string | undefined;

  /**
   * The entry's records, unconverted, for Alt+F3: told apart by the world's
   * own means — the LRECL for fixed-length records, the lengths z/OSMF puts
   * in front of variable-length ones. Left out where there are no records of
   * the world's own, and Alt+F3 cuts the bytes itself.
   */
  readRecords?(loc: PaneLocation, entry: Entry, signal: AbortSignal): Promise<Records>;

  /**
   * Reads an entry whole, for the editor: VS Code wants the content as one
   * buffer anyway. Transfers go through `readTo`, which never holds all of it.
   *
   * `options` carries the codepage the host content has to be converted from —
   * the same one F5 writes with, so viewing, editing and copying cannot end up
   * disagreeing about what a national character means.
   */
  read(
    loc: PaneLocation, entry: Entry, options: TransferOptions, signal: AbortSignal,
  ): Promise<Buffer>;

  /**
   * `read` for F4, with what `save` needs to write the same file back. Left
   * out along with `save` where nothing is edited through mc.
   */
  open?(
    loc: PaneLocation, entry: Entry, options: TransferOptions, signal: AbortSignal,
  ): Promise<OpenedFile>;

  /**
   * Ctrl+S: writes `data` the way `version` was stored, but only while the host
   * still has that version — otherwise it throws `ChangedOnHost` and writes
   * nothing. A version without an ETag is written unconditionally. Resolves
   * with the new version's ETag, if the host gives one.
   */
  save?(
    loc: PaneLocation, name: string, data: Buffer,
    options: TransferOptions, version: FileVersion, signal: AbortSignal,
  ): Promise<string | undefined>;

  /** Writes `data` into `loc` under `name`, creating or replacing it. */
  write(
    loc: PaneLocation, name: string, data: Buffer,
    options: TransferOptions, signal: AbortSignal,
  ): Promise<void>;

  /**
   * `read` as a stream: the entry's content, converted the same way, written
   * into `sink`, which is ended once all of it is there. On failure the sink
   * may be left open or destroyed, and the caller has to cope with either: it
   * owns the sink, and decides what a half copy means.
   */
  readTo(
    loc: PaneLocation, entry: Entry, options: TransferOptions,
    sink: Writable, signal: AbortSignal,
  ): Promise<void>;

  /**
   * `write` from a stream, resolving once `source` has been read to the end and
   * the result is in place.
   */
  writeFrom(
    loc: PaneLocation, name: string, source: Readable,
    options: TransferOptions, signal: AbortSignal,
  ): Promise<void>;

  /**
   * Makes a folder called `name` in `loc` for a copy to fill — a directory, or
   * a PDS — and says where it is. One that is already there is reused, which
   * is what copying into an existing folder means, and `created` says which.
   * Left out where nothing can hold folders.
   */
  folder?(
    loc: PaneLocation, name: string, shape: FolderShape,
  ): Promise<{ location: PaneLocation; created: boolean }>;

  /**
   * What decides whether two names are the same entry in `loc`, where that is
   * not simply the name: a PDS member keeps eight uppercase characters of it,
   * and Windows does not tell case apart. A copy uses it to catch two files
   * that would land on one another before either is written.
   */
  nameKey?(loc: PaneLocation, name: string): string;

  /** Compare actual endpoints on the same profile, even across different pane paths. */
  sameFile?(entry: Entry, target: PaneLocation, name: string): boolean | Promise<boolean>;

  /**
   * A file's lines, read through once — for a copy to shape what it lands in.
   * Undefined for something that is not text, and an error for text whose
   * characters cannot be told. Left out where reading a file costs a
   * download: only local disk measures.
   */
  measure?(loc: PaneLocation, entry: Entry, signal: AbortSignal): Promise<TextShape | undefined>;

  /**
   * Reads a text file through to see that its characters can be told, and
   * throws when they cannot — before a copy that converts them sends any.
   * `measure` finds that out too, so one of the two is enough. Only where
   * the text can be in something else than UTF-8 and reading it is cheap.
   */
  checkText?(loc: PaneLocation, entry: Entry, signal: AbortSignal): Promise<Pick<TextShape, 'assumedAnsi'>>;

  /**
   * What a file copied into `loc` as `name`, which is not there yet, has to be
   * allocated as: a data set has a record format and length, which a file in a
   * directory or a member of a PDS does not choose. Undefined where a file is
   * simply written. The result goes into the transfer as `options.allocate`.
   */
  newFile?(loc: PaneLocation, name: string, text: TextShape): NewFile | undefined;

  /** True when `name` already exists in `loc` — drives the conflict prompt. */
  exists(loc: PaneLocation, name: string): Promise<boolean>;

  /**
   * Every name in `loc`, where `exists` has to list them all to look for one:
   * a copy of many files then asks once per folder rather than once per file.
   */
  names?(loc: PaneLocation): Promise<ReadonlySet<string>>;

  remove(loc: PaneLocation, entries: Entry[]): Promise<void>;

  /** F6 cleanup must fail if a new child arrived after the last listing. */
  removeEmptyFolder?(loc: PaneLocation, entry: Entry): Promise<void>;

  rename(loc: PaneLocation, entry: Entry, newName: string, confirmOverwrite?: (name: string) => Promise<boolean>): Promise<void>;

  /**
   * F7: allocate a dataset, make a directory, create an empty member.
   *
   * `dataset` carries the allocation attributes the MVS dialog collected;
   * providers that have nothing to do with datasets ignore it, and so does the
   * dataset provider when the pane is inside a PDS.
   *
   * Returns the name as it was actually created — not necessarily the one that
   * was typed, since MVS puts the user's high-level qualifier in front of an
   * unquoted name.
   */
  create(loc: PaneLocation, name: string, dataset?: DatasetSpec): Promise<string>;

  /**
   * Brings back an entry whose `describe().offline` says it is not at hand —
   * a migrated data set — and resolves once it is. That can be seconds or, from
   * tape, many minutes; `signal` stops the waiting, not the recall itself.
   */
  recall?(loc: PaneLocation, entry: Entry, signal: AbortSignal): Promise<void>;

  /** F9, only where `capabilities().submit` is true. */
  submit?(loc: PaneLocation, entries: Entry[]): Promise<string[]>;
}

/** Lookup by kind. Registered once at activation. */
export class ProviderRegistry {
  private readonly providers = new Map<PaneKind, PaneProvider>();

  /** Registered traced, so `mc.log.level: debug` shows every call the UI makes. */
  register(provider: PaneProvider): void {
    this.providers.set(provider.kind, traced(provider));
  }

  get(kind: PaneKind): PaneProvider {
    const provider = this.providers.get(kind);
    if (!provider) {
      throw new Error(`No provider registered for pane kind '${kind}'`);
    }
    return provider;
  }
}

/** Look up the row behind an editor URI or a remembered copybook. */
export async function findEntry(
  provider: PaneProvider, loc: PaneLocation, id: string, signal: AbortSignal,
): Promise<Entry | undefined> {
  if (provider.lookup) return provider.lookup(loc, id, signal);
  const listing = await provider.list(loc, signal);
  return listing.entries.find((e) => e.dto.id === id);
}
