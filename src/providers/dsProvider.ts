import { pipeline, type Readable, type Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { CreateDataSetTypeEnum } from '@zowe/zos-files-for-zowe-sdk';
import type { ICreateDataSetOptions, IZosFilesResponse } from '@zowe/zos-files-for-zowe-sdk';
import type { AbstractSession } from '@zowe/imperative';
import { isDatasetFilter as isFilter, transferLengthError } from '../shared/protocol';
import type {
  Capabilities, ColumnDef, DatasetSpec, PaneLocation, TransferOptions,
} from '../shared/protocol';
import type {
  Destination, Entry, FileVersion, FolderShape, Listing, ListOptions, Locate, NewFile, OpenedFile, PaneProvider,
  SourceItem, TextShape,
} from '../core/provider';
import type { SessionManager } from '../zowe/sessions';
import { CredentialsRefused, describeError, UserFacingError } from '../core/errors';
import { log } from '../core/log';
import { spooled } from '../core/spool';
import { fixedRecords, lengthPrefixed, type Records } from '../core/records';
import { fitToRecordLength, RecordFitter, resolveMode } from '../core/text';
import { textOf } from '../core/charset';
import { pacedDownload, pacedUpload } from '../zowe/flow';
import { whenProfileFree } from '../zowe/profileInUse';
import { openVersion, saveVersion } from '../zowe/version';
import type { ZosHost } from '../zowe/zosApi';

export interface DsSettings {
  pageSize: () => number;
  binaryExtensions: () => readonly string[];
  /** Overrides the derived `<USER>.*` filter when the pane path is empty. */
  defaultFilter: () => string;
  /**
   * How often a recall is checked on, and how long before it is given up on.
   * Left out, every 5 seconds for up to 15 minutes; tests make it quicker.
   */
  recall?: { pollMs: number; patienceMs: number };
}

const RECALL_DEFAULTS = { pollMs: 5_000, patienceMs: 15 * 60_000 };

/** A pane on MVS datasets: a filter listing at the top level, members inside a PDS. */
type DsRef =
  | {
    kind: 'dataset'; dsname: string; dsorg?: string; recfm?: string; lrecl?: string; migrated: boolean;
    /** What a copy of it on another system is allocated from. */
    blksz?: string; spacu?: string; sizex?: string;
  }
  | { kind: 'member'; dsname: string; member: string; lrecl?: string; recfm?: string };

const DATASET_COLUMNS: ColumnDef[] = [
  { id: 'name', title: 'Dataset', width: 40 },
  { id: 'dsorg', title: 'Org', width: 10 },
  { id: 'recfm', title: 'RECFM', width: 10 },
  { id: 'lrecl', title: 'LRECL', width: 10, align: 'right' },
  { id: 'used', title: 'Used', width: 10, align: 'right' },
  { id: 'vol', title: 'Volume', width: 20 },
];

/** The ISPF 3.4 member list: statistics kept for members edited under ISPF. */
const MEMBER_COLUMNS: ColumnDef[] = [
  { id: 'name', title: 'Member', width: 30 },
  { id: 'vers', title: 'VV.MM', width: 10 },
  { id: 'created', title: 'Created', width: 16 },
  { id: 'changed', title: 'Changed', width: 22 },
  { id: 'size', title: 'Size', width: 8, align: 'right' },
  { id: 'init', title: 'Init', width: 8, align: 'right' },
  { id: 'mod', title: 'Mod', width: 8, align: 'right' },
  { id: 'user', title: 'ID', width: 10 },
];

/** Load libraries carry no ISPF statistics; the binder's attributes take their place. */
const LOAD_COLUMNS: ColumnDef[] = [
  { id: 'name', title: 'Member', width: 28 },
  { id: 'alias', title: 'Alias-of', width: 16 },
  { id: 'size', title: 'Size', width: 12, align: 'right' },
  { id: 'amode', title: 'AMODE', width: 10 },
  { id: 'rmode', title: 'RMODE', width: 10 },
  { id: 'ac', title: 'AC', width: 6, align: 'right' },
  { id: 'attr', title: 'Attr', width: 18 },
];

export class DsProvider implements PaneProvider {
  readonly kind = 'ds' as const;

  constructor(
    private readonly sessions: SessionManager,
    private readonly settings: DsSettings,
  ) {}

  label(loc: PaneLocation): string {
    return loc.profile || '(default)';
  }

  capabilities(): Capabilities {
    return { write: true, delete: true, rename: true, create: true, submit: true };
  }

  async list(loc: PaneLocation, signal: AbortSignal, options?: ListOptions): Promise<Listing> {
    const host = await this.sessions.host(this.kind, loc.profile);
    signal.throwIfAborted();
    const limit = options?.all ? Infinity : this.settings.pageSize();
    return isFilter(loc.path)
      ? this.listDataSets(host, loc.path || this.defaultFilter(host.session), limit, signal, options?.locate)
      : this.listMembers(host, loc.path, limit, signal, options?.locate);
  }

  /** A located row may be thousands of members past the first page. */
  async lookup(loc: PaneLocation, id: string, signal: AbortSignal): Promise<Entry | undefined> {
    const host = await this.sessions.host(this.kind, loc.profile);
    signal.throwIfAborted();
    if (!isFilter(loc.path) && (!id.startsWith(`${loc.path}(`) || !id.endsWith(')'))) return undefined;
    const listing = isFilter(loc.path)
      ? await this.listDataSets(host, loc.path || this.defaultFilter(host.session), 1, signal, { from: id, label: id })
      : await this.listMembers(host, loc.path, 1, signal, { from: id.slice(loc.path.length + 1, -1), label: id });
    // A start key can return the next entry if the requested one disappeared.
    return listing.entries.find((e) => e.dto.id === id);
  }

  /**
   * `l` as in ISPF. Inside a PDS a member name to start from, or with `*` or
   * `%` a pattern of them; at the data set level a name to start from, which
   * gets the qualifiers the filter fixes when it leaves them out — under
   * IBMUSER.*, `l PAY` starts at IBMUSER.PAY.
   */
  async locate(loc: PaneLocation, text: string): Promise<Locate> {
    const typed = text.trim();
    const name = typed.replace(/^'(.*)'$/, '$1').toUpperCase();
    const wild = /[*%]/.test(name);
    if (!isFilter(loc.path)) {
      if (!/^[A-Z0-9$#@*%]+$/.test(name) || (!wild && name.length > 8)) {
        throw new UserFacingError(
          `'${typed}' is not a member name.`,
          'A member name is 1 to 8 letters, digits, $, # or @. With * or % it is a pattern, as in l PAY*.',
        );
      }
      return wild ? { pattern: name, label: `matching ${name}` } : { from: name, label: `from ${name}` };
    }
    if (wild) {
      throw new UserFacingError(
        `'${typed}' would be a new filter.`,
        `cd ${name} lists it. At the data set level, l takes a name to start from.`,
      );
    }
    if (!/^[A-Z0-9$#@.-]+$/.test(name)) throw new UserFacingError(`'${typed}' is not a data set name.`);
    const filter = (loc.path || this.defaultFilter((await this.sessions.host(this.kind, loc.profile)).session))
      .toUpperCase();
    const cut = filter.search(/[*%]/);
    const literal = cut < 0 ? filter : filter.slice(0, cut);
    const qualifiers = literal.slice(0, literal.lastIndexOf('.') + 1);
    const from = name.startsWith(qualifiers) ? name : qualifiers + name;
    return { from, label: `from ${from}` };
  }

  /**
   * An empty pane path must not become `dslevel=*`.
   *
   * A bare `*` asks z/OSMF to walk the entire catalog, which is slow at best
   * and on most systems fails outright in the TSO data set list services
   * (LMDINIT). The user's own high-level qualifier is both the safe default and
   * what they almost always wanted.
   */
  private defaultFilter(session: AbstractSession): string {
    const configured = this.settings.defaultFilter().trim();
    if (configured) return configured;
    const user = (session.ISession?.user ?? '').trim();
    return user ? `${user.toUpperCase()}.*` : '*';
  }

  private async listDataSets(
    host: ZosHost, filter: string, limit: number, signal: AbortSignal, locate?: Locate,
  ): Promise<Listing> {
    const { response, withAttributes } = await this.listWithAttributeFallback(
      host, filter, limit, signal, locate?.from);
    signal.throwIfAborted();
    const items = fromOnwards((response.apiResponse?.items ?? []) as ZosmfDataSet[], locate, (d) => d.dsname);

    const entries: Entry<DsRef>[] = items.slice(0, limit).map((item) => {
      const migrated = isMigrated(item);
      return {
        ref: {
          kind: 'dataset', dsname: item.dsname, dsorg: item.dsorg,
          recfm: item.recfm, lrecl: item.lrecl, migrated,
          blksz: item.blksz, spacu: item.spacu, sizex: item.sizex,
        },
        dto: {
          id: item.dsname,
          name: item.dsname,
          kind: isPartitioned(item.dsorg) ? 'dir' : 'file',
          attention: migrated,
          cells: {
            name: item.dsname,
            dsorg: item.dsorg ?? (migrated ? 'MIGR' : '?'),
            recfm: item.recfm ?? '',
            lrecl: item.lrecl ?? '',
            used: item.used ? `${item.used}%` : '',
            vol: item.vol ?? '',
          },
        },
      };
    });

    return {
      title: filter,
      columns: DATASET_COLUMNS,
      entries,
      status: withAttributes
        ? counted(items.length, limit, 'data set')
        : `${counted(items.length, limit, 'data set')} · without attributes`,
      truncated: items.length > limit,
    };
  }

  /**
   * Lists with `X-IBM-Attributes: base` and falls back to a plain catalog list.
   *
   * Asking for attributes makes z/OSMF go through the TSO/ISPF data set list
   * services, which blow up on things a plain catalog read handles fine: a
   * migrated data set that DFSMShsm wants to prompt about, a volume that is not
   * mounted, a filter that matches too much. The symptom is an LMDINIT failure
   * or "received TSO Prompt when expecting TsoServletResponse" — never
   * something the user can act on.
   *
   * So: try the rich listing, and if anything at all goes wrong, get the names
   * without attributes rather than showing an empty pane. The original error is
   * re-thrown only if the plain listing fails too, since that one is real.
   */
  private async listWithAttributeFallback(
    { session, api }: ZosHost, filter: string, limit: number, signal: AbortSignal, start?: string,
  ): Promise<{ response: IZosFilesResponse; withAttributes: boolean }> {
    // No more than the pane shows, and one to tell whether there was more:
    // z/OSMF builds the list in TSO and gives up on it after 30 seconds.
    const cap = { ...capped(limit), ...(start ? { start } : {}) };
    try {
      const response = await this.sessions.fileService(session, () =>
        api.List.dataSet(session, filter, { attributes: true, ...cap }), signal);
      return { response, withAttributes: true };
    } catch (rich) {
      // Skipped in the queue because the pane moved on: nothing failed. And
      // refused credentials are not tried again, here or anywhere.
      if (signal.aborted || rich instanceof CredentialsRefused) throw rich;
      // Worth keeping even when the fallback works: the TSO services failing
      // here are the ones everything else then trips over.
      const { message, detail } = describeError(rich);
      log.warn(`Listing '${filter}' with attributes failed; listing it without them: ${message}`, detail);
      try {
        const response = await this.sessions.fileService(session, () =>
          api.List.dataSet(session, filter, cap), signal);
        return { response, withAttributes: false };
      } catch {
        throw explainListFailure(rich, filter);
      }
    }
  }

  private async listMembers(
    host: ZosHost, dsname: string, limit: number, signal: AbortSignal, locate?: Locate,
  ): Promise<Listing> {
    const { session, api } = host;
    const part = {
      ...(locate?.from ? { start: locate.from } : {}),
      ...(locate?.pattern ? { pattern: locate.pattern } : {}),
    };
    const [members, attributes] = await Promise.all([
      this.sessions.fileService(session, () =>
        api.List.allMembers(session, dsname, { attributes: true, ...capped(limit), ...part }), signal),
      this.attributes(host, dsname).catch(() => undefined),
    ]);
    signal.throwIfAborted();

    const items = fromOnwards((members.apiResponse?.items ?? []) as ZosmfMember[], locate, (m) => m.member);
    const load = isLoadLibrary(attributes?.recfm, items);

    const entries: Entry<DsRef>[] = items.slice(0, limit).map((item) => ({
      // The LRECL is the PDS's, not the member's, and it is what Shift+F3 has to
      // split raw records on — so it travels with every member rather than
      // costing a second listing later.
      ref: { kind: 'member', dsname, member: item.member, lrecl: attributes?.lrecl, recfm: attributes?.recfm },
      dto: {
        id: `${dsname}(${item.member})`,
        name: item.member,
        kind: 'file',
        size: load ? hex(item.size) : item.cnorc,
        cells: load ? loadCells(item) : statisticsCells(item),
      },
    }));

    const shape = attributes
      ? `${attributes.dsorg ?? ''} · ${attributes.recfm ?? ''} ${attributes.lrecl ?? ''}`.trim()
      : '';

    return {
      title: shape ? `${dsname} (${shape})` : dsname,
      columns: load ? LOAD_COLUMNS : MEMBER_COLUMNS,
      entries,
      status: attributes?.vol ? `VOL=${attributes.vol}` : counted(items.length, limit, 'member'),
      truncated: items.length > limit,
    };
  }

  parent(loc: PaneLocation): PaneLocation | undefined {
    if (isFilter(loc.path)) {
      // IBMUSER.PROD.* -> IBMUSER.* -> undefined
      const stem = loc.path.replace(/\.?\*+$/, '');
      const cut = stem.lastIndexOf('.');
      return cut < 0 ? undefined : { ...loc, path: `${stem.slice(0, cut)}.*` };
    }
    // Inside a PDS: go back to the filter that would have shown it.
    const cut = loc.path.lastIndexOf('.');
    return { ...loc, path: cut < 0 ? '*' : `${loc.path.slice(0, cut)}.*` };
  }

  /**
   * `cd`, reading a name the way someone used to ISPF types it.
   *
   * Only a name with a wildcard is a filter. Anything else is looked up, since
   * the name alone does not say what it is: a PDS is gone into; a sequential,
   * VSAM or migrated data set is shown in the level it is in, with the cursor
   * on it, where Enter does the right thing with it; and a name that is no
   * data set at all — `IBMUSER`, `IBMUSER.TEST` — is the level of qualifiers
   * it was meant as. `DSN(MEMBER)` opens the PDS on that member, `..` goes up,
   * and apostrophes are dropped: TSO uses them to mean the whole name, and
   * here every name is whole.
   */
  async resolve(loc: PaneLocation, argument: string): Promise<Destination> {
    const typed = argument.trim();
    if (!typed || typed === '/') return { location: { ...loc, path: '' } };
    if (typed === '..') return { location: this.parent(loc) ?? loc };
    const name = typed.replace(/^'/, '').replace(/'$/, '').trim().toUpperCase();

    if (isFilter(name)) {
      if (!/[^*%.]/.test(name)) {
        throw new UserFacingError(
          `'${name}' would list the whole catalog, which z/OSMF refuses.`,
          'Start the filter with at least part of a qualifier, as in IBMUSER.* or SYS1.PROC*.',
        );
      }
      return { location: { ...loc, path: name } };
    }

    const member = /^([^()]+)\(([^()]*)\)$/.exec(name);
    if (member) {
      const [, library = '', wanted = ''] = member;
      const dsname = datasetName(`'${library}'`, '');
      if (!/^[A-Z$#@][A-Z0-9$#@]{0,7}$/.test(wanted.trim())) {
        throw new UserFacingError(
          `'${wanted}' is not a valid member name.`,
          'A member name is 1-8 characters (A-Z, 0-9, @ # $), not starting with a digit.',
        );
      }
      return { location: { ...loc, path: dsname }, cursor: `${dsname}(${wanted.trim()})` };
    }

    const dsname = datasetName(`'${name}'`, '');
    let first: ZosmfDataSet | undefined;
    try {
      first = await this.firstAt(await this.sessions.host(this.kind, loc.profile), dsname);
    } catch (err) {
      if (err instanceof CredentialsRefused) throw err;
      // Not knowing is no reason to refuse: listing it as a PDS, as before,
      // at least puts z/OSMF's own answer in front of the user.
      return { location: { ...loc, path: dsname } };
    }
    if (!first) {
      // No data set by that name and none under it: a typing mistake far more
      // often than a level worth standing in empty, so the pane stays put.
      throw new UserFacingError(
        `There is no data set ${dsname}, and nothing is cataloged under it.`,
        'Check the name. A filter such as IBMUSER.* lists what there is.',
      );
    }
    const found = first.dsname?.toUpperCase() === dsname ? first : undefined;
    if (found && isPartitioned(found.dsorg) && !isMigrated(found)) {
      return { location: { ...loc, path: dsname } };
    }
    const cut = dsname.lastIndexOf('.');
    if (!found || cut < 0) return { location: { ...loc, path: `${dsname}.*` } };
    return { location: { ...loc, path: `${dsname.slice(0, cut)}.*` }, cursor: dsname };
  }

  enter(loc: PaneLocation, entry: Entry): PaneLocation | undefined {
    const ref = entry.ref as DsRef;
    if (ref.kind === 'member') return undefined;
    if (ref.migrated) {
      // The pane asks about a recall before it gets here; this is what a copy
      // or anything else that walks into it sees.
      throw new UserFacingError(
        `${ref.dsname} is migrated (HSM) — recall it first.`,
        'Enter on it in the pane offers to, and so does `recall` on the command line.',
      );
    }
    return isPartitioned(ref.dsorg) ? { ...loc, path: ref.dsname } : undefined;
  }

  describe(_loc: PaneLocation, entry: Entry): SourceItem {
    const ref = entry.ref as DsRef;
    // Datasets hold records, not bytes: they are always text unless the user
    // says otherwise, and the size column — a record count, or a load module's
    // length — says nothing about how many bytes a transfer will move.
    return ref.kind === 'member'
      ? { name: ref.member, text: true }
      : {
        name: ref.dsname,
        text: true,
        dataset: isPartitioned(ref.dsorg) ? shapeOf(ref) : undefined,
        offline: ref.migrated ? 'migrated' : undefined,
      };
  }

  recordLength(_loc: PaneLocation, entry: Entry): number | undefined {
    const lrecl = Number((entry.ref as DsRef).lrecl);
    return Number.isFinite(lrecl) && lrecl > 0 ? lrecl : undefined;
  }

  recordFormat(_loc: PaneLocation, entry: Entry): string | undefined {
    return (entry.ref as DsRef).recfm?.trim() || undefined;
  }

  /**
   * Fixed-length records are read in binary and cut at the LRECL. Variable
   * ones are read in z/OSMF's record mode, which puts each record's length in
   * front of it; in binary they would come back end to end with nothing to
   * say where one stops.
   */
  async readRecords(loc: PaneLocation, entry: Entry, signal: AbortSignal): Promise<Records> {
    const ref = entry.ref as DsRef;
    const recfm = ref.recfm?.trim().toUpperCase() ?? '';
    const host = await this.sessions.host(this.kind, loc.profile);
    signal.throwIfAborted();
    if (recfm.startsWith('V')) {
      if (host.type !== 'zosmf') {
        throw new UserFacingError(
          `${qualify(ref)} has variable-length records (RECFM=${recfm}), and RSE API cannot hand them over one by one.`,
          "Only z/OSMF has a record mode that keeps each record's length with it. "
          + 'A zosmf profile for the same system lays this data set out.',
        );
      }
      return lengthPrefixed(await host.api.Get.dataSet(host.session, qualify(ref), { record: true }));
    }
    const raw = await host.api.Get.dataSet(host.session, qualify(ref), { binary: true });
    return fixedRecords(raw, this.recordLength(loc, entry) ?? 80);
  }

  /**
   * `fileEncoding` on the way out says which EBCDIC page the records are in, so
   * z/OSMF hands back UTF-8 with the national characters intact. Without it the
   * conversion falls back to whatever the service defaults to, which turns æøå
   * into something else entirely.
   */
  async read(loc: PaneLocation, entry: Entry, options: TransferOptions): Promise<Buffer> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    return api.Get.dataSet(session, qualify(entry.ref as DsRef), this.readOptions(loc, entry, options));
  }

  async readTo(
    loc: PaneLocation, entry: Entry, options: TransferOptions, sink: Writable, signal: AbortSignal,
  ): Promise<void> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    const dsname = qualify(entry.ref as DsRef);
    await pacedDownload(sink, signal, (stream) =>
      api.Download.dataSet(session, dsname, { ...this.readOptions(loc, entry, options), stream }));
  }

  async open(
    loc: PaneLocation, entry: Entry, options: TransferOptions, signal: AbortSignal,
  ): Promise<OpenedFile> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    const stored = this.readOptions(loc, entry, options);
    const { content, etag } = await openVersion(signal, (stream) =>
      api.Download.dataSet(session, qualify(entry.ref as DsRef), { ...stored, stream, returnEtag: true }));
    return { content, version: { etag, stored } };
  }

  /** In the code page it was read in, though F5 may have changed the default since. */
  async save(
    loc: PaneLocation, name: string, data: Buffer, options: TransferOptions, version: FileVersion,
  ): Promise<string | undefined> {
    const stored = version.stored as { binary?: boolean; encoding?: string } | undefined;
    const as: TransferOptions = stored
      ? { ...options, mode: stored.binary ? 'binary' : 'text', codepage: stored.encoding ?? options.codepage }
      : options;
    return saveVersion(() => this.put(loc, name, data, as, { etag: version.etag, returnEtag: true }));
  }

  private readOptions(
    loc: PaneLocation, entry: Entry, options: TransferOptions,
  ): { binary?: boolean; encoding?: string } {
    const mode = resolveMode(options, this.describe(loc, entry).name, this.settings.binaryExtensions());
    return mode === 'binary' ? { binary: true } : { encoding: options.codepage };
  }

  async write(
    loc: PaneLocation, name: string, data: Buffer, options: TransferOptions,
  ): Promise<void> {
    await this.put(loc, name, data, options);
  }

  private async put(
    loc: PaneLocation, name: string, data: Buffer, options: TransferOptions,
    condition: { etag?: string; returnEtag?: boolean } = {},
  ): Promise<IZosFilesResponse> {
    const host = await this.sessions.host(this.kind, loc.profile);
    const { session, api } = host;
    const target = targetOf(loc, name);
    const binary = resolveMode(options, name, this.settings.binaryExtensions()) === 'binary';
    const lrecl = await this.prepare(host, loc, name, options, binary);

    if (binary) {
      return api.Upload.bufferToDataSet(session, data, target, { binary: true, ...condition });
    }

    const records = fitToRecordLength(textOf(data), lrecl, options.longLines);
    return api.Upload.bufferToDataSet(
      session,
      // Each record ends in a newline rather than being joined by one: an empty
      // file is no records, not one blank record.
      Buffer.from(records.map((record) => `${record}\n`).join(''), 'utf8'),
      target,
      { encoding: options.codepage, ...condition },
    );
  }

  /**
   * Text is fitted to the record length on the way through. `abort` is the
   * exception to streaming straight to the host: the line it refuses can be the
   * last one, so the fitted records are spooled to disk first and only sent
   * once all of them are known to fit.
   */
  async writeFrom(
    loc: PaneLocation, name: string, source: Readable, options: TransferOptions, signal: AbortSignal,
  ): Promise<void> {
    const host = await this.sessions.host(this.kind, loc.profile);
    const { session, api } = host;
    const target = targetOf(loc, name);
    const upload = (body: Readable, settings: { binary?: boolean; encoding?: string }) =>
      pacedUpload(body, signal, (stream) => api.Upload.streamToDataSet(session, stream, target, settings));

    const binary = resolveMode(options, name, this.settings.binaryExtensions()) === 'binary';
    const lrecl = await this.prepare(host, loc, name, options, binary);

    if (binary) {
      await upload(source, { binary: true });
      return;
    }

    const records = pipeline(source, new RecordFitter(lrecl, options.longLines), () => undefined);
    const text = { encoding: options.codepage };
    await (options.longLines === 'abort'
      ? spooled(records, signal, (open) => whenProfileFree(() => upload(open(), text), signal))
      : upload(records, text));
  }

  /**
   * Makes sure there is something to write into, and says how much of a line a
   * record of it holds — what text is fitted to.
   *
   * At the data set level that means a sequential data set: a library under
   * that name cannot be written over, only into as members, and z/OS refuses
   * it as an invalid file name, which explains nothing. One that is not there
   * is allocated with what the copy worked out for it, if anything; otherwise
   * it is left to z/OSMF, as before, and taken to be 80 wide.
   *
   * Inside a PDS it is the library's own record length. Binary data is not
   * fitted to anything, so a member written as binary costs no lookup.
   */
  private async prepare(
    host: ZosHost, loc: PaneLocation, name: string, options: TransferOptions, binary: boolean,
  ): Promise<number> {
    if (!isFilter(loc.path)) {
      if (binary) return 0;
      const library = await this.attributes(host, loc.path);
      return recordRoom(library?.recfm, Number(library?.lrecl ?? 80) || 80);
    }
    const dsname = datasetName(`'${name}'`, '');
    const existing = await this.attributes(host, dsname);
    if (existing && isPartitioned(existing.dsorg)) {
      throw new UserFacingError(
        `${dsname} is a library (${existing.dsorg}), and a file cannot be written over one.`,
        'In a library a file goes in as a member: Enter on it and copy there. To have the file '
        + 'as a data set of its own, delete the library and allocate it with F7 as Sequential — '
        + 'or copy it to a name that is not there yet, which is allocated for it.',
      );
    }
    if (!existing && options.allocate) {
      const spec = options.allocate;
      if (spec.like) {
        const model = datasetName(spec.like, userPrefix(host.session));
        const attrs = await this.attributes(host, model);
        if (!attrs?.dsorg?.startsWith('PS') || !attrs.recfm || transferLengthError(attrs.recfm, Number(attrs.lrecl))) {
          throw new UserFacingError(`Choose a sequential LIKE data set with a known record length instead of ${model}.`);
        }
        await this.allocateLike(host, dsname, model, spec);
        return recordRoom(attrs.recfm, Number(attrs.lrecl));
      }
      if (spec.type !== 'seq') throw new UserFacingError('A file needs a sequential data set.');
      const error = transferLengthError(spec.recfm, spec.lrecl);
      if (error) throw new UserFacingError(error);
      await this.allocate(host, dsname, spec);
      return recordRoom(spec.recfm.trim(), spec.lrecl);
    }
    if (!binary) {
      const length = Number(existing?.lrecl) || 'unknown (using 80)';
      log.debug(existing
        ? `${dsname} exists: RECFM=${existing.recfm || 'unknown'}, LRECL=${length}.`
        : `${dsname} does not exist and has no allocation attributes. Using 80 characters per record.`);
    }
    return recordRoom(existing?.recfm, Number(existing?.lrecl ?? 80) || 80);
  }

  /**
   * A sequential data set for a file that is coming: FB 80 when every line
   * fits in 80, as anyone would expect; otherwise variable records long enough
   * for the longest line, which is worth showing before it is allocated —
   * the record format cannot be changed afterwards.
   */
  newFile(loc: PaneLocation, _name: string, text: TextShape): NewFile | undefined {
    if (!isFilter(loc.path)) return undefined;
    if (text.longest <= 80) {
      return { dataset: { type: 'seq', recfm: 'FB', lrecl: 80, alcunit: 'TRK', ...space(text.lines * 80) } };
    }
    // Four bytes of each variable record are its length; 32756 is as long as
    // one gets, and a longer line is left to the long-lines choice.
    const lrecl = Math.min(MAX_VB_LRECL, text.longest + 4);
    return {
      dataset: { type: 'seq', recfm: 'VB', lrecl, alcunit: 'TRK', ...space(text.bytes + 4 * text.lines) },
      ask: `Its longest line is ${text.longest} characters, more than the 80 a data set usually has. `
        + (text.longest + 4 > MAX_VB_LRECL
          ? `Even VB ${MAX_VB_LRECL} cannot hold it, so the long-lines choice decides what happens to it.`
          : `VB ${lrecl} holds every line as it is.`),
    };
  }

  /**
   * A folder copied to the data set level becomes a PDS; inside one there is
   * nowhere for it to go. A PDS being copied keeps its own name and shape,
   * while a directory's name is read the way TSO reads an unquoted one — `jcl`
   * becomes `IBMUSER.JCL` — and it gets the shape F7 gives source, sized for
   * what is about to go into it.
   */
  async folder(
    loc: PaneLocation, name: string, shape: FolderShape,
  ): Promise<{ location: PaneLocation; created: boolean }> {
    if (!isFilter(loc.path)) {
      throw new UserFacingError(
        `'${name}' cannot go inside ${loc.path}: a PDS holds members, not folders.`,
        'Copy it at the data set level instead, where it becomes a PDS of its own.',
      );
    }
    const host = await this.sessions.host(this.kind, loc.profile);
    const { session, api } = host;
    const dsname = datasetName(shape.from === 'ds' ? `'${name}'` : name, userPrefix(session));
    const location = { ...loc, path: dsname };

    const existing = await this.attributes(host, dsname);
    if (existing) {
      if (!isPartitioned(existing.dsorg)) {
        throw new UserFacingError(`${dsname} exists, and it is not a PDS.`);
      }
      return { location, created: false };
    }

    const given = shape.from === 'ds' ? shape.dataset : sourceShape(shape);
    const spec = given && { ...given };
    if (!spec) {
      throw new UserFacingError(
        `The attributes of ${name} are not known, so a copy of it cannot be allocated.`,
        'The listing came back without them. Allocate the target with F7 and copy again: '
        + 'members go into a PDS that is already there.',
      );
    }
    if (spec.recfm.toUpperCase().startsWith('U')) {
      throw new UserFacingError(
        `${name} is a load library, which cannot be copied through z/OSMF.`,
        'z/OSMF moves records, and a load module is more than its records. Use IEBCOPY on the host.',
      );
    }
    if (spec.type === 'pds') {
      // A directory block holds about six entries with ISPF statistics; the
      // rest is room for the members the PDS will get after this copy.
      spec.dirblk = Math.max(spec.dirblk ?? 0, 20, Math.ceil(shape.files / 5));
    }
    try {
      await this.allocate(host, dsname, spec);
    } catch (err) {
      // The unit came from the original, not from the user: on a system that
      // only takes tracks, the same space in tracks is what they would want.
      if (!(refusedByAcs(err) && spec.alcunit === 'CYL')) throw err;
      log.warn(`${dsname}: SMS refused an allocation in cylinders; trying the same space in tracks.`);
      await this.allocate(host, dsname, inTracks(spec));
    }
    return { location, created: true };
  }

  private async allocateLike({ session, api }: ZosHost, dsname: string, model: string, spec: DatasetSpec): Promise<void> {
    await this.sessions.fileService(session, () =>
      api.Create.dataSetLike(session, dsname, model, classesOf(spec)));
  }

  /**
   * Allocates `dsname`, and turns SMS refusing it into something to act on:
   * its own message asks about storage classes, which nobody may have given.
   */
  private async allocate({ session, api }: ZosHost, dsname: string, spec: DatasetSpec | undefined): Promise<void> {
    try {
      await this.sessions.fileService(session, () =>
        api.Create.dataSet(session, typeOf(spec), dsname, attributesOf(spec)));
    } catch (err) {
      if (!refusedByAcs(err)) throw err;
      const { message } = describeError(err);
      throw Object.assign(new UserFacingError(
        `SMS refused to allocate ${dsname}.`,
        (spec?.alcunit === 'CYL'
          ? 'The space was asked for in cylinders, and some systems only allow tracks — IBM Z '
            + 'Xplore refuses even one cylinder. Choose Tracks in the dialog. '
          : 'The installation\'s ACS routines turned the allocation down. ')
        + 'Allocating with LIKE an existing data set of yours takes its storage, data and '
        + `management classes, which the routines have already accepted once.\n\n${message}`,
      ), { cause: err });
    }
  }

  sameFile(entry: Entry, target: PaneLocation, name: string): boolean {
    // At catalog level the filter is only a view. The name is already absolute.
    return qualify(entry.ref as DsRef).toUpperCase() === targetOf(target, name).trim().toUpperCase();
  }

  /** Inside a PDS, a name is the member it becomes. */
  nameKey(loc: PaneLocation, name: string): string {
    return isFilter(loc.path) ? name.toUpperCase() : memberName(name);
  }

  async exists(loc: PaneLocation, name: string): Promise<boolean> {
    const host = await this.sessions.host(this.kind, loc.profile);
    // A level can match longer names. Use the same exact lookup as prepare().
    if (isFilter(loc.path)) return !!(await this.attributes(host, name.trim().toUpperCase()));
    const { session, api } = host;
    const response = await this.sessions.fileService(session, () =>
      api.List.allMembers(session, loc.path, { pattern: memberName(name) }));
    return ((response.apiResponse?.items ?? []) as ZosmfMember[]).length > 0;
  }

  async remove(loc: PaneLocation, entries: Entry[]): Promise<void> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    for (const entry of entries) {
      await this.sessions.fileService(session, () => api.Delete.dataSet(session, qualify(entry.ref as DsRef)));
    }
  }

  /** Shift+F6. A new dataset name is read the same way as an allocated one. */
  async rename(loc: PaneLocation, entry: Entry, newName: string): Promise<void> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    const ref = entry.ref as DsRef;
    if (ref.kind === 'member') {
      await this.sessions.fileService(session, () =>
        api.Rename.dataSetMember(session, ref.dsname, ref.member, memberName(newName)));
    } else {
      await this.sessions.fileService(session, () =>
        api.Rename.dataSet(session, ref.dsname, datasetName(newName, userPrefix(session))));
    }
  }

  /**
   * F7. Inside a PDS this creates an empty member; at filter level it allocates
   * a dataset from the attributes the dialog collected — or, with no dialog (the
   * command line), a PDS/E with the shape JCL and source normally use.
   */
  async create(loc: PaneLocation, name: string, spec?: DatasetSpec): Promise<string> {
    const host = await this.sessions.host(this.kind, loc.profile);
    const { session, api } = host;
    if (!isFilter(loc.path)) {
      const member = memberName(name);
      await api.Upload.bufferToDataSet(session, Buffer.alloc(0), `${loc.path}(${member})`);
      return member;
    }

    const prefix = userPrefix(session);
    const dsname = datasetName(name, prefix);
    if (spec?.like) {
      // z/OSMF copies every attribute from the model, so sending our own on top
      // would only overwrite what the user asked to inherit.
      const model = datasetName(spec.like, prefix);
      await this.allocateLike(host, dsname, model, spec);
      return dsname;
    }
    await this.allocate(host, dsname, spec);
    return dsname;
  }

  /**
   * Asks DFSMShsm for the data set back, then checks until it is.
   *
   * The request is queued at HSM rather than waited on at z/OSMF: a recall
   * from tape can take many minutes, and a waiting request would hold the
   * user's file-service queue — every listing behind it — for all of that.
   * The checks are single-name listings, short enough to slip in between.
   */
  async recall(loc: PaneLocation, entry: Entry, signal: AbortSignal): Promise<void> {
    const ref = entry.ref as DsRef;
    if (ref.kind !== 'dataset') return;
    const { pollMs, patienceMs } = this.settings.recall ?? RECALL_DEFAULTS;
    const host = await this.sessions.host(this.kind, loc.profile);
    const { session, api } = host;
    await this.sessions.fileService(session, () => api.HRecall.dataSet(session, ref.dsname, { wait: false }), signal);

    const deadline = Date.now() + patienceMs;
    for (;;) {
      await sleep(pollMs, undefined, { signal });
      const now = await this.attributes(host, ref.dsname).catch((err: unknown) => {
        // A check that failed is asked again; a password that was refused is not.
        if (err instanceof CredentialsRefused) throw err;
        return undefined;
      });
      // Gone altogether is not "back", but it is not worth waiting on either.
      if (now && !isMigrated(now)) return;
      if (Date.now() >= deadline) {
        throw new UserFacingError(
          `${ref.dsname} is still migrated after ${Math.round(patienceMs / 60_000)} minutes.`,
          'DFSMShsm has the request, and may yet carry it out — a recall from tape waits for '
          + `a drive. HQUERY in TSO shows where it stands; F2 shows the data set once it is back.`,
        );
      }
    }
  }

  async submit(loc: PaneLocation, entries: Entry[]): Promise<string[]> {
    const { session, api } = await this.sessions.host(this.kind, loc.profile);
    const ids: string[] = [];
    for (const entry of entries) {
      const job = await api.SubmitJobs.submitJob(session, qualify(entry.ref as DsRef));
      ids.push(job.jobid);
    }
    return ids;
  }

  /**
   * The one data set called `dsname`, or undefined when there is none.
   *
   * A name asked for is a level: `IBMUSER.TEST` lists `IBMUSER.TEST.JCL` too,
   * whether or not `IBMUSER.TEST` itself is there. The catalog is in name
   * order, so if it is there it comes first, and one entry is all it takes to
   * tell — which also keeps a high-level qualifier from listing everything.
   */
  private async attributes(host: ZosHost, dsname: string): Promise<ZosmfDataSet | undefined> {
    const first = await this.firstAt(host, dsname);
    return first?.dsname?.toUpperCase() === dsname.toUpperCase() ? first : undefined;
  }

  /** The first data set at the level `dsname` — itself, or the first under it — or none. */
  private async firstAt({ session, api }: ZosHost, dsname: string): Promise<ZosmfDataSet | undefined> {
    const response = await this.sessions.fileService(session, () =>
      api.List.dataSet(session, dsname, { attributes: true, maxLength: 1 }));
    return ((response.apiResponse?.items ?? []) as ZosmfDataSet[])[0];
  }
}

