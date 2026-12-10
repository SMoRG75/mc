/**
 * What a browsed message looks like to the user: a row in the pane, and the
 * page F3 opens. Kept apart from `ibmmq` — the descriptor is copied out of its
 * MQMD into plain data — so that all of it can be tested without an MQ client.
 */
import { decodeCcsid, ebcdicPage } from './codepages';
import {
  folderProperties, formatChain, parseHeaders, type DeadLetterHeader, type Header, type ParsedMessage, type Shape,
  type TransmissionHeader,
} from './headers';
import { formatBody } from './formatters';
import { PCF } from './pcf';

/**
 * The name of an MQRC_ or MQFB_ value, when one is known — from `ibmmq`'s
 * tables, which the provider passes in; this file does not load `ibmmq`.
 */
export type ReasonNames = (reason: number) => string | undefined;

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
  /** MQRO_* options: the reports asked for. Put back as they were when a message is replaced. */
  report?: number;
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
 * The payload as text, when what describes it says it is text and its CCSID
 * is one this can read. Undefined for anything else, which is shown in hex.
 */
export function bodyText(body: Uint8Array, shape: Shape): string | undefined {
  if (shape.format.trim() !== MQFMT_STRING) return undefined;
  return decodeCcsid(body, shape.ccsid, littleEndian(shape.encoding));
}

/** The headers a message starts with, and where its payload begins. */
export function parse(message: { md: MessageDescriptor }, data: Buffer): ParsedMessage {
  const { md } = message;
  return parseHeaders(data, { format: md.format, ccsid: md.ccsid, encoding: md.encoding });
}

/** What the Format column says: the chain of headers and the payload's format. */
export function formatOf(message: BrowsedMessage): string {
  return formatChain(parse(message, message.head));
}

/** `MQRC_Q_FULL (2053)`, or the number alone. */
export function reasonText(reason: number, names?: ReasonNames): string {
  const name = names?.(reason);
  return name ? `${name} (${reason})` : String(reason);
}

/**
 * The first characters of a message, for the pane's Data column: as text where
 * it can be read as text, control characters as dots, and the hex of the first
 * bytes otherwise — of the payload, after any headers. A dead letter starts
 * with why it died and where it was going, which is what a dead-letter queue
 * is looked at for; a message on a transmission queue with where it is going.
 */
