import { test } from 'node:test';
import assert from 'node:assert/strict';
import { columns, parseCopybook, picture, typeCode, type Item } from '../src/core/copybook';
import { decimal, decodeField, decodeRecord, tableCells } from '../src/core/recordDecode';
import { decodeEbcdic } from '../src/core/ebcdic';
import { UserFacingError } from '../src/core/errors';

/** Text to IBM-037 bytes, by reversing the decoder's own table. */
const toEbcdic = (() => {
  const table = decodeEbcdic(Uint8Array.from({ length: 256 }, (_, i) => i), 'IBM-037');
  const back = new Map<string, number>();
  [...table].forEach((char, byte) => { if (!back.has(char)) back.set(char, byte); });
  return (text: string) => Uint8Array.from([...text].map((char) => back.get(char)!));
})();

const bytes = (...values: number[]) => Uint8Array.from(values);
const join = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

/** Reference format: sequence numbers, indicator in column 7, code from 8. */
const CUSTOMER = [
  '000100*  CUSTOMER MASTER RECORD                                          CUSTREC ',
  '000200 01  CUSTOMER-REC.                                                 CUSTREC ',
  '000300     05  CUST-ID             PIC 9(6).                             CUSTREC ',
  '000400     05  CUST-NAME           PIC X(20).                            CUSTREC ',
  '000500     05  CUST-BALANCE        PIC S9(7)V99 COMP-3.                  CUSTREC ',
  '000600     05  CUST-STATUS         PIC X.                                CUSTREC ',
  '000700         88  ACTIVE          VALUE \'A\'.                            CUSTREC ',
  '000800     05  CUST-ORDERS         PIC S9(4) COMP.                       CUSTREC ',
  '000900     05  FILLER              PIC X(3).                             CUSTREC ',
].join('\n');

const field = (layout: { root: Item }, name: string): Item => {
  const find = (item: Item): Item | undefined =>
    item.name === name ? item : item.children.map(find).find(Boolean);
  const found = find(layout.root);
  assert.ok(found, `no field ${name}`);
  return found;
};

test('a reference-format copybook gives offsets and sizes', () => {
  const [layout, ...rest] = parseCopybook(CUSTOMER);
  assert.equal(rest.length, 0);
  assert.equal(layout!.name, 'CUSTOMER-REC');
  assert.equal(layout!.size, 6 + 20 + 5 + 1 + 2 + 3);
  assert.deepEqual(
    columns(layout!).map((c) => [c.label, c.item.offset, c.item.size, typeCode(c.item)]),
    [
      ['CUST-ID', 0, 6, 'ZD'],
      ['CUST-NAME', 6, 20, 'AN'],
      ['CUST-BALANCE', 26, 5, 'PD'],
      ['CUST-STATUS', 31, 1, 'AN'],
      ['CUST-ORDERS', 32, 2, 'BI'],
      ['FILLER', 34, 3, 'AN'],
    ],
  );
});

test('a free-format copybook without an 01 is wrapped in one named after it', () => {
  const [layout] = parseCopybook([
    '05 ORDER-NO PIC X(8).',
    '05 ORDER-DATE.',
    '   10 YY PIC 99.',
    '   10 MM PIC 99. *> month',
    '05 AMOUNT PIC 9(5)V99.',
  ].join('\n'), 'ordrec');
  assert.equal(layout!.name, 'ORDREC');
  assert.equal(layout!.size, 8 + 4 + 7);
  assert.equal(field(layout!, 'MM').offset, 10);
  assert.deepEqual(columns(layout!).map((c) => c.qualified)[2], 'MM OF ORDER-DATE OF ORDREC');
});

test('a group usage is handed down to the items under it', () => {
  const [layout] = parseCopybook([
    '01 REC.',
    '   05 AMOUNTS COMP-3.',
    '      10 A PIC S9(5).',
    '      10 B PIC S9(3)V99.',
  ].join('\n'));
  assert.equal(field(layout!, 'A').type, 'packed');
  assert.equal(field(layout!, 'A').size, 3);
  assert.equal(field(layout!, 'B').offset, 3);
});

test('REDEFINES starts at the item it redefines and takes no room of its own', () => {
  const [layout] = parseCopybook([
    '01 REC.',
    '   05 KEY-AREA PIC X(10).',
    '   05 KEY-PARTS REDEFINES KEY-AREA.',
    '      10 KEY-BRANCH PIC X(4).',
    '      10 KEY-NUMBER PIC 9(6).',
    '   05 REST PIC X(5).',
  ].join('\n'));
  assert.equal(field(layout!, 'KEY-PARTS').offset, 0);
  assert.equal(field(layout!, 'KEY-NUMBER').offset, 4);
  assert.equal(field(layout!, 'REST').offset, 10);
  assert.equal(layout!.size, 15);
});