/**
 * z/OSMF reports these failures in terms of the TSO services it happens to use
 * internally, which tells the user nothing. Name the two things that actually
 * fix it.
 */
function explainListFailure(err: unknown, filter: string): UserFacingError {
  const { message, detail } = describeError(err);
  const haystack = `${message}\n${detail ?? ''}`;

  if (/Invalid DSname level/i.test(haystack)) {
    return new UserFacingError(
      `'${filter}' is not a filter z/OSMF accepts.`,
      'A filter has to start with at least part of a qualifier, as in IBMUSER.* or SYS1.PROC* '
      + '— one of wildcards only would list the whole catalog.\n\n'
      + `${message}\n${detail ?? ''}`.trim(),
    );
  }
  if (!/LMDINIT|LMDLIST|ISPF|TSO Prompt|IKJ566/i.test(haystack)) {
    return new UserFacingError(`Could not list '${filter}'.`, `${message}\n${detail ?? ''}`.trim());
  }
  return new UserFacingError(
    `z/OSMF could not list '${filter}'.`,
    'The filter probably matches too much, or the result contains migrated '
    + 'data sets that DFSMShsm wants to prompt about. Try a narrower filter, '
    + "or set a fixed starting point in the 'mc.ds.defaultFilter' setting.\n\n"
    + `${message}\n${detail ?? ''}`.trim(),
  );
}

