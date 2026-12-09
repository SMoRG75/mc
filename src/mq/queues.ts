/**
 * Queues as the pane lists them: read out of PCF replies, filtered by a name
 * pattern, and described for F3. Free of `ibmmq`, so it can be tested.
 */
import { PCF, type PcfValue } from './pcf';

export interface QueueInfo {
  name: string;
  type: number;
  description: string;
  /** Local queues only: what is on them and how much they may hold. */
  depth?: number;
  maxDepth?: number;
  openInput?: number;
  openOutput?: number;
  getInhibited: boolean;
  putInhibited: boolean;
  /** Local queues only: a transmission queue carries messages for elsewhere. */
  transmission: boolean;
  /** A temporary dynamic queue: some program's reply queue, gone when it disconnects. */
  temporary: boolean;
  /** An alias's target. */
  base?: string;
  /** A remote queue's definition: which queue, where, and over what. */
  remoteQueue?: string;
  remoteQmgr?: string;
  xmitQueue?: string;
}

const TYPE_NAMES: Record<number, string> = {
  [PCF.MQQT_LOCAL]: 'Local',
  [PCF.MQQT_MODEL]: 'Model',
  [PCF.MQQT_ALIAS]: 'Alias',
  [PCF.MQQT_REMOTE]: 'Remote',
  [PCF.MQQT_CLUSTER]: 'Cluster',
};

export function queueTypeName(queue: QueueInfo): string {
  if (queue.type === PCF.MQQT_LOCAL && queue.transmission) return 'Transmission';
  return TYPE_NAMES[queue.type] ?? String(queue.type);
}

/**
 * Whether there are messages on the other side of it to browse. A local queue
 * has them, and an alias leads to one; a remote queue's are on another queue
 * manager, a model is only a template, and a cluster queue is somebody else's.
 */
export function browsable(queue: QueueInfo): boolean {
  return queue.type === PCF.MQQT_LOCAL || queue.type === PCF.MQQT_ALIAS;
}

/** The queue a PCF INQUIRE_Q reply describes. */
export function queueFromPcf(params: Map<number, PcfValue>): QueueInfo | undefined {
  const name = str(params.get(PCF.MQCA_Q_NAME));
  if (!name) return undefined;
  return {
    name,
    type: num(params.get(PCF.MQIA_Q_TYPE)) ?? 0,
    description: str(params.get(PCF.MQCA_Q_DESC)) ?? '',
    depth: num(params.get(PCF.MQIA_CURRENT_Q_DEPTH)),
    maxDepth: num(params.get(PCF.MQIA_MAX_Q_DEPTH)),
    openInput: num(params.get(PCF.MQIA_OPEN_INPUT_COUNT)),
    openOutput: num(params.get(PCF.MQIA_OPEN_OUTPUT_COUNT)),
    getInhibited: num(params.get(PCF.MQIA_INHIBIT_GET)) === PCF.MQQA_GET_INHIBITED,
    putInhibited: num(params.get(PCF.MQIA_INHIBIT_PUT)) === PCF.MQQA_PUT_INHIBITED,
    transmission: num(params.get(PCF.MQIA_USAGE)) === PCF.MQUS_TRANSMISSION,
    temporary: num(params.get(PCF.MQIA_DEFINITION_TYPE)) === PCF.MQQDT_TEMPORARY_DYNAMIC,
    base: str(params.get(PCF.MQCA_BASE_OBJECT_NAME)) || undefined,
    remoteQueue: str(params.get(PCF.MQCA_REMOTE_Q_NAME)) || undefined,
    remoteQmgr: str(params.get(PCF.MQCA_REMOTE_Q_MGR_NAME)) || undefined,
    xmitQueue: str(params.get(PCF.MQCA_XMIT_Q_NAME)) || undefined,
  };
}

/** The attributes PCF is asked for — not all of them, which on z/OS is a lot. */
export const QUEUE_ATTRS = [
  PCF.MQCA_Q_NAME, PCF.MQIA_Q_TYPE, PCF.MQCA_Q_DESC,
  PCF.MQIA_CURRENT_Q_DEPTH, PCF.MQIA_MAX_Q_DEPTH,
  PCF.MQIA_OPEN_INPUT_COUNT, PCF.MQIA_OPEN_OUTPUT_COUNT,
  PCF.MQIA_INHIBIT_GET, PCF.MQIA_INHIBIT_PUT, PCF.MQIA_USAGE, PCF.MQIA_DEFINITION_TYPE,
  PCF.MQCA_BASE_OBJECT_NAME, PCF.MQCA_REMOTE_Q_NAME, PCF.MQCA_REMOTE_Q_MGR_NAME, PCF.MQCA_XMIT_Q_NAME,
];

/**
 * What the queue manager is asked for, for a pattern the pane matches itself.
 *
 * MQ takes a generic name only as a prefix with one `*` at the end, and a name
 * may contain no `?` at all. So the queue manager gets the part before the
 * first `*` — `APP.*` for `APP.*.REPLY` — and `matches` does the rest.
 */
export function inquiryName(pattern: string): string {
  const trimmed = pattern.trim().toUpperCase();
  if (!trimmed) return '*';
  const star = trimmed.indexOf('*');
  return star < 0 ? trimmed : `${trimmed.slice(0, star)}*`;
}

/**
 * Whether `name` matches `pattern`, where `*` is any run of characters. MQ
 * names are case-sensitive, but a lowercase queue name is rare enough that a
 * pattern typed in lowercase is far more likely meant in uppercase; both match.
 */
export function matches(name: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed === '*') return true;
  const regex = new RegExp(`^${trimmed.split('*').map(escape).join('.*')}$`, 'i');
  return regex.test(name);
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** SYSTEM.* is the queue manager's own business, and hidden unless asked for. */
export function isSystemQueue(name: string): boolean {
  return name.startsWith('SYSTEM.');
}

/**
 * What the list leaves out unless asked for: the queue manager's own queues,
 * and the temporary reply queues programs make and drop — mc's own panes
 * among them, one per connection for their PCF inquiries.
 */
export function isHidden(queue: QueueInfo): boolean {
  return isSystemQueue(queue.name) || queue.temporary;
}

/** What F3 on a queue shows: its attributes, one to a line. */
export function renderQueue(qmgr: string, queue: QueueInfo): string {
  const rows: [string, string | undefined][] = [
    ['Queue', queue.name],
    ['Queue manager', qmgr],
    ['Type', queueTypeName(queue)],
    ['Description', queue.description || undefined],
    ['Depth', queue.depth === undefined ? undefined : `${queue.depth} of at most ${queue.maxDepth ?? '?'}`],
    ['Open for input', queue.openInput?.toString()],
    ['Open for output', queue.openOutput?.toString()],
    ['Get', queue.type === PCF.MQQT_REMOTE ? undefined : queue.getInhibited ? 'Inhibited' : 'Allowed'],
    ['Put', queue.putInhibited ? 'Inhibited' : 'Allowed'],
    ['Target', queue.base],
    ['Remote queue', queue.remoteQueue],
    ['Remote queue manager', queue.remoteQmgr],
    ['Transmission queue', queue.xmitQueue],
  ];
  const shown = rows.filter((row): row is [string, string] => row[1] !== undefined);
  const width = Math.max(...shown.map(([label]) => label.length));
  return shown.map(([label, value]) => `${label.padEnd(width)}  ${value}`).join('\n') + '\n';
}

function str(value: PcfValue | undefined): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined;
}

function num(value: PcfValue | undefined): number | undefined {
  return typeof value === 'number' ? value : undefined;
}
