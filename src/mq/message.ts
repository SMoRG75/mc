/**
 * What a browsed message looks like to the user: a row in the pane, and the
 * page F3 opens. Kept apart from `ibmmq` — the descriptor is copied out of its
 * MQMD into plain data — so that all of it can be tested without an MQ client.
 */
import { decodeCcsid, ebcdicPage } from './codepages';
import {
  folderProperties, formatChain, parseHeaders, type CicsBridgeHeader, type DeadLetterHeader, type Header,
  type ImsBridgeHeader, type ParsedMessage, type Shape, type TransmissionHeader,
} from './headers';
import { formatBody } from './formatters';
import { PCF } from './pcf';
import { pcfSummary, renderPcf, type ConstantNames } from './pcfView';

export type { ConstantNames } from './pcfView';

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
  /** For a message that is part of something larger, or may be split; left out for all others. */
  group?: MessageGroup;
}

/** Where a message belongs in a group, and a segment in its message: the MQMD's version 2 fields. */
export interface MessageGroup {
  groupId: Buffer;
  msgSeqNumber: number;
  offset: number;
  /** MQMF_* flags, never none. */
  msgFlags: number;
  originalLength: number;
}

/** MQMF_SEGMENT and MQMF_LAST_SEGMENT. */
export const SEGMENT_FLAGS = 0x2 | 0x4;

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

/** `2026-12-06 13:45:12.34` in UTC, as the queue manager wrote it, or empty when it left it blank. */
export function putTimestamp(md: MessageDescriptor): string {
  return putTime(md.putDate, md.putTime)?.text ?? '';
}

/** A put time shown in a time zone, and that zone's short name at that moment. */
export interface ZonedTime {
  /** `2026-12-06 14:45:12.34` */
  text: string;
  /** `CET`, `CEST`, `EST`, `UTC` — or `GMT+5:30` where the zone has no short name. */
  zone: string;
}

/**
 * A put date and time as the queue manager wrote them — `YYYYMMDD` and
 * `HHMMSSTH`, always in UTC, whatever the platform — shown in `timeZone`:
 * `local` for this machine's own, `UTC`, or an IANA name such as
 * `Europe/Copenhagen`. Summer time is that of the moment itself, so a message
 * put in July reads CEST in December too. Undefined when the queue manager
 * left them blank; a zone that is no zone is taken as UTC.
 */