/* ------------------------------------------------------------------ */
/* F7 allocation                                                       */
/* ------------------------------------------------------------------ */

/** Half a 3390 track: the block size everyone has used since the 1990s. */
const HALF_TRACK = 27998;

/** The longest variable record there is, its four-byte length included. */
const MAX_VB_LRECL = 32756;

/** How much of a line one record holds: a variable one spends four bytes on its length. */
function recordRoom(recfm: string | undefined, lrecl: number): number {
  return /^V/i.test(recfm ?? '') ? Math.max(1, lrecl - 4) : lrecl;
}

/**
 * Tracks for `bytes` of records, two half-track blocks to a track, with a
 * quarter more for what blocking leaves over, and half again as secondary.
 */
function space(bytes: number): { primary: number; secondary: number } {
  const primary = Math.max(1, Math.ceil((bytes * 1.25) / (2 * HALF_TRACK)));
  return { primary, secondary: Math.max(1, Math.ceil(primary / 2)) };
}

/**
 * A copy of a PDS, allocated the way the original is: same organisation,
 * record format, record length and block size, and as much space as it has
 * now — a copy that runs out halfway through is the failure worth avoiding.
 * Undefined when the listing had no attributes to go on.
 */
function shapeOf(ref: Extract<DsRef, { kind: 'dataset' }>): DatasetSpec | undefined {
  const lrecl = Number(ref.lrecl);
  if (!ref.recfm || !(lrecl > 0)) return undefined;
  // z/OSMF spells the unit out: TRACKS, CYLINDERS or BLOCKS. Only the first
  // two say how big it is; a size in blocks is left to the default rather than
  // guessed at.
  const unit = /^CYL/i.test(ref.spacu ?? '') ? 'CYL' : 'TRK';
  const size = /^(CYL|TRACK)/i.test(ref.spacu ?? '') ? Number(ref.sizex) : NaN;
  const primary = size > 0 ? size : 10;
  return {
    type: ref.dsorg === 'PO-E' ? 'pdse' : 'pds',
    recfm: ref.recfm,
    lrecl,
    blksize: Number(ref.blksz) || undefined,
    alcunit: unit,
    primary,
    secondary: Math.max(1, Math.ceil(primary / 4)),
  };
}

