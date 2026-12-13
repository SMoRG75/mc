import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { Session } from '@zowe/imperative';
import { UserFacingError } from '../src/core/errors';
import type { NewFile } from '../src/core/provider';
import { measureText } from '../src/core/text';
import { planCopy } from '../src/core/treeCopy';
import { DsProvider } from '../src/providers/dsProvider';
import { LocalProvider } from '../src/providers/localProvider';
import type { TransferOptions } from '../src/shared/protocol';
import type { SessionManager } from '../src/zowe/sessions';
import { zosmfHost } from '../src/zowe/zosApi';

const signal = new AbortController().signal;
const filter = { kind: 'ds' as const, profile: 'LPAR1', path: 'USER.*' };
const options = (over: Partial<TransferOptions> = {}): TransferOptions => ({
  mode: 'text', codepage: 'IBM-277', longLines: 'abort', onConflict: 'ask', destination: '*', ...over,
});

const chunks = (...parts: string[]) => Readable.from(parts.map((p) => Buffer.from(p, 'utf8')));

test('lines are counted the way records are, however the text arrives', async () => {
  assert.deepEqual(await measureText(chunks('ab\r', '\ncdef\n', 'g')), { longest: 4, lines: 3, bytes: 10 });
  assert.deepEqual(await measureText(chunks('æøå\n')), { longest: 3, lines: 1, bytes: 7 }, 'characters, not bytes');
  assert.deepEqual(await measureText(chunks('')), { longest: 0, lines: 0, bytes: 0 });
  assert.equal(await measureText(chunks('PK\u0000\u0003')), undefined, 'a NUL is not text');
});

test('a new data set is FB 80 when everything fits, and VB for the longest line otherwise', () => {
  const ds = new DsProvider({} as SessionManager, { pageSize: () => 1, binaryExtensions: () => [], defaultFilter: () => '' });
  const short = ds.newFile(filter, 'USER.SHORT', { longest: 80, lines: 1000, bytes: 50_000 });
  assert.equal(short?.ask, undefined, 'nothing worth asking about');
  assert.deepEqual({ ...short?.dataset, primary: undefined, secondary: undefined },
    { type: 'seq', recfm: 'FB', lrecl: 80, alcunit: 'TRK', primary: undefined, secondary: undefined });

  const long = ds.newFile(filter, 'USER.LONG', { longest: 312, lines: 10, bytes: 2000 });
  assert.equal(long?.dataset.recfm, 'VB');
  assert.equal(long?.dataset.lrecl, 316, 'four bytes of each record are its length');
  assert.match(long?.ask ?? '', /312 characters/);

  assert.equal(ds.newFile(filter, 'X', { longest: 40_000, lines: 1, bytes: 40_000 })?.dataset.lrecl, 32756);
  assert.equal(ds.newFile({ ...filter, path: 'USER.PDS' }, 'MEMBER', { longest: 312, lines: 1, bytes: 1 }), undefined,
    'a member takes the shape of its library');
});

/** A z/OSMF with one library, USER.LIB, and whatever gets allocated. */
async function zosmf() {
  const requests: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const catalog: Record<string, { dsorg: string; recfm: string; lrecl: string }> = {
    'USER.LIB': { dsorg: 'PO-E', recfm: 'FB', lrecl: '80' },
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      const url = new URL(req.url ?? '', 'http://x');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET') {
        const level = url.searchParams.get('dslevel') ?? '';
        const items = Object.entries(catalog).filter(([name]) => name === level || name.startsWith(`${level}.`))
          .map(([dsname, attrs]) => ({ dsname, ...attrs }));
        res.end(JSON.stringify({ items, returnedRows: items.length }));
        return;
      }
      const dsname = decodeURIComponent(url.pathname.replace('/zosmf/restfiles/ds/', ''));
      if (req.method === 'POST') {
        const spec = JSON.parse(body) as { dsorg: string; recfm: string; lrecl: number };
        catalog[dsname] = { dsorg: spec.dsorg, recfm: spec.recfm, lrecl: String(spec.lrecl) };
      }
      res.statusCode = 201;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const session = new Session({
    hostname: '127.0.0.1', port: (server.address() as AddressInfo).port,
    protocol: 'http', type: 'basic', user: 'user', password: 'p', rejectUnauthorized: false,
  });
  const sessions = {
    host: async () => zosmfHost(session),
    fileService: <T>(_session: unknown, call: () => Promise<T>) => call(),
  };
  const ds = new DsProvider(sessions as unknown as SessionManager, {
    pageSize: () => 100, binaryExtensions: () => [], defaultFilter: () => '',
  });
  return { ds, requests, catalog, close: () => server.close() };
}

