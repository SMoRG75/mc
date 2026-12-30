import type { Readable, Writable } from 'node:stream';
import type { Capabilities, ColumnDef, FilterDto, PaneLocation, TransferOptions } from '../shared/protocol';
import type { EditForm, Entry, Listing, ListOptions, PaneProvider, SourceItem } from '../core/provider';
import { UserFacingError } from '../core/errors';
import { textOf } from '../core/charset';
import { resolveMode } from '../core/text';
import { constantName, reasonName, type MqConnections, type PutDescriptor } from '../mq/client';
import { attachDescriptor, descriptorOf, envelopesOf, formatOfBytes, unwrap } from '../mq/envelope';
import { NATIVE_ENCODING, PCF } from '../mq/pcf';
import { parseProperties, renderProperties, rewriteProperties } from '../mq/properties';
import {
  formatOf, hex, parse, preview, putTime, renderMessage, SEGMENT_FLAGS, zoneNow, type BrowsedMessage,
} from '../mq/message';
import {
  browsable, inquiryName, isHidden, matches, queueTypeName, renderQueue, type QueueInfo,
} from '../mq/queues';

type MqRef =
  | { kind: 'queue'; queue: QueueInfo }
  | {
    kind: 'message';
    queue: string;
    message: BrowsedMessage;
    /** Another message on the queue has the same MsgId and CorrelId: MQ cannot be told which is meant. */
    twin?: boolean;
  };

const QUEUE_COLUMNS: ColumnDef[] = [
  { id: 'name', title: 'Queue', width: 40 },
  { id: 'type', title: 'Type', width: 12 },
  { id: 'depth', title: 'Depth', width: 10, align: 'right' },
  { id: 'max', title: 'Max', width: 10, align: 'right' },
  { id: 'open', title: 'In/Out', width: 8, align: 'right' },
  { id: 'description', title: 'Description', width: 30 },
];

const MESSAGE_COLUMNS: ColumnDef[] = [
  { id: 'name', title: '#', width: 7, align: 'right' },
  { id: 'put', title: 'Put', width: 20 },
  { id: 'format', title: 'Format', width: 14 },
  { id: 'length', title: 'Length', width: 9, align: 'right' },
  { id: 'user', title: 'User', width: 9 },
  { id: 'appl', title: 'Application', width: 16 },
  { id: 'data', title: 'Data', width: 40 },
];

/** The message columns, the Put column's title naming the zone its times are in. */
function messageColumns(zone: string): ColumnDef[] {
  return MESSAGE_COLUMNS.map((c) => (c.id === 'put' ? { ...c, title: `Put (${zone})` } : c));
}

/** A message's put time in the listing's zone; its own zone's name beside it where that is not the column's. */
function shownPut(message: BrowsedMessage, timeZone: string, zone: string): string {
  const shown = putTime(message.md.putDate, message.md.putTime, timeZone);
  if (!shown) return '';
  return shown.zone === zone ? shown.text : `${shown.text} ${shown.zone}`;
}

/**
 * Bytes read of each message for the listing: enough for the Data column to
 * tell text from binary after a dead-letter header and an RFH2 of the usual
 * size, which come first.
 */
const HEAD_BYTES = 2048;

const PLATFORMS: Record<number, string> = {
  1: 'z/OS', 3: 'UNIX', 4: 'IBM i', 11: 'Windows', 13: 'NonStop', 28: 'Appliance',
};

/**
 * The MQ world: a profile is one queue manager, its queues are folders, and
 * the messages on a queue are the files in it — browsed, never got, so
 * looking changes nothing on the queue.
 *
 * F3 shows a message's descriptor and body, Shift+F3 its body as EBCDIC. F5
 * copies bodies out as files, and files onto a queue as messages; F8 gets
 * messages off. F4 edits a message's properties — by replacing the message,
 * as MQ cannot change one where it is.
 */
export class MqProvider implements PaneProvider {
  readonly kind = 'mq' as const;
  /** A queue is in the order things were put on it, so puts go one at a time. */
  readonly ordered = true;