export function putTime(putDate: string, time: string, timeZone = 'UTC'): ZonedTime | undefined {
  const d = putDate.trim();
  const t = time.trim();
  if (d.length !== 8 || t.length < 6 || !/^\d+$/.test(d + t)) return undefined;
  const hundredths = t.length >= 8 ? `.${t.slice(6, 8)}` : '';
  const at = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6)));
  const zone = zoneFormat(timeZone);
  if (!zone) {
    return {
      text: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}${hundredths}`,
      zone: 'UTC',
    };
  }
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    zone.digits.formatToParts(at).find((p) => p.type === type)?.value ?? '';
  return {
    text: `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}:${part('second')}${hundredths}`,
    zone: zoneName(zone, at),
  };
}

/** The short name of `timeZone` now: what the Put column's title says. */
export function zoneNow(timeZone = 'UTC', now = new Date()): string {
  const zone = zoneFormat(timeZone);
  return zone ? zoneName(zone, now) : 'UTC';
}

interface ZoneFormat {
  digits: Intl.DateTimeFormat;
  /** One per English, as each names only its own zones: en-GB has CET, en-US has EST. */
  names: Intl.DateTimeFormat[];
}

/** Made once per zone: a listing formats thousands of times. Undefined for UTC, and for a zone that is not one. */
const zones = new Map<string, ZoneFormat | undefined>();

function zoneFormat(timeZone: string): ZoneFormat | undefined {
  if (zones.has(timeZone)) return zones.get(timeZone);
  let format: ZoneFormat | undefined;
  if (timeZone.toUpperCase() !== 'UTC') {
    const tz = timeZone === 'local' ? undefined : timeZone;
    try {
      format = {
        digits: new Intl.DateTimeFormat('en-GB', {
          timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
        }),
        names: ['en-GB', 'en-US'].map((locale) => new Intl.DateTimeFormat(locale, { timeZone: tz, timeZoneName: 'short' })),
      };
    } catch {
      format = undefined; // RangeError: not a time zone. UTC it is.
    }
  }
  zones.set(timeZone, format);
  return format;
}

function zoneName(zone: ZoneFormat, at: Date): string {
  const names = zone.names.map((f) => f.formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? '');
  return names.find((name) => name && !/^GMT[+-]/.test(name)) ?? names[1] ?? names[0] ?? 'UTC';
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
 * is looked at for; a message on a transmission queue with where it is going;
 * and a reply from the CICS bridge with what went wrong, when something did.
 * A PCF message — an event, statistics, a command server's reply — is summed
 * up by what it says rather than shown as the bytes it is.
 */
export function preview(message: BrowsedMessage, width = 80, names?: ReasonNames, constants?: ConstantNames): string {
  const parsed = parse(message, message.head);
  const payload = message.head.subarray(parsed.payload.offset);
  const dead = parsed.headers.find((h): h is DeadLetterHeader => h.kind === 'dlh');
  const sent = parsed.headers.find((h): h is TransmissionHeader => h.kind === 'xqh');
  const cics = parsed.headers.find((h): h is CicsBridgeHeader => h.kind === 'cih');
  const prefix = dead
    ? `${(names?.(dead.reason) ?? String(dead.reason)).replace(/^MQ(RC|FB)_/, '')} → ${dead.destQueue}: `
    : sent ? `→ ${sent.remoteQueue} at ${sent.remoteQmgr}: `
      : cics ? cicsPrefix(cics, names) : '';
  const ccsid = parsed.payload.ccsid;
  const text = bodyText(payload, parsed.payload)
    ?? imsSegments(payload, parsed.payload)?.join(' ')
    ?? pcfSummary(payload, parsed.payload, constants)
    ?? (looksPrintable(payload, ccsid) ? decodeCcsid(payload, ccsid) : undefined);
  if (text !== undefined) return (prefix + dots(text)).slice(0, width);
  return `${prefix}x'${hex(payload.subarray(0, Math.floor(width / 2)))}'`;
}

/**
 * What a CICS bridge header puts first in the Data column: what went wrong —
 * `APPLICATION_ABEND ASRA: `, `MQ_API_ERROR UNKNOWN_OBJECT_NAME: ` — when
 * the bridge says something did, and nothing for a request or a good reply.
 */
function cicsPrefix(cics: CicsBridgeHeader, names?: ReasonNames): string {
  if (cics.returnCode === 0 && !cics.abendCode) return '';
  const what = cics.returnCode === 0 ? 'ABEND' : CICS_RETURN[cics.returnCode] ?? `return code ${cics.returnCode}`;
  // The reason is an MQ reason or feedback code only after an MQ or bridge
  // error; after a CICS EXEC error it is EIBRESP2, a number of CICS's own.
  const reason = (cics.returnCode === MQCRC_MQ_API_ERROR || cics.returnCode === MQCRC_BRIDGE_ERROR) && cics.reason
    ? (names?.(cics.reason) ?? String(cics.reason)).replace(/^MQ(RC|FB)_/, '')
    : '';
  return `${[what, cics.abendCode, reason].filter(Boolean).join(' ')}: `;
}

const MQFMT_IMS_VAR_STRING = 'MQIMSVS';

/**
 * IMS data, as the IMS bridge takes and gives it: segments of a two-byte
 * length (LL, counting itself and ZZ), two bytes of ZZ, and the text — the
 * transaction code first. The text of each, for the Data column, where the
 * binary LL and ZZ would otherwise make the whole of it look like bytes. A
 * last segment cut off where the listing stopped reading is read as far as it
 * goes; anything else that is not segments is not read as them.
 */
function imsSegments(body: Uint8Array, shape: Shape): string[] | undefined {
  if (shape.format.trim() !== MQFMT_IMS_VAR_STRING) return undefined;
  const data = Buffer.from(body.buffer, body.byteOffset, body.length);
  const little = littleEndian(shape.encoding);
  const segments: string[] = [];
  for (let at = 0; at + 4 <= data.length;) {
    const ll = little ? data.readUInt16LE(at) : data.readUInt16BE(at);
    if (ll < 4) return undefined;
    const text = decodeCcsid(data.subarray(at + 4, at + ll), shape.ccsid);
    if (text === undefined) return undefined;
    segments.push(text);
    at += ll;
  }
  return segments.length > 0 ? segments : undefined;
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

const MQCRC_CICS_EXEC_ERROR = 1;
const MQCRC_MQ_API_ERROR = 2;
const MQCRC_BRIDGE_ERROR = 3;
/** MQCRC_*, without the prefix: what the CICS bridge says of a request. */
const CICS_RETURN: Record<number, string> = {
  0: 'OK', 1: 'CICS_EXEC_ERROR', 2: 'MQ_API_ERROR', 3: 'BRIDGE_ERROR', 4: 'BRIDGE_ABEND', 5: 'APPLICATION_ABEND',
  6: 'SECURITY_ERROR', 7: 'PROGRAM_NOT_AVAILABLE', 8: 'BRIDGE_TIMEOUT', 9: 'TRANSID_NOT_AVAILABLE',
};
const COMPLETION: Record<number, string> = { 0: 'MQCC_OK', 1: 'MQCC_WARNING', 2: 'MQCC_FAILED' };
const CICS_FUNCTION: Record<string, string> = {
  CONN: 'MQCONN', GET: 'MQGET', INQ: 'MQINQ', OPEN: 'MQOPEN', PUT: 'MQPUT', PUT1: 'MQPUT1',
};
const CICS_LINK: Record<number, string> = { 1: 'Program (DPL)', 2: 'Transaction (3270)' };
const CICS_UOW: Record<number, string> = {
  0x111: 'Only', 0x10000: 'Continue', 0x11: 'First', 0x10: 'Middle', 0x110: 'Last', 0x100: 'Commit', 0x1100: 'Backout',
};
const CICS_FLAGS: [number, string][] = [[1, 'Pass expiration'], [2, 'Reply without nulls'], [4, 'Sync on return']];
const IMS_FLAGS: [number, string][] = [
  [1, 'Pass expiration'], [8, 'Reply format none'], [16, 'Ignore PURG'], [32, 'CM0 request-response'],
];
/** MQITS_*, MQICM_*, MQISS_*: one character each, blank included. */
const IMS_TRAN_STATE: Record<string, string> = { C: 'In conversation', '': 'Not in conversation', A: 'Architected command' };
const IMS_COMMIT: Record<string, string> = { 0: 'Commit then send (CM0)', 1: 'Send then commit (CM1)' };
const IMS_SECURITY: Record<string, string> = { C: 'Check', F: 'Full' };

function flagNames(flags: number, known: [number, string][]): string {
  const named = known.filter(([bit]) => flags & bit).map(([, name]) => name);
  const rest = known.reduce((left, [bit]) => left & ~bit, flags);
  if (rest) named.push(`x'${rest.toString(16).toUpperCase().padStart(8, '0')}'`);
  return named.join(', ');
}

/** A one-character code by its name, or as it is, in quotes, where it has none. */
function code(value: string, names: Record<string, string>): string {
  return names[value] ?? `'${value}'`;
}

/** A field that is blank or all zeros reads as (none). */
function orNone(value: string): string {
  return value || '(none)';
}

function pairs(rows: [string, string][]): string[] {
  const width = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, value]) => `${label.padEnd(width)}  ${value}`);
}

/** How F3 shows a message, by the settings and what the provider can name. */
export interface MessageView {
  /** `mc.mq.formatBodies`: JSON, XML and PCF laid out. On unless said otherwise. */
  layout?: boolean;
  /** The names of MQ's constants, for PCF. */
  constants?: ConstantNames;
  /** `mc.mq.timeZone`: where put times are shown. UTC unless said otherwise. */
  timeZone?: string;
}

/**
 * What F3 shows: the descriptor, then the body — as text when the MQMD says it
 * is text in a CCSID that can be read, in hex otherwise. Text that is JSON or
 * XML is laid out one element to a line, and a PCF message — an event, say —
 * one parameter to a line by name, unless `layout` is off
 * (`mc.mq.formatBodies`); a body cut short is never laid out, since what is
 * missing would make it look broken when it is not. Put times are in the
 * view's time zone, its name beside each.
 */
export function renderMessage(
  where: { qmgr: string; queue: string }, message: BrowsedMessage, body: Buffer, names?: ReasonNames,
  view: MessageView = {},
): string {
  const { layout = true, constants, timeZone = 'UTC' } = view;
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
    ['Put', shownTime(md.putDate, md.putTime, timeZone)],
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
  const pcf = text === undefined && layout && truncated.length === 0
    ? renderPcf(payload, parsed.payload, constants)
    : undefined;
  const title = pcf ? 'Body, as PCF' : text === undefined ? 'Body, in hex'
    : formatted ? `Body, laid out as ${formatted.language.toUpperCase()}` : 'Body';
  // What a broken PCF message holds past where it could be read, in hex.
  const rest = pcf?.problem
    ? ['', `${pcf.problem} From offset ${pcf.end} on, in hex:`, ...hexDump(payload.subarray(pcf.end), parsed.payload.ccsid)]
    : [];
  return [
    ...pairs(rows),
    ...parsed.headers.flatMap((header) => ['', ...renderHeader(header, names, timeZone)]),
    ...(parsed.problem ? ['', parsed.problem] : []),
    '',
    `${'─'.repeat(20)} ${title}${described} ${'─'.repeat(20)}`,
    ...truncated,
    // Control characters as dots, as ISPF browse shows them; line breaks and tabs stay.
    // eslint-disable-next-line no-control-regex
    ...(pcf ? [...pcf.lines, ...rest]
      : text === undefined ? hexDump(payload, parsed.payload.ccsid)
        : [(formatted?.text ?? text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '.')]),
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

/** `2026-12-06 14:45:12.34 CET`, or (unknown) where the queue manager left it blank. */
function shownTime(date: string, time: string, timeZone: string): string {
  const shown = putTime(date, time, timeZone);
  return shown ? `${shown.text} ${shown.zone}` : '(unknown)';
}

function renderHeader(header: Header, names: ReasonNames | undefined, timeZone: string): string[] {
  const next = (shape: Shape): [string, string][] => [
    ['Format', shape.format.trim() || '(none)'],
    ['CCSID', String(shape.ccsid)],
    ['Encoding', `${shape.encoding} (integers ${littleEndian(shape.encoding) ? 'little' : 'big'}-endian)`],
  ];
  if (header.kind === 'dlh') {
    return [
      section('Dead-letter header (MQDLH)'),
      ...pairs([
        ['Reason', reasonText(header.reason, names)],
        ['Was going to', `${header.destQueue}${header.destQmgr ? ` at ${header.destQmgr}` : ''}`],
        ['Put here by', [header.putApplName && `'${header.putApplName}'`,
          APPL_TYPE[header.putApplType] && `(${APPL_TYPE[header.putApplType]})`].filter(Boolean).join(' ') || '(unknown)'],
        ['Put here', shownTime(header.putDate, header.putTime, timeZone)],
        ...next(header.next),
      ]),
    ];
  }
  if (header.kind === 'xqh') {
    // The descriptor the message was put with, which the queue manager at the
    // other end gives it back: the one on the transmission queue is a copy the
    // queue manager made for the journey.
    const o = header.original;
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
        ['Put', shownTime(o.putDate, o.putTime, timeZone)],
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
  if (header.kind === 'iih') return renderIms(header, next);
  if (header.kind === 'cih') return renderCics(header, next, names);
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

function renderIms(header: ImsBridgeHeader, next: (shape: Shape) => [string, string][]): string[] {
  const instance = header.tranInstanceId.some((b) => b !== 0) ? `x'${hex(header.tranInstanceId)}'` : '(none)';
  return [
    section('IMS bridge header (MQIIH)'),
    ...pairs([
      ['LTERM override', orNone(header.ltermOverride)],
      ['MFS map name', orNone(header.mfsMapName)],
      ['Reply format', orNone(header.replyToFormat)],
      ['Transaction instance', instance],
      ['Transaction state', code(header.tranState, IMS_TRAN_STATE)],
      ['Commit mode', code(header.commitMode, IMS_COMMIT)],
      ['Security scope', code(header.securityScope, IMS_SECURITY)],
      ...(header.flags ? [['Flags', flagNames(header.flags, IMS_FLAGS)] as [string, string]] : []),
      ...next(header.next),
    ]),
  ];
}

function renderCics(
  header: CicsBridgeHeader, next: (shape: Shape) => [string, string][], names?: ReasonNames,
): string[] {
  const rc = header.returnCode;
  const rows: [string, string][] = [
    ['Return code', `${CICS_RETURN[rc] ? `MQCRC_${CICS_RETURN[rc]}` : 'Unknown'} (${rc})`],
  ];
  if (rc === MQCRC_CICS_EXEC_ERROR) {
    // After a CICS EXEC error these are CICS's EIBRESP and EIBRESP2, not MQ's.
    rows.push(['EIBRESP', String(header.compCode)], ['EIBRESP2', String(header.reason)]);
  } else {
    if (rc !== 0 || header.compCode !== 0) {
      const cc = header.compCode;
      rows.push(['Completion code', COMPLETION[cc] ? `${COMPLETION[cc]} (${cc})` : String(cc)]);
    }
    if (header.reason !== 0) rows.push(['Reason', reasonText(header.reason, names)]);
  }
  const fn = header.functionBytes;
  if (fn.some((b) => b !== 0 && b !== 0x20 && b !== 0x40)) {
    // An MQ call's name; after a CICS EXEC error the EIBFN, which is binary
    // and so is shown in hex.
    rows.push(['Function', rc === MQCRC_CICS_EXEC_ERROR || !header.function
      ? `x'${hex(fn)}'`
      : CICS_FUNCTION[header.function] ?? header.function]);
  }
  if (header.abendCode) rows.push(['Abend code', header.abendCode]);
  if (header.errorOffset) rows.push(['Error at offset', String(header.errorOffset)]);
  rows.push(
    ['Transaction', orNone(header.transactionId)],
    ['Facility', header.facility.some((b) => b !== 0) ? `x'${hex(header.facility)}'` : '(none)'],
    ['Link type', CICS_LINK[header.linkType] ?? String(header.linkType)],
    ['UOW control', CICS_UOW[header.uowControl] ?? `x'${header.uowControl.toString(16).toUpperCase().padStart(8, '0')}'`],
    ['Get wait interval', header.getWaitInterval === -2 ? 'As the bridge is set up'
      : header.getWaitInterval === -1 ? 'Unlimited' : `${header.getWaitInterval.toLocaleString('en-US')} ms`],
    ['Output data length', header.outputDataLength === -1 ? 'As input'
      : `${header.outputDataLength.toLocaleString('en-US')} bytes`],
  );
  if (header.remoteSysId) rows.push(['Remote sysid', header.remoteSysId]);
  if (header.remoteTransId) rows.push(['Remote transid', header.remoteTransId]);
  if (header.replyToFormat) rows.push(['Reply format', header.replyToFormat]);
  if (header.flags) rows.push(['Flags', flagNames(header.flags, CICS_FLAGS)]);
  rows.push(['Version', String(header.version)]);
  return [section('CICS bridge header (MQCIH)'), ...pairs([...rows, ...next(header.next)])];
}
