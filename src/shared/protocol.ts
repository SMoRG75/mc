/**
 * The contract between the extension host and the webview.
 *
 * Both sides import this file, so it must stay free of Node and DOM types —
 * plain data only. Every message is a discriminated union member so that
 * adding a case forces both sides to handle it.
 */

export type PaneId = 'left' | 'right';

/** The five worlds a pane can show. They all behave like a filesystem. */
export type PaneKind = 'local' | 'ds' | 'uss' | 'jes' | 'mq';

/**
 * How the panel looks: `standard` takes its colours from the VS Code theme,
 * `neon` is a fixed dark palette with glowing accents.
 */
export type Theme = 'standard' | 'neon';

export const THEMES: readonly Theme[] = ['standard', 'neon'];

/**
 * Where a pane is pointing.
 *
 * `profile` is a Zowe profile name; it is empty for `local` and means "the
 * default zosmf profile" when empty for the remote kinds. `path` is
 * interpreted by the provider: a directory for local/uss, a dataset filter or
 * PDS name for ds, an owner/prefix filter or job id for jes, and a queue
 * filter or queue name for mq.
 */
export interface PaneLocation {
  kind: PaneKind;
  profile: string;
  path: string;
}

/** An empty path or a wildcard lists data sets. A library lists its members. */
export function isDatasetFilter(path: string): boolean {
  return path === '' || path.includes('*') || path.includes('%');
}

export type EntryKind = 'up' | 'dir' | 'file' | 'link';

/** One row in a pane. `cells` is keyed by the column ids the provider declared. */
export interface EntryDto {
  id: string;
  /** Full filename when the pane shows its extension in a separate column. */
  renameName?: string;
  name: string;
  kind: EntryKind;
  cells: Record<string, string>;
  /** Bytes where meaningful; used for transfer progress and the footer total. */
  size?: number;
  /** Sorted on by the webview; falls back to `name` when absent. */
  sortKey?: string;
  /** Rendered in a warning colour — migrated datasets, failed jobs. */
  attention?: boolean;
}

export interface ColumnDef {
  id: string;
  title: string;
  /** Relative width, distributed as flex-basis percentages. */
  width: number;
  align?: 'left' | 'right';
}

/**
 * A named alternative view of the same place, rendered as a segmented control
 * in the pane header.
 *
 * The provider decides what its views are and where each one points, so the
 * webview switches between them without knowing what a JES status queue is —
 * it just navigates to the location the view carries.
 */
export interface ViewDto {
  id: string;
  label: string;
  location: PaneLocation;
  active: boolean;
}

/**
 * One field in a pane's filter dialog.
 *
 * The provider decides what its filter is made of — owner, job name and queue on
 * JES — so Ctrl+F can edit it without the webview knowing what a JES status
 * queue is. `id` comes back untouched in `setFilter`.
 */
export interface FilterFieldDto {
  id: string;
  label: string;
  value: string;
  hint?: string;
  /** A fixed set of answers makes the field a picker; anything else is a text box. */
  choices?: { value: string; label: string }[];
}

export interface FilterDto {
  /** Dialog heading, e.g. `Job filter`. */
  title: string;
  fields: FilterFieldDto[];
}

/**
 * A place the user saved under a name.
 *
 * Kept in `mc.favourites` rather than in the extension's own storage: it is the
 * user saying "this is a view I want back", which is the same kind of thing as
 * `mc.panes.*` and belongs somewhere they can edit and share it.
 */
export interface FavouriteDto {
  name: string;
  location: PaneLocation;
}

export interface ListingDto {
  location: PaneLocation;
  /** What the path bar shows, e.g. `IBMUSER.PROD.JCL (PO-E · FB 80)`. */
  title: string;
  columns: ColumnDef[];
  entries: EntryDto[];
  /** Right-hand side of the pane footer: volume, free space, refresh interval. */
  status: string;
  /** True when the listing hit `mc.list.pageSize`. */
  truncated: boolean;
  capabilities: Capabilities;
  /** Empty for providers that only have one way of looking at a location. */
  views?: ViewDto[];
  /**
   * What Ctrl+F offers to change, for the worlds that are a filter rather than a
   * path. Absent where there is nothing to ask.
   */
  filter?: FilterDto;
  /**
   * Entry id to put the cursor on, sent only when a remembered position is being
   * restored. Absent on every other listing, so the pane keeps deciding for
   * itself where the cursor goes.
   */
  cursor?: string;
}