test('a file is not written over a library, and says what to do instead', async () => {
  const host = await zosmf();
  try {
    await assert.rejects(host.ds.writeFrom(filter, 'USER.LIB', chunks('hello\n'), options(), signal),
      (err: unknown) => err instanceof UserFacingError && /USER\.LIB is a library \(PO-E\)/.test(err.message));
    assert.ok(host.requests.every((r) => r.method === 'GET'), 'nothing written');
  } finally {
    host.close();
  }
});

test('a data set the copy worked out is allocated first, and VB lines are fitted to what a record holds', async () => {
  const host = await zosmf();
  try {
    const allocate = { type: 'seq', recfm: 'VB', lrecl: 14, alcunit: 'TRK', primary: 1, secondary: 1 } as const;
    // Ten characters is all a VB 14 record holds; the eleventh would be refused.
    await host.ds.writeFrom(filter, 'user.new', chunks('0123456789\n'), options({ allocate }), signal);
    const post = host.requests.find((r) => r.method === 'POST');
    assert.ok(post, 'allocated');
    assert.equal(post.url, '/zosmf/restfiles/ds/USER.NEW');
    assert.deepEqual(
      (({ dsorg, recfm, lrecl }) => ({ dsorg, recfm, lrecl }))(JSON.parse(post.body) as Record<string, unknown>),
      { dsorg: 'PS', recfm: 'VB', lrecl: 14 },
    );
    assert.equal(host.requests.at(-1)?.method, 'PUT', 'then written');

    await assert.rejects(host.ds.writeFrom(filter, 'USER.OTHER', chunks('0123456789X\n'), options({ allocate }), signal),
      /holds 10/);
  } finally {
    host.close();
  }
});

test('a copy asks before allocating VB for a long-lined file, and takes FB 80 quietly', async () => {
  const host = await zosmf();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-newfile-'));
  try {
    await fs.writeFile(path.join(root, 'LONG.TXT'), `short\n${'X'.repeat(200)}\n`);
    await fs.writeFile(path.join(root, 'SHORT.TXT'), 'short\n');
    const local = new LocalProvider(() => 100);
    const sourceLoc = { kind: 'local' as const, profile: '', path: root };
    const listing = await local.list(sourceLoc, signal);
    const asked: { name: string; file: NewFile }[] = [];
    const plan = await planCopy({
      binaryExtensions: [],
      source: local, sourceLoc, target: host.ds, targetLoc: filter,
      entries: listing.entries, options: options({ destination: 'USER.*' }), move: false,
      ask: async () => assert.fail('nothing is there to conflict with'),
      allocate: async (name, _where, file) => {
        asked.push({ name, file });
        return { ...file.dataset, lrecl: 300 };
      },
      signal,
    });
    assert.deepEqual(asked.map((a) => a.name), ['USER.LONG.TXT']);
    assert.equal(asked[0]?.file.dataset.lrecl, 204);
    const shapes = Object.fromEntries(plan.requests.map((r) => [r.name, r.options.allocate]));
    assert.equal(shapes['USER.LONG.TXT']?.lrecl, 300, "the user's answer, not the suggestion");
    assert.equal(shapes['USER.SHORT.TXT']?.recfm, 'FB');
  } finally {
    host.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a file whose allocation is cancelled is left out, and one that is there is not shaped', async () => {
  const host = await zosmf();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-newfile-'));
  try {
    host.catalog['USER.THERE'] = { dsorg: 'PS', recfm: 'FB', lrecl: '80' };
    await fs.writeFile(path.join(root, 'LONG'), 'X'.repeat(200));
    await fs.writeFile(path.join(root, 'THERE'), 'X'.repeat(200));
    const local = new LocalProvider(() => 100);
    const sourceLoc = { kind: 'local' as const, profile: '', path: root };
    const listing = await local.list(sourceLoc, signal);
    const plan = await planCopy({
      binaryExtensions: [],
      source: local, sourceLoc, target: host.ds, targetLoc: filter,
      entries: listing.entries, options: options({ destination: 'USER.*', onConflict: 'overwrite' }), move: false,
      ask: async () => assert.fail('overwrite was chosen'),
      allocate: async () => undefined,
      signal,
    });
    assert.deepEqual(plan.requests.map((r) => [r.name, r.options.allocate]), [['USER.THERE', undefined]]);
    assert.deepEqual(plan.problems, ['LONG: its data set was not allocated.']);
  } finally {
    host.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
