import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Session } from '@zowe/imperative';
import { UserFacingError } from '../src/core/errors';
import { collate, DsProvider } from '../src/providers/dsProvider';
import type { SessionManager } from '../src/zowe/sessions';
import { zosmfHost } from '../src/zowe/zosApi';

const LIBRARY = 'IBMUSER.COPYLIB';
const MEMBERS = Array.from({ length: 3000 }, (_, i) => `CPY${String(i).padStart(4, '0')}`);
const DATA_SETS = ['IBMUSER.A', 'IBMUSER.COPYLIB', 'IBMUSER.PAY.DATA', 'IBMUSER.PAYROLL', 'IBMUSER.Z'];

/**
 * A z/OSMF with one library of 3000 members and a few data sets. It pages
 * with X-IBM-Max-Items and, unless `ignoreStart`, begins at `start` — which
 * RSE API, through the plug-in, never gets: it sends everything.
 */
async function zosmf(ignoreStart = false) {
  const asked: URLSearchParams[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://x');
    const max = Number(req.headers['x-ibm-max-items'] ?? 0);
    const start = ignoreStart ? null : url.searchParams.get('start');
    const page = (names: string[]) => {
      const from = start ? names.filter((n) => n >= start) : names;
      return max > 0 ? from.slice(0, max) : from;
    };
    let items: object[];
    if (url.pathname.endsWith('/member')) {
      asked.push(url.searchParams);
      const pattern = url.searchParams.get('pattern');
      const match = pattern ? new RegExp(`^${pattern.replace(/\*/g, '.*').replace(/%/g, '.')}$`) : /./;
      items = page(MEMBERS.filter((m) => match.test(m))).map((member) => ({ member }));
    } else {
      const level = url.searchParams.get('dslevel') ?? '';
      if (level === LIBRARY) {
        items = [{ dsname: LIBRARY, dsorg: 'PO', recfm: 'FB', lrecl: '80' }];
      } else {
        asked.push(url.searchParams);
        items = page(DATA_SETS).map((dsname) => ({ dsname, dsorg: 'PS' }));
      }
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ items, returnedRows: items.length }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const session = new Session({
    hostname: '127.0.0.1', port: (server.address() as AddressInfo).port,
    protocol: 'http', type: 'basic', user: 'ibmuser', password: 'p', rejectUnauthorized: false,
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

const library = { kind: 'ds' as const, profile: 'LPAR1', path: LIBRARY };
const level = { kind: 'ds' as const, profile: 'LPAR1', path: 'IBMUSER.*' };
const signal = new AbortController().signal;

test('l in a library asks z/OSMF to start at the member, a page from there', async () => {
  const host = await zosmf();
  try {
    const locate = await host.ds.locate(library, 'cpy2500');
    assert.deepEqual(locate, { from: 'CPY2500', label: 'from CPY2500' });
    const listing = await host.ds.list(library, signal, { locate });
    assert.equal(host.asked[0]!.get('start'), 'CPY2500');
    assert.equal(listing.entries[0]!.dto.name, 'CPY2500');
    assert.equal(listing.entries.length, 100);
    assert.equal(listing.truncated, true);
  } finally {
    host.close();
  }
});

test('a host that sends the whole list is cut at the member all the same, as over RSE API', async () => {
  const host = await zosmf(true);
  try {
    const locate = await host.ds.locate(library, 'CPY2500');
    const listing = await host.ds.list(library, signal, { locate, all: true });
    assert.equal(listing.entries[0]!.dto.name, 'CPY2500');
    assert.equal(listing.entries.length, 500);
  } finally {
    host.close();
  }
});

test('l with a wildcard lists only the members matching it', async () => {
  const host = await zosmf();
  try {
    const locate = await host.ds.locate(library, 'CPY29*');
    assert.deepEqual(locate, { pattern: 'CPY29*', label: 'matching CPY29*' });
    const listing = await host.ds.list(library, signal, { locate });
    assert.equal(host.asked[0]!.get('pattern'), 'CPY29*');
    assert.equal(host.asked[0]!.get('start'), null);
    assert.equal(listing.entries.length, 100);
    assert.ok(listing.entries.every((e) => e.dto.name.startsWith('CPY29')));
  } finally {
    host.close();
  }
});

test('what is not a member name is refused before anything is asked', async () => {
  const host = await zosmf();
  try {
    await assert.rejects(host.ds.locate(library, 'TOOLONGNAME'), UserFacingError);
    await assert.rejects(host.ds.locate(library, 'SYS1.MACLIB'), UserFacingError);
    assert.equal(host.asked.length, 0);
  } finally {
    host.close();
  }
});

test('in a list of data sets, l takes the qualifiers the filter fixes', async () => {
  const host = await zosmf();
  try {
    assert.equal((await host.ds.locate(level, 'pay')).from, 'IBMUSER.PAY');
    assert.equal((await host.ds.locate(level, "'IBMUSER.PAY'")).from, 'IBMUSER.PAY');
    const locate = await host.ds.locate(level, 'PAY');
    const listing = await host.ds.list(level, signal, { locate });
    assert.equal(host.asked[0]!.get('start'), 'IBMUSER.PAY');
    assert.deepEqual(listing.entries.map((e) => e.dto.name), ['IBMUSER.PAY.DATA', 'IBMUSER.PAYROLL', 'IBMUSER.Z']);
    // A wildcard there is a filter, which is cd's.
    await assert.rejects(host.ds.locate(level, 'PAY*'), UserFacingError);
  } finally {
    host.close();
  }
});

test('names are compared in the order z/OS keeps them, digits after letters', () => {
  const sorted = ['9A', 'B', '$X', 'A.B', 'AB', 'A', '#1', 'A1', 'AZ'].sort(collate);
  assert.deepEqual(sorted, ['$X', '#1', 'A', 'A.B', 'AB', 'AZ', 'A1', 'B', '9A']);
});
