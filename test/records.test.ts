import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commonestLength, fixedRecords, lengthPrefixed, rdwRecords, type Records } from '../src/core/records';
import { parseCopybook } from '../src/core/copybook';
import { CopybookModel } from '../src/core/copybookModel';
import { UserFacingError } from '../src/core/errors';

const bytes = (...values: number[]) => Uint8Array.from(values);
const all = (records: Records) => Array.from({ length: records.count }, (_, i) => [...records.at(i)]);

/** z/OSMF's record mode: four bytes of length, then the record. */
const prefixed = (...records: number[][]) => Uint8Array.from(records.flatMap((r) => [0, 0, r.length >> 8, r.length & 0xff, ...r]));
/** An RDW: two bytes of length with its own four counted, then two zeros. */
const rdw = (...records: number[][]) => Uint8Array.from(records.flatMap((r) => [(r.length + 4) >> 8, (r.length + 4) & 0xff, 0, 0, ...r]));

test('fixed-length records are cut at the LRECL, a short last one kept', () => {
  const records = fixedRecords(bytes(1, 2, 3, 4, 5), 2);
  assert.equal(records.varying, false);
  assert.deepEqual(all(records), [[1, 2], [3, 4], [5]]);
  assert.equal(records.length(2), 1);
});

test("record mode's lengths split variable records exactly", () => {
  const records = lengthPrefixed(prefixed([0xc1], [0xc2, 0xc3, 0xc4], []));
  assert.equal(records.varying, true);
  assert.deepEqual(all(records), [[0xc1], [0xc2, 0xc3, 0xc4], []]);
  assert.deepEqual([0, 1, 2].map((i) => records.length(i)), [1, 3, 0]);
});

test('a length that counts its own four bytes is read as well', () => {
  const data = Uint8Array.from([0, 0, 0, 6, 0xc1, 0xc2, 0, 0, 0, 5, 0xc3]);
  assert.deepEqual(all(lengthPrefixed(data)), [[0xc1, 0xc2], [0xc3]]);
});

test('lengths that do not add up to the data are refused, not guessed at', () => {
  assert.throws(() => lengthPrefixed(bytes(0, 0, 0, 9, 1, 2)), UserFacingError);
});

test('an empty data set is no records', () => {
  assert.equal(lengthPrefixed(new Uint8Array()).count, 0);
});

test('RDWs are recognised, and fixed records are not taken for them', () => {
  assert.deepEqual(all(rdwRecords(rdw([0xc1, 0xc2], [0xc3]))!), [[0xc1, 0xc2], [0xc3]]);
  // EBCDIC text has no x'0000' where an RDW has its zeros.
  assert.equal(rdwRecords(bytes(0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6)), undefined);
  // Nor does a length that runs past the end make records of it.
  assert.equal(rdwRecords(bytes(0, 9, 0, 0, 1)), undefined);
});

test('the commonest length is what most records have', () => {
  assert.equal(commonestLength(lengthPrefixed(prefixed([1], [1, 2], [3, 4], [5, 6]))), 2);
});

/* ---------------------------------------------------------------- */
/* the model, over variable records                                  */
/* ---------------------------------------------------------------- */

const COPYBOOK = [
  '01 HEADER-REC.',
  '   05 REC-TYPE PIC X.',
  '   05 RUN-DATE PIC X(8).',
  '01 DETAIL-REC.',
  '   05 REC-TYPE PIC X.',
  '   05 AMOUNT PIC S9(5) COMP-3.',
].join('\n');

const H = [0xc8, ...Array(8).fill(0xf1)];
const D = (packed: number[]) => [0xc4, ...packed];

function model() {
  return new CopybookModel({
    dataName: 'PROD.ORDERS', copybookName: 'ORDREC', shape: 'VB 27',
    records: lengthPrefixed(prefixed(H, D([0x00, 0x12, 0x3c]), D([0x00, 0x04, 0x5d]), D([0x00, 0x00, 0x1c]))),
    notes: [], layouts: parseCopybook(COPYBOOK), codepage: 'IBM-037', source: COPYBOOK,
  });
}

test('variable records open on the layout most of them fit, and say which do not', () => {
  const init = model().answer({ type: 'ready' });
  assert.ok(init?.type === 'init');
  assert.equal(init.layout, 1, 'DETAIL-REC: three records of four bytes against one header');
  assert.equal(init.varying, true);
  assert.equal(init.shape, 'VB 27');
  assert.deepEqual(init.notes, [
    "1 of 4 records are longer than DETAIL-REC's 4 bytes: what is past its last field is not shown.",
  ]);
});

test('rows come with each record\'s length, and a record alone with its own', () => {
  const view = model();
  const rows = view.answer({ type: 'rows', from: 0, count: 10 });
  assert.ok(rows?.type === 'rows');
  assert.deepEqual(rows.lengths, [9, 4, 4, 4]);
  assert.deepEqual(rows.rows.slice(1).map((r) => r.map((c) => c?.text)), [['D', '123'], ['D', '-45'], ['D', '1']]);

  const switched = view.answer({ type: 'layout', index: 0 });
  assert.ok(switched?.type === 'init');
  assert.deepEqual(switched.notes, [
    "3 of 4 records are shorter than HEADER-REC's 9 bytes: the fields past their end are left empty.",
  ]);
  const record = view.answer({ type: 'record', index: 0 });
  assert.ok(record?.type === 'record');
  assert.equal(record.length, 9);
  assert.deepEqual(record.fields.map((f) => [f.label, f.cell?.text]), [
    ['HEADER-REC', undefined], ['REC-TYPE', 'H'], ['RUN-DATE', '11111111'],
  ]);
});