test('OCCURS unrolls into one column per occurrence', () => {
  const [layout] = parseCopybook([
    '01 REC.',
    '   05 MONTHS OCCURS 3 TIMES.',
    '      10 SALES PIC S9(5) COMP-3.',
    '      10 UNITS PIC 9(3).',
  ].join('\n'));
  assert.equal(layout!.size, 3 * (3 + 3));
  assert.deepEqual(columns(layout!).map((c) => [c.label, c.offset]), [
    ['SALES(1)', 0], ['UNITS(1)', 3], ['SALES(2)', 6], ['UNITS(2)', 9], ['SALES(3)', 12], ['UNITS(3)', 15],
  ]);
});

test('SIGN SEPARATE takes a byte and SYNC aligns a binary item', () => {
  const [layout] = parseCopybook([
    '01 REC.',
    '   05 A PIC S9(3) SIGN LEADING SEPARATE.',
    '   05 B PIC S9(9) COMP SYNC.',
  ].join('\n'));
  assert.equal(field(layout!, 'A').size, 4);
  assert.equal(field(layout!, 'B').offset, 4);
  const [unsynced] = parseCopybook('01 REC.\n 05 A PIC X.\n 05 B PIC S9(9) COMP SYNC.');
  assert.equal(field(unsynced!, 'B').offset, 4);
  assert.equal(unsynced!.size, 8);
});

test('several 01-levels are several layouts', () => {
  const layouts = parseCopybook([
    '01 HEADER-REC.',
    '   05 REC-TYPE PIC X.',
    '   05 RUN-DATE PIC X(8).',
    '01 DETAIL-REC.',
    '   05 REC-TYPE PIC X.',
    '   05 AMOUNT PIC 9(8).',
  ].join('\n'));
  assert.deepEqual(layouts.map((l) => [l.name, l.size]), [['HEADER-REC', 9], ['DETAIL-REC', 9]]);
});

test('VALUE clauses, 88-levels and periods inside pictures are read past', () => {
  const [layout] = parseCopybook([
    '01 REC.',
    "   05 TITLE PIC X(10) VALUE 'A. B, C'.",
    '      88 EMPTY VALUE SPACES.',
    '   05 PRICE PIC ZZ,ZZ9.99.',
    '   05 COUNTER PIC 9(3) VALUE ZERO.',
  ].join('\n'));
  assert.deepEqual(columns(layout!).map((c) => [c.label, c.item.size]), [
    ['TITLE', 10], ['PRICE', 9], ['COUNTER', 3],
  ]);
});

test('pictures: repeats, scale and P', () => {
  assert.deepEqual(picture('S9(7)V99'), { category: 'numeric', positions: 9, digits: 9, scale: 2, signed: true });
  assert.equal(picture('9(3)PPP').scale, -3);
  assert.equal(picture('PP99').scale, 4);
  assert.equal(picture('X(30)').positions, 30);
  assert.equal(picture('ZZ9.99CR').category, 'edited');
  assert.equal(picture('ZZ9.99CR').positions, 8);
});

test('mistakes are reported with the line they are on', () => {
  assert.throws(() => parseCopybook('01 REC.\n   05 A PICTUR X.'), (err: unknown) =>
    err instanceof UserFacingError && /line 2/.test(err.message));
  assert.throws(() => parseCopybook('01 REC.\n   05 A.'), /A has no PICTURE/);
  assert.throws(() => parseCopybook('       COPY OTHER.'), /copies another one/);
  assert.throws(() => parseCopybook('just some text'), UserFacingError);
});

/* ---------------------------------------------------------------- */
/* decoding                                                          */
/* ---------------------------------------------------------------- */

const item = (source: string): Item => columns(parseCopybook(`01 R.\n 05 F ${source}.`)[0]!)[0]!.item;
const text = (source: string, data: Uint8Array) => decodeField(item(source), data, 'IBM-037').cell;

test('zoned decimal, signed and not', () => {
  assert.deepEqual(text('PIC 9(5)', toEbcdic('00123')), { text: '123' });
  assert.deepEqual(text('PIC S9(3)V99', bytes(0xf1, 0xf2, 0xf3, 0xf4, 0xd5)), { text: '-123.45' });
  assert.deepEqual(text('PIC S9(3)', bytes(0xf1, 0xf2, 0xc3)), { text: '123' });
  assert.deepEqual(text('PIC S9(3) SIGN LEADING', bytes(0xd1, 0xf2, 0xf3)), { text: '-123' });
  assert.deepEqual(text('PIC S9(3) SIGN TRAILING SEPARATE', bytes(0xf1, 0xf2, 0xf3, 0x60)), { text: '-123' });
  assert.deepEqual(text('PIC 9V99', toEbcdic('005')), { text: '0.05' });
});