/**
 * A PDS for a directory's files: FB 80 PDS/E, as F7 gives source, and room
 * for them. A line of text becomes a record of 80 however short it was, so
 * half a track's worth of bytes to a track is the estimate that does not run
 * out — and a PDS/E gives back what it does not use.
 */
function sourceShape(shape: FolderShape): DatasetSpec {
  const primary = Math.max(10, Math.ceil(shape.bytes / HALF_TRACK));
  return {
    type: 'pdse', recfm: 'FB', lrecl: 80, alcunit: 'TRK',
    primary, secondary: Math.max(5, Math.ceil(primary / 2)),
  };
}

function typeOf(spec: DatasetSpec | undefined): CreateDataSetTypeEnum {
  return spec?.type === 'seq'
    ? CreateDataSetTypeEnum.DATA_SET_SEQUENTIAL
    : CreateDataSetTypeEnum.DATA_SET_PARTITIONED;
}

/**
 * The dialog's fields as z/OSMF allocation attributes.
 *
 * Only what the user actually decided is sent; Zowe fills the rest in from its
 * defaults for the chosen type. The two things worth knowing: a sequential
 * dataset must not carry `dirblk` at all (z/OSMF rejects the combination), and
 * an empty block size is computed rather than left to a default that may not be
 * a multiple of the record length.
 */