  constructor(
    private readonly connections: MqConnections,
    private readonly settings: {
      pageSize: () => number;
      binaryExtensions: () => readonly string[];
      /** `mc.mq.formatBodies`: whether F3 lays out JSON and XML bodies. */
      formatBodies?: () => boolean;
      /** `mc.mq.timeZone`: where put times are shown — `local`, `UTC`, or an IANA name. UTC when not given. */
      timeZone?: () => string;
    },
  ) {}

  label(loc: PaneLocation): string {
    return loc.profile || '(default)';
  }

  /**
   * F4 on a message: its properties as text, one to a line. Ctrl+S gets the
   * message off the queue and puts it back with the properties saved, its
   * body and MsgId as they were, in one unit of work. The body is read again
   * at that moment, not taken from when the editor opened.
   */
  readonly editForm: EditForm = {
    name: (_loc, entry) => {
      const ref = editable(entry);
      return `${ref.queue}.${String(ref.message.position).padStart(6, '0')}.properties`;
    },
    read: async (loc, entry, signal) => {
      const ref = editable(entry);
      const { body, qmgr } = await this.body(loc, ref, signal);
      const { md } = ref.message;
      return renderProperties(
        { qmgr, queue: ref.queue, position: ref.message.position, msgId: hex(md.msgId) }, body, md,
      );
    },
    write: async (loc, entry, text, signal) => {
      const ref = editable(entry);
      // Read before anything is fetched: a typing mistake costs no round trip.
      const properties = parseProperties(text);
      const { body } = await this.body(loc, ref, signal, true);
      const { md } = ref.message;
      const rewritten = rewriteProperties(body, md, properties);
      if (!rewritten.changed) return;
      const descriptor: PutDescriptor = {
        ...rewritten.shape,
        persistence: md.persistence, priority: md.priority, expiry: md.expiry,
        msgId: md.msgId, correlId: md.correlId, replyToQ: md.replyToQ, replyToQMgr: md.replyToQMgr,
        msgType: md.msgType, feedback: md.feedback, report: md.report, group: md.group,
      };
      await this.connections.run(
        loc.profile, (c) => c.replace(ref.queue, md, rewritten.body, descriptor), signal, { retry: false },
      );
    },
  };

  /**
   * Inside a queue, messages can be put and deleted. On the list of queues,
   * a whole queue can be copied into the queue of the same name, but nothing
   * is deleted: mc does not delete queues.
   */
  capabilities(loc: PaneLocation): Capabilities {
    const inQueue = Boolean(parseLocation(loc).queue);
    return { write: true, delete: inQueue, rename: false, create: false, submit: false };
  }

  async list(loc: PaneLocation, signal: AbortSignal, options?: ListOptions): Promise<Listing> {
    const where = parseLocation(loc);
    return where.queue
      ? this.listMessages(loc, where, where.queue, signal, options)
      : this.listQueues(loc, where, signal);
  }

  private async listQueues(loc: PaneLocation, where: MqPath, signal: AbortSignal): Promise<Listing> {
    const pattern = where.queues || '*';
    const { queues, qmgr, platform, commandLevel, own } = await this.connections.run(loc.profile, async (c) => ({
      queues: await c.inquireQueues(inquiryName(pattern), signal),
      qmgr: c.info.name,
      platform: c.info.platform,
      commandLevel: c.info.commandLevel,
      own: c.ownReplyQueue,
    }), signal);
    // Asking for SYSTEM.* by name is asking to see them.
    const showSystem = where.system || pattern.toUpperCase().startsWith('SYSTEM');
    const shown = queues
      .filter((q) => matches(q.name, pattern))
      .filter((q) => showSystem || !isHidden(q))
      .filter((q) => q.name !== own)
      .sort((a, b) => a.name.localeCompare(b.name));
    const hidden = queues.filter((q) => !showSystem && isHidden(q) && q.name !== own && matches(q.name, pattern)).length;

    const entries: Entry<MqRef>[] = shown.map((queue) => ({
      ref: { kind: 'queue', queue },
      dto: {
        id: queue.name,
        name: queue.name,
        kind: browsable(queue) ? 'dir' : 'file',
        // A full queue, or one nothing can be got from, is what someone looking
        // at a list of queues is looking for.
        attention: queue.getInhibited
          || (queue.depth !== undefined && queue.maxDepth !== undefined && queue.maxDepth > 0 && queue.depth >= queue.maxDepth),
        cells: {
          name: queue.name,
          type: queueTypeName(queue),
          depth: queue.depth?.toLocaleString('en-US') ?? '',
          max: queue.maxDepth?.toLocaleString('en-US') ?? '',
          open: queue.openInput === undefined ? '' : `${queue.openInput}/${queue.openOutput ?? 0}`,
          description: queue.description,
        },
      },
    }));

    return {
      title: `${qmgr} · queues=${pattern}${showSystem ? ' · with SYSTEM.* and temporary' : ''}`,
      columns: QUEUE_COLUMNS,
      entries,
      status: `${shown.length} queue${shown.length === 1 ? '' : 's'}`
        + `${hidden ? ` · ${hidden} SYSTEM.* and temporary hidden` : ''}`
        + ` · ${PLATFORMS[platform] ?? `platform ${platform}`} · CMDLEVEL ${commandLevel}`,
      truncated: false,
      filter: filterDto({ ...where, queues: pattern }),
    };
  }

