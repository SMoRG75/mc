import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Session } from '@zowe/imperative';
import { UserFacingError } from '../src/core/errors';
import { findEntry } from '../src/core/provider';
import { planCopy, type CopyRequest } from '../src/core/treeCopy';
import { collate, DsProvider } from '../src/providers/dsProvider';
import type { SessionManager } from '../src/zowe/sessions';
import { zosmfHost } from '../src/zowe/zosApi';

const LIBRARY = 'IBMUSER.COPYLIB';
const MEMBERS = Array.from({ length: 3000 }, (_, i) => `CPY${String(i).padStart(4, '0')}`);
const DATA_SETS = ['IBMUSER.A', 'IBMUSER.COPYLIB', 'IBMUSER.PAY.DATA', 'IBMUSER.PAYROLL', 'IBMUSER.Z'];

/** Only * and % are special in a member pattern. Track which name prefixes match so far. */
function matchesMember(name: string, pattern: string): boolean {
  const matched = Array<boolean>(name.length + 1).fill(false);
  matched[0] = true;
  for (const token of pattern) {
    if (token === '*') {
      for (let i = 1; i <= name.length; i++) matched[i] ||= matched[i - 1]!;
    } else {
      for (let i = name.length; i > 0; i--) {
        matched[i] = matched[i - 1]! && (token === '%' || token === name[i - 1]);
      }
      matched[0] = false;
    }
  }
  return matched[name.length]!;
}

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
      const members = pattern ? MEMBERS.filter((m) => matchesMember(m, pattern)) : MEMBERS;
      items = page(members).map((member) => ({ member }));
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

test('member patterns match the whole name and treat regex characters literally', () => {
  assert.ok(matchesMember('PAY$01', 'PAY$%%'));
  assert.ok(matchesMember('PAY$01', 'P*%1'));
  assert.ok(matchesMember('PAY$01', 'PAY*$01'));
  assert.ok(!matchesMember('PAY$01', 'PAY$%'));
  assert.ok(!matchesMember('PAY$01', 'PAY.01'));
  assert.ok(!matchesMember('PAY$01', 'PAY[01'));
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

test('F5/F6 cannot overwrite a sequential data set through a different filter on the same profile', async () => {
  const host = await zosmf();
  try {
    const entry = (await host.ds.list(level, signal)).entries.find((e) => e.dto.id === 'IBMUSER.PAY.DATA')!;
    const targetLoc = { ...level, path: 'IBMUSER.PAY.*' };
    const request: CopyRequest = {
      source: host.ds, sourceLoc: level, target: host.ds, targetLoc, entries: [entry],
      options: { mode: 'binary', onConflict: 'overwrite', destination: '*', codepage: 'IBM-037', longLines: 'abort' },
      ask: async () => undefined, signal, move: true, binaryExtensions: [],
    };
    const plan = await planCopy(request);
    assert.equal(plan.requests.length, 0);
    assert.match(plan.problems.join(), /onto itself/);
    const other = await planCopy({ ...request, targetLoc: { ...targetLoc, profile: 'LPAR2' } });
    assert.equal(other.requests.length, 1);
  } finally {
    host.close();
  }
});

test('an editor can reopen a located member beyond the first page by its exact id', async () => {
  const host = await zosmf();
  try {
    const locate = await host.ds.locate(library, 'CPY2500');
    const entry = (await host.ds.list(library, signal, { locate })).entries[0]!;
    const found = await findEntry(host.ds, library, entry.dto.id, signal);
    assert.equal(found?.dto.id, 'IBMUSER.COPYLIB(CPY2500)');
    assert.equal(host.asked[1]!.get('start'), 'CPY2500');
    assert.equal(await findEntry(host.ds, level, 'IBMUSER.PAY', signal), undefined, 'never open the next match');
    assert.equal((await findEntry(host.ds, level, 'IBMUSER.Z', signal))?.dto.id, 'IBMUSER.Z');
    assert.equal(await findEntry(host.ds, library, 'IBMUSER.COPYLIB(CPY9999)', signal), undefined);
  } finally {
    host.close();
  }
});
