import { aligned, boundary, type Item, type Layout } from './copybook';
import { decodeEbcdic, printable } from './ebcdic';

/**
 * One record's bytes read through a copybook layout.
 *
 * A field whose bytes are not what its picture says — spaces in a packed
 * field, a zone that is not F in the middle of a zoned number — is shown as
 * its hex and marked, never as a best guess. Those are the fields someone
 * opened the record to find, and File Manager's habit of flagging them is the
 * part of it people miss most.
 */

export interface Cell {
  text: string;
  /** Why the bytes do not fit the field; `text` is then their hex. */
  invalid?: string;
}

/** One item of one record, at its place in that record. */
export interface FieldRow {
  item: Item;
  /** 0 for the record itself, 1 for what is directly under it, and so on. */
  depth: number;
  /** Name with subscripts: `AMOUNT(2)`. */
  label: string;
  /** Bytes from the start of the record; undefined when the field is not there. */
  start?: number;
  length: number;
  /** Elementary items only. Undefined when the field is absent from this record. */
  cell?: Cell;
  /**
   * Not in this record: an occurrence past the OCCURS DEPENDING ON count, or a
   * field that would start or end past the record's last byte.
   */
  absent?: 'count' | 'short';
}

/**
 * Every item of the layout, groups included, in the order of the record.
 *
 * The elementary rows come out in the same order and number as `columns()`
 * gives them, tables at their largest, so the table view can take the cells
 * as they are and an absent occurrence keeps its column empty.
 */
export function decodeRecord(layout: Layout, record: Uint8Array, codepage: string): FieldRow[] {
  const rows: FieldRow[] = [];
  /** Numeric fields read so far, by name: what OCCURS DEPENDING ON looks up. */
  const counters = new Map<string, number>();

  const absentTree = (item: Item, depth: number, subscripts: number[], why: 'count' | 'short') => {
    const times = item.occurs?.max ?? 1;
    for (let i = 1; i <= times; i++) {
      const here = item.occurs ? [...subscripts, i] : subscripts;
      rows.push({ item, depth, label: labelOf(item, here), length: item.size, absent: why });
      for (const child of item.children) absentTree(child, depth + 1, here, why);
    }
  };

  /** Lays one occurrence out from `start`; returns where it ends. */
  const one = (item: Item, start: number, depth: number, subscripts: number[]): number => {
    const label = labelOf(item, subscripts);
    if (item.children.length === 0) {
      if (start + item.size > record.length && start < record.length && item.type === 'alnum') {
        // A variable-length record cut short in its last text field: what is
        // there of the field is still the field, the blanks after it dropped.
        const cell = decodeField(item, record.subarray(start), codepage).cell;
        rows.push({ item, depth, label, start, length: record.length - start, cell });
      } else if (start + item.size > record.length) {
        rows.push({ item, depth, label, length: item.size, absent: 'short' });
      } else {
        const decoded = decodeField(item, record.subarray(start, start + item.size), codepage);
        if (decoded.value !== undefined) counters.set(item.name, decoded.value);
        rows.push({ item, depth, label, start, length: item.size, cell: decoded.cell });
      }
      return start + item.size;
    }

    const at = rows.length;
    rows.push({ item, depth, label, start, length: 0 });
    let cursor = start;
    let end = start;
    const starts = new Map<string, number>();
    for (const child of item.children) {
      let from = cursor;
      if (child.redefines) from = starts.get(child.redefines) ?? cursor;
      else if (child.sync && child.children.length === 0) from = aligned(from, boundary(child));
      const to = many(child, from, depth + 1, subscripts);
      starts.set(child.name, from);
      if (!child.redefines) cursor = to;
      end = Math.max(end, to);
    }
    rows[at]!.length = end - start;
    if (start >= record.length) {
      rows[at]!.absent = 'short';
      rows[at]!.start = undefined;
    }
    return end;
  };

  /** Every occurrence of an item, as many as this record has. */
  const many = (item: Item, start: number, depth: number, subscripts: number[]): number => {
    if (!item.occurs) return one(item, start, depth, subscripts);
    const { min, max, dependingOn } = item.occurs;
    const counted = dependingOn !== undefined ? counters.get(dependingOn) : undefined;
    const times = counted === undefined ? max : Math.max(min, Math.min(max, counted));
    let cursor = start;
    for (let i = 1; i <= max; i++) {
      const here = [...subscripts, i];
      if (i > times) {
        rows.push({ item, depth, label: labelOf(item, here), length: item.size, absent: 'count' });
        for (const child of item.children) absentTree(child, depth + 1, here, 'count');
      } else {
        cursor = one(item, cursor, depth, here);
      }
    }
    return cursor;
  };

  many(layout.root, 0, 0, []);
  return rows;
}

/** The cells of the table view: the elementary rows, in column order. */
export function tableCells(rows: FieldRow[]): (Cell | undefined)[] {
  return rows.filter((row) => row.item.children.length === 0).map((row) => row.cell);
}

/** Subscripted inside any table, as the item would be named in a program: `AMOUNT(2)`. */
function labelOf(item: Item, subscripts: number[]): string {
  return subscripts.length > 0 ? `${item.name}(${subscripts.join(',')})` : item.name;
}

/* ------------------------------------------------------------------ */
/* fields                                                              */
/* ------------------------------------------------------------------ */

/**
 * One elementary field's bytes as text. `value` is there for the integers a
 * table count can come from, and only for those.
 */
