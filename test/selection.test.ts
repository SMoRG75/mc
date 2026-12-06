import { test } from 'node:test';
import assert from 'node:assert/strict';
import { columns, parseCopybook } from '../src/core/copybook';
import { CopybookModel } from '../src/core/copybookModel';
import { decodeEbcdic } from '../src/core/ebcdic';
import { fixedRecords } from '../src/core/records';
import { parseSelection } from '../src/core/recordSelection';
import type { Cell } from '../src/core/recordDecode';
import { UserFacingError } from '../src/core/errors';

/* ---------------------------------------------------------------- */
/* the filter, on cells                                              */
/* ---------------------------------------------------------------- */

const [LAYOUT] = parseCopybook([
  '01 CUST-REC.',
  '   05 CUST-ID      PIC 9(6).',
  '   05 CUST-NAME    PIC X(10).',
  '   05 CUST-STATUS  PIC X.',
  '   05 BALANCE      PIC S9(16)V99 COMP-3.',
  '   05 SALES        PIC S9(5) COMP-3 OCCURS 3.',
].join('\n'));
const COLUMNS = columns(LAYOUT!);

/** Cells in column order: id, name, status, balance, sales 1–3. */
const row = (...texts: (string | Cell | undefined)[]): (Cell | undefined)[] =>
  texts.map((t) => (typeof t === 'string' ? { text: t } : t));

const matches = (filter: string, cells: (Cell | undefined)[]) => parseSelection(filter, COLUMNS)!.matches(cells);

const A = row('42', 'JENSEN', 'A', '1234.50', '10', '20', '30');
const B = row('7', 'HANSEN', 'B', '-0.01', '600', '0', undefined);

test('an empty filter is every record', () => {
  assert.equal(parseSelection('  ', COLUMNS), undefined);
});

test('text compares as text, its trailing blanks ignored', () => {
  assert.ok(matches("CUST-STATUS = 'A'", A));
  assert.ok(!matches("CUST-STATUS = 'A'", B));
  assert.ok(matches("cust-name = 'JENSEN   '", A));
  assert.ok(matches("CUST-NAME CONTAINS 'NSE'", A) && matches("CUST-NAME CO 'NSE'", B));
  assert.ok(matches("CUST-NAME <> 'JENSEN'", B));
});

test('a number compares as a number, digit for digit', () => {
  assert.ok(matches('BALANCE > 1000', A));
  assert.ok(matches('BALANCE = 1234.5', A));
  assert.ok(matches('BALANCE < 0', B));
  assert.ok(matches('CUST-ID = 42', A), 'a zoned field without its leading zeros');
  assert.ok(matches('CUST-ID GE 7 AND CUST-ID LE 7', B));
  const big = row('1', '', '', '9999999999999999.99');
  assert.ok(matches('BALANCE > 9999999999999999.98', big), 'more digits than a double holds');
  assert.ok(!matches('CUST-NAME = 5', A), 'text that is no number is not equal to one');
});

test('AND binds before OR, and NOT and brackets do what they say', () => {
  assert.ok(matches("CUST-STATUS = 'B' OR CUST-STATUS = 'A' AND BALANCE > 0", A));
  assert.ok(!matches("(CUST-STATUS = 'B' OR CUST-STATUS = 'A') AND BALANCE > 9999", A));
  assert.ok(matches("NOT CUST-STATUS = 'B'", A));
  assert.ok(matches("CUST-STATUS != 'B' & BALANCE > 1", A));
  assert.ok(matches("CUST-STATUS = 'X' | CUST-ID = 7", B));
});

test('a table field without subscripts matches any occurrence; with them, that one', () => {
  assert.ok(matches('SALES > 500', B));
  assert.ok(!matches('SALES > 500', A));
  assert.ok(matches('SALES(2) = 20', A));
  assert.ok(!matches('SALES(3) = 0', B), 'an occurrence the record does not have');
});

