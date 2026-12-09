import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import type * as Mq from 'ibmmq';
import type { Entry } from '../../src/core/provider';
import { mqi, mqProfile, profileConnections } from '../../src/mq/client';
import { MqProvider } from '../../src/providers/mqProvider';
import type { PaneLocation } from '../../src/shared/protocol';
import { collector, options, sessions, signal } from './host';

/*
 * The MQ provider against a real queue manager, over MQI. The pane only
 * browses; the test puts three messages of its own on MC_HOST_MQ_QUEUE with a
 * CorrelId nobody else uses, and gets exactly those off again at the end.
 */

const PROFILE = process.env.MC_HOST_MQ_PROFILE ?? '';
const QUEUE = process.env.MC_HOST_MQ_QUEUE ?? '';

const connections = profileConnections(sessions);
const mq = new MqProvider(connections, { pageSize: () => 5000, binaryExtensions: () => ['.bin'] });
const top: PaneLocation = { kind: 'mq', profile: PROFILE, path: '' };
const correlId = randomBytes(24);

const TEXT = 'Hello from the mc host test — æøå\nsecond line';
const EBCDIC = Buffer.from([0xc8, 0x85, 0x93, 0x93, 0x96]); // Hello, IBM-500
const BINARY = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x41, 0x42, 0x43, 0x00]);

/** A connection of the test's own, for what the pane cannot do yet: put and get. */
async function withQueue(openOptions: number, use: (mod: typeof Mq, q: Mq.MQObject) => void): Promise<void> {
  const mod = mqi();
  const { MQC } = mod;
  const { name, args } = await sessions.profileArgs('mq', PROFILE);
  const profile = mqProfile(name, args);
  const cno = new mod.MQCNO();
  cno.Options = MQC.MQCNO_CLIENT_BINDING;
  const cd = new mod.MQCD();
  cd.ConnectionName = `${profile.host}(${profile.port})`;
  cd.ChannelName = profile.channel;
  cno.ClientConn = cd;
  if (profile.user) {
    const csp = new mod.MQCSP();
    csp.UserId = profile.user;
    csp.Password = profile.password ?? '';
    cno.SecurityParms = csp;
  }
  const hConn = await new Promise<Mq.MQQueueManager>((resolve, reject) => {
    mod.Connx(profile.queueManager, cno, (err, h) => (err ? reject(err) : resolve(h)));
  });
  try {
    const od = new mod.MQOD();
    od.ObjectName = QUEUE;
    const q = await new Promise<Mq.MQObject>((resolve, reject) => {
      mod.Open(hConn, od, openOptions, (err, h) => (err ? reject(err) : resolve(h)));
    });
    try {
      use(mod, q);
    } finally {
      await new Promise<void>((resolve) => { mod.Close(q, 0, () => resolve()); });
    }
  } finally {
    await new Promise<void>((resolve) => { mod.Disc(hConn, () => resolve()); });
  }
}

before(async () => {
  await withQueue(mqi().MQC.MQOO_OUTPUT, (mod, q) => {
    const put = (body: Buffer, format: string, ccsid: number): void => {
      const md = new mod.MQMD();
      md.CorrelId = correlId;
      md.Format = format as Mq.MQMD['Format'];
      md.CodedCharSetId = ccsid;
      const pmo = new mod.MQPMO();
      pmo.Options = mod.MQC.MQPMO_NO_SYNCPOINT;
      mod.PutSync(q, md, pmo, body);
    };
    put(Buffer.from(TEXT, 'utf8'), 'MQSTR', 1208);
    put(EBCDIC, 'MQSTR', 500);
    put(BINARY, '', 1208);
  });
});

after(async () => {
  await withQueue(mqi().MQC.MQOO_INPUT_SHARED, (mod, q) => {
    for (;;) {
      const md = new mod.MQMD();
      md.CorrelId = correlId;
      const gmo = new mod.MQGMO();
      gmo.Options = mod.MQC.MQGMO_NO_WAIT | mod.MQC.MQGMO_NO_SYNCPOINT | mod.MQC.MQGMO_ACCEPT_TRUNCATED_MSG;
      gmo.MatchOptions = mod.MQC.MQMO_MATCH_CORREL_ID;
      let rc = 0;
      mod.GetSync(q, md, gmo, Buffer.alloc(1024), (err) => { rc = err ? err.mqrc : 0; });
      if (rc !== 0 && rc !== 2079) break;
    }
  });
  await connections.closeAll();
});

/** The test's own messages, in the order they were put. */
async function ours(): Promise<{ at: PaneLocation; entries: Entry[] }> {
  const queues = await mq.list(top, signal());
  const queue = queues.entries.find((e) => e.dto.name === QUEUE);
  assert.ok(queue, `${QUEUE} is listed`);
  const at = mq.enter(top, queue);
  assert.ok(at, `${QUEUE} opens`);
  const listing = await mq.list(at, signal());
  const mine = listing.entries.filter((e) => e.dto.id.length > 0
    && (e.ref as { message?: { md: { correlId: Buffer } } }).message?.md.correlId.equals(correlId));
  return { at, entries: mine };
}

