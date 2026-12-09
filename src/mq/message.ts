/**
 * What a browsed message looks like to the user: a row in the pane, and the
 * page F3 opens. Kept apart from `ibmmq` — the descriptor is copied out of its
 * MQMD into plain data — so that all of it can be tested without an MQ client.
 */
import { decodeCcsid, ebcdicPage } from './codepages';
import { PCF } from './pcf';

/** The MQMD fields the pane and the view show, copied out of `ibmmq`'s MQMD. */
export interface MessageDescriptor {
  msgId: Buffer;
  correlId: Buffer;
  format: string;
  encoding: number;
  ccsid: number;
  persistence: number;
  priority: number;
  /** `YYYYMMDD` and `HHMMSSTH`, in UTC, as the queue manager wrote them. */
  putDate: string;
  putTime: string;
  userId: string;
  putApplName: string;
  putApplType: number;
  replyToQ: string;
  replyToQMgr: string;
  msgType: number;
  /** Tenths of a second left, or -1 for unlimited. */
  expiry: number;
  backoutCount: number;
  feedback: number;
}

/** A message as the listing found it: where, how long, and how it starts. */
export interface BrowsedMessage {
  /** 1-based, in browse order — which is not a key: the queue moves on. */
  position: number;
  md: MessageDescriptor;
  /** The whole message's length, however much of it was read. */
  length: number;
  /** As much of the start of it as the listing read. */
  head: Buffer;
}

const MQFMT_STRING = 'MQSTR';

