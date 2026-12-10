/**
 * A message's properties as text to edit, and back: what F4 on a message opens
 * and what Ctrl+S puts. The properties are the ones in the message's first
 * MQRFH2 — the queue manager hands every property back in one, as mc asks it
 * to — and saving rewrites that header, or adds one, or takes it away, and
 * leaves every other byte of the message as it was.
 *
 * Free of `ibmmq`, like the rest of what the pane shows, so it can be tested.
 */
import { UserFacingError } from '../core/errors';
import { decodeEbcdic } from '../core/ebcdic';
import { ebcdicPage } from './codepages';
import {
  FORMAT_RFH2, NEXT_FIELDS, folderProperties, parseHeaders, type FolderProperty, type Header, type Rfh2Header,
  type Shape,
} from './headers';
import { PCF } from './pcf';

/** The `dt` types an RFH2 property can have, and `null` for one with no value. */
const TYPES = ['string', 'boolean', 'i1', 'i2', 'i4', 'i8', 'int', 'r4', 'r8', 'bin.hex', 'null'] as const;
type PropertyType = (typeof TYPES)[number];

const INTEGER_RANGES: Record<string, [bigint, bigint]> = {
  i1: [-(2n ** 7n), 2n ** 7n - 1n],
  i2: [-(2n ** 15n), 2n ** 15n - 1n],
  i4: [-(2n ** 31n), 2n ** 31n - 1n],
  int: [-(2n ** 31n), 2n ** 31n - 1n],
  i8: [-(2n ** 63n), 2n ** 63n - 1n],
};

/** A segment of a property's name: an XML element name without dots or colons. */
const SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

const UTF8 = 1208;
const RFH2_FIXED = 36;

/**
 * The text F4 opens: a comment that says what saving does, then one property
 * to a line — name, type, value — in the order the header has them.
 */
export function renderProperties(
  where: { qmgr: string; queue: string; position: number; msgId: string }, body: Buffer, md: Shape,
): string {
  const parsed = parseHeaders(body, md);
  const rfh2 = parsed.headers.find((h): h is Rfh2Header => h.kind === 'rfh2');
  const rows: [string, string, string][] = [];
  const kept: string[] = [];
  for (const xml of rfh2?.folders ?? []) {
    const properties = folderProperties(xml);
    if (!properties) {
      kept.push(xml);
      continue;
    }
    for (const p of properties) {
      rows.push(p.nil ? [p.name, 'null', ''] : [p.name, p.type ?? 'string', showValue(p.value)]);
    }
  }
  const lines = [
    `# Properties of message ${where.position} on ${where.queue} at ${where.qmgr}, MsgId x'${where.msgId}'`,
    '#',
    '# One property to a line: its name, its type and its value. Ctrl+S gets the',
    '# message off the queue and puts it back with these properties, in one unit',
    '# of work. It keeps its MsgId, CorrelId and body, and goes to the back of the',
    '# queue among messages of its priority; who put it, and when, become you and now.',
    '#',
    `# Types: ${TYPES.filter((t) => t !== 'int').join(', ')}. A value with blanks at`,
    '# either end, or none at all, goes in double quotes, as in JSON.',
  ];
  if (parsed.problem) {
    lines.push('#', `# ${parsed.problem} Saving is refused while it is.`);
  }
  if (rfh2 && parsed.headers.filter((h) => h.kind === 'rfh2').length > 1) {
    lines.push('#', '# These are the properties of the first of its RFH2 headers; the others are kept as they are.');
  }
  for (const xml of kept) lines.push('#', `# Kept as it is, not being plain properties: ${xml}`);
  lines.push('');
  if (rows.length === 0) {
    lines.push('# This message has no properties. Add a line, as: usr.Color  string  red');
    return `${lines.join('\n')}\n`;
  }
  const nameWidth = Math.max(...rows.map(([name]) => name.length));
  const typeWidth = Math.max(...rows.map(([, type]) => type.length));
  for (const [name, type, value] of rows) {
    lines.push(`${name.padEnd(nameWidth)}  ${value === '' && type === 'null' ? type : `${type.padEnd(typeWidth)}  ${value}`}`.trimEnd());
  }
  return `${lines.join('\n')}\n`;
}

/** A value as it goes on its line: bare, unless it needs quotes to survive the trip. */
function showValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value === '' || /^\s|\s$|^"|[\u0000-\u001f]/.test(value) ? JSON.stringify(value) : value;
}

/**
 * The properties in the text F4 opened, after the user has had it. Every
 * mistake is refused with its line, before anything is put: a message half
 * rewritten is worse than one not rewritten at all.
 */
