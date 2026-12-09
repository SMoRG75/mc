import type { Readable, Writable } from 'node:stream';
import type { Capabilities, ColumnDef, FilterDto, PaneLocation, TransferOptions } from '../shared/protocol';
import type { Entry, Listing, ListOptions, PaneProvider, SourceItem } from '../core/provider';
import { UserFacingError } from '../core/errors';
import type { MqConnections } from '../mq/client';
import { hex, preview, putTimestamp, renderMessage, type BrowsedMessage } from '../mq/message';
import {
  browsable, inquiryName, isSystemQueue, matches, queueTypeName, renderQueue, type QueueInfo,
} from '../mq/queues';

type MqRef =
  | { kind: 'queue'; queue: QueueInfo }
  | { kind: 'message'; queue: string; message: BrowsedMessage };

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
  { id: 'put', title: 'Put (UTC)', width: 20 },
  { id: 'format', title: 'Format', width: 9 },
  { id: 'length', title: 'Length', width: 9, align: 'right' },
  { id: 'user', title: 'User', width: 9 },
  { id: 'appl', title: 'Application', width: 16 },
  { id: 'data', title: 'Data', width: 40 },
];

/** Bytes read of each message for the listing: enough for the Data column to tell text from binary. */
const HEAD_BYTES = 512;

const PLATFORMS: Record<number, string> = {
  1: 'z/OS', 3: 'UNIX', 4: 'IBM i', 11: 'Windows', 13: 'NonStop', 28: 'Appliance',
};

/**
 * The MQ world: a profile is one queue manager, its queues are folders, and
 * the messages on a queue are the files in it — browsed, never got, so
 * looking changes nothing on the queue.
 *
 * This first version only reads: F3 shows a message's descriptor and body,
 * Shift+F3 its body as EBCDIC, F5 copies bodies out as files.
 */
export class MqProvider implements PaneProvider {
  readonly kind = 'mq' as const;

  constructor(
    private readonly connections: MqConnections,
    private readonly settings: { pageSize: () => number },
  ) {}

  label(loc: PaneLocation): string {
    return loc.profile || '(default)';
  }

  capabilities(): Capabilities {
    return { write: false, delete: false, rename: false, create: false, submit: false };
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
      .filter((q) => showSystem || !isSystemQueue(q.name))
      .filter((q) => q.name !== own)
      .sort((a, b) => a.name.localeCompare(b.name));
    const hidden = queues.filter((q) => !showSystem && isSystemQueue(q.name) && matches(q.name, pattern)).length;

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
      title: `${qmgr} · queues=${pattern}${showSystem ? ' · with SYSTEM.*' : ''}`,
      columns: QUEUE_COLUMNS,
      entries,
      status: `${shown.length} queue${shown.length === 1 ? '' : 's'}`
        + `${hidden ? ` · ${hidden} SYSTEM.* hidden` : ''}`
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

    const seen = new Map<string, number>();
    let bytes = 0;
    const entries: Entry<MqRef>[] = messages.map((message) => {
      bytes += message.length;
      return {
        ref: { kind: 'message', queue, message },
        dto: {
          id: messageId(message, seen),
          name: String(message.position),
          kind: 'file',
          size: message.length,
          sortKey: String(message.position).padStart(10, '0'),
          attention: message.md.backoutCount > 0,
          cells: {
            name: String(message.position),
            put: putTimestamp(message.md),
            format: message.md.format.trim(),
            length: message.length.toLocaleString('en-US'),
            user: message.md.userId.trim(),
            appl: message.md.putApplName.trim(),
            data: preview(message),
          },
        },
      };
    });

    return {
      title: `${qmgr} · ${queue}`,
      columns: MESSAGE_COLUMNS,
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
    return Buffer.from(renderMessage({ qmgr, queue: ref.queue }, ref.message, body), 'utf8');
  }

  /** F5: a message's body, byte for byte — what an application got would get. */
  async readTo(
    loc: PaneLocation, entry: Entry, options: TransferOptions, sink: Writable, signal: AbortSignal,
  ): Promise<void> {
    const ref = entry.ref as MqRef;
    const data = ref.kind === 'message'
      ? (await this.body(loc, ref, signal)).body
      : await this.read(loc, entry, options, signal);
    await new Promise<void>((resolve, reject) => {
      sink.once('error', reject);
      sink.end(data, resolve);
    });
  }

  private async body(
    loc: PaneLocation, ref: Extract<MqRef, { kind: 'message' }>, signal: AbortSignal,
  ): Promise<{ body: Buffer; qmgr: string }> {
    const { message } = ref;
    return this.connections.run(loc.profile, async (c) => ({
      body: (await c.read(ref.queue, message.md.msgId, message.md.correlId, message.length, signal)).body,
      qmgr: c.info.name,
    }), signal);
  }

  async write(): Promise<void> {
    throw readOnly();
  }

  async writeFrom(_loc: PaneLocation, _name: string, source: Readable): Promise<void> {
    source.destroy();
    throw readOnly();
  }

  async exists(): Promise<boolean> {
    return false;
  }

  async remove(): Promise<void> {
    throw readOnly();
  }

  async rename(): Promise<void> {
    throw readOnly();
  }

  async create(): Promise<string> {
    throw readOnly();
  }
}

function readOnly(): UserFacingError {
  return new UserFacingError(
    'The MQ panes only browse, so far.',
    'Messages can be looked at (F3, Shift+F3) and copied out (F5); putting, moving and deleting them is still to come.',
  );
}

/**
 * Unique within the listing, and the same in the next one for the same
 * message, which a position is not: the editor finds the message again by it
 * after the queue has moved on. A MsgId is unique unless an application chose
 * it, so a repeat gets a counter.
 */
function messageId(message: BrowsedMessage, seen: Map<string, number>): string {
  const id = hex(message.md.msgId);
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
        label: 'SYSTEM.* queues',
        value: where.system ? 'show' : 'hide',
        choices: [
          { value: 'hide', label: 'Hide them' },
          { value: 'show', label: 'Show them' },
        ],
      },
    ],
  };
}