/** `2026-12-06 13:45:12.34`, or empty when the queue manager left it blank. */
export function putTimestamp(md: MessageDescriptor): string {
  const d = md.putDate.trim();
  const t = md.putTime.trim();
  if (d.length !== 8 || t.length < 6) return '';
  const hundredths = t.length >= 8 ? `.${t.slice(6, 8)}` : '';
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}${hundredths}`;
}

export function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex').toUpperCase();
}

/** Whether the integers in the message are little-endian, by its MQMD. */
export function littleEndian(encoding: number): boolean {
  return (encoding & PCF.MQENC_INTEGER_MASK) === PCF.MQENC_INTEGER_REVERSED;
}

/**
 * The body as text, when its MQMD says it is text and its CCSID is one this
 * can read. Undefined for anything else, which is then shown in hex.
 */
export function bodyText(body: Uint8Array, md: MessageDescriptor): string | undefined {
  if (md.format.trim() !== MQFMT_STRING) return undefined;
  return decodeCcsid(body, md.ccsid, littleEndian(md.encoding));
}

/**
 * The first characters of a message, for the pane's Data column: as text where
 * it can be read as text, control characters as dots, and the hex of the first
 * bytes otherwise.
 */
export function preview(message: BrowsedMessage, width = 80): string {
  const text = bodyText(message.head, message.md)
    ?? (looksPrintable(message.head, message.md.ccsid) ? decodeCcsid(message.head, message.md.ccsid) : undefined);
  if (text !== undefined) return dots(text).slice(0, width);
  return `x'${hex(message.head.subarray(0, Math.floor(width / 2)))}'`;
}

/** Mostly letters, digits and punctuation in the page its CCSID names. */
function looksPrintable(bytes: Uint8Array, ccsid: number): boolean {
  if (bytes.length === 0) return true;
  const text = decodeCcsid(bytes.subarray(0, 256), ccsid);
  if (text === undefined) return false;
  let printable = 0;
  for (const ch of text) if (/[\p{L}\p{N}\p{P}\p{Zs}]/u.test(ch)) printable += 1;
  return printable / text.length > 0.9;
}

function dots(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '.');
}

/**
 * Sixteen bytes a line: offset, the bytes, and the characters they are in the
 * message's own CCSID — EBCDIC for a message from z/OS — with what is not a
 * character as a dot.
 */
export function hexDump(bytes: Uint8Array, ccsid: number): string[] {
  const page = ebcdicPage(ccsid);
  const chars = (slice: Uint8Array): string => {
    const text = page ? decodeCcsid(slice, ccsid) : Buffer.from(slice).toString('latin1');
    return dots(text ?? '');
  };
  const lines: string[] = [];
  for (let at = 0; at < bytes.length; at += 16) {
    const slice = bytes.subarray(at, at + 16);
    const groups: string[] = [];
    for (let g = 0; g < 16; g += 4) groups.push(hex(slice.subarray(g, g + 4)).padEnd(8, ' '));
    lines.push(`${at.toString(16).toUpperCase().padStart(8, '0')}  ${groups.join(' ')}  ${chars(slice)}`);
  }
  return lines;
}

const PERSISTENCE: Record<number, string> = { 0: 'Not persistent', 1: 'Persistent', 2: 'As queue' };
const MSG_TYPE: Record<number, string> = { 1: 'Request', 2: 'Reply', 4: 'Report', 8: 'Datagram' };
const APPL_TYPE: Record<number, string> = {
  1: 'CICS', 2: 'z/OS', 3: 'IMS', 4: 'OS/2', 5: 'DOS', 6: 'UNIX', 7: 'Queue manager', 8: 'IBM i',
  9: 'Windows', 11: 'Windows', 12: 'VMS', 13: 'NonStop', 19: 'IMS bridge', 21: 'CICS bridge',
  25: 'User', 26: 'Broker', 28: 'Java', 30: 'Channel initiator', 32: 'Batch', 33: 'RRS batch',
  [-1]: 'Unknown', 0: 'No context',
};

function pairs(rows: [string, string][]): string[] {
  const width = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, value]) => `${label.padEnd(width)}  ${value}`);
}

/**
 * What F3 shows: the descriptor, then the body — as text when the MQMD says it
 * is text in a CCSID that can be read, in hex otherwise.
 */
export function renderMessage(where: { qmgr: string; queue: string }, message: BrowsedMessage, body: Buffer): string {
  const { md } = message;
  const reply = md.replyToQ.trim()
    ? `${md.replyToQ.trim()}${md.replyToQMgr.trim() ? ` at ${md.replyToQMgr.trim()}` : ''}`
    : '';
  const rows: [string, string][] = [
    ['Queue', `${where.queue} at ${where.qmgr}`],
    ['Position', String(message.position)],
    ['MsgId', `x'${hex(md.msgId)}'`],
    ['CorrelId', `x'${hex(md.correlId)}'`],
    ['Format', md.format.trim() || '(none)'],
    ['Length', `${message.length.toLocaleString('en-US')} bytes`],
    ['CCSID', String(md.ccsid)],
    ['Encoding', `${md.encoding} (integers ${littleEndian(md.encoding) ? 'little' : 'big'}-endian)`],
    ['Type', MSG_TYPE[md.msgType] ?? String(md.msgType)],
    ['Persistence', PERSISTENCE[md.persistence] ?? String(md.persistence)],
    ['Priority', String(md.priority)],
    ['Put', `${putTimestamp(md)} UTC`],
    ['Put by', [md.userId.trim(), md.putApplName.trim() && `'${md.putApplName.trim()}'`,
      APPL_TYPE[md.putApplType] && `(${APPL_TYPE[md.putApplType]})`].filter(Boolean).join(' ')],
    ['Expiry', md.expiry < 0 ? 'Unlimited' : `${(md.expiry / 10).toLocaleString('en-US')} s`],
    ['Backout count', String(md.backoutCount)],
  ];
  if (reply) rows.push(['Reply to', reply]);
  if (md.feedback) rows.push(['Feedback', String(md.feedback)]);

  const text = bodyText(body, md);
  const truncated = body.length < message.length
    ? [`(the first ${body.length.toLocaleString('en-US')} of ${message.length.toLocaleString('en-US')} bytes)`]
    : [];
  return [
    ...pairs(rows),
    '',
    `${'─'.repeat(20)} ${text === undefined ? 'Body, in hex' : 'Body'} ${'─'.repeat(20)}`,
    ...truncated,
    // Control characters as dots, as ISPF browse shows them; line breaks and tabs stay.
    // eslint-disable-next-line no-control-regex
    ...(text === undefined ? hexDump(body, md.ccsid) : [text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '.')]),
  ].join('\n');
}