export function parseProperties(text: string): FolderProperty[] {
  const properties: FolderProperty[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const at = `Line ${index + 1}`;
    const match = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (!match) throw new UserFacingError(`${at}: a property needs a name, a type and a value, as usr.Color  string  red.`);
    const [, name, typeText, valueText = ''] = match;
    const segments = name!.split('.');
    if (segments.length < 2 || !segments.every((s) => SEGMENT.test(s))) {
      // VS Code shows a failed save's message and nothing else, so the way
      // out goes in the message itself.
      throw new UserFacingError(
        `${at}: '${name}' is not a property name, which is a folder and a name with a dot between, as usr.Color.`,
        'Each part starts with a letter or _ and holds letters, digits, _ and -.',
      );
    }
    const type = typeText!.toLowerCase() as PropertyType;
    if (!TYPES.includes(type)) {
      throw new UserFacingError(`${at}: '${typeText}' is not a property type — those are ${TYPES.join(', ')}.`);
    }
    // Property names are case-sensitive in MQ, as element names are in XML.
    if (seen.has(name!)) throw new UserFacingError(`${at}: ${name} is there twice.`);
    seen.add(name!);
    if (type === 'null') {
      if (valueText.trim()) throw new UserFacingError(`${at}: a null property has no value.`);
      properties.push({ name: name!, value: '', nil: true });
      return;
    }
    let value = valueText;
    if (value.startsWith('"')) {
      try {
        value = JSON.parse(value) as string;
      } catch {
        throw new UserFacingError(`${at}: the quoted value is not closed, or not quoted as in JSON.`);
      }
      if (typeof value !== 'string') throw new UserFacingError(`${at}: the quoted value is not a string.`);
    }
    checkValue(at, type, value);
    properties.push({ name: name!, value, ...(type === 'string' ? {} : { type }) });
  });
  // A name cannot be a property and the folder of another at once: usr.a and usr.a.b.
  for (const p of properties) {
    const prefix = `${p.name}.`;
    const inside = properties.find((q) => q.name.startsWith(prefix));
    if (inside) throw new UserFacingError(`${p.name} is a property, so ${inside.name} cannot be inside it.`);
  }
  return properties;
}

function checkValue(at: string, type: PropertyType, value: string): void {
  const range = INTEGER_RANGES[type];
  if (range) {
    let n: bigint | undefined;
    try {
      n = /^[+-]?\d+$/.test(value) ? BigInt(value) : undefined;
    } catch {
      n = undefined;
    }
    if (n === undefined || n < range[0] || n > range[1]) {
      throw new UserFacingError(`${at}: ${type} is a whole number from ${range[0]} to ${range[1]}, and '${value}' is not one.`);
    }
  } else if (type === 'r4' || type === 'r8') {
    if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value) || !Number.isFinite(Number(value))) {
      throw new UserFacingError(`${at}: ${type} is a number, and '${value}' is not one.`);
    }
  } else if (type === 'boolean') {
    if (!/^(true|false|1|0)$/i.test(value)) throw new UserFacingError(`${at}: a boolean is true or false.`);
  } else if (type === 'bin.hex') {
    if (!/^([0-9a-fA-F]{2})*$/.test(value)) {
      throw new UserFacingError(`${at}: bin.hex is bytes in hex, two digits each, and '${value}' is not.`);
    }
  }
}

/** A message with its properties rewritten, and the MQMD shape to put it with. */
export interface Rewritten {
  body: Buffer;
  shape: Shape;
  /** False when the properties are the ones it had: nothing to put. */
  changed: boolean;
}

/**
 * `body` with its first RFH2 holding `properties` and nothing else changed.
 * A folder whose properties are as they were keeps its XML byte for byte;
 * one that changed is written anew. No properties left takes the RFH2 away;
 * properties on a message without one put an RFH2 in front of its payload,
 * or in front of its IMS or CICS bridge header. Either way the structure
 * before it — the MQMD, a header, or the MQMD inside a transmission header —
 * is told what now follows it.
 */