export interface Capabilities {
  write: boolean;
  delete: boolean;
  rename: boolean;
  create: boolean;
  submit: boolean;
}

/**
 * Allocation attributes for F7 and for new data sets in F5 and F6.
 *
 * Plain z/OSMF allocation attributes, so the webview can collect them without
 * knowing anything about Zowe. `like` is the ISPF 3.2 shortcut: when it names an
 * existing dataset the attributes are copied from it and everything else here is
 * ignored.
 */
export interface DatasetSpec {
  /** PDS/E, old-style PDS, or sequential. VSAM is not an F7 matter. */
  type: 'pdse' | 'pds' | 'seq';
  recfm: string;
  lrecl: number;
  blksize?: number;
  primary: number;
  secondary: number;
  alcunit: 'TRK' | 'CYL';
  /** Directory blocks. Only meaningful for `pds` — a PDS/E grows its own. */
  dirblk?: number;
  volser?: string;
  dataclass?: string;
  storclass?: string;
  mgntclass?: string;
  like?: string;
}

/** Variable records include a four-byte record descriptor word in LRECL. */
export function transferLengthError(recfm: string, lrecl: number): string {
  if (!Number.isInteger(lrecl) || lrecl < 1) return 'Enter a positive integer for LRECL.';
  if (/^V/i.test(recfm.trim()) && (lrecl < 5 || lrecl > 32756)) return 'Variable records need an LRECL from 5 to 32756.';
  return '';
}

export interface TransferOptions {
  mode: 'text' | 'binary' | 'auto';
  codepage: string;
  longLines: 'wrap' | 'truncate' | 'abort';
  onConflict: 'ask' | 'overwrite' | 'skip' | 'newer';
  /** Destination pattern; `*` keeps the source name. */
  destination: string;
  /** Explicit for this transfer, otherwise inferred per file. Only for new sequential data sets. */
  allocate?: DatasetSpec;
}

export interface TransferJobDto {
  id: string;
  label: string;
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  /** 0..1, or undefined when the total size is unknown. */
  progress?: number;
  /** Bytes moved so far — all there is to show when the total is unknown. */
  bytes?: number;
  error?: string;
}

export interface ProfileDto {
  name: string;
  type: string;
  host?: string;
  /** The default profile of its type, which is not the same as of its world. */
  isDefault: boolean;
}

/**
 * The Zowe profile types a pane in each world can be on, in order of
 * preference: an empty profile in a location means the default profile of the
 * first of them that has one. The z/OS worlds go in through z/OSMF or IBM's
 * RSE API; a world of its own (MQ) is an entry here plus the code that talks
 * to it.
 */
export const PROFILE_TYPES: Readonly<Record<PaneKind, readonly string[]>> = {
  local: [],
  ds: ['zosmf', 'rse'],
  uss: ['zosmf', 'rse'],
  jes: ['zosmf', 'rse'],
  // A queue manager reached over MQI: host, port, channel, queue manager.
  mq: ['mqi'],
};

/** The profiles a pane in `kind` can be on — what its profile selector lists. */
export function profilesFor(kind: PaneKind, profiles: readonly ProfileDto[]): ProfileDto[] {
  const types = PROFILE_TYPES[kind];
  return profiles.filter((profile) => types.includes(profile.type));
}

/**
 * What an empty profile in `kind` stands for, if anything: the default of
 * the first of its types that has one, and failing that the first profile of
 * the first type that has any. `zowe config init` sets defaults only for the
 * types Zowe knows, so a world of mc's own (MQ, on `mqi`) has none unless the
 * user writes one in — and one profile and no default plainly means that one.
 *
 * `SessionManager` picks the same way; the two have to agree, or the selector
 * names one profile while the pane is on another.
 */
export function defaultProfileFor(kind: PaneKind, profiles: readonly ProfileDto[]): ProfileDto | undefined {
  for (const type of PROFILE_TYPES[kind]) {
    const found = profiles.find((profile) => profile.type === type && profile.isDefault);
    if (found) return found;
  }
  for (const type of PROFILE_TYPES[kind]) {
    const found = profiles.find((profile) => profile.type === type);
    if (found) return found;
  }
  return undefined;
}

