import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { Session } from '@zowe/imperative';
import { isProfileInUse } from '../src/core/errors';
import type { Entry, PaneProvider } from '../src/core/provider';
import { TransferQueue, type TransferRequest } from '../src/core/transferQueue';
import { DsProvider } from '../src/providers/dsProvider';
import { UssProvider } from '../src/providers/ussProvider';
import type { PaneLocation, TransferOptions } from '../src/shared/protocol';
import { whenProfileFree } from '../src/zowe/profileInUse';
import type { SessionManager } from '../src/zowe/sessions';
import { zosmfHost } from '../src/zowe/zosApi';

/** What z/OSMF answered on Z Xplore, with status 500. */
const IN_USE = JSON.stringify({
  category: 9, rc: 8, reason: 0,
  message: 'ServletDispatcher failed - received TSO Prompt when expecting TSO_SERVLET_DISPATCHER_READY',
  details: ['ISPT036 Table in use  -/-TBOPEN issued for table ISPSPROF that is in use, ENQUEUE failed.\nREADY'],
});

interface Request { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }

/** A z/OSMF that gives `answer`'s status and body, and otherwise says yes to everything. */
async function zosmf(answer: (request: Request, nth: number) => { status: number; body: string } | undefined) {
  const requests: Request[] = [];
  const tags: Request[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    // Only for a request that came in whole: one that was stopped changes nothing on a host.
    req.on('end', () => {
      const request = {
        method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString(),
      };
      // The SDK tags a binary USS file once it is there.
      const kept = String(req.headers['content-type']).includes('json') ? tags : requests;
      kept.push(request);
      const nth = kept.filter((r) => r.method === request.method && r.url === request.url).length;
      const given = answer(request, nth);
      res.statusCode = given?.status ?? (request.method === 'GET' ? 200 : 204);
      res.end(given?.body ?? (request.method === 'GET' ? '{"items":[]}' : ''));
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
  } as unknown as SessionManager;
  const settings = { pageSize: () => 100, binaryExtensions: () => [], defaultFilter: () => '' };
  return {
    ds: new DsProvider(sessions, settings) as PaneProvider, uss: new UssProvider(sessions, settings) as PaneProvider,
    requests,
    sent: (method: string, url: string) => requests.filter((r) => r.method === method && r.url.includes(url)),
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

const LIB: PaneLocation = { kind: 'ds', profile: 'p', path: 'USER.LIB' };
const DIR: PaneLocation = { kind: 'uss', profile: 'p', path: '/u/me' };
const member = {
  ref: { kind: 'member', dsname: 'USER.LIB', member: 'A' },
  dto: { id: 'USER.LIB(A)', name: 'A', kind: 'file', cells: {} },
} as unknown as Entry;
const options = (over: Partial<TransferOptions> = {}): TransferOptions => ({
  mode: 'text', codepage: 'IBM-037', longLines: 'abort', onConflict: 'overwrite', destination: '*', ...over,
});
const signal = () => new AbortController().signal;

/** Copies `member` through the transfer queue, and answers with how that went. */
async function copy(source: PaneProvider, target: PaneProvider, targetLoc: PaneLocation, over: Partial<TransferOptions> = {}) {
  let last: { state: string; error?: string } | undefined;
  await new Promise<void>((done) => {
    new TransferQueue(() => 1, (jobs) => { last = jobs.at(-1) ?? last; }, () => setImmediate(done)).enqueue([{
      source, sourceLoc: LIB, entry: member, target, targetLoc, name: 'B', options: options(over),
    } as TransferRequest]);
  });
  // Anything still on its way to the target would arrive now.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return last;
}

test('a copy whose source cannot be read leaves the file it was to replace alone', async () => {
  // The SDK ends the stream it downloads into before it reports the error, and
  // the target took that for the end of an empty file.
  const host = await zosmf(({ method, url }) =>
    (method === 'GET' && url.includes('(A)') ? { status: 404, body: '{"message":"not there"}' } : undefined));
  try {
    for (const mode of ['binary', 'text'] as const) {
      for (const [target, loc] of [[host.uss, DIR], [host.ds, { ...LIB, path: 'OTHER.LIB' }]] as const) {
        const job = await copy(host.ds, target, loc, { mode });
        assert.equal(job?.state, 'failed', `${mode} to ${loc.kind}`);
        assert.match(job?.error ?? '', /not there/);
      }
    }
    assert.deepEqual(host.sent('PUT', '').map((r) => r.body), []);
  } finally {
    host.close();
  }
});

test('a read whose target closes halfway fails instead of hanging', async () => {
  const host = await zosmf(({ url }) => (url.includes('(A)') ? { status: 200, body: 'x'.repeat(4 << 20) } : undefined));
  try {
    const sink = new PassThrough();
    const reading = host.ds.readTo(LIB, member, options({ mode: 'binary' }), sink, signal());
    // Nobody reads from it, so by now a chunk is waiting to be taken.
    setTimeout(() => sink.destroy(), 100);
    let timer: NodeJS.Timeout | undefined;
    const hangs = new Promise((resolve) => { timer = setTimeout(() => resolve('hangs'), 5000); });
    assert.equal(await Promise.race([reading.then(() => 'read', () => 'failed'), hangs]), 'failed');
    clearTimeout(timer);
  } finally {
    host.close();
  }
});

test('a copy of an empty file is still an empty file', async () => {
  const host = await zosmf(({ method }) => (method === 'GET' ? { status: 200, body: '' } : undefined));
  try {
    assert.notEqual((await copy(host.ds, host.uss, DIR, { mode: 'binary' }))?.state, 'failed');
    assert.deepEqual(host.sent('PUT', '/fs/').map((r) => r.body), ['']);
  } finally {
    host.close();
  }
});

test('a member read while the ISPF profile was in use is read again, and arrives once', async () => {
  const host = await zosmf(({ url }, nth) => (url.includes('(A)')
    ? nth === 1 ? { status: 500, body: IN_USE } : { status: 200, body: 'the member\n' } : undefined));
  try {
    assert.equal(String(await host.ds.read(LIB, member, options(), signal())).trim(), 'the member');
    assert.equal(host.sent('GET', '(A)').length, 2);
  } finally {
    host.close();
  }
  const streamed = await zosmf(({ url }, nth) => (url.includes('(A)')
    ? nth === 1 ? { status: 500, body: IN_USE } : { status: 200, body: 'the member\n' } : undefined));
  try {
    assert.notEqual((await copy(streamed.ds, streamed.uss, DIR, { mode: 'binary' }))?.state, 'failed');
    assert.equal(streamed.sent('GET', '(A)').length, 2);
    assert.deepEqual(streamed.sent('PUT', '/fs/').map((r) => r.body), ['the member\n']);
  } finally {
    streamed.close();
  }
});

test('a write is sent again whole, and still only over the version that was opened', async () => {
  const inUseFirst = ({ method }: Request, nth: number) =>
    (method === 'PUT' && nth === 1 ? { status: 500, body: IN_USE } : undefined);
  const host = await zosmf(inUseFirst);
  try {
    await host.ds.save!(LIB, 'A', Buffer.from('edited\n'), options(), {
      etag: 'E1', stored: { encoding: 'IBM-037' },
    }, signal());
    const saves = host.sent('PUT', '(A)');
    assert.deepEqual(saves.map((r) => [r.body, r.headers['if-match']]), [['edited\n', 'E1'], ['edited\n', 'E1']]);

    // Streamed, but spooled first to check the length of its lines.
    await host.ds.writeFrom(LIB, 'C', Readable.from([Buffer.from('one\ntwo\n')]), options(), signal());
    assert.deepEqual(host.sent('PUT', '(C)').map((r) => r.body), ['one\ntwo\n', 'one\ntwo\n']);
  } finally {
    host.close();
  }
});

test('a USS save whose tagging failed is not sent again over what it has just saved', async () => {
  const host = await zosmf(({ body }) => (body.includes('chtag') ? { status: 500, body: IN_USE } : undefined));
  try {
    for (const [name, stored] of Object.entries({
      'a.txt': { binary: true, encoding: 'UTF-8' }, 'b.txt': { encoding: 'IBM-1047' }, 'c.bin': { binary: true },
    })) {
      await assert.rejects(
        host.uss.save!(DIR, name, Buffer.from('edited\n'), options(), { etag: 'E1', stored }, signal()),
        (err: unknown) => isProfileInUse(err),
      );
      assert.equal(host.sent('PUT', name).length, 1, name);
    }
  } finally {
    host.close();
  }
});

test('any other error is not tried again', async () => {
  const host = await zosmf(({ url }) => (url.includes('(A)') ? { status: 500, body: '{"message":"broken"}' } : undefined));
  try {
    await assert.rejects(host.ds.read(LIB, member, options(), signal()));
    assert.equal(host.sent('GET', '(A)').length, 1);
  } finally {
    host.close();
  }
});

test('it gives up after a few attempts, and stops at once when it is cancelled', async () => {
  const inUse = Object.assign(new Error('status 500'), { mDetails: { causeErrors: IN_USE } });
  let calls = 0;
  const call = async () => { calls += 1; throw inUse; };
  await assert.rejects(whenProfileFree(call, undefined, [1, 1]), inUse);
  assert.equal(calls, 3);

  calls = 0;
  const stop = new AbortController();
  const waiting = whenProfileFree(call, stop.signal, [60_000]);
  setTimeout(() => stop.abort(new Error('cancelled')), 10);
  await assert.rejects(waiting, /cancelled/);
  assert.equal(calls, 1);
});
