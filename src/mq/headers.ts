/**
 * The MQ headers a message body can start with, read off the front of it: the
 * transmission header (MQXQH) a message carries on a transmission queue, on
 * its way to another queue manager; the dead-letter header (MQDLH) a queue
 * manager puts on a message it could not deliver; and the rules-and-formatting
 * header (MQRFH2) that carries a message's properties — JMS ones, and any an
 * application set.
 *
 * Each header says in its own Format what follows it, so they are read as a
 * chain from the MQMD's Format until a format that is no header: the payload.
 * Each also says the encoding and CCSID of what follows, which is how a
 * message from z/OS (big-endian, EBCDIC) can carry an RFH2 in UTF-8.
 *
 * Free of `ibmmq`, like the rest of what the pane shows, so it can be tested.
 */
import { decodeCcsid } from './codepages';
import { PCF } from './pcf';

export const FORMAT_DEAD_LETTER = 'MQDEAD';
export const FORMAT_RFH2 = 'MQHRF2';
export const FORMAT_XMIT = 'MQXMIT';
const DLH_LENGTH = 172;
/** The XQH's own 104 bytes and the version-1 MQMD of the message it carries. */
const XQH_LENGTH = 428;
const XQH_MD = 104;
const RFH2_FIXED = 36;

/** What a stretch of the message is: its format, and the CCSID and encoding it is in. */
export interface Shape {
  format: string;
  ccsid: number;
  encoding: number;
}

export interface DeadLetterHeader {
  kind: 'dlh';
  offset: number;
  length: number;
  /** An MQRC_* or MQFB_* value: why it is here. */
  reason: number;
  destQueue: string;
  destQmgr: string;
  putApplType: number;
  putApplName: string;
  /** `YYYYMMDD` and `HHMMSSTH`: when it was put on the dead-letter queue. */
  putDate: string;
  putTime: string;
  /** What follows the header — the message as it was before it died. */
  next: Shape;
}

export interface Rfh2Header {
  kind: 'rfh2';
  offset: number;
  length: number;
  flags: number;
  nameValueCcsid: number;
  /** Each folder's XML, `<usr>…</usr>`, as it is in the header. */
  folders: string[];
  next: Shape;
}

/**
 * The MQMD a message had when it was put, kept in its transmission header for
 * the queue manager at the other end — so the one on the transmission queue
 * is the queue manager's, and this is the application's.
 */
export interface OriginalDescriptor {
  msgId: Buffer;
  correlId: Buffer;
  report: number;
  msgType: number;
  /** Tenths of a second left, or -1 for unlimited. */
  expiry: number;
  feedback: number;
  priority: number;
  persistence: number;
  backoutCount: number;
  replyToQ: string;
  replyToQMgr: string;
  userId: string;
  putApplType: number;
  putApplName: string;
  putDate: string;
  putTime: string;
}

export interface TransmissionHeader {
  kind: 'xqh';
  offset: number;
  length: number;
  /** Where it is going: a queue on another queue manager. */
  remoteQueue: string;
  remoteQmgr: string;
  original: OriginalDescriptor;
  /** What follows — from the MQMD inside, as it is the one describing it. */
  next: Shape;
}

export type Header = DeadLetterHeader | Rfh2Header | TransmissionHeader;

/**
 * Where a header keeps the encoding, CCSID and format of what follows it:
 * in its own fields, or — for the transmission header — in the MQMD inside.
 */
export const NEXT_FIELDS: Record<'dlh' | 'xqh' | 'rfh2', { encoding: number; ccsid: number; format: number }> = {
  dlh: { encoding: 108, ccsid: 112, format: 116 },
  xqh: { encoding: XQH_MD + 24, ccsid: XQH_MD + 28, format: XQH_MD + 32 },
  rfh2: { encoding: 12, ccsid: 16, format: 20 },
};

export interface ParsedMessage {
  headers: Header[];
  /** Where the payload starts and what it is. */
  payload: Shape & { offset: number };
  /** Why the chain stopped short of a payload, when it did: cut off, or not what its format said. */
  problem?: string;
}

/** The most headers followed; a chain longer than this is a loop or garbage. */
const MOST = 16;

/**
 * The headers at the front of `data`, as far as `data` goes — a listing reads
 * only the start of each message, and a header cut off there is reported as
 * such rather than read past its end.
 */
