import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { byteCodec, TextReader, textOf, Utf8Stream } from '../src/core/charset';
import { forEditor, measureText } from '../src/core/text';
import { TransferQueue } from '../src/core/transferQueue';
import { planCopy } from '../src/core/treeCopy';
import type { PaneProvider } from '../src/core/provider';
import { LocalProvider } from '../src/providers/localProvider';
import type { PaneLocation, TransferOptions } from '../src/shared/protocol';
import { fakeZosmf, inPage, type FakeZosmf } from './support/zosmf';

const TEXT = '//JOB\r\nBlåbærgrød ÆØÅ\r\n';
const ansi = (text: string) => Buffer.from(text, 'latin1');
const swapped = (text: string) => Buffer.from(text, 'utf16le').swap16();

const SAVED_AS: Record<string, Buffer> = {
  'UTF-8': Buffer.from(TEXT, 'utf8'),
  'UTF-8 with a byte order mark': Buffer.from(`\ufeff${TEXT}`, 'utf8'),
  'Windows-1252': ansi(TEXT),
  'UTF-16 LE': Buffer.from(`\ufeff${TEXT}`, 'utf16le'),
  'UTF-16 BE': swapped(`\ufeff${TEXT}`),
};

test('text is read the same however it was saved, and wherever the pieces are cut', () => {
  for (const [how, bytes] of Object.entries(SAVED_AS)) {
    assert.equal(textOf(bytes), TEXT, how);
    for (let cut = 0; cut <= bytes.length; cut += 1) {
      const reader = new TextReader();
      assert.equal(reader.write(bytes.subarray(0, cut)) + reader.write(bytes.subarray(cut)) + reader.end(), TEXT, `${how}, cut at ${cut}`);
    }
    const reader = new TextReader();
    let text = '';
    for (const byte of bytes) text += reader.write(Buffer.from([byte]));
    assert.equal(text + reader.end(), TEXT, `${how}, byte by byte`);
    assert.equal(reader.assumedAnsi, how === 'Windows-1252', how);
  }
  assert.equal(textOf(Buffer.alloc(0)), '');
  assert.equal(textOf(ansi('å')), 'å', 'a file that ends where a UTF-8 sequence would go on');
  assert.equal(textOf(Buffer.from('a\ufeffb')), 'a\ufeffb', 'only a mark at the start is one');
});

test('Windows-1252 has its own characters where Latin-1 has controls', () => {
  // As Node's own decoder has them, except the five it lets through.
  for (let byte = 0x80; byte < 0xa0; byte += 1) {
    const bytes = Buffer.from([byte, 0x0a]);
    if ([0x81, 0x8d, 0x8f, 0x90, 0x9d].includes(byte)) assert.throws(() => textOf(bytes), /neither valid UTF-8/);
    else assert.equal(textOf(bytes), new TextDecoder('windows-1252').decode(bytes), byte.toString(16));
  }
});

test('text that turns out broken is refused rather than replaced', async () => {
  const mixed = Buffer.concat([Buffer.from('blåbær\n'), ansi('grød\n')]);
  assert.throws(() => textOf(mixed), /neither valid UTF-8 nor Windows-1252/);
  await assert.rejects(measureText(Readable.from([mixed])), /neither valid UTF-8/);
  assert.throws(() => forEditor(ansi('grød'), 'a.txt', 'edit', false), /not UTF-8/);
  assert.deepEqual(forEditor(ansi('grød'), 'a.txt', 'view', false), ansi('grød'));
  assert.deepEqual(forEditor(ansi('grød'), 'a.zip', 'edit', true), ansi('grød'));
});

test('lines are measured in characters, whatever the encoding', async () => {
  for (const [how, bytes] of Object.entries(SAVED_AS)) {
    const shape = await measureText(Readable.from([bytes]));
    assert.deepEqual([shape?.longest, shape?.lines], [14, 2], how);
  }
});

test('ISO 8859 sets go both ways, and a character one does not have is refused', () => {
  const latin1 = byteCodec('ISO8859-1')!;
  const every = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  assert.deepEqual(latin1.encode(latin1.decode(every)), every);
  assert.equal(byteCodec('ISO8859-15')!.decode(Buffer.from([0xa4])), '€');
  assert.deepEqual(byteCodec('ISO8859-15')!.encode('€'), Buffer.from([0xa4]));
  assert.throws(() => latin1.encode('a\npris: 5 €'), /'€' in line 2 does not exist in ISO8859-1/);
  assert.equal(byteCodec('UTF-16'), undefined);
});

/* ------------------------------------------------------------------ */
/* F5 and F6, from a real folder                                       */
/* ------------------------------------------------------------------ */