function attributesOf(spec: DatasetSpec | undefined): Partial<ICreateDataSetOptions> {
  if (!spec) {
    // The dialog's defaults, unit and all. Left without one, the SDK allocates
    // in cylinders — which some systems' ACS routines refuse outright (Z Xplore
    // does, even one cylinder), while the dialog's tracks go through.
    return {
      alcunit: 'TRK', primary: 10, secondary: 5, recfm: 'FB', lrecl: 80, blksize: 27920, dsntype: 'LIBRARY',
    };
  }
  const recfm = spec.recfm.trim().toUpperCase() || 'FB';
  return {
    ...classesOf(spec),
    alcunit: spec.alcunit,
    primary: spec.primary,
    secondary: spec.secondary,
    recfm,
    lrecl: spec.lrecl,
    blksize: spec.blksize && spec.blksize > 0 ? spec.blksize : blockSize(recfm, spec.lrecl),
    ...(spec.type === 'seq' ? {} : { dirblk: spec.type === 'pdse' ? 1 : (spec.dirblk || 20) }),
    ...(spec.type === 'pdse' ? { dsntype: 'LIBRARY' } : {}),
  };
}

/** The SMS classes and the volume — the fields that also make sense with LIKE. */
function classesOf(spec: DatasetSpec): Partial<ICreateDataSetOptions> {
  const set = (value: string | undefined) => (value?.trim() ? value.trim().toUpperCase() : undefined);
  return {
    ...(set(spec.volser) ? { volser: set(spec.volser) } : {}),
    ...(set(spec.dataclass) ? { dataclass: set(spec.dataclass) } : {}),
    ...(set(spec.storclass) ? { storclass: set(spec.storclass) } : {}),
    ...(set(spec.mgntclass) ? { mgntclass: set(spec.mgntclass) } : {}),
  };
}