export function rewriteProperties(body: Buffer, md: Shape, properties: readonly FolderProperty[]): Rewritten {
  const parsed = parseHeaders(body, md);
  if (parsed.problem) {
    throw new UserFacingError("This message's headers cannot be read to the end, so its properties are not rewritten.", parsed.problem);
  }
  const index = parsed.headers.findIndex((h) => h.kind === 'rfh2');
  const rfh2 = index < 0 ? undefined : parsed.headers[index] as Rfh2Header;
  const folders = newFolders(rfh2?.folders ?? [], properties);
  const shape: Shape = { ...md, format: md.format.trim() };

  if (rfh2) {
    if (folders.length === rfh2.folders.length && folders.every((xml, i) => xml === rfh2.folders[i])) {
      return { body, shape, changed: false };
    }
    const before = index === 0 ? shape : parsed.headers[index - 1]!.next;
    const head = body.subarray(0, rfh2.offset);
    const tail = body.subarray(rfh2.offset + rfh2.length);
    if (folders.length === 0) {
      const out = Buffer.concat([head, tail]);
      return { body: out, shape: tellPrevious(out, parsed.headers, index, shape, rfh2.next), changed: true };
    }
    const header = encodeRfh2(before, rfh2.next, rfh2.flags, folders);
    return { body: Buffer.concat([head, header, tail]), shape, changed: true };
  }

  if (folders.length === 0) return { body, shape, changed: false };
  // A new RFH2 goes after any dead-letter or transmission header, right in
  // front of the payload — or of a bridge header, which the bridge reads
  // straight before the data it describes, and would hand an RFH2 behind it
  // to IMS or CICS as part of the request.
  const bridge = parsed.headers.findIndex((h) => h.kind === 'iih' || h.kind === 'cih');
  const place = bridge < 0 ? parsed.headers.length : bridge;
  const at = bridge < 0 ? parsed.payload.offset : parsed.headers[bridge]!.offset;
  const ahead = place === 0 ? shape : parsed.headers[place - 1]!.next;
  const payload: Shape = { format: ahead.format, ccsid: ahead.ccsid, encoding: ahead.encoding };
  // The RFH2 is written in the CCSID the structure before it names: the
  // payload's, if that is EBCDIC or ASCII-like, and UTF-8 otherwise — 'RFH '
  // has no business in UTF-16.
  const own: Shape = {
    format: FORMAT_RFH2,
    ccsid: ebcdicPage(payload.ccsid) || asciiLike(payload.ccsid) ? payload.ccsid : UTF8,
    encoding: payload.encoding,
  };
  const header = encodeRfh2(own, payload, 0, folders);
  const out = Buffer.concat([body.subarray(0, at), header, body.subarray(at)]);
  return { body: out, shape: tellPrevious(out, parsed.headers, place, shape, own), changed: true };
}

/**
 * Tells the structure in front of position `index` in the chain what follows
 * it now: the MQMD, which is returned, or the header before, patched in place
 * in `out` — in the encoding and CCSID the structure before *that* gave it.
 */
function tellPrevious(out: Buffer, headers: Header[], index: number, md: Shape, next: Shape): Shape {
  if (index === 0) return next;
  const previous = headers[index - 1]!;
  const fields = NEXT_FIELDS[previous.kind];
  const before = index === 1 ? md : headers[index - 2]!.next;
  const little = littleEndian(before.encoding);
  const o = previous.offset;
  writeInt(out, o + fields.encoding, next.encoding, little);
  writeInt(out, o + fields.ccsid, next.ccsid, little);
  fixedChars(next.format, 8, before.ccsid).copy(out, o + fields.format);
  return md;
}

/**
 * The folders the RFH2 will hold, in order: each one as it was where its
 * properties are unchanged, rewritten where they changed, gone where none are
 * left; folders that are not plain properties kept as they are; and folders
 * that are new, last, in the order they were first named.
 */
function newFolders(original: readonly string[], properties: readonly FolderProperty[]): string[] {
  const byFolder = new Map<string, FolderProperty[]>();
  for (const p of properties) {
    const folder = p.name.slice(0, p.name.indexOf('.'));
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder)!.push(p);
  }
  const out: string[] = [];
  const done = new Set<string>();
  for (const xml of original) {
    const had = folderProperties(xml);
    if (!had) {
      out.push(xml);
      continue;
    }
    const name = folderName(xml);
    const now = byFolder.get(name) ?? [];
    done.add(name);
    if (now.length === 0) continue;
    out.push(sameProperties(had, now) ? xml : folderXml(name, now, openingTag(xml)));
  }
  for (const [folder, now] of byFolder) {
    if (done.has(folder)) continue;
    out.push(folderXml(folder, now));
  }
  return out;
}

function folderName(xml: string): string {
  return /^\s*<([^\s/>]+)/.exec(xml)?.[1] ?? '';
}

/** `<myapp content='properties'>`: a folder's start tag, attributes and all, kept when its properties are rewritten. */
function openingTag(xml: string): string | undefined {
  return /^\s*(<[^>]*[^/>]>|<[^\s/>]+>)/.exec(xml)?.[1];
}

/**
 * The folders MQ knows to hold properties. Any other is read as properties
 * only with `content='properties'` on it, which the queue manager writes on
 * the folders it makes for names like `myapp.Region` — without it, such a
 * folder is data in the header, invisible to an application with a handle.
 */
