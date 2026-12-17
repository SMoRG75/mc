import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger, RestClientError, Session } from '@zowe/imperative';
import { CredentialsRefused } from '../src/core/errors';
import { DsProvider } from '../src/providers/dsProvider';
import { SessionManager } from '../src/zowe/sessions';
import { zosmfHost } from '../src/zowe/zosApi';

/**
 * A z/OSMF that only takes the password `new`, and a SessionManager whose
 * profile has whatever `profile.password` says at the moment — the way the
 * user's would after `zowe config secure`.
 */
async function zosmf(t: TestContext) {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    const auth = Buffer.from(String(req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
    res.setHeader('Content-Type', 'application/json');
    if (auth !== 'USER:new') {
      res.statusCode = 401;
      res.end(JSON.stringify({ message: 'Username or password are not valid or expired.' }));
      return;
    }
    res.end(JSON.stringify({ items: [{ dsname: 'USER.PDS', dsorg: 'PO' }], returnedRows: 1 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const profile = { password: 'old' };

  // Zowe logs the error before rethrowing it. Only the first request to this
  // server should be refused. Keep retries and all other failures visible.
  const logger = Logger.getAppLogger();
  const logError = logger.error.bind(logger);
  logger.error = (message, ...args) => {
    const error: unknown = message;
    if (error instanceof RestClientError && error.details.httpStatus === 401
      && error.details.host === '127.0.0.1' && error.details.port === port
      && requests.length === 1 && error.details.resource === requests[0]) {
      return '';
    }
    return logError(message, ...args);
  };
  t.mock.method(Logger, 'getAppLogger', () => logger);

  const sessions = new SessionManager();
  // The profile as Zowe would read it, read afresh whenever the manager asks.
  (sessions as unknown as { connect: () => Promise<unknown> }).connect = async () => ({
    profile: 'zosmf',
    host: zosmfHost(new Session({
      hostname: '127.0.0.1', port, protocol: 'http', type: 'basic',
      user: 'USER', password: profile.password, rejectUnauthorized: false,
    })),
  });
  const ds = new DsProvider(sessions, { pageSize: () => 100, binaryExtensions: () => [], defaultFilter: () => '' });
  return { ds, sessions, profile, requests, close: () => server.close() };
}

const at = (path: string) => ({ kind: 'ds' as const, profile: 'zosmf', path });
const signal = new AbortController().signal;

test('a refused password is sent once, not again by a fallback or the next listing', async (t) => {
  const host = await zosmf(t);
  try {
    await assert.rejects(host.ds.list(at('USER.*'), signal), CredentialsRefused);
    assert.equal(host.requests.length, 1, 'no second try without attributes');
    // A PDS listing asks for members and attributes at once; neither goes out.
    await assert.rejects(host.ds.list(at('USER.PDS'), signal), CredentialsRefused);
    await assert.rejects(host.ds.resolve(at('USER.*'), 'user.pds'), CredentialsRefused);
    await assert.rejects(host.ds.list(at('USER.*'), signal), CredentialsRefused);
    assert.equal(host.requests.length, 1);
  } finally {
    host.close();
  }
});

test('the first request on a PDS is the only one that goes out with a bad password', async (t) => {
  const host = await zosmf(t);
  try {
    await assert.rejects(host.ds.list(at('USER.PDS'), signal), CredentialsRefused);
    assert.equal(host.requests.length, 1, 'the attribute lookup beside it was held back');
  } finally {
    host.close();
  }
});

test('a new password in the profile goes through on the next try, without a reload', async (t) => {
  const host = await zosmf(t);
  try {
    await assert.rejects(host.ds.list(at('USER.*'), signal), CredentialsRefused);
    host.profile.password = 'new';
    const listing = await host.ds.list(at('USER.*'), signal);
    assert.deepEqual(listing.entries.map((e) => e.dto.name), ['USER.PDS']);
    assert.equal(host.requests.length, 2);

    // Restoring an old profile must not send a previously refused password again.
    host.profile.password = 'old';
    host.sessions.invalidate();
    await assert.rejects(host.ds.list(at('USER.*'), signal), CredentialsRefused);
    assert.equal(host.requests.length, 2);
  } finally {
    host.close();
  }
});

test('the message says what to do, and not the password', async (t) => {
  const host = await zosmf(t);
  try {
    const err = await host.ds.list(at('USER.*'), signal).catch((e: unknown) => e) as CredentialsRefused;
    assert.match(err.message, /z\/OSMF refused the password of USER \(profile 'zosmf'\)/);
    assert.match(err.detail ?? '', /zowe config secure/);
    assert.doesNotMatch(`${err.message}${err.detail}`, /\bold\b/);
  } finally {
    host.close();
  }
});