export function parseHeaders(data: Buffer, md: Shape): ParsedMessage {
  const headers: Header[] = [];
  let offset = 0;
  let shape: Shape = { ...md, format: md.format.trim() };
  for (let n = 0; n < MOST; n++) {
    const reader = new Reader(data, offset, shape);
    let header: Header | string;
    if (shape.format === FORMAT_DEAD_LETTER) header = readDeadLetter(reader);
    else if (shape.format === FORMAT_RFH2) header = readRfh2(reader);
    else if (shape.format === FORMAT_XMIT) header = readTransmission(reader);
    else break;
    if (typeof header === 'string') {
      return { headers, payload: { ...shape, offset }, problem: header };
    }
    headers.push(header);
    offset += header.length;
    shape = header.next;
  }
  return { headers, payload: { ...shape, offset } };
}

function readDeadLetter(r: Reader): DeadLetterHeader | string {
  // The eye-catcher first, where there are four bytes to look at: a body
  // that is no header at all is not one cut short.
  if (r.has(4) && !r.isStrucId(0, 'DLH ')) return 'The MQMD says a dead-letter header follows, and none does.';
  if (!r.has(DLH_LENGTH)) return 'The dead-letter header is cut off here.';
  return {
    kind: 'dlh',
    offset: r.offset,
    length: DLH_LENGTH,
    reason: r.int(8),
    destQueue: r.string(12, 48),
    destQmgr: r.string(60, 48),
    next: { encoding: r.int(108), ccsid: r.int(112), format: r.string(116, 8) },
    putApplType: r.int(124),
    putApplName: r.string(128, 28),
    putDate: r.string(156, 8),
    putTime: r.string(164, 8),
  };
}

function readTransmission(r: Reader): TransmissionHeader | string {
  if (r.has(4) && !r.isStrucId(0, 'XQH ')) return 'The MQMD says a transmission header follows, and none does.';
  if (!r.has(XQH_LENGTH)) return 'The transmission header is cut off here.';
  if (!r.isStrucId(XQH_MD, 'MD  ')) return 'The transmission header has no message descriptor where it should.';
  const md = (at: number): number => XQH_MD + at;
  return {
    kind: 'xqh',
    offset: r.offset,
    length: XQH_LENGTH,
    remoteQueue: r.string(8, 48),
    remoteQmgr: r.string(56, 48),
    original: {
      report: r.int(md(8)),
      msgType: r.int(md(12)),
      expiry: r.int(md(16)),
      feedback: r.int(md(20)),
      priority: r.int(md(40)),
      persistence: r.int(md(44)),
      msgId: Buffer.from(r.bytes(md(48), 24)),
      correlId: Buffer.from(r.bytes(md(72), 24)),
      backoutCount: r.int(md(96)),
      replyToQ: r.string(md(100), 48),
      replyToQMgr: r.string(md(148), 48),
      userId: r.string(md(196), 12),
      putApplType: r.int(md(272)),
      putApplName: r.string(md(276), 28),
      putDate: r.string(md(304), 8),
      putTime: r.string(md(312), 8),
    },
    next: { encoding: r.int(md(24)), ccsid: r.int(md(28)), format: r.string(md(32), 8) },
  };
}

function readRfh2(r: Reader): Rfh2Header | string {
  if (r.has(4) && !r.isStrucId(0, 'RFH ')) return 'The MQMD says an RFH2 header follows, and none does.';
  if (!r.has(RFH2_FIXED)) return 'The RFH2 header is cut off here.';
  const length = r.int(8);
  if (length < RFH2_FIXED) return `The RFH2 header says it is ${length} bytes long, which is shorter than its fixed part.`;
  if (!r.has(length)) return 'The RFH2 header is cut off here.';
  const nameValueCcsid = r.int(32);
  const folders: string[] = [];
  for (let at = RFH2_FIXED; at + 4 <= length;) {
    const size = r.int(at);
    if (size < 0 || at + 4 + size > length) return 'An RFH2 folder runs past the end of its header.';
    // NameValueData is in its own CCSID, not the message's, and is padded
    // with blanks — or, from some programs, with NULs.
    const xml = decodeCcsid(r.bytes(at + 4, size), nameValueCcsid, r.little) ?? r.bytes(at + 4, size).toString('latin1');
    folders.push(xml.replace(/[\s\0]+$/, ''));
    at += 4 + size;
  }
  return {
    kind: 'rfh2',
    offset: r.offset,
    length,
    flags: r.int(28),
    nameValueCcsid,
    folders,
    next: { encoding: r.int(12), ccsid: r.int(16), format: r.string(20, 8) },
  };
}

/** Reads a header in the encoding and CCSID the structure before it gave. */
class Reader {
  readonly little: boolean;