test('text for USS gets LF line ends on every platform, wherever the chunks end', async () => {
  const bytes = Buffer.from('blå\r\n\r\ngrød\ra\r\r\nb\r');
  for (let size = 1; size <= bytes.length; size += 1) {
    const chunks = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size));
    const out: Buffer[] = [];
    for await (const chunk of Readable.from(chunks).pipe(new Utf8Stream())) out.push(chunk as Buffer);
    assert.equal(Buffer.concat(out).toString('utf8'), 'blå\n\ngrød\ra\r\nb\r', `in chunks of ${size}`);
  }
});

const local = new LocalProvider(() => 100);
const options: TransferOptions = {
  mode: 'auto', codepage: 'IBM-277', longLines: 'wrap', onConflict: 'overwrite', destination: '*',
};

async function copy(
  files: Record<string, Buffer>, target: PaneProvider, targetLoc: PaneLocation, move = false,
): Promise<{ from: string; problems: string[]; errors: string[] }> {
  const from = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-charset-'));
  for (const [name, bytes] of Object.entries(files)) await fs.writeFile(path.join(from, name), bytes);
  const sourceLoc: PaneLocation = { kind: 'local', profile: '', path: from };
  const signal = new AbortController().signal;
  const plan = await planCopy({
    source: local, sourceLoc, target, targetLoc, move, options, binaryExtensions: ['.zip'],
    entries: (await local.list(sourceLoc, signal)).entries,
    ask: async () => assert.fail('nothing to ask'), signal,
  });
  let errors: string[] = [];
  await new TransferQueue(
    () => 1, (jobs) => { errors = jobs.filter((j) => j.error).map((j) => `${j.label}: ${j.error}`); }, () => undefined,
  ).enqueue(plan.requests);
  return { from, problems: plan.problems, errors };
}

const targets: [string, (host: FakeZosmf) => [PaneProvider, PaneLocation], (host: FakeZosmf, name: string) => Buffer | undefined][] = [
  ['a USS directory',
    (host) => [host.uss, { kind: 'uss', profile: 'p', path: '/u/me' }],
    (host, name) => host.files[name]?.bytes],
  ['a library',
    (host) => [host.ds, { kind: 'ds', profile: 'p', path: 'USER.LIB' }],
    (host, name) => host.members[name.toUpperCase()]?.bytes],
];

for (const [where, at, stored] of targets) {
  test(`local text reaches ${where} with its characters, however it was saved`, async () => {
    for (const [how, bytes] of Object.entries(SAVED_AS)) {
      const host = await fakeZosmf({});
      try {
        const { problems, errors } = await copy({ grod: bytes }, ...at(host));
        assert.deepEqual([problems, errors], [[], []], how);
        assert.deepEqual(stored(host, 'grod'), inPage('IBM-277', TEXT.replace(/\r/g, '')), how);
      } finally {
        host.close();
      }
    }
  });

  test(`a move to ${where} keeps a file it cannot convert, and sends none of it`, async () => {
    const host = await fakeZosmf({ uss: { grod: { bytes: inPage('IBM-277', 'old') } }, members: { GROD: { bytes: inPage('IBM-277', 'old') } } });
    try {
      const mixed = Buffer.concat([Buffer.from('blåbær\n'), ansi('grød\n')]);
      const { from, problems } = await copy({ grod: mixed, fine: Buffer.from('ok\n') }, ...at(host), true);
      assert.equal(problems.length, 1);
      assert.match(problems[0]!, /^grod: The text is neither valid UTF-8/);
      assert.deepEqual(stored(host, 'grod'), inPage('IBM-277', 'old'));
      assert.deepEqual(await fs.readdir(from), ['grod'], 'the other file moved');
      assert.deepEqual(await fs.readFile(path.join(from, 'grod')), mixed);
    } finally {
      host.close();
    }
  });
}

test('binary files, and copies from disk to disk, are not converted', async () => {
  const host = await fakeZosmf({});
  try {
    const bytes = Buffer.concat([Buffer.from('\ufeff'), ansi('\u0081å')]);
    await copy({ 'a.zip': bytes }, host.uss, { kind: 'uss', profile: 'p', path: '/u/me' });
    assert.deepEqual(host.files['a.zip']?.bytes, bytes);

    const to = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-charset-to-'));
    const { problems } = await copy({ 'a.txt': bytes }, local, { kind: 'local', profile: '', path: to });
    assert.deepEqual(problems, []);
    assert.deepEqual(await fs.readFile(path.join(to, 'a.txt')), bytes);
  } finally {
    host.close();
  }
});
