import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Session } from '@zowe/imperative';
import { UserFacingError } from '../src/core/errors';
import { DsProvider } from '../src/providers/dsProvider';
import type { SessionManager } from '../src/zowe/sessions';
import { zosmfHost } from '../src/zowe/zosApi';

/**
 * A catalog the way z/OSMF lists it: `dslevel=NAME` is a level, so it lists
 * NAME and everything under it, in name order, and no more than
 * X-IBM-Max-Items asks for.
 */
const CATALOG = [
  { dsname: 'USER.GEN.TEXT', dsorg: 'PO', recfm: 'FB', lrecl: '80' },
  { dsname: 'USER.OLD.LIB', vol: 'MIGRAT', migr: 'YES' },
  { dsname: 'USER.PRINT.OUT', dsorg: 'PS', recfm: 'VBA', lrecl: '137' },
  { dsname: 'USER.SEQ', dsorg: 'PS', recfm: 'FB', lrecl: '80' },
];

async function zosmf() {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://x');
    const level = (url.searchParams.get('dslevel') ?? '').toUpperCase();
    asked.push(level);
    const max = Number(req.headers['x-ibm-max-items'] ?? 0);
    const all = CATALOG.filter((d) => d.dsname === level || d.dsname.startsWith(`${level}.`));
    const items = max > 0 ? all.slice(0, max) : all;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ items, returnedRows: items.length }));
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
  return { ds, asked, close: () => server.close() };
}

const at = (path: string) => ({ kind: 'ds' as const, profile: 'LPAR1', path });

test('cd into a PDS lists its members', async () => {
  const host = await zosmf();
  try {
    assert.deepEqual(await host.ds.resolve(at('USER.*'), 'user.gen.text'), { location: at('USER.GEN.TEXT') });
  } finally {
    host.close();
  }
});

test('cd to a level that is no data set lists what is under it', async () => {
  const host = await zosmf();
  try {
    // USER.GEN is not there, but USER.GEN.TEXT is under it: it is not to be
    // taken for USER.GEN just because a listing of that level found something.
    assert.deepEqual(await host.ds.resolve(at(''), 'user.gen'), { location: at('USER.GEN.*') });
    assert.deepEqual(await host.ds.resolve(at(''), 'USER.PRINT'), { location: at('USER.PRINT.*') });
    assert.deepEqual(await host.ds.resolve(at(''), 'user'), { location: at('USER.*') });
    assert.ok(host.asked.every((level) => !level.includes('*')), 'looked up by name, not by filter');
  } finally {
    host.close();
  }
});

test('cd to a name with nothing at it or under it is refused, rather than an empty level', async () => {
  const host = await zosmf();
  try {
    await assert.rejects(host.ds.resolve(at('USER.*'), 'hej.du'),
      (err: unknown) => err instanceof UserFacingError && /no data set HEJ\.DU, and nothing is cataloged under it/.test(err.message));
    // A level with something under it is still fine, though the name itself is no data set.
    assert.deepEqual(await host.ds.resolve(at(''), 'user.gen'), { location: at('USER.GEN.*') });
  } finally {
    host.close();
  }
});

test('cd to a sequential or migrated data set stands on it in its level', async () => {
  const host = await zosmf();
  try {
    assert.deepEqual(await host.ds.resolve(at(''), 'USER.PRINT.OUT'),
      { location: at('USER.PRINT.*'), cursor: 'USER.PRINT.OUT' });
    assert.deepEqual(await host.ds.resolve(at(''), 'user.old.lib'),
      { location: at('USER.OLD.*'), cursor: 'USER.OLD.LIB' });
    assert.deepEqual(await host.ds.resolve(at(''), 'user.seq'),
      { location: at('USER.*'), cursor: 'USER.SEQ' });
  } finally {
    host.close();
  }
});

test('cd to a member opens its PDS on it, without asking the host', async () => {
  const host = await zosmf();
  try {
    assert.deepEqual(await host.ds.resolve(at(''), 'USER.GEN.TEXT(work4)'),
      { location: at('USER.GEN.TEXT'), cursor: 'USER.GEN.TEXT(WORK4)' });
    assert.deepEqual(host.asked, []);
    await assert.rejects(host.ds.resolve(at(''), 'USER.GEN.TEXT(9X)'), UserFacingError);
  } finally {
    host.close();
  }
});

test('cd .. goes up, and a filter is taken as it is', async () => {
  const host = await zosmf();
  try {
    assert.deepEqual(await host.ds.resolve(at('USER.GEN.TEXT'), '..'), { location: at('USER.GEN.*') });
    assert.deepEqual(await host.ds.resolve(at('USER.GEN.*'), '..'), { location: at('USER.*') });
    assert.deepEqual(await host.ds.resolve(at('USER.*'), '..'), { location: at('USER.*') }, 'nowhere above');
    assert.deepEqual(await host.ds.resolve(at('USER.*'), 'sys1.proc*'), { location: at('SYS1.PROC*') });
    assert.deepEqual(await host.ds.resolve(at('USER.GEN.TEXT'), ''), { location: at('') });
    assert.deepEqual(host.asked, []);
  } finally {
    host.close();
  }
});

test("TSO's apostrophes are dropped", async () => {
  const host = await zosmf();
  try {
    assert.deepEqual(await host.ds.resolve(at(''), "'user.gen.text'"), { location: at('USER.GEN.TEXT') });
    assert.deepEqual(await host.ds.resolve(at(''), "user'"), { location: at('USER.*') });
  } finally {
    host.close();
  }
});

test('a filter of wildcards only is refused before it reaches z/OSMF', async () => {
  const host = await zosmf();
  try {
    for (const filter of ['*', '**', '*.*', '%']) {
      await assert.rejects(host.ds.resolve(at(''), filter), UserFacingError, filter);
    }
    assert.deepEqual(host.asked, []);
  } finally {
    host.close();
  }
});