export function decodeField(item: Item, bytes: Uint8Array, codepage: string): { cell: Cell; value?: number } {
  switch (item.type) {
    case 'zoned': return numeric(zoned(bytes, item), item, bytes);
    case 'packed': return numeric(packed(bytes), item, bytes);
    case 'binary': return numeric(binary(bytes, item.signed), item, bytes);
    case 'float': return { cell: { text: hexFloat(bytes) } };
    case 'national': return { cell: { text: printable(utf16(bytes)).replace(/ +$/, '') } };
    case 'hex': return { cell: { text: hex(bytes) } };
    default: return { cell: { text: printable(decodeEbcdic(bytes, codepage)).replace(/ +$/, '') } };
  }
}

interface Digits { digits: string; negative: boolean }

function numeric(result: Digits | string, item: Item, bytes: Uint8Array): { cell: Cell; value?: number } {
  if (typeof result === 'string') return { cell: { text: hex(bytes), invalid: result } };
  const text = decimal(result.digits, result.negative, item.scale);
  return {
    cell: { text },
    value: item.scale === 0 ? Number(text) : undefined,
  };
}

/**
 * Zoned decimal. Every byte but the sign's carries x'F' in its zone; the sign
 * is the zone of the first or last byte — C, A, E or F for plus, D or B for
 * minus — or, with SIGN SEPARATE, a byte of its own: '+' x'4E' or '-' x'60'.
 */
function zoned(bytes: Uint8Array, item: Item): Digits | string {
  let body = bytes;
  let negative = false;
  let signAt = -1;
  if (item.signed && item.sign?.separate) {
    const sign = item.sign.leading ? bytes[0]! : bytes[bytes.length - 1]!;
    if (sign === 0x60) negative = true;
    else if (sign !== 0x4e) return `Invalid sign byte x'${hex([sign])}': a separate sign is '+' or '-'.`;
    body = item.sign.leading ? bytes.subarray(1) : bytes.subarray(0, bytes.length - 1);
  } else {
    // Unsigned fields are read the same way: a program that moved a signed
    // value into one leaves its sign there, and hiding it would hide the bug.
    signAt = item.signed && item.sign?.leading ? 0 : bytes.length - 1;
  }
  let digits = '';
  for (let at = 0; at < body.length; at++) {
    const byte = body[at]!;
    const zone = byte >> 4;
    const digit = byte & 0x0f;
    if (digit > 9) return `Not zoned decimal: x'${hex(bytes)}'.`;
    if (at === signAt) {
      const sign = signOf(zone);
      if (sign === undefined) return `Not zoned decimal: x'${hex(bytes)}'.`;
      negative = sign;
    } else if (zone !== 0x0f) {
      return `Not zoned decimal: x'${hex(bytes)}'.`;
    }
    digits += String(digit);
  }
  return { digits, negative };
}

/** Packed decimal: two digits a byte, the last nibble the sign. */
function packed(bytes: Uint8Array): Digits | string {
  let digits = '';
  for (let at = 0; at < bytes.length; at++) {
    const byte = bytes[at]!;
    const high = byte >> 4;
    const low = byte & 0x0f;
    if (high > 9) return `Not packed decimal: x'${hex(bytes)}'.`;
    digits += String(high);
    if (at < bytes.length - 1) {
      if (low > 9) return `Not packed decimal: x'${hex(bytes)}'.`;
      digits += String(low);
    } else {
      const sign = signOf(low);
      if (sign === undefined) return `Not packed decimal: x'${hex(bytes)}' has no sign nibble.`;
      return { digits, negative: sign };
    }
  }
  return `Not packed decimal: the field is empty.`;
}

/** Plus is A, C, E or F; minus is B or D; anything else is not a sign. */
function signOf(nibble: number): boolean | undefined {
  if (nibble === 0x0a || nibble === 0x0c || nibble === 0x0e || nibble === 0x0f) return false;
  if (nibble === 0x0b || nibble === 0x0d) return true;
  return undefined;
}

/** Big-endian, two's complement when the picture has an S. Never invalid. */
function binary(bytes: Uint8Array, signed: boolean): Digits {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  if (signed && bytes.length > 0 && (bytes[0]! & 0x80) !== 0) value -= 1n << BigInt(bytes.length * 8);
  const negative = value < 0n;
  return { digits: (negative ? -value : value).toString(), negative };
}

/**
 * IBM hexadecimal floating point, which is what COMP-1 and COMP-2 are on z/OS:
 * a sign bit, a power of 16 in excess-64, and a fraction with the point in
 * front of it — not IEEE, whatever the PC would assume.
 */
function hexFloat(bytes: Uint8Array): string {
  const first = bytes[0] ?? 0;
  let fraction = 0n;
  for (const byte of bytes.subarray(1)) fraction = (fraction << 8n) | BigInt(byte);
  if (fraction === 0n) return '0';
  const bits = (bytes.length - 1) * 8;
  const value = (Number(fraction) / 2 ** bits) * 16 ** ((first & 0x7f) - 64);
  const text = String(Number(value.toPrecision(bytes.length === 4 ? 7 : 16)));
  return (first & 0x80) !== 0 ? `-${text}` : text;
}

function utf16(bytes: Uint8Array): string {
  let out = '';
  for (let at = 0; at + 1 < bytes.length; at += 2) out += String.fromCharCode((bytes[at]! << 8) | bytes[at + 1]!);
  return out;
}

/**
 * Digits as a number someone reads: no leading zeros, the point where the
 * picture's V puts it, and the zeros a trailing P stands for.
 */
export function decimal(digits: string, negative: boolean, scale: number): string {
  let text = digits.replace(/^0+/, '');
  if (scale > 0) {
    text = text.padStart(scale + 1, '0');
    text = `${text.slice(0, -scale)}.${text.slice(-scale)}`;
  } else if (text === '') {
    text = '0';
  } else if (scale < 0) {
    text += '0'.repeat(-scale);
  }
  return negative ? `-${text}` : text;
}

export function hex(bytes: Iterable<number>): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).toUpperCase().padStart(2, '0');
  return out;
}