/** The largest sensible block for this record format, the way ISPF picks one. */
function blockSize(recfm: string, lrecl: number): number {
  if (recfm.startsWith('U')) return 32760;
  if (recfm.startsWith('V')) return Math.min(32760, Math.max(HALF_TRACK, lrecl + 4));
  if (lrecl <= 0 || lrecl > HALF_TRACK) return Math.max(lrecl, 1);
  return Math.floor(HALF_TRACK / lrecl) * lrecl;
}

/** The user's own high-level qualifier — TSO's prefix for unquoted names. */
function userPrefix(session: AbstractSession): string {
  return (session.ISession?.user ?? '').trim().toUpperCase();
}

/**
 * TSO's naming rule, and then the syntax check z/OSMF only answers with a rule
 * number for.
 *
 * A name in apostrophes is the whole name; anything else is relative to the
 * user's own high-level qualifier, so `TEST.JCL` allocates `IBMUSER.TEST.JCL`
 * exactly as it would under ISPF. The closing apostrophe is optional — the
 * dialog prefills an opening one and the user types onto the end of it.
 *
 * The rest is the format: up to 22 qualifiers of 1-8 characters, 44 in total,
 * no leading digit. The mistakes are always a too-long qualifier or a stray
 * wildcard left over from the pane filter.
 */