test('spaces in a numeric field are flagged and shown as hex', () => {
  const cell = text('PIC 9(3)', toEbcdic('   '));
  assert.equal(cell.text, '404040');
  assert.match(cell.invalid!, /zoned/);
  const packedCell = text('PIC S9(5) COMP-3', toEbcdic('   '));
  assert.equal(packedCell.text, '404040');
  assert.ok(packedCell.invalid);
});

test('packed decimal', () => {
  assert.deepEqual(text('PIC S9(7)V99 COMP-3', bytes(0x00, 0x01, 0x23, 0x45, 0x6d)), { text: '-1234.56' });
  assert.deepEqual(text('PIC 9(3) COMP-3', bytes(0x12, 0x3f)), { text: '123' });
  assert.deepEqual(text('PIC S9(4) COMP-3', bytes(0x00, 0x00, 0x0c)), { text: '0' });
});

test('binary, signed and unsigned, up to eight bytes', () => {
  assert.deepEqual(text('PIC S9(4) COMP', bytes(0xff, 0xfe)), { text: '-2' });
  assert.deepEqual(text('PIC 9(4) COMP', bytes(0xff, 0xfe)), { text: '65534' });
  assert.deepEqual(text('PIC S9(7)V99 COMP-5', bytes(0x00, 0x01, 0xe2, 0x40)), { text: '1234.56' });
  assert.deepEqual(
    text('PIC S9(18) COMP', bytes(0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)),
    { text: '9223372036854775807' },
  );
});

test('COMP-1 and COMP-2 are IBM hexadecimal floating point', () => {
  // 1.0 is x'41100000': 16^1 * 1/16.
  assert.deepEqual(text('COMP-1', bytes(0x41, 0x10, 0x00, 0x00)), { text: '1' });
  assert.deepEqual(text('COMP-2', bytes(0xc2, 0x76, 0xa0, 0, 0, 0, 0, 0)), { text: '-118.625' });
});

test('characters are decoded in the view codepage and trailing blanks dropped', () => {
  assert.deepEqual(text('PIC X(8)', toEbcdic('ABC     ')), { text: 'ABC' });
  assert.deepEqual(text('PIC X(3)', bytes(0xc1, 0x00, 0xc2)), { text: 'A.B' });
});

test('decimal places and leading zeros', () => {
  assert.equal(decimal('000', false, 2), '0.00');
  assert.equal(decimal('12', true, 3), '-0.012');
  assert.equal(decimal('7', false, -3), '7000');
  assert.equal(decimal('000', false, -3), '0');
});

test('a record decodes into the table cells, in column order', () => {
  const [layout] = parseCopybook(CUSTOMER);
  const record = join(
    toEbcdic('000042'),
    toEbcdic('JENSEN & SØN'.padEnd(20).replace('Ø', 'O')),
    bytes(0x00, 0x00, 0x12, 0x34, 0x5c),
    toEbcdic('A'),
    bytes(0x00, 0x07),
    toEbcdic('   '),
  );
  assert.deepEqual(tableCells(decodeRecord(layout!, record, 'IBM-037')).map((c) => c?.text), [
    '42', 'JENSEN & SON', '123.45', 'A', '7', '',
  ]);
});

test('OCCURS DEPENDING ON shows only the occurrences the record has', () => {
  const [layout] = parseCopybook([
    '01 REC.',
    '   05 N PIC 9.',
    '   05 ITEMS OCCURS 1 TO 3 DEPENDING ON N.',
    '      10 CODE PIC X(2).',
    '   05 TRAILER PIC X.',
  ].join('\n'));
  assert.ok(layout!.variable);
  const rows = decodeRecord(layout!, toEbcdic('2AABBZ'), 'IBM-037');
  assert.deepEqual(tableCells(rows).map((c) => c?.text), ['2', 'AA', 'BB', undefined, 'Z']);
  assert.equal(rows.find((r) => r.label === 'TRAILER')!.start, 5);
  assert.equal(rows.find((r) => r.label === 'ITEMS(3)')!.absent, 'count');
});

test('a short record leaves the fields past its end empty', () => {
  const [layout] = parseCopybook('01 R.\n 05 A PIC X(2).\n 05 B PIC X(4).');
  const rows = decodeRecord(layout!, toEbcdic('AB'), 'IBM-037');
  assert.deepEqual(tableCells(rows).map((c) => c?.text), ['AB', undefined]);
  assert.equal(rows.find((r) => r.label === 'B')!.absent, 'short');
});

test('a text field a record ends inside shows what there is of it', () => {
  const [layout] = parseCopybook('01 R.\n 05 A PIC X(2).\n 05 B PIC X(10).\n 05 C PIC 9(3).');
  const rows = decodeRecord(layout!, toEbcdic('ABCDE'), 'IBM-037');
  assert.deepEqual(tableCells(rows).map((c) => c?.text), ['AB', 'CDE', undefined]);
  assert.equal(rows.find((r) => r.label === 'B')!.length, 3);
});