const PROPERTY_FOLDERS = new Set(['usr', 'jms', 'mcd', 'mq', 'mqext', 'mqps', 'psc', 'pscr', 'mq_usr']);

function sameProperties(a: readonly FolderProperty[], b: readonly FolderProperty[]): boolean {
  const norm = (p: FolderProperty): string => JSON.stringify([
    p.name, p.nil ? '' : p.value, p.nil ? 'null' : (p.type ?? 'string'),
  ]);
  return a.length === b.length && a.every((p, i) => norm(p) === norm(b[i]!));
}

interface XmlNode {
  name: string;
  property?: FolderProperty;
  children: XmlNode[];
}

/** `<usr><Color>red</Color><Count dt="i4">3</Count></usr>`, from the folder's properties. */
function folderXml(folder: string, properties: readonly FolderProperty[], open?: string): string {
  const root: XmlNode = { name: folder, children: [] };
  for (const p of properties) {
    let node = root;
    const path = p.name.split('.').slice(1);
    path.forEach((segment, i) => {
      let child = node.children.find((c) => c.name === segment && !c.property);
      if (!child || i === path.length - 1) {
        child = { name: segment, children: [], ...(i === path.length - 1 ? { property: p } : {}) };
        node.children.push(child);
      }
      node = child;
    });
  }
  const write = (node: XmlNode): string => {
    const p = node.property;
    if (p?.nil) return `<${node.name} xsi:nil="true"/>`;
    if (p) {
      const dt = p.type && p.type !== 'string' ? ` dt="${p.type}"` : '';
      return `<${node.name}${dt}>${escapeXml(p.value)}</${node.name}>`;
    }
    return `<${node.name}>${node.children.map(write).join('')}</${node.name}>`;
  };
  const start = open ?? (PROPERTY_FOLDERS.has(folder) ? `<${folder}>` : `<${folder} content='properties'>`);
  return `${start}${root.children.map(write).join('')}</${folder}>`;
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * An RFH2: the fixed part in the encoding and CCSID of the structure before
 * it, then each folder in UTF-8, padded with blanks to a multiple of four.
 */
function encodeRfh2(before: Shape, next: Shape, flags: number, folders: readonly string[]): Buffer {
  const little = littleEndian(before.encoding);
  const data = folders.map((xml) => {
    const bytes = Buffer.from(xml, 'utf8');
    const padded = Buffer.alloc(Math.ceil(bytes.length / 4) * 4, 0x20);
    bytes.copy(padded);
    return padded;
  });
  const length = RFH2_FIXED + data.reduce((sum, d) => sum + 4 + d.length, 0);
  const out = Buffer.alloc(length);
  fixedChars('RFH ', 4, before.ccsid).copy(out, 0);
  writeInt(out, 4, 2, little);
  writeInt(out, 8, length, little);
  writeInt(out, 12, next.encoding, little);
  writeInt(out, 16, next.ccsid, little);
  fixedChars(next.format, 8, before.ccsid).copy(out, 20);
  writeInt(out, 28, flags, little);
  writeInt(out, 32, UTF8, little);
  let at = RFH2_FIXED;
  for (const d of data) {
    writeInt(out, at, d.length, little);
    d.copy(out, at + 4);
    at += 4 + d.length;
  }
  return out;
}

function littleEndian(encoding: number): boolean {
  return (encoding & PCF.MQENC_INTEGER_MASK) === PCF.MQENC_INTEGER_REVERSED;
}

function writeInt(out: Buffer, at: number, value: number, little: boolean): void {
  if (little) out.writeInt32LE(value, at);
  else out.writeInt32BE(value, at);
}

/** CCSIDs whose letters, digits and blank are where ASCII has them. */
function asciiLike(ccsid: number): boolean {
  return [367, 437, 819, 850, 912, 923, 1208, 1250, 1251, 1252, 5348].includes(ccsid);
}

/** A blank-padded MQCHAR field — a StrucId or a Format — in ASCII, or in EBCDIC where `ccsid` is. */
function fixedChars(text: string, length: number, ccsid: number): Buffer {
  const padded = text.padEnd(length, ' ').slice(0, length);
  const page = ebcdicPage(ccsid);
  if (!page) return Buffer.from(padded, 'latin1');
  const table = encoderFor(page);
  return Buffer.from([...padded].map((ch) => table.get(ch) ?? 0x40));
}

const encoders = new Map<string, Map<string, number>>();

function encoderFor(page: string): Map<string, number> {
  let table = encoders.get(page);
  if (!table) {
    table = new Map();
    for (let byte = 255; byte >= 0; byte -= 1) table.set(decodeEbcdic(Uint8Array.of(byte), page), byte);
    encoders.set(page, table);
  }
  return table;
}