/** Alt+F7: what to look for, below where the pane is standing. */
export interface SearchQuery {
  /**
   * Name patterns with `*` and `?`, several separated by `;` — `*.jcl;*.cbl`.
   * Matched without regard to case, since MVS names have none. Empty matches
   * every name.
   */
  names: string;
  /** Text to find inside the files. Empty searches by name alone. */
  text: string;
  /** Whether `text` has to match in case as well. */
  caseSensitive: boolean;
  /** Down into folders, libraries and jobs, or only where the pane is. */
  subfolders: boolean;
}

export interface SearchHitDto {
  /** The folder it is in, which is where the pane goes to show it. */
  location: PaneLocation;
  entryId: string;
  name: string;
  kind: EntryKind;
  /** The folder, as a path from where the search started; empty at the top. */
  where: string;
  /** The first line the text was found on, when the search was for text. */
  line?: number;
  text?: string;
}

/* ------------------------------------------------------------------ */
/* extension host -> webview                                           */
/* ------------------------------------------------------------------ */

export type HostMessage =
  | {
    type: 'init';
    panes: Record<PaneId, PaneLocation>;
    profiles: ProfileDto[];
    defaults: TransferOptions;
    /** What the codepage picker in the F5 dialog offers. */
    codepages: string[];
    /** `mc.transfer.skipDialog`: F5 copies with `defaults` and asks nothing. */
    skipDialog: boolean;
    favourites: FavouriteDto[];
    /** The command line's history, oldest first. */
    commandHistory: string[];
  }
  /** One of the `mc.transfer.*` settings changed. */
  | { type: 'transferSettings'; defaults: TransferOptions; codepages: string[]; skipDialog: boolean }
  /** The command line's history changed: a command, `history clear`, or its size setting. */
  | { type: 'commandHistory'; lines: string[] }
  /** `history` on the command line: list the commands kept, to pick one. */
  | { type: 'showHistory' }
  | { type: 'listing'; pane: PaneId; listing: ListingDto }
  /** The saved views changed — by Ctrl+D, or by an edit to `mc.favourites`. */
  | { type: 'favourites'; favourites: FavouriteDto[] }
  /** `mc.theme` changed. The first one is in the page itself, not sent. */
  | { type: 'theme'; theme: Theme }
  | { type: 'busy'; pane: PaneId; busy: boolean }
  /**
   * Whether the host is still working on something the user asked for. Unlike
   * `busy` this is not about one pane: it is what the pointer shows, and the
   * point of it is that the host knows when the work is actually over.
   */
  | { type: 'working'; working: boolean }
  | { type: 'error'; pane: PaneId | null; message: string; detail?: string }
  | { type: 'transfers'; jobs: TransferJobDto[] }
  | { type: 'profiles'; profiles: ProfileDto[] }
  /** A key VS Code would otherwise have swallowed (F5 starts the debugger). */
  | { type: 'key'; key: string }
  /**
   * The panel became the active editor. VS Code focuses the webview's iframe,
   * but nothing inside it, so the webview has to put the caret somewhere itself
   * or the first keypress goes nowhere and the user has to click.
   */
  | { type: 'focus' }
  /**
   * A copy is about to allocate `name` for a file that does not fit the usual
   * shape: the F7 dialog, filled in with `spec`, saying why in `note`. The
   * answer comes back as `allocated` with the same `id`.
   */
  | { type: 'allocate'; id: string; name: string; spec: DatasetSpec; note: string; move: boolean }
  /**
   * A search under way: the hits since the last one, and how far it has got.
   * `done` comes once, last, with what it had to leave out.
   */
  | {
    type: 'search';
    id: string;
    hits: SearchHitDto[];
    folders: number;
    files: number;
    /** Where it is looking now. */
    current?: string;
    done?: { stopped: boolean; notes: string[] };
  };

/* ------------------------------------------------------------------ */
/* webview -> extension host                                           */
/* ------------------------------------------------------------------ */