test('the profile selector lists the mqi profile, host and all', async () => {
  const profile = (await sessions.profiles()).find((p) => p.name === PROFILE);
  assert.equal(profile?.type, 'mqi');
  assert.ok(profile?.host, 'with its host, though no Zowe schema describes the type');
});

test('the queues list, with SYSTEM.* only when asked for', async () => {
  const listing = await mq.list(top, signal());
  assert.ok(listing.entries.some((e) => e.dto.name === QUEUE), `${QUEUE} is listed`);
  assert.ok(!listing.entries.some((e) => e.dto.name.startsWith('SYSTEM.')), 'SYSTEM.* is hidden');
  const all = await mq.list(mq.applyFilter(top, { system: 'show' }), signal());
  assert.ok(all.entries.some((e) => e.dto.name === 'SYSTEM.DEFAULT.LOCAL.QUEUE'), 'and shown when asked for');
  const narrowed = await mq.list(mq.applyFilter(top, { queues: QUEUE }), signal());
  assert.deepEqual(narrowed.entries.map((e) => e.dto.name), [QUEUE]);
});

test('messages are browsed, not taken: listing twice finds them twice', async () => {
  assert.equal((await ours()).entries.length, 3);
  assert.equal((await ours()).entries.length, 3);
});

test('F3 shows text as text, EBCDIC decoded and binary in hex; the bytes come back as they were put', async () => {
  const { at, entries } = await ours();
  const [text, ebcdic, binary] = entries;
  assert.ok(text && ebcdic && binary);

  const view = (entry: Entry) => mq.read(at, entry, options({ mode: 'auto' }), signal()).then(String);
  const bytes = (entry: Entry) => mq.read(at, entry, options({ mode: 'binary' }), signal());
  assert.ok((await view(text)).endsWith(TEXT));
  assert.ok((await view(ebcdic)).endsWith('Hello'));
  assert.match(await view(binary), /Body, in hex[\s\S]*000102FF 41424300/);

  assert.deepEqual(await bytes(text), Buffer.from(TEXT, 'utf8'));
  assert.deepEqual(await bytes(ebcdic), EBCDIC);
  const sink = collector();
  await mq.readTo(at, binary, options(), sink, signal());
  assert.deepEqual(sink.bytes(), BINARY);
  assert.match(mq.describe(at, binary).name, new RegExp(`^${QUEUE.replace(/\./g, '\\.')}\\.\\d{6}\\.bin$`));
});

/** A message the test finds by its body, since a file put through F5 has no CorrelId of the test's. */
async function byBody(at: PaneLocation, body: Buffer): Promise<Entry[]> {
  const listing = await mq.list(at, signal());
  const found: Entry[] = [];
  for (const entry of listing.entries) {
    if ((await mq.read(at, entry, options({ mode: 'binary' }), signal())).equals(body)) found.push(entry);
  }
  return found;
}

test('F5 puts a file as a message — text as MQSTR in UTF-8, a binary one with no format — and F8 takes it off', async () => {
  const { at } = await ours();
  const text = Buffer.from(`mc put test ${correlId.toString('hex')} — æøå`, 'utf8');
  const bytes = Buffer.concat([Buffer.from([0, 1, 2]), correlId]);
  await mq.writeFrom(at, 'note.txt', Readable.from([text]), options({ mode: 'auto' }), signal());
  await mq.writeFrom(at, 'blob.bin', Readable.from([bytes]), options({ mode: 'auto' }), signal());

  const [put] = await byBody(at, text);
  const [blob] = await byBody(at, bytes);
  assert.ok(put && blob, 'both are on the queue');
  const md = (entry: Entry) => (entry.ref as { message: { md: { format: string; ccsid: number } } }).message.md;
  assert.equal(md(put).format.trim(), 'MQSTR');
  assert.equal(md(put).ccsid, 1208);
  assert.equal(md(blob).format.trim(), '');

  await mq.remove(at, [put, blob]);
  assert.deepEqual(await byBody(at, text), []);
  assert.deepEqual(await byBody(at, bytes), []);
  // Deleting what is already gone is not an error.
  await mq.remove(at, [put]);
});

test('a message copied from one MQ pane to another keeps its descriptor', async () => {
  const { at, entries } = await ours();
  const ebcdic = entries[1]!;
  // What the transfer queue does: one stream, the source's readTo into it and
  // the target's writeFrom out of it.
  const pipe = new PassThrough();
  await Promise.all([
    mq.readTo(at, ebcdic, options(), pipe, signal()),
    mq.writeFrom(at, 'copy', pipe, options({ mode: 'auto' }), signal()),
  ]);
  const after = (await ours()).entries;
  assert.equal(after.length, 4, 'the copy is there, with the CorrelId of the original');
  const copy = after[3]!;
  const md = (copy.ref as { message: { md: { format: string; ccsid: number; msgId: Buffer } } }).message.md;
  assert.equal(md.format.trim(), 'MQSTR');
  assert.equal(md.ccsid, 500);
  assert.ok(!md.msgId.equals((ebcdic.ref as { message: { md: { msgId: Buffer } } }).message.md.msgId), 'with a MsgId of its own');
  assert.deepEqual(await mq.read(at, copy, options({ mode: 'binary' }), signal()), EBCDIC);
});