export function preview(message: BrowsedMessage, width = 80, names?: ReasonNames): string {
  const parsed = parse(message, message.head);
  const payload = message.head.subarray(parsed.payload.offset);
  const dead = parsed.headers.find((h): h is DeadLetterHeader => h.kind === 'dlh');
  const sent = parsed.headers.find((h): h is TransmissionHeader => h.kind === 'xqh');
  const prefix = dead
    ? `${(names?.(dead.reason) ?? String(dead.reason)).replace(/^MQ(RC|FB)_/, '')} → ${dead.destQueue}: `
    : sent ? `→ ${sent.remoteQueue} at ${sent.remoteQmgr}: ` : '';
  const ccsid = parsed.payload.ccsid;
  const text = bodyText(payload, parsed.payload)
    ?? (looksPrintable(payload, ccsid) ? decodeCcsid(payload, ccsid) : undefined);
  if (text !== undefined) return (prefix + dots(text)).slice(0, width);
  return `${prefix}x'${hex(payload.subarray(0, Math.floor(width / 2)))}'`;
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
 * is text in a CCSID that can be read, in hex otherwise. Text that is JSON or
 * XML is laid out one element to a line unless `layout` is off
 * (`mc.mq.formatBodies`); a body cut short is never laid out, since what is
 * missing would make it look broken when it is not.
 */
export function renderMessage(
  where: { qmgr: string; queue: string }, message: BrowsedMessage, body: Buffer, names?: ReasonNames,
  layout = true,
): string {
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
  if (md.feedback) rows.push(['Feedback', reasonText(md.feedback, names)]);

  const parsed = parse(message, body);
  const payload = body.subarray(parsed.payload.offset);
  const text = bodyText(payload, parsed.payload);
  const truncated = body.length < message.length
    ? [`(the first ${body.length.toLocaleString('en-US')} of ${message.length.toLocaleString('en-US')} bytes)`]
    : [];
  const described = parsed.headers.length > 0
    ? ` — ${parsed.payload.format.trim() || 'no format'}, CCSID ${parsed.payload.ccsid}`
    : '';
  const formatted = text !== undefined && layout && truncated.length === 0
    ? formatBody(text, domainOf(parsed))
    : undefined;
  const title = text === undefined ? 'Body, in hex'
    : formatted ? `Body, laid out as ${formatted.language.toUpperCase()}` : 'Body';
  return [
    ...pairs(rows),
    ...parsed.headers.flatMap((header) => ['', ...renderHeader(header, names)]),
    ...(parsed.problem ? ['', parsed.problem] : []),
    '',
    `${'─'.repeat(20)} ${title}${described} ${'─'.repeat(20)}`,
    ...truncated,
    // Control characters as dots, as ISPF browse shows them; line breaks and tabs stay.
    // eslint-disable-next-line no-control-regex
    ...(text === undefined ? hexDump(payload, parsed.payload.ccsid) : [(formatted?.text ?? text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '.')]),
  ].join('\n');
}

/**
 * What the message's own RFH2 says its body is: the `Msd` of the `mcd`
 * folder, which JMS and the integration brokers fill in — the last one found,
 * as the header nearest the body is the one that describes it.
 */
function domainOf(parsed: ParsedMessage): string | undefined {
  let domain: string | undefined;
  for (const header of parsed.headers) {
    if (header.kind !== 'rfh2') continue;
    for (const xml of header.folders) {
      const msd = folderProperties(xml)?.find((p) => p.name === 'mcd.Msd');
      if (msd && !msd.nil) domain = msd.value.trim();
    }
  }
  return domain;
}

function section(title: string): string {
  return `${'─'.repeat(20)} ${title} ${'─'.repeat(20)}`;
}

function renderHeader(header: Header, names?: ReasonNames): string[] {
  const next = (shape: Shape): [string, string][] => [
    ['Format', shape.format.trim() || '(none)'],
    ['CCSID', String(shape.ccsid)],
    ['Encoding', `${shape.encoding} (integers ${littleEndian(shape.encoding) ? 'little' : 'big'}-endian)`],
  ];
  if (header.kind === 'dlh') {
    const put = putTimestamp({ putDate: header.putDate, putTime: header.putTime } as MessageDescriptor);
    return [
      section('Dead-letter header (MQDLH)'),
      ...pairs([
        ['Reason', reasonText(header.reason, names)],
        ['Was going to', `${header.destQueue}${header.destQmgr ? ` at ${header.destQmgr}` : ''}`],
        ['Put here by', [header.putApplName && `'${header.putApplName}'`,
          APPL_TYPE[header.putApplType] && `(${APPL_TYPE[header.putApplType]})`].filter(Boolean).join(' ') || '(unknown)'],
        ['Put here', put ? `${put} UTC` : '(unknown)'],
        ...next(header.next),
      ]),
    ];
  }
  if (header.kind === 'xqh') {
    // The descriptor the message was put with, which the queue manager at the
    // other end gives it back: the one on the transmission queue is a copy the
    // queue manager made for the journey.
    const o = header.original;
    const put = putTimestamp({ putDate: o.putDate, putTime: o.putTime } as MessageDescriptor);
    const reply = o.replyToQ ? `${o.replyToQ}${o.replyToQMgr ? ` at ${o.replyToQMgr}` : ''}` : '';
    return [
      section('Transmission header (MQXQH)'),
      ...pairs([
        ['Going to', `${header.remoteQueue} at ${header.remoteQmgr}`],
        ['MsgId', `x'${hex(o.msgId)}'`],
        ['CorrelId', `x'${hex(o.correlId)}'`],
        ['Type', MSG_TYPE[o.msgType] ?? String(o.msgType)],
        ['Persistence', PERSISTENCE[o.persistence] ?? String(o.persistence)],
        ['Priority', String(o.priority)],
        ['Put', put ? `${put} UTC` : '(unknown)'],
        ['Put by', [o.userId && o.userId, o.putApplName && `'${o.putApplName}'`,
          APPL_TYPE[o.putApplType] && `(${APPL_TYPE[o.putApplType]})`].filter(Boolean).join(' ') || '(unknown)'],
        ['Expiry', o.expiry < 0 ? 'Unlimited' : `${(o.expiry / 10).toLocaleString('en-US')} s`],
        ...(reply ? [['Reply to', reply] as [string, string]] : []),
        ...(o.feedback ? [['Feedback', reasonText(o.feedback, names)] as [string, string]] : []),
        ...(o.report ? [['Report', `x'${o.report.toString(16).toUpperCase().padStart(8, '0')}'`] as [string, string]] : []),
        ...next(header.next),
      ]),
    ];
  }
  const lines = [
    section('Properties (MQRFH2)'),
    ...pairs([
      ...next(header.next),
      ['Folders in CCSID', String(header.nameValueCcsid)],
      ...(header.flags ? [['Flags', String(header.flags)] as [string, string]] : []),
    ]),
  ];
  for (const xml of header.folders) {
    const properties = folderProperties(xml);
    if (!properties || properties.length === 0) {
      lines.push(`  ${xml}`);
      continue;
    }
    const width = Math.max(...properties.map((p) => p.name.length));
    for (const p of properties) {
      const value = p.nil ? '(null)' : p.value;
      lines.push(`  ${p.name.padEnd(width)}  ${value}${p.type ? `  (${p.type})` : ''}`);
    }
  }
  return lines;
}