test('a field whose bytes are not what its picture says never matches', () => {
  const bad = row('42', 'X', 'A', { text: '404040404040404040', invalid: 'Not packed decimal' });
  assert.ok(!matches('BALANCE = 0', bad));
  assert.ok(!matches('BALANCE <> 0', bad));
});

test("quotes are doubled inside a value, as in COBOL", () => {
  assert.ok(matches("CUST-NAME = 'O''HARA'", row('1', "O'HARA")));
});

test('a filter that cannot be read says where', () => {
  const fails = (filter: string, pattern: RegExp) =>
    assert.throws(() => parseSelection(filter, COLUMNS), (err: unknown) => err instanceof UserFacingError && pattern.test(err.message), filter);
  fails("CUST-STAT = 'A'", /no field CUST-STAT/);
  fails('BALANCE', /needs a comparison/);
  fails('BALANCE >', /needs a value/);
  fails("CUST-NAME = 'OPEN", /not closed/);
  fails("(CUST-ID = 1", /has no \)/);
  fails('CUST-ID = 1 CUST-ID = 2', /not understood/);
});

/* ---------------------------------------------------------------- */
/* the model: fields, filter, templates                              */
/* ---------------------------------------------------------------- */

const toEbcdic = (() => {
  const table = decodeEbcdic(Uint8Array.from({ length: 256 }, (_, i) => i), 'IBM-037');
  const back = new Map<string, number>();
  [...table].forEach((char, byte) => { if (!back.has(char)) back.set(char, byte); });
  return (text: string) => [...text].map((char) => back.get(char)!);
})();

const ORDERS = [
  '01 ORDER-REC.',
  '   05 ORDER-NO   PIC 9(4).',
  '   05 LINES.',
  '      10 STATUS  PIC X.',
  '      10 AMOUNT  PIC 9(3).',
].join('\n');

function model() {
  const data = Uint8Array.from(['0001A100', '0002B200', '0003A300', '0004C400'].flatMap(toEbcdic));
  return new CopybookModel({
    dataName: 'PROD.ORDERS', copybookName: 'ORDREC', shape: 'FB 8',
    records: fixedRecords(data, 8), notes: [], layouts: parseCopybook(ORDERS), codepage: 'IBM-037', source: ORDERS,
  });
}

const init = (view: CopybookModel) => {
  const message = view.init();
  assert.ok(message.type === 'init');
  return message;
};

test('a filter shows the records it lets through, each by its own number', () => {
  const view = model();
  const filtered = view.answer({ type: 'filter', filter: "STATUS = 'A'" });
  assert.ok(filtered?.type === 'init');
  assert.equal(filtered.records, 2);
  assert.equal(filtered.total, 4);
  const rows = view.answer({ type: 'rows', from: 0, count: 10 });
  assert.ok(rows?.type === 'rows');
  assert.equal(rows.generation, filtered.generation);
  assert.deepEqual(rows.numbers, [0, 2]);
  assert.deepEqual(rows.rows.map((r) => r[0]?.text), ['1', '3']);
  const record = view.answer({ type: 'record', index: 1 });
  assert.ok(record?.type === 'record');
  assert.equal(record.number, 2);
});

test('a filter that does not parse is reported and the one before stays', () => {
  const view = model();
  view.answer({ type: 'filter', filter: 'AMOUNT > 150' });
  const error = view.answer({ type: 'filter', filter: 'AMOUNT >' });
  assert.ok(error?.type === 'filterError');
  assert.equal(init(view).filter, 'AMOUNT > 150');
  assert.equal(init(view).records, 3);
});