  private async listMessages(
    loc: PaneLocation, where: MqPath, queue: string, signal: AbortSignal, options?: ListOptions,
  ): Promise<Listing> {
    const limit = options?.all ? Infinity : this.settings.pageSize();
    const { messages, more, qmgr } = await this.connections.run(loc.profile, async (c) => ({
      ...await c.browse(queue, limit, HEAD_BYTES, signal),
      qmgr: c.info.name,
    }), signal);

    // The column says the zone's name now; a message put in the other half of
    // the year says its own — CEST in a CET listing — beside its time.
    const timeZone = this.settings.timeZone?.() ?? 'UTC';
    const zone = zoneNow(timeZone);
    const seen = new Map<string, number>();
    const counts = new Map<string, number>();
    for (const message of messages) {
      const key = messageKey(message);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let bytes = 0;
    const entries: Entry<MqRef>[] = messages.map((message) => {
      bytes += message.length;
      return {
        ref: {
          kind: 'message', queue, message,
          twin: (counts.get(messageKey(message)) ?? 0) > 1,
        },
        dto: {
          id: messageId(message, seen),
          name: String(message.position),
          kind: 'file',
          size: message.length,
          sortKey: String(message.position).padStart(10, '0'),
          attention: message.md.backoutCount > 0,
          cells: {
            name: String(message.position),
            put: shownPut(message, timeZone, zone),
            format: formatOf(message),
            length: message.length.toLocaleString('en-US'),
            user: message.md.userId.trim(),
            appl: message.md.putApplName.trim(),
            data: preview(message, 80, reasonName, constantName),
          },
        },
      };
    });

    return {
      title: `${qmgr} · ${queue}`,
      columns: messageColumns(zone),
      entries,
      status: `${messages.length.toLocaleString('en-US')}${more ? '+' : ''} message${messages.length === 1 ? '' : 's'}`
        + ` · ${bytes.toLocaleString('en-US')} bytes`,
      truncated: more,
      filter: filterDto(where),
    };
  }

  applyFilter(loc: PaneLocation, values: Record<string, string>): PaneLocation {
    const current = parseLocation(loc);
    return {
      ...loc,
      // The filter is about which queues to list, so it steps out of the queue.
      path: toPath({
        queues: (values.queues ?? current.queues).trim(),
        system: (values.system ?? (current.system ? 'show' : 'hide')) === 'show',
      }),
    };
  }

  parent(loc: PaneLocation): PaneLocation | undefined {
    const where = parseLocation(loc);
    return where.queue ? { ...loc, path: toPath({ ...where, queue: undefined }) } : undefined;
  }

  /** `cd APP.REQUEST` opens that queue; `cd ..` and `cd /` go back to the list. */
  resolve(loc: PaneLocation, argument: string): { location: PaneLocation; cursor?: string } {
    const where = parseLocation(loc);
    const target = argument.trim();
    if (target === '..' || target === '/' || target === '') {
      return { location: { ...loc, path: toPath({ ...where, queue: undefined }) }, cursor: where.queue };
    }
    if (target.includes('=')) return { location: { ...loc, path: target } };
    return { location: { ...loc, path: toPath({ ...where, queue: target }) } };
  }

  enter(loc: PaneLocation, entry: Entry): PaneLocation | undefined {
    const ref = entry.ref as MqRef;
    if (ref.kind !== 'queue' || !browsable(ref.queue)) return undefined;
    return { ...loc, path: toPath({ ...parseLocation(loc), queue: ref.queue.name }) };
  }

  describe(_loc: PaneLocation, entry: Entry): SourceItem {
    const ref = entry.ref as MqRef;
    if (ref.kind === 'queue') return { name: ref.queue.name, text: true };
    const { message } = ref;
    // Named so a copy of a queue's messages sorts in queue order and says what
    // each one is: text for MQSTR, bytes for anything else.
    const extension = message.md.format.trim() === 'MQSTR' ? 'txt' : 'bin';
    return {
      name: `${ref.queue}.${String(message.position).padStart(6, '0')}.${extension}`,
      size: message.length,
      text: false,
    };
  }

  /**
   * For the editor: a message's descriptor and its body, as text or in hex —
   * unless the bytes themselves are asked for (`binary`, which is what
   * Shift+F3 and Alt+F3 ask), and then the body as it is on the queue.
   */
  async read(loc: PaneLocation, entry: Entry, options: TransferOptions, signal: AbortSignal): Promise<Buffer> {
    const ref = entry.ref as MqRef;
    if (ref.kind === 'queue') {
      const qmgr = (await this.connections.info(loc.profile)).name;
      return Buffer.from(renderQueue(qmgr, ref.queue), 'utf8');
    }
    const { body, qmgr } = await this.body(loc, ref, signal);
    if (options.mode === 'binary') return body;
    return Buffer.from(renderMessage(
      { qmgr, queue: ref.queue }, ref.message, body, reasonName,
      { layout: this.settings.formatBodies?.() ?? true, constants: constantName, timeZone: this.settings.timeZone?.() ?? 'UTC' },
    ), 'utf8');
  }

  /**
   * F5: a message's body, byte for byte — what an application got would get.
   * Its descriptor goes along with it, for an MQ pane at the other end.
   */
  async readTo(
    loc: PaneLocation, entry: Entry, options: TransferOptions, sink: Writable, signal: AbortSignal,
  ): Promise<void> {
    const ref = entry.ref as MqRef;
    let data: Buffer;
    if (ref.kind === 'message') {
      const { md } = ref.message;
      data = (await this.body(loc, ref, signal)).body;
      const envelopes = envelopesOf(parse(ref.message, data).headers);
      attachDescriptor(sink, {
        format: md.format, ccsid: md.ccsid, encoding: md.encoding,
        persistence: md.persistence, priority: md.priority, expiry: md.expiry,
        correlId: md.correlId, replyToQ: md.replyToQ, replyToQMgr: md.replyToQMgr,
        msgType: md.msgType, feedback: md.feedback, group: md.group,
        ...(envelopes.length > 0 ? { envelopes } : {}),
      });
    } else {
      data = await this.read(loc, entry, options, signal);
    }
    await new Promise<void>((resolve, reject) => {
      sink.once('error', reject);
      sink.end(data, resolve);
    });
  }

  private async body(
    loc: PaneLocation, ref: Extract<MqRef, { kind: 'message' }>, signal: AbortSignal, requireUnique = false,
  ): Promise<{ body: Buffer; qmgr: string }> {
    const { message } = ref;
    return this.connections.run(loc.profile, async (c) => ({
      body: (await c.read(ref.queue, message.md.msgId, message.md.correlId, message.length, signal, requireUnique)).body,
      qmgr: c.info.name,
    }), signal);
  }

  /**
   * Content written by name, as an editor saves it elsewhere. Nothing here
   * comes to it — F4 on a message goes through `editForm` — and a message's
   * body is not edited: MQ has no way to change a message in place.
   */
  async write(): Promise<void> {
    throw new UserFacingError(
      "A message's body cannot be changed here.",
      'F4 edits its properties. To put a changed body, save the message as a file, edit that, and copy it onto the queue with F5.',
    );
  }

  /**
   * F5 onto a queue: the file, or the message, put as one message. A message
   * from another MQ pane keeps its descriptor, and its dead-letter and
   * transmission headers come off or stay as `unwrap` says for the queue it
   * goes onto. A file is put as text (MQSTR, UTF-8) or as bytes by the same
   * rule F5 uses everywhere — the transfer dialog's mode, and the binary
   * extensions for `auto` — and bytes that start with an MQ header, as a
   * message saved with F5 does, are put with that header's format.
   */
  async writeFrom(
    loc: PaneLocation, name: string, source: Readable, options: TransferOptions, signal: AbortSignal,
  ): Promise<void> {
    const queue = parseLocation(loc).queue;
    if (!queue) {
      source.destroy();
      throw new UserFacingError(
        'Messages go onto a queue, not onto the list of queues.',
        'Open the queue with Enter first. A whole queue copied here goes into the queue of the same name.',
      );
    }
    const received = await collect(source, signal);
    const binary = resolveMode(options, name, this.settings.binaryExtensions()) === 'binary';
    const described = descriptorOf(source);
    // A file put as text is said to be UTF-8, so that is what it has to be.
    const data = binary || described ? received : Buffer.from(textOf(received), 'utf8');
    const from = described ?? (binary
      ? formatOfBytes(data) ?? { format: '', ccsid: UTF8, encoding: NATIVE_ENCODING }
      : { format: 'MQSTR', ccsid: UTF8, encoding: NATIVE_ENCODING });
    const target = await this.queueInfo(loc.profile, queue, signal);
    const { body, descriptor } = unwrap(data, from, { name: queue, transmission: target?.transmission ?? false });
    await this.connections.run(loc.profile, (c) => c.put(queue, body, descriptor), signal, { retry: false });
  }

  /**
   * What a queue is, for `writeFrom` to know a transmission queue when it
   * sees one: asked once a minute at most, as a copy of a thousand messages
   * would otherwise ask a thousand times. Undefined for a queue PCF cannot
   * find, which the put itself will then say more about.
   */
  private async queueInfo(profile: string, queue: string, signal: AbortSignal): Promise<QueueInfo | undefined> {
    const key = `${profile}\u0000${queue}`;
    const cached = this.queues.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.info;
    const found = await this.connections.run(profile, (c) => c.inquireQueues(queue, signal), signal);
    const info = found.find((q) => q.name === queue);
    this.queues.set(key, { info, at: Date.now() });
    return info;
  }

  private readonly queues = new Map<string, { info: QueueInfo | undefined; at: number }>();

  /**
   * Where a whole queue copied onto the queue list goes: the queue of the same
   * name, which has to be there already — mc defines no queues. Any queue that
   * takes puts will do, a remote one included.
   */
  async folder(loc: PaneLocation, name: string): Promise<{ location: PaneLocation; created: boolean }> {
    const where = parseLocation(loc);
    const target = where.queue ? undefined : name;
    const found = target === undefined ? [] : await this.connections.run(
      loc.profile, (c) => c.inquireQueues(target, new AbortController().signal),
    );
    const queue = found.find((q) => q.name === target);
    if (!queue || queue.type === PCF.MQQT_MODEL) {
      const qmgr = (await this.connections.info(loc.profile)).name;
      throw new UserFacingError(where.queue
        ? 'A queue cannot go inside another queue.'
        : `${qmgr} has no queue called ${name}; mc does not define queues.`);
    }
    return { location: { ...loc, path: toPath({ ...where, queue: queue.name }) }, created: false };
  }

  /** Nothing on a queue has a name to clash with: every put is a new message. */
  async exists(): Promise<boolean> {
    return false;
  }

  /**
   * F8: the messages, got off the queue. One already gone — got by an
   * application since the list was made — is not a failure: that is where it
   * was going anyway. Queues themselves are not deleted here.
   */
  async remove(loc: PaneLocation, entries: Entry[]): Promise<void> {
    const refs = entries.map((entry) => entry.ref as MqRef);
    const queue = parseLocation(loc).queue;
    if (!queue || refs.some((ref) => ref.kind !== 'message')) {
      throw new UserFacingError(
        'mc does not delete queues.',
        'To empty one, open it, mark its messages with * and press F8.',
      );
    }
    const messages = refs.map((ref) => (ref as Extract<MqRef, { kind: 'message' }>).message.md);
    await this.connections.run(
      loc.profile, (c) => c.take(queue, messages, new AbortController().signal), undefined, { retry: false },
    );
  }

  async rename(): Promise<void> {
    throw new UserFacingError('Messages and queues have no names to change.');
  }

  async create(): Promise<string> {
    throw new UserFacingError(
      'mc does not define queues, nor make messages from nothing.',
      'To put a message, copy a file onto the queue with F5.',
    );
  }
}

const UTF8 = 1208;

/** The message F4 is on, if its properties can be edited; why not, otherwise. */
function editable(entry: Entry): Extract<MqRef, { kind: 'message' }> {
  const ref = entry.ref as MqRef;
  if (ref.kind !== 'message') {
    throw new UserFacingError(
      'A queue has no properties to edit here.',
      "F4 on a message edits its properties; F3 on a queue shows its attributes, and mc changes no queue's definition.",
    );
  }
  if (ref.twin) {
    throw new UserFacingError(
      'Another message on this queue has the same MsgId and CorrelId, so MQ cannot be told which of the two to replace.',
      'Applications that set their own MsgId can do that. Copy the message out with F5 instead.',
    );
  }
  if ((ref.message.md.group?.msgFlags ?? 0) & SEGMENT_FLAGS) {
    throw new UserFacingError(
      'This is one segment of a larger message, so its properties cannot be edited here.',
      'Another length would leave the segments after it at the wrong offset, and the message could not be put together again.',
    );
  }
  return ref;
}

/** The largest message MQ takes at all; a longer file is refused before it is read whole. */
const MAX_MESSAGE = 100 * 1024 * 1024;

/** All of a stream, as one buffer: a message is put in one go. */
async function collect(source: Readable, signal: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of source) {
    signal.throwIfAborted();
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    length += buffer.length;
    if (length > MAX_MESSAGE) {
      source.destroy();
      throw new UserFacingError('That is longer than any MQ message can be: 100 MB at most.');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, length);
}

/** Use the same two fields for editor identity that MQGET matches. */
function messageKey(message: BrowsedMessage): string {
  return `${hex(message.md.msgId)}:${hex(message.md.correlId)}`;
}

/** Only uneditable twins need a counter to distinguish their rows. */
function messageId(message: BrowsedMessage, seen: Map<string, number>): string {
  const id = messageKey(message);
  const count = seen.get(id) ?? 0;
  seen.set(id, count + 1);
  return count === 0 ? id : `${id}~${count}`;
}

/** Everything an MQ pane path says. */
export interface MqPath {
  /** The queue-name pattern for the list; empty is `*`. */
  queues: string;
  /** SYSTEM.* listed too. */
  system: boolean;
  /** The queue whose messages are shown, if one. */
  queue?: string;
}

/**
 * `queues=APP.*;system=show;queue=APP.REQUEST`. MQ names can hold `/` and `.`
 * but never `;` or `=`, so these separate safely. A bare queue name is that
 * queue, for paths typed by hand.
 */
export function parseLocation(loc: PaneLocation): MqPath {
  const path = loc.path.trim();
  if (!path) return { queues: '', system: false };
  if (!path.includes('=')) return { queues: '', system: false, queue: path };
  const values = new Map<string, string>();
  for (const part of path.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) values.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
  }
  return {
    queues: values.get('queues') ?? '',
    system: /^(show|yes|true|1)$/i.test(values.get('system') ?? ''),
    queue: values.get('queue') || undefined,
  };
}

/** The inverse of `parseLocation`; only states what differs from the default. */
export function toPath(where: MqPath): string {
  const parts: string[] = [];
  if (where.queues && where.queues !== '*') parts.push(`queues=${where.queues}`);
  if (where.system) parts.push('system=show');
  if (where.queue) parts.push(`queue=${where.queue}`);
  return parts.join(';');
}

function filterDto(where: MqPath): FilterDto {
  return {
    title: 'Queue filter',
    fields: [
      {
        id: 'queues',
        label: 'Queues',
        value: where.queues || '*',
        hint: "A name, or a pattern with * anywhere: 'APP.*', '*.REPLY'. * is every queue.",
      },
      {
        id: 'system',
        label: 'SYSTEM.* and temporary queues',
        value: where.system ? 'show' : 'hide',
        choices: [
          { value: 'hide', label: 'Hide them' },
          { value: 'show', label: 'Show them' },
        ],
      },
    ],
  };
}
