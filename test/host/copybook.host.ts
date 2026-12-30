import { after, test as always } from 'node:test';
import assert from 'node:assert/strict';
import { parseCopybook } from '../../src/core/copybook';
import { decodeRecord, tableCells } from '../../src/core/recordDecode';
import type { Entry, PaneProvider } from '../../src/core/provider';
import { DsProvider } from '../../src/providers/dsProvider';
import type { PaneLocation } from '../../src/shared/protocol';
import { options, PDS, PREFIX, PROFILE, sessions, signal } from './host';

/*
 * Alt+F3's way to the records: a member written in binary, read back in
 * binary, cut at the LRECL the listing reports, and laid out by a copybook.
 * Packed and binary fields are bytes no text conversion survives, which is
 * the whole reason the view reads in binary — so they are what this writes.
 */

const test = PDS ? always : always.skip;

/** A VB library the tests may write MCT… members into; the VB test is skipped without one. */
const VB_PDS = (process.env.MC_HOST_VB_PDS ?? '').toUpperCase();
const testVb = VB_PDS ? always : always.skip;
const insideVb: PaneLocation = { kind: 'ds', profile: PROFILE, path: VB_PDS };

const ds: PaneProvider = new DsProvider(sessions, {
  pageSize: () => 1000, binaryExtensions: () => [], defaultFilter: () => '',
});
const inside: PaneLocation = { kind: 'ds', profile: PROFILE, path: PDS };
const NAME = `${PREFIX}CPYBK`;

const COPYBOOK = [
  '       01  KUNDE-REC.',
  '           05  KUNDE-NR        PIC 9(6).',
  '           05  KUNDE-NAVN      PIC X(20).',
  '           05  SALDO           PIC S9(7)V99 COMP-3.',
  '           05  ANTAL           PIC S9(4) COMP.',
  '           05  FILLER          PIC X(47).',
].join('\n');

/** 'ABC…' and digits in IBM-277; the letters and digits are the same in every page. */
const ebcdic = (text: string) => [...text].map((char) => {
  if (char === ' ') return 0x40;
  if (char >= '0' && char <= '9') return 0xf0 + Number(char);
  const at = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.indexOf(char);
  return [0xc1, 0xd1, 0xe2][Math.floor(at / 9)]! + (at % 9);
});

function record(nr: string, name: string, saldo: number[], antal: number[]): number[] {
  return [...ebcdic(nr), ...ebcdic(name.padEnd(20)), ...saldo, ...antal, ...new Array(47).fill(0x40)];
}

async function entry(): Promise<Entry> {
  const listing = await ds.list(inside, signal(), { all: true });
  const found = listing.entries.find((e) => e.dto.name === NAME);
  assert.ok(found, `${NAME} is in ${PDS}`);
  return found;
}

after(async () => {
  for (const [pds, where] of [[PDS, inside], [VB_PDS, insideVb]] as const) {
    if (!pds) continue;
    const listing = await ds.list(where, signal(), { all: true });
    const ours = listing.entries.filter((e) => e.dto.name === NAME);
    if (ours.length > 0) await ds.remove(where, ours);
  }
});

test('records written in binary come back through a copybook as they went in', async () => {
  const bytes = Buffer.from([
    ...record('000042', 'JENSEN', [0x00, 0x01, 0x23, 0x45, 0x6d], [0x00, 0x07]),
    ...record('000043', 'HANSEN', [0x00, 0x00, 0x00, 0x10, 0x0c], [0xff, 0xfe]),
  ]);
  await ds.write(inside, NAME, bytes, options({ mode: 'binary' }), signal());

  const member = await entry();
  assert.equal(ds.recordLength?.(inside, member), 80);
  assert.match(ds.recordFormat?.(inside, member) ?? '', /^F/);

  const raw = await ds.read(inside, member, options({ mode: 'binary' }), signal());
  assert.equal(raw.length, 160, 'two FB 80 records, nothing added or lost');

  const [layout] = parseCopybook(COPYBOOK);
  const cells = [0, 1].map((i) =>
    tableCells(decodeRecord(layout!, raw.subarray(i * 80, (i + 1) * 80), 'IBM-277')).map((c) => c?.text));
  assert.deepEqual(cells, [
    ['42', 'JENSEN', '-1234.56', '7', ''],
    ['43', 'HANSEN', '1.00', '-2', ''],
  ]);
});

testVb('variable-length records come back one by one, each as long as it was written', async (t) => {
  if ((await sessions.host('ds', PROFILE)).type !== 'zosmf') {
    t.skip('only z/OSMF has a record mode that hands records over one by one');
    return;
  }
  // Written as text, which every z/OSMF turns into one record a line; read in
  // record mode, which hands each one back with its length.
  const lines = ['H20261206', 'D000042JENSEN', 'D000043HANSEN & SON', 'T2'];
  await ds.write(insideVb, NAME, Buffer.from(lines.map((line) => `${line}\n`).join('')), options(), signal());

  const listing = await ds.list(insideVb, signal(), { all: true });
  const member = listing.entries.find((e) => e.dto.name === NAME);
  assert.ok(member, `${NAME} is in ${VB_PDS}`);
  assert.match(ds.recordFormat?.(insideVb, member) ?? '', /^V/);

  const records = await ds.readRecords!(insideVb, member, signal());
  assert.equal(records.varying, true);
  assert.deepEqual(Array.from({ length: records.count }, (_, i) => records.length(i)), lines.map((l) => l.length));

  const [layout] = parseCopybook([
    '01 DETAIL-REC.',
    '   05 REC-TYPE PIC X.',
    '   05 KUNDE-NR PIC 9(6).',
    '   05 KUNDE-NAVN PIC X(20).',
  ].join('\n'));
  const cells = tableCells(decodeRecord(layout!, records.at(2), 'IBM-277')).map((c) => c?.text);
  assert.deepEqual(cells, ['D', '43', 'HANSEN & SON']);
  // The header is shorter than a detail record, and ends two bytes into its last field.
  assert.deepEqual(tableCells(decodeRecord(layout!, records.at(0), 'IBM-277')).map((c) => c?.text), ['H', '202612', '06']);
});