test('hidden fields leave the table and the one-record view, and their empty groups with them', () => {
  const view = model();
  const shown = view.answer({ type: 'fields', hidden: ['STATUS', 'AMOUNT'] });
  assert.ok(shown?.type === 'init');
  assert.deepEqual(shown.columns.map((c) => c.label), ['ORDER-NO']);
  assert.deepEqual(shown.fields.map((f) => [f.label, f.shown]), [['ORDER-NO', true], ['STATUS', false], ['AMOUNT', false]]);
  const rows = view.answer({ type: 'rows', from: 0, count: 1 });
  assert.ok(rows?.type === 'rows');
  assert.deepEqual(rows.rows, [[{ text: '1' }]]);
  const record = view.answer({ type: 'record', index: 0 });
  assert.ok(record?.type === 'record');
  assert.deepEqual(record.fields.map((f) => f.label), ['ORDER-REC', 'ORDER-NO']);

  view.answer({ type: 'fields', hidden: ['ORDER-NO'] });
  const again = view.answer({ type: 'record', index: 0 });
  assert.ok(again?.type === 'record');
  assert.deepEqual(again.fields.map((f) => f.label), ['ORDER-REC', 'LINES', 'STATUS', 'AMOUNT']);
});

test('a template puts its fields and filter back, and says when they have changed since', () => {
  const view = model();
  view.answer({ type: 'fields', hidden: ['AMOUNT'] });
  view.answer({ type: 'filter', filter: "STATUS = 'A'" });
  const settings = view.settings();
  assert.deepEqual(settings, {
    layout: 'ORDER-REC', layouts: { 'ORDER-REC': { hidden: ['AMOUNT'], filter: "STATUS = 'A'", identify: '' } },
  });
  view.saved('OPEN');
  assert.equal(init(view).modified, false);

  view.apply('', undefined);
  assert.equal(init(view).records, 4);
  assert.equal(init(view).columns.length, 3);
  assert.equal(init(view).template, '');

  view.apply('OPEN', settings);
  assert.equal(init(view).template, 'OPEN');
  assert.equal(init(view).records, 2);
  assert.deepEqual(init(view).columns.map((c) => c.label), ['ORDER-NO', 'STATUS']);
  view.answer({ type: 'filter', filter: '' });
  assert.equal(init(view).modified, true);
});

test("a template that no longer fits the copybook is applied as far as it goes", () => {
  const view = model();
  view.apply('OLD', {
    layout: 'GONE-REC',
    layouts: {
      'GONE-REC': { hidden: [], filter: '', identify: "X = '1'" },
      'ORDER-REC': { hidden: ['NOT-THERE'], filter: "OLD-FIELD = 'X'", identify: '' },
    },
  });
  const message = init(view);
  assert.equal(message.records, 4);
  assert.equal(message.columns.length, 3);
  assert.equal(message.notes.length, 3);
  assert.match(message.notes[0]!, /is for GONE-REC too/);
  assert.match(message.notes[1]!, /OLD-FIELD/);
  assert.match(message.notes[2]!, /opens on GONE-REC/);
});

test('fields and filter stay when Alt+F3 reads the data again', () => {
  const view = model();
  view.answer({ type: 'fields', hidden: ['AMOUNT'] });
  view.answer({ type: 'filter', filter: "STATUS = 'C'" });
  const data = Uint8Array.from(['0005C500', '0006A600'].flatMap(toEbcdic));
  view.replace({
    dataName: 'PROD.ORDERS', copybookName: 'ORDREC', shape: 'FB 8',
    records: fixedRecords(data, 8), notes: [], layouts: parseCopybook(ORDERS), codepage: 'IBM-037', source: ORDERS,
  });
  const message = init(view);
  assert.equal(message.filter, "STATUS = 'C'");
  assert.equal(message.records, 1);
  assert.deepEqual(message.columns.map((c) => c.label), ['ORDER-NO', 'STATUS']);
});

/* ---------------------------------------------------------------- */
/* which layout each record is                                       */
/* ---------------------------------------------------------------- */

const BATCH = [
  '01 HEADER-REC.',
  '   05 REC-TYPE  PIC X.',
  '   05 RUN-DATE  PIC X(7).',
  '01 DETAIL-REC.',
  '   05 REC-TYPE  PIC X.',
  '   05 ACCOUNT   PIC 9(4).',
  '   05 AMOUNT    PIC 9(3).',
  '01 TRAILER-REC.',
  '   05 REC-TYPE  PIC X.',
  '   05 COUNT     PIC 9(7).',
].join('\n');