export type ClientMessage =
  | { type: 'ready' }
  | { type: 'navigate'; pane: PaneId; location: PaneLocation }
  /**
   * Alt+1..4 and the tabs in the pane header: show `kind`, resuming where the
   * pane last was in that world.
   *
   * Not a `navigate`, because the webview cannot say where that is — the host
   * is the side that remembers. And because pressing it for the world the pane
   * is already showing means something else: go to the top of it.
   */
  | { type: 'switchKind'; pane: PaneId; kind: PaneKind }
  | { type: 'enter'; pane: PaneId; entryId: string }
  | { type: 'up'; pane: PaneId }
  | { type: 'refresh'; pane: PaneId }
  /** `ebcdic` is Shift+F3: the raw bytes, decoded locally instead of by z/OSMF. */
  | { type: 'open'; pane: PaneId; entryId: string; mode: 'view' | 'edit' | 'ebcdic' }
  | { type: 'copy'; from: PaneId; entryIds: string[]; options: TransferOptions }
  | { type: 'move'; from: PaneId; entryIds: string[]; options: TransferOptions }
  | { type: 'rename'; pane: PaneId; entryId: string; newName: string }
  | { type: 'delete'; pane: PaneId; entryIds: string[] }
  /** `dataset` is filled in only by the MVS allocation dialog. */
  | { type: 'create'; pane: PaneId; name: string; dataset?: DatasetSpec }
  | { type: 'submit'; pane: PaneId; entryIds: string[] }
  | { type: 'compare'; leftEntryId: string; rightEntryId: string }
  /**
   * Alt+F3: the records of `entryId` laid out by a copybook. The copybook is
   * the row the cursor is on in the other pane, when that is a file; without
   * one the host uses the copybook last used for this data.
   */
  | { type: 'viewCopybook'; pane: PaneId; entryId: string; copybookEntryId?: string }
  /**
   * Which row the cursor is on. Debounced, so it carries the location it was
   * read in: by the time it arrives the pane may already be somewhere else, and
   * filing the row under the wrong listing is worse than not filing it at all.
   */
  | { type: 'cursor'; pane: PaneId; location: PaneLocation; entryId: string }
  | { type: 'cancelTransfer'; id: string }
  | { type: 'commandLine'; pane: PaneId; line: string }
  /**
   * The filter dialog's answers, keyed by the field ids the provider declared.
   * Where that lands is the provider's business, not the webview's.
   */
  | { type: 'setFilter'; pane: PaneId; values: Record<string, string> }
  /** Saving over an existing name replaces it — the name is the identity. */
  | { type: 'saveFavourite'; name: string; location: PaneLocation }
  | { type: 'removeFavourite'; name: string }
  /** Alt+F7, below where `pane` is standing. `id` names it in the answers. */
  | { type: 'search'; pane: PaneId; id: string; query: SearchQuery }
  | { type: 'stopSearch'; id: string }
  /** Show `entryId` in `pane`: go to where it is, with the cursor on it. */
  | { type: 'reveal'; pane: PaneId; location: PaneLocation; entryId: string }
  /** The answer to `allocate`: what to allocate with, or nothing for Cancel. */
  | { type: 'allocated'; id: string; spec?: DatasetSpec };

/**
 * Whether a message is work the user is waiting for, and so should be shown as
 * happening. Both sides ask this: the webview to put the pointer in its waiting
 * state the moment it sends, the host to say when to take it back again. They
 * have to agree, or a pointer set on the way out is never cleared.
 *
 * Not the debounced cursor report, which is bookkeeping the user never asked
 * for and cannot tell has happened, and not a search, which has a dialog of
 * its own to say how it is getting on.
 */
export function reportsProgress(type: ClientMessage['type']): boolean {
  // A search reports its own progress in its dialog, for as long as it runs;
  // the pointer would say the whole panel is busy the whole time.
  // An answer to a dialog the host asked for is part of work already shown as
  // under way — the copy that asked.
  return type !== 'cursor' && type !== 'search' && type !== 'stopSearch' && type !== 'allocated';
}

/** Two locations are the same place when they agree on world, profile and path. */
export function sameLocation(a: PaneLocation, b: PaneLocation): boolean {
  return a.kind === b.kind && a.profile === b.profile && a.path === b.path;
}