  constructor(private readonly data: Buffer, readonly offset: number, private readonly shape: Shape) {
    this.little = (shape.encoding & PCF.MQENC_INTEGER_MASK) === PCF.MQENC_INTEGER_REVERSED;
  }

  has(length: number): boolean {
    return this.offset + length <= this.data.length;
  }

  int(at: number): number {
    return this.little ? this.data.readInt32LE(this.offset + at) : this.data.readInt32BE(this.offset + at);
  }

  bytes(at: number, length: number): Buffer {
    return this.data.subarray(this.offset + at, this.offset + at + length);
  }

  string(at: number, length: number): string {
    const bytes = this.bytes(at, length);
    return (decodeCcsid(bytes, this.shape.ccsid, this.little) ?? bytes.toString('latin1')).replace(/[\s\0]+$/, '');
  }

  /** The eye-catcher, in ASCII or in EBCDIC, whatever the CCSID claims: it is the one thing every header has. */
  isStrucId(at: number, id: string): boolean {
    const bytes = this.bytes(at, 4);
    return bytes.equals(Buffer.from(id, 'latin1')) || bytes.equals(EBCDIC_IDS[id] ?? Buffer.alloc(0));
  }
}

const EBCDIC_IDS: Record<string, Buffer> = {
  'DLH ': Buffer.from([0xc4, 0xd3, 0xc8, 0x40]),
  'RFH ': Buffer.from([0xd9, 0xc6, 0xc8, 0x40]),
  'XQH ': Buffer.from([0xe7, 0xd8, 0xc8, 0x40]),
  'MD  ': Buffer.from([0xd4, 0xc4, 0x40, 0x40]),
};

/** One property in an RFH2 folder, by its path: `usr.Color`, `jms.Dst`. */
export interface FolderProperty {
  name: string;
  value: string;
  /** The `dt` attribute — `i4`, `boolean`, `bin.hex` — when it says one; a string otherwise. */
  type?: string;
  /** `xsi:nil="true"`: there, and null. */
  nil?: boolean;
}

/**
 * The properties in a folder's XML, flattened to their paths. RFH2 folders
 * are a narrow XML — elements, a `dt` attribute, text, no mixed content — so
 * this reads that much and no more; what does not parse is left for the view
 * to show as the XML it is.
 */
export function folderProperties(xml: string): FolderProperty[] | undefined {
  const properties: FolderProperty[] = [];
  const stack: { name: string; type?: string; nil?: boolean; text: string; children: number }[] = [];
  const token = /<([^>]*)>|([^<]+)/g;
  for (let match = token.exec(xml); match; match = token.exec(xml)) {
    const [, tag, text] = match;
    if (text !== undefined) {
      if (stack.length === 0) {
        if (text.trim()) return undefined;
        continue;
      }
      stack[stack.length - 1]!.text += text;
      continue;
    }
    const inner = tag!.trim();
    if (inner.startsWith('?') || inner.startsWith('!')) continue;
    if (inner.startsWith('/')) {
      const closed = stack.pop();
      if (!closed || closed.name !== inner.slice(1).trim()) return undefined;
      if (closed.children === 0 && stack.length > 0) {
        properties.push(property([...stack.map((s) => s.name), closed.name], closed.text, closed.type, closed.nil));
      }
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1).trim() : inner;
    const name = body.split(/\s/, 1)[0] ?? '';
    if (!name) return undefined;
    const type = /\bdt\s*=\s*(["'])(.*?)\1/.exec(body)?.[2];
    const nil = /\bxsi:nil\s*=\s*(["'])true\1/.test(body);
    if (stack.length > 0) stack[stack.length - 1]!.children += 1;
    if (selfClosing) {
      if (stack.length > 0) properties.push(property([...stack.map((s) => s.name), name], '', type, nil));
      continue;
    }
    stack.push({ name, type, nil, text: '', children: 0 });
  }
  return stack.length === 0 ? properties : undefined;
}

function property(path: string[], text: string, type: string | undefined, nil: boolean | undefined): FolderProperty {
  return {
    name: path.join('.'),
    value: unescapeXml(text),
    ...(type ? { type } : {}),
    ...(nil ? { nil } : {}),
  };
}

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}

const SHORT: Record<Header['kind'], string> = { dlh: 'DLH', rfh2: 'RFH2', xqh: 'XQH' };

/** `MQDEAD › MQHRF2 › MQSTR`, short: `DLH › RFH2 › MQSTR`. What the Format column shows. */
export function formatChain(parsed: ParsedMessage): string {
  const names = parsed.headers.map((h) => SHORT[h.kind]);
  return [...names, parsed.payload.format.trim()].filter(Boolean).join(' › ');
}
