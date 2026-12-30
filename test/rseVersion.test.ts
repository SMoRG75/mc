import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { Session } from '@zowe/imperative';
import { ChangedOnHost } from '../src/core/errors';
import { DsProvider } from '../src/providers/dsProvider';
import { JesProvider } from '../src/providers/jesProvider';
import { UssProvider } from '../src/providers/ussProvider';
import type { Entry } from '../src/core/provider';
import type { TransferOptions } from '../src/shared/protocol';
import { rseHost } from '../src/zowe/rse';
import type { SessionManager } from '../src/zowe/sessions';

/**
 * IBM's plug-in is the user's own copy, so a stand-in is loaded from where it
 * would be: it answers as the real one's Zowe Explorer classes do, down to the
 * ETag that is the word "undefined" when the server sent none.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-rse-plugin-'));
const dir = path.join(home, 'plugins', 'installed', 'node_modules', '@ibm', 'rse-api-for-zowe-cli');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.0.0', main: 'index.js' }));
fs.writeFileSync(path.join(dir, 'index.js'), `
  const host = globalThis.mcRseTest;
  const read = async (name, options) => {
    host.reads.push(options);
    options.stream.end(host.content);
    await new Promise((resolve) => options.stream.on('finish', resolve));
    return { success: true, commandResponse: '', apiResponse: { etag: String(host.etag) } };
  };
  const write = async (buffer, name, options) => {
    // As the plug-in does, it leaves the ETag out when there is nothing to send.
    if (options.etag && buffer.length > 0 && options.etag !== host.etag) {
      throw new Error('Rest API failure with HTTP(S) status 412 Precondition Failed');
    }
    host.writes.push({ name, options, content: buffer });
    host.etag = 'after';
    return { success: true, commandResponse: '', apiResponse: { etag: host.etag } };
  };
  class Api { constructor() {} getSession() { return host.session; } }
  exports.RseRestMvsApi = class extends Api {
    async dataSet() { return { success: true, apiResponse: { items: [] } }; }
    getContents(...args) { return read(...args); }
    uploadFromBuffer(...args) { return write(...args); }
  };
  exports.RseRestUssApi = class extends Api {
    getContents(...args) { return read(...args); }
    uploadFromBuffer(...args) { return write(...args); }
    async getTag() { return host.tag; }
  };
  exports.RseRestJesApi = class extends Api {
    // The plug-in does not wait for the stream; for an older server it does not use it at all.
    async downloadSingleSpool({ stream }) { if (host.streams) { stream.write(host.content); stream.end(); } }
  };
`);
const before = process.env.ZOWE_CLI_HOME;
process.env.ZOWE_CLI_HOME = home;
after(() => {
  if (before === undefined) delete process.env.ZOWE_CLI_HOME;
  else process.env.ZOWE_CLI_HOME = before;
  fs.rmSync(home, { recursive: true, force: true });
});

interface Upload { name: string; content: Buffer; options: Record<string, unknown> }
const plugin = {
  session: new Session({ hostname: '127.0.0.1', port: 1, type: 'basic', user: 'u', password: 'p' }),
  content: Buffer.alloc(0), etag: 'first' as string | undefined, tag: '',
  streams: true, reads: [] as Record<string, unknown>[], writes: [] as Upload[],
};
(globalThis as unknown as { mcRseTest: typeof plugin }).mcRseTest = plugin;
beforeEach(() => { Object.assign(plugin, { etag: 'first', reads: [], writes: [] }); });

const sessions = {
  host: async () => rseHost('p', []),
  fileService: <T>(_session: unknown, call: () => Promise<T>) => call(),
} as unknown as SessionManager;
const settings = { pageSize: () => 10, binaryExtensions: () => [] };
const uss = new UssProvider(sessions, settings);
const ds = new DsProvider(sessions, { ...settings, defaultFilter: () => '' });
const options: TransferOptions = {
  mode: 'auto', codepage: 'IBM-277', longLines: 'abort', onConflict: 'ask', destination: '*',
};
const signal = new AbortController().signal;
const inUss = { kind: 'uss' as const, profile: 'p', path: '/u/me' };
const inLib = { kind: 'ds' as const, profile: 'p', path: 'USER.LIB' };
const file = { ref: { path: '/u/me/a', isDirectory: false }, dto: { name: 'a' } } as unknown as Entry;
const member = { ref: { kind: 'member', dsname: 'USER.LIB', member: 'A' }, dto: { name: 'A' } } as unknown as Entry;

test('over RSE, a spool file streams whole, and one the server cannot stream is not taken for empty', async () => {
  const jes = new JesProvider(sessions, { defaultOwner: () => '' });
  const at = { kind: 'jes' as const, profile: 'p', path: 'JOB1' };
  const spool = { ref: { kind: 'spool', jobname: 'A', jobid: 'JOB1', spoolId: 2, ddname: 'B' }, dto: { name: 'B' } };
  const read = async () => {
    const chunks: Buffer[] = [];
    const sink = new PassThrough();
    sink.on('data', (chunk: Buffer) => chunks.push(chunk));
    await jes.readTo(at, spool as unknown as Entry, options, sink, signal);
    return Buffer.concat(chunks);
  };
  plugin.content = Buffer.alloc(300_000, 'spool ');
  assert.deepEqual(await read(), plugin.content);
  plugin.streams = false;
  await assert.rejects(read(), /too old to stream a spool file/);
});

test('over RSE, a tagged file goes back as it was tagged, on the version it was read as', async () => {
  plugin.tag = 'ISO8859-1';
  plugin.content = Buffer.from('blå\n', 'latin1');
  const { content, version } = await uss.open(inUss, file, options, signal);
  assert.equal(content.toString('utf8'), 'blå\n');
  assert.equal(await uss.save(inUss, 'a', Buffer.from('grød\n'), options, version), 'after');
  assert.deepEqual(plugin.writes[0]!.content, Buffer.from('grød\n', 'latin1'));
  assert.deepEqual(plugin.writes[0]!.options, { binary: true, encoding: 'ISO8859-1', etag: 'first' });
});

test('over RSE, a newer version stops a save, and so does one the plug-in would not look at', async () => {
  plugin.tag = 'untagged';
  plugin.content = Buffer.from('x\n');
  for (const text of ['mine\n', '']) {
    for (const [open, save] of [
      [() => uss.open(inUss, file, options, signal), (v: object) => uss.save(inUss, 'a', Buffer.from(text), options, v)],
      [() => ds.open(inLib, member, options, signal), (v: object) => ds.save(inLib, 'A', Buffer.from(text), options, v)],
    ] as const) {
      plugin.etag = 'first';
      const { version } = await open();
      plugin.etag = 'theirs';
      await assert.rejects(save(version), ChangedOnHost);
    }
  }
  assert.deepEqual(plugin.writes, []);

  plugin.etag = undefined;
  assert.equal((await ds.open(inLib, member, options, signal)).version.etag, undefined, 'no ETag is not one');
});