function datasetName(raw: string, prefix: string): string {
  const typed = raw.trim();
  const bare = typed.replace(/^'/, '').replace(/'$/, '').trim();
  const fullyQualified = typed.startsWith("'") || !prefix;
  const name = (fullyQualified ? bare : `${prefix}.${bare}`).toUpperCase();
  const qualifiers = name.split('.');
  const valid = name.length > 0 && name.length <= 44
    && qualifiers.length <= 22
    && qualifiers.every((q) => /^[A-Z$#@][A-Z0-9$#@-]{0,7}$/.test(q));
  if (!valid) {
    throw new UserFacingError(
      `'${name}' is not a valid dataset name.`,
      'A name is up to 22 qualifiers separated by dots, each 1-8 characters '
      + '(A-Z, 0-9, @ # $ -, not starting with a digit), and at most 44 characters in all.'
      + (fullyQualified ? '' : `\n\n'${raw}' was read as ${name} because it is not `
        + 'in apostrophes. Put an apostrophe in front to use it exactly as typed.'),
    );
  }
  return name;
}

/** SMS turning an allocation down in its ACS routines — or anything wrapping that. */
function refusedByAcs(err: unknown): boolean {
  const { message, detail } = describeError((err as { cause?: unknown })?.cause ?? err);
  return /SMS or ACS services returned an error/i.test(`${message}\n${detail ?? ''}`);
}

/** The same space in tracks: a 3390 cylinder is 15 of them. */
function inTracks(spec: DatasetSpec): DatasetSpec {
  return { ...spec, alcunit: 'TRK', primary: spec.primary * 15, secondary: spec.secondary * 15 };
}

/** What z/OSMF says about a data set DFSMShsm has moved off. */
function isMigrated(item: ZosmfDataSet): boolean {
  return item.migr === 'YES' || item.vol === 'MIGRAT';
}

function isPartitioned(dsorg: string | undefined): boolean {
  return dsorg?.startsWith('PO') ?? false;
}

/**
 * `12 data sets`, or `1000+ data sets` for a listing cut off at the limit —
 * the one extra entry asked for only says that there were more, not how many.
 */
function counted(found: number, limit: number, noun: string): string {
  const shown = found > limit ? `${limit}+` : String(found);
  return `${shown} ${noun}${found === 1 ? '' : 's'}`;
}

/**
 * The names from `locate.from` onwards. z/OSMF starts there itself; RSE API
 * sends the whole list, which is then cut here, so the two hosts list alike.
 */
function fromOnwards<T>(items: T[], locate: Locate | undefined, name: (item: T) => string): T[] {
  const from = locate?.from;
  return from ? items.filter((item) => collate(name(item), from) >= 0) : items;
}

/**
 * The order z/OS keeps names in, which is EBCDIC's: `.` `$` `-` `#` `@`, then
 * the letters, then the digits. A plain string compare puts the digits first.
 */
const COLLATING = '.$-#@ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export function collate(a: string, b: string): number {
  const rank = (c: string) => {
    const at = COLLATING.indexOf(c);
    return at < 0 ? COLLATING.length + c.charCodeAt(0) : at;
  };
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = rank(a[i]!) - rank(b[i]!);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** `limit` entries and one more to tell whether there were more; all of them for no limit. */
function capped(limit: number): { maxLength?: number } {
  return Number.isFinite(limit) ? { maxLength: limit + 1 } : {};
}

/** A new dataset at filter level, a member inside a PDS. */
function targetOf(loc: PaneLocation, name: string): string {
  return isFilter(loc.path) ? name : `${loc.path}(${memberName(name)})`;
}

function qualify(ref: DsRef): string {
  return ref.kind === 'member' ? `${ref.dsname}(${ref.member})` : ref.dsname;
}

/** Member names are 1-8 uppercase characters; local file names rarely are. */
function memberName(name: string): string {
  const stem = name.replace(/\.[^.]*$/, '').toUpperCase().replace(/[^A-Z0-9$#@]/g, '');
  if (!stem) throw new UserFacingError(`'${name}' cannot be turned into a member name.`);
  return stem.slice(0, 8);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * RECFM=U is the giveaway, but the dataset attributes are a best-effort second
 * listing that may not have come back — so the members themselves get a vote.
 */
function isLoadLibrary(recfm: string | undefined, items: ZosmfMember[]): boolean {
  if (recfm) return recfm.startsWith('U');
  return items.some((item) => item.amode !== undefined || item.attr !== undefined);
}

/**
 * ISPF statistics. Members written by anything but ISPF carry none at all, so
 * every cell is optional and an empty column is the honest answer, not a bug.
 */
function statisticsCells(item: ZosmfMember): Record<string, string> {
  return {
    name: item.member,
    vers: item.vers !== undefined ? `${pad2(item.vers)}.${pad2(item.mod ?? 0)}` : '',
    created: item.c4date ?? '',
    changed: [item.m4date, item.mtime].filter(Boolean).join(' '),
    // Size is the current record count. mnorc, which this used to show, counts
    // only the lines changed since the last save — 0 for almost every member.
    size: count(item.cnorc),
    init: count(item.inorc),
    mod: count(item.mnorc),
    user: item.user ?? '',
  };
}

function loadCells(item: ZosmfMember): Record<string, string> {
  const size = hex(item.size);
  return {
    name: item.member,
    alias: item['alias-of'] ?? '',
    size: size !== undefined ? String(size) : '',
    amode: item.amode ?? '',
    rmode: item.rmode ?? '',
    ac: item.ac ?? '',
    attr: item.attr ?? '',
  };
}

function count(value: number | undefined): string {
  return value !== undefined ? String(value) : '';
}

/** Load module sizes come back as hex, the way the binder reports them. */
function hex(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 16);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** Shapes of the z/OSMF list responses we actually read. */
interface ZosmfDataSet {
  dsname: string; dsorg?: string; recfm?: string; lrecl?: string;
  used?: string; vol?: string; migr?: string;
  blksz?: string; spacu?: string; sizex?: string;
}
interface ZosmfMember {
  member: string;
  // ISPF statistics, present only on members an editor kept them for.
  vers?: number; mod?: number; c4date?: string; m4date?: string;
  mtime?: string; cnorc?: number; inorc?: number; mnorc?: number;
  user?: string; sclm?: string;
  // Binder attributes, returned instead for load libraries.
  ac?: string; amode?: string; rmode?: string; attr?: string;
  size?: string; ssi?: string; ttr?: string; 'alias-of'?: string;
}