function batch() {
  // All three layouts are eight bytes: length alone cannot tell them apart.
  const data = Uint8Array.from(['H2026120', 'D0001100', 'D0002200', 'X0003300', 'D0004400', 'T0000003'].flatMap(toEbcdic));
  return new CopybookModel({
    dataName: 'PROD.BATCH', copybookName: 'BATCHREC', shape: 'FB 8',
    records: fixedRecords(data, 8), notes: [], layouts: parseCopybook(BATCH), codepage: 'IBM-037', source: BATCH,
  });
}

const choose = (view: CopybookModel, index: number) => {
  const message = view.answer({ type: 'layout', index });
  assert.ok(message?.type === 'init');
  return message;
};

const numbers = (view: CopybookModel) => {
  const rows = view.answer({ type: 'rows', from: 0, count: 100 });
  assert.ok(rows?.type === 'rows');
  return rows.numbers;
};

test('without identification every layout shows every record', () => {
  const view = batch();
  assert.equal(init(view).layoutCounts, null);
  assert.equal(choose(view, 2).records, 6);
});

test('each record is the first layout it matches, and the one left without takes the rest', () => {
  const view = batch();
  choose(view, 0);
  view.setIdentify("REC-TYPE = 'H'");
  choose(view, 2);
  view.setIdentify("REC-TYPE = 'T'");
  const message = choose(view, 1);
  assert.deepEqual(message.layoutCounts, [1, 4, 1]);
  assert.equal(message.records, 4);
  assert.equal(message.total, 6);
  assert.deepEqual(numbers(view), [1, 2, 3, 4], 'the X record too: DETAIL-REC says nothing, so it takes it');
  assert.equal(choose(view, 2).records, 1);
  assert.deepEqual(numbers(view), [5]);
});

test('records no layout claims are counted and said, not shown', () => {
  const view = batch();
  for (const [index, type] of [[0, 'H'], [1, 'D'], [2, 'T']] as const) {
    choose(view, index);
    view.setIdentify(`REC-TYPE = '${type}'`);
  }
  const message = choose(view, 1);
  assert.deepEqual(message.layoutCounts, [1, 3, 1]);
  assert.ok(message.notes.some((note) => /1 record matches no layout/.test(note)));
});

test("a layout's filter works among its own records, and each layout keeps its own", () => {
  const view = batch();
  choose(view, 0);
  view.setIdentify("REC-TYPE = 'H'");
  choose(view, 1);
  view.setIdentify("REC-TYPE = 'D'");
  view.answer({ type: 'filter', filter: 'AMOUNT >= 200' });
  view.answer({ type: 'fields', hidden: ['REC-TYPE'] });
  assert.deepEqual(numbers(view), [2, 4]);
  assert.equal(choose(view, 0).filter, '');
  const back = choose(view, 1);
  assert.equal(back.filter, 'AMOUNT >= 200');
  assert.deepEqual(back.columns.map((c) => c.label), ['ACCOUNT', 'AMOUNT']);
  assert.equal(view.identifyText(), "REC-TYPE = 'D'");
});

test('identification is checked before it is used, and kept in the template', () => {
  const view = batch();
  assert.match(view.checkIdentify("REC-TYP = 'H'")!, /no field REC-TYP/);
  assert.equal(view.checkIdentify("REC-TYPE = 'H'"), undefined);
  view.setIdentify("REC-TYPE = 'H'");
  const settings = view.settings();
  assert.deepEqual(settings.layouts['HEADER-REC'], { hidden: [], filter: '', identify: "REC-TYPE = 'H'" });

  view.apply('', undefined);
  assert.equal(init(view).layoutCounts, null);
  view.apply('BATCH', settings);
  assert.deepEqual(init(view).layoutCounts, [1, 5, 0]);
  view.saved('BATCH');
  choose(view, 2);
  assert.equal(init(view).modified, false, 'looking at another layout changes no template');
});
