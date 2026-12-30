import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import type * as Mq from 'ibmmq';
import type { Entry } from '../../src/core/provider';
import { configureMqModule, mqi, mqProfile, profileConnections, resolveIbmmq } from '../../src/mq/client';
import { PCF, encodeCommand } from '../../src/mq/pcf';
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
/** A folder ibmmq was installed in as Install MQ Support does; the repository's own otherwise. */
const MODULE = process.env.MC_HOST_MQ_MODULE ?? '';
if (MODULE) configureMqModule(() => MODULE);

const connections = profileConnections(sessions);
const mq = new MqProvider(connections, { pageSize: () => 5000, binaryExtensions: () => ['.bin'] });
const top: PaneLocation = { kind: 'mq', profile: PROFILE, path: '' };
const correlId = randomBytes(24);

const TEXT = 'Hello from the mc host test — æøå\nsecond line';
const EBCDIC = Buffer.from([0xc8, 0x85, 0x93, 0x93, 0x96]); // Hello, IBM-500
const BINARY = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x41, 0x42, 0x43, 0x00]);

/** A connection of the test's own, to set things up as an application would. */
async function withQueue(
  openOptions: number, use: (mod: typeof Mq, q: Mq.MQObject, hConn: Mq.MQQueueManager) => void, queue = QUEUE,
): Promise<void> {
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
    od.ObjectName = queue;
    if (!queue) od.ObjectType = MQC.MQOT_Q_MGR;
    const q = await new Promise<Mq.MQObject>((resolve, reject) => {
      mod.Open(hConn, od, openOptions, (err, h) => (err ? reject(err) : resolve(h)));
    });
    try {
      use(mod, q, hConn);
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

/** Gets every message with the test's CorrelId off `queue`. */
function sweep(mod: typeof Mq, q: Mq.MQObject): void {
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
}

/** The queue manager's dead-letter queue, or empty when it has none. */
async function deadLetterQueue(): Promise<string> {
  let name = '';
  await withQueue(mqi().MQC.MQOO_INQUIRE, (mod, q) => {
    mod.Inq(q, [new mod.MQAttr(mod.MQC.MQCA_DEAD_LETTER_Q_NAME)], (err, attrs) => {
      if (!err) name = String(attrs[0]?.value ?? '').trim();
    });
  }, '');
  return name;
}

after(async () => {
  await withQueue(mqi().MQC.MQOO_INPUT_SHARED, sweep);
  const dlq = await deadLetterQueue();
  if (dlq) await withQueue(mqi().MQC.MQOO_INPUT_SHARED, sweep, dlq);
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

test('ibmmq is the one installed where mc.mq.modulePath says, when the test is given one', (t) => {
  if (!MODULE) {
    t.skip('MC_HOST_MQ_MODULE names no folder ibmmq was installed in; the repository\'s own is used');
    return;
  }
  const where = resolveIbmmq(MODULE);
  assert.ok(where, `ibmmq is installed in ${MODULE}`);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  assert.equal(mqi(), require(where), 'and it is the one the panes use');
});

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
  const filename = mq.describe(at, binary).name;
  assert.equal(filename.slice(0, QUEUE.length), QUEUE);
  assert.match(filename.slice(QUEUE.length), /^\.\d{6}\.bin$/);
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

test('a dead letter shows why it died and its properties, and goes back onto a queue without its header', async (t) => {
  const dlq = await deadLetterQueue();
  if (!dlq) {
    t.skip('the queue manager has no dead-letter queue');
    return;
  }
  // A genuine dead letter: a message with a property, asking for a confirm-on-
  // arrival report with its full data to a reply queue that is not there.
  // Getting it makes the queue manager send the report, which can only go to
  // the dead-letter queue — with a DLH the queue manager wrote itself.
  await withQueue(mqi().MQC.MQOO_OUTPUT | mqi().MQC.MQOO_INPUT_SHARED, (mod, q, hConn) => {
    const { MQC } = mod;
    let handle: Mq.HMSG | undefined;
    mod.CrtMh(hConn, new mod.MQCMHO(), (err, mh) => { if (!err) handle = mh; });
    mod.SetMp(hConn, handle!, new mod.MQSMPO(), 'Color', new mod.MQPD(), 'red');
    const md = new mod.MQMD();
    md.Format = MQC.MQFMT_STRING;
    md.CodedCharSetId = 1208;
    md.CorrelId = correlId;
    md.Report = MQC.MQRO_COA_WITH_FULL_DATA | MQC.MQRO_PASS_CORREL_ID;
    md.ReplyToQ = 'MC.HOST.TEST.NO.SUCH.REPLY';
    const pmo = new mod.MQPMO();
    pmo.Options = MQC.MQPMO_NO_SYNCPOINT;
    pmo.OriginalMsgHandle = handle!;
    mod.PutSync(q, md, pmo, 'dead letter from the mc host test');
    const got = new mod.MQMD();
    got.MsgId = md.MsgId;
    const gmo = new mod.MQGMO();
    gmo.Options = MQC.MQGMO_NO_WAIT | MQC.MQGMO_NO_SYNCPOINT | MQC.MQGMO_ACCEPT_TRUNCATED_MSG;
    gmo.MatchOptions = MQC.MQMO_MATCH_MSG_ID;
    mod.GetSync(q, got, gmo, Buffer.alloc(1024), () => undefined);
  });

  const atDlq: PaneLocation = { ...top, path: `queue=${dlq}` };
  const dead = (await mq.list(atDlq, signal())).entries.find((e) =>
    (e.ref as { message: { md: { correlId: Buffer } } }).message.md.correlId.equals(correlId));
  assert.ok(dead, `the report is on ${dlq}`);
  assert.equal(dead.dto.cells.format, 'DLH › RFH2 › MQSTR');
  assert.match(dead.dto.cells.data ?? '', /^UNKNOWN_OBJECT_NAME → MC\.HOST\.TEST\.NO\.SUCH\.REPLY: dead letter/);
  const page = String(await mq.read(atDlq, dead, options({ mode: 'auto' }), signal()));
  assert.match(page, /^Reason\s+MQRC_UNKNOWN_OBJECT_NAME \(2085\)$/m);
  assert.match(page, /^  usr\.Color  red$/m);

  // F6 onto the test's queue, as the transfer queue does it: the header comes
  // off, the properties and the text stay.
  const { at } = await ours();
  const pipe = new PassThrough();
  await Promise.all([
    mq.readTo(atDlq, dead, options(), pipe, signal()),
    mq.writeFrom(at, 'replay', pipe, options({ mode: 'auto' }), signal()),
  ]);
  await mq.remove(atDlq, [dead]);
  const replayed = (await ours()).entries.find((e) => e.dto.cells.format === 'RFH2 › MQSTR');
  assert.ok(replayed, 'it is back on a queue, as RFH2 › MQSTR');
  assert.match(String(await mq.read(at, replayed, options({ mode: 'auto' }), signal())), /^  usr\.Color  red$/m);
});

test('F3 lays out a JSON body, and an XML one by what its RFH2 says it is', async () => {
  const json = `{"order":42,"test":"${correlId.toString('hex')}","lines":[{"sku":"A-1","qty":2}]}`;
  const xml = `<order id="42"><test>${correlId.toString('hex')}</test><line sku="A-1"/></order>`;
  await withQueue(mqi().MQC.MQOO_OUTPUT, (mod, q, hConn) => {
    const { MQC } = mod;
    const put = (body: string, domain?: string): void => {
      const pmo = new mod.MQPMO();
      pmo.Options = MQC.MQPMO_NO_SYNCPOINT;
      if (domain) {
        // What a JMS client or a broker writes into the mcd folder; the
        // queue manager hands it back as an RFH2 because mc asks for one.
        let handle: Mq.HMSG | undefined;
        mod.CrtMh(hConn, new mod.MQCMHO(), (err, mh) => { if (!err) handle = mh; });
        mod.SetMp(hConn, handle!, new mod.MQSMPO(), 'mcd.Msd', new mod.MQPD(), domain);
        pmo.OriginalMsgHandle = handle!;
      }
      const md = new mod.MQMD();
      md.Format = MQC.MQFMT_STRING;
      md.CodedCharSetId = 1208;
      md.CorrelId = correlId;
      mod.PutSync(q, md, pmo, body);
    };
    put(json);
    put(xml, 'xmlnsc');
  });

  const { at, entries } = await ours();
  const page = async (needle: string): Promise<string> => {
    for (const entry of entries) {
      const text = String(await mq.read(at, entry, options({ mode: 'auto' }), signal()));
      if (text.includes(needle)) return text;
    }
    assert.fail(`no message holds ${needle}`);
  };
  const jsonPage = await page('"order": 42');
  assert.match(jsonPage, /Body, laid out as JSON/);
  assert.match(jsonPage, /^ {6}"sku": "A-1",$/m);

  const xmlPage = await page('<order id="42">');
  assert.match(xmlPage, /^  mcd\.Msd  xmlnsc$/m);
  assert.match(xmlPage, /Body, laid out as XML — MQSTR, CCSID 1208/);
  assert.match(xmlPage, /^  <line sku="A-1"\/>$/m);

  // F5 still copies the bytes as they were put, not the layout.
  const xmlEntry = entries.find((e) => (e.dto.cells.data ?? '').startsWith('<order'));
  assert.ok(xmlEntry);
  const sink = collector();
  await mq.readTo(at, xmlEntry, options(), sink, signal());
  assert.ok(sink.bytes().toString('utf8').endsWith(xml));
});

test('F4 edits a message\'s properties: Ctrl+S replaces it, same MsgId and body, in one unit of work', async () => {
  const body = `properties test ${correlId.toString('hex')}`;
  await withQueue(mqi().MQC.MQOO_OUTPUT, (mod, q, hConn) => {
    const { MQC } = mod;
    let handle: Mq.HMSG | undefined;
    mod.CrtMh(hConn, new mod.MQCMHO(), (err, mh) => { if (!err) handle = mh; });
    mod.SetMp(hConn, handle!, new mod.MQSMPO(), 'Color', new mod.MQPD(), 'red');
    const pmo = new mod.MQPMO();
    pmo.Options = MQC.MQPMO_NO_SYNCPOINT;
    pmo.OriginalMsgHandle = handle!;
    const md = new mod.MQMD();
    md.Format = MQC.MQFMT_STRING;
    md.CodedCharSetId = 1208;
    md.CorrelId = correlId;
    md.Priority = 7;
    mod.PutSync(q, md, pmo, body);
  });

  const find = async (): Promise<{ at: PaneLocation; entry: Entry; count: number }> => {
    const { at, entries } = await ours();
    const entry = entries.find((e) => (e.dto.cells.data ?? '').includes('properties test'));
    assert.ok(entry, 'the message is on the queue');
    return { at, entry, count: entries.length };
  };
  const form = mq.editForm;
  const before = await find();
  const entryId = before.entry.dto.id;
  assert.match(form.name(before.at, before.entry), /\.properties$/);
  const text = await form.read(before.at, before.entry, signal());
  assert.match(text, /^usr\.Color {2}string {2}red$/m);

  await form.write(
    before.at, before.entry,
    text.replace(/red$/m, 'blue').concat(['usr.Count  i4  5', 'myapp.Region  string  EMEA', ''].join(String.fromCharCode(10))),
    signal(),
  );
  const after = await find();
  assert.equal(after.count, before.count, 'replaced, not added to');
  assert.equal(after.entry.dto.id, entryId, 'it keeps its MsgId and CorrelId');
  const md = (after.entry.ref as { message: { md: { priority: number; msgId: Buffer } } }).message.md;
  assert.equal(md.priority, 7);
  const page = String(await mq.read(after.at, after.entry, options({ mode: 'auto' }), signal()));
  assert.match(page, /^  usr\.Color  blue$/m);
  assert.match(page, /^  usr\.Count  5  \(i4\)$/m);
  assert.ok(page.endsWith(body), 'the body is as it was');

  // An application that reads with a message handle sees them as properties:
  // the folder of its own too, which takes content='properties' to be one.
  const seen: Record<string, unknown> = {};
  await withQueue(mqi().MQC.MQOO_BROWSE, (mod, q, hConn) => {
    const { MQC } = mod;
    let handle: Mq.HMSG | undefined;
    mod.CrtMh(hConn, new mod.MQCMHO(), (err, mh) => { if (!err) handle = mh; });
    const got = new mod.MQMD();
    got.MsgId = Buffer.from(md.msgId);
    const gmo = new mod.MQGMO();
    gmo.Options = MQC.MQGMO_BROWSE_FIRST | MQC.MQGMO_NO_WAIT | MQC.MQGMO_PROPERTIES_IN_HANDLE;
    gmo.MatchOptions = MQC.MQMO_MATCH_MSG_ID;
    gmo.MsgHandle = handle!;
    mod.GetSync(q, got, gmo, Buffer.alloc(1024), () => undefined);
    for (const name of ['Color', 'Count', 'myapp.Region']) {
      mod.InqMp(hConn, handle!, new mod.MQIMPO(), new mod.MQPD(), name, Buffer.alloc(256), (err, _name, value) => {
        seen[name] = err ? `MQRC ${err.mqrc}` : value;
      });
    }
  });
  assert.deepEqual(seen, { Color: 'blue', Count: 5, 'myapp.Region': 'EMEA' });

  // A put that fails backs the get out with it: a property bigger than the
  // 4 MB a developer queue manager's channel and queues take is refused —
  // MQRC_DATA_LENGTH_ERROR from the channel, before the queue's own 2030 —
  // and the message is still there, as it was.
  const huge = `usr.Color  string  blue${String.fromCharCode(10)}usr.Huge  string  ${'x'.repeat(5 * 1024 * 1024)}`;
  await assert.rejects(form.write(after.at, after.entry, huge, signal()), /\(PUT\)/);
  const kept = await find();
  assert.equal(kept.count, after.count, 'the get was backed out');
  assert.match(String(await mq.read(kept.at, kept.entry, options({ mode: 'auto' }), signal())), /^  usr\.Count  5  \(i4\)$/m);

  // Every property gone: no RFH2 left, plain MQSTR.
  await form.write(after.at, after.entry, '', signal());
  const bare = await find();
  assert.equal(bare.entry.dto.cells.format, 'MQSTR');

  // Gone from the queue since the listing: refused, and nothing put.
  await mq.remove(bare.at, [bare.entry]);
  await assert.rejects(form.write(bare.at, bare.entry, 'usr.Color string red', signal()), /no longer on the queue/);
  assert.equal((await ours()).entries.filter((e) => (e.dto.cells.data ?? '').includes('properties test')).length, 0);
});

const REMOTE = process.env.MC_HOST_MQ_REMOTE ?? '';

test('a message on a transmission queue shows where it is going, and comes off it as it was put', async (t) => {
  if (!REMOTE) {
    t.skip('MC_HOST_MQ_REMOTE names no remote queue definition whose transmission queue has no channel running');
    return;
  }
  const remote = (await mq.list(top, signal())).entries
    .map((e) => (e.ref as { queue?: { name: string; remoteQueue?: string; remoteQmgr?: string; xmitQueue?: string } }).queue)
    .find((q) => q?.name === REMOTE);
  assert.ok(remote?.xmitQueue && remote.remoteQueue && remote.remoteQmgr, `${REMOTE} is a remote queue definition`);
  const text = `on its way ${correlId.toString('hex')}`;
  await withQueue(mqi().MQC.MQOO_OUTPUT, (mod, q, hConn) => {
    const { MQC } = mod;
    let handle: Mq.HMSG | undefined;
    mod.CrtMh(hConn, new mod.MQCMHO(), (err, mh) => { if (!err) handle = mh; });
    mod.SetMp(hConn, handle!, new mod.MQSMPO(), 'Color', new mod.MQPD(), 'red');
    const pmo = new mod.MQPMO();
    pmo.Options = MQC.MQPMO_NO_SYNCPOINT;
    pmo.OriginalMsgHandle = handle!;
    const md = new mod.MQMD();
    md.Format = MQC.MQFMT_STRING;
    md.CodedCharSetId = 1208;
    md.CorrelId = correlId;
    md.Priority = 6;
    md.ReplyToQ = 'MC.HOST.REPLY';
    mod.PutSync(q, md, pmo, text);
  }, REMOTE);

  const atXmit: PaneLocation = { ...top, path: `queue=${remote.xmitQueue}` };
  const onXmit = async (): Promise<Entry[]> => (await mq.list(atXmit, signal())).entries
    .filter((e) => (e.dto.cells.data ?? '').includes(correlId.toString('hex')));
  const [sent] = await onXmit();
  assert.ok(sent, `it waits on ${remote.xmitQueue}`);
  assert.equal(sent.dto.cells.format, 'XQH › RFH2 › MQSTR');
  assert.ok((sent.dto.cells.data ?? '').startsWith(`→ ${remote.remoteQueue} at ${remote.remoteQmgr}: on its way`));
  const page = String(await mq.read(atXmit, sent, options({ mode: 'auto' }), signal()));
  assert.match(page, /Transmission header \(MQXQH\)/);
  assert.equal(/^Going to +(.+)$/m.exec(page)?.[1], `${remote.remoteQueue} at ${remote.remoteQmgr}`);
  assert.match(page, /^Reply to\s+MC\.HOST\.REPLY/m);
  assert.match(page, /^  usr\.Color  red$/m);

  const copy = async (from: PaneLocation, entry: Entry, to: PaneLocation): Promise<void> => {
    const pipe = new PassThrough();
    await Promise.all([
      mq.readTo(from, entry, options(), pipe, signal()),
      mq.writeFrom(to, 'message', pipe, options({ mode: 'auto' }), signal()),
    ]);
  };

  // Onto an ordinary queue: as it was put — no XQH, its own priority and reply-to.
  const { at } = await ours();
  await copy(atXmit, sent, at);
  const delivered = (await ours()).entries.find((e) => (e.dto.cells.data ?? '').startsWith('on its way'));
  assert.ok(delivered, 'it is on the ordinary queue');
  assert.equal(delivered.dto.cells.format, 'RFH2 › MQSTR');
  const md = (delivered.ref as { message: { md: { priority: number; replyToQ: string } } }).message.md;
  assert.equal(md.priority, 6);
  assert.equal(md.replyToQ.trim(), 'MC.HOST.REPLY');

  // Onto a transmission queue: as it is, header and all. Without one, refused.
  await copy(atXmit, sent, atXmit);
  assert.equal((await onXmit()).length, 2);
  await assert.rejects(copy(at, delivered, atXmit), /is a transmission queue, and takes only messages with a transmission header/);

  // F4 behind the XQH: every property taken away tells the MQMD inside it.
  await mq.editForm.write(atXmit, sent, '', signal());
  const formats = (await onXmit()).map((e) => e.dto.cells.format).sort();
  assert.deepEqual(formats, ['XQH › MQSTR', 'XQH › RFH2 › MQSTR']);

  await mq.remove(atXmit, await onXmit());
  await mq.remove(at, [delivered]);
});

/** An MQIIH in ASCII and the client's own byte order, as a program on Linux or Windows builds one. */
function imsBridgeHeader(): Buffer {
  const chars = (value: string, length: number): Buffer => Buffer.from(value.padEnd(length).slice(0, length), 'latin1');
  const int = (value: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32LE(value); return b; };
  return Buffer.concat([
    chars('IIH', 4), int(1), int(84), int(0), int(0), chars('MQIMSVS', 8), int(0),
    chars('LTERM1', 8), chars('MFSMAP1', 8), chars('MQIMSVS', 8), chars('', 8), Buffer.alloc(16),
    chars(' ', 1), chars('1', 1), chars('C', 1), chars(' ', 1),
  ]);
}

/** A version-2 MQCIH as the CICS bridge sends back a request that abended. */
function cicsBridgeHeader(): Buffer {
  const chars = (value: string, length: number): Buffer => Buffer.from(value.padEnd(length).slice(0, length), 'latin1');
  const int = (value: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32LE(value); return b; };
  return Buffer.concat([
    chars('CIH', 4), int(2), int(180), int(0), int(0), chars('', 8), int(0),
    int(5), int(2), int(0), int(0x111), int(-2), int(1), int(-1), int(0), int(0), int(0), int(0),
    Buffer.from('0102030405060708', 'hex'), chars('', 4), chars('ASRA', 4), chars('', 8), chars('', 8),
    chars('', 8), chars('', 4), chars('', 4), chars('ORD1', 4), chars('', 4), chars('', 4), chars('', 4),
    chars('', 4), chars('', 4), chars('', 8), chars('', 8), int(0), int(0), int(0), int(0),
  ]);
}

test('IMS and CICS bridge messages show their headers, keep them when copied, and take properties in front', async () => {
  const tag = correlId.toString('hex');
  const segment = Buffer.from(`IVTNO DISPLAY LAST1 ${tag}`, 'latin1');
  const ll = Buffer.alloc(4);
  ll.writeUInt16LE(segment.length + 4);
  const ims = Buffer.concat([imsBridgeHeader(), ll, segment]);
  const cics = Buffer.concat([cicsBridgeHeader(), Buffer.from(`ORDPROG reply ${tag}`, 'latin1')]);
  await withQueue(mqi().MQC.MQOO_OUTPUT, (mod, q) => {
    for (const [body, format] of [[ims, 'MQIMS   '], [cics, 'MQCICS  ']] as const) {
      const md = new mod.MQMD();
      md.CorrelId = correlId;
      md.Format = format as Mq.MQMD['Format'];
      md.CodedCharSetId = 1208;
      const pmo = new mod.MQPMO();
      pmo.Options = mod.MQC.MQPMO_NO_SYNCPOINT;
      mod.PutSync(q, md, pmo, body);
    }
  });

  const bridged = async (): Promise<{ at: PaneLocation; ims: Entry[]; cics: Entry[] }> => {
    const { at, entries } = await ours();
    const has = (e: Entry, what: string): boolean => (e.dto.cells.format ?? '').split(' › ').includes(what);
    return { at, ims: entries.filter((e) => has(e, 'IIH')), cics: entries.filter((e) => has(e, 'CIH')) };
  };
  const { at, ims: [request], cics: [reply] } = await bridged();
  assert.ok(request && reply, 'both are on the queue');
  assert.equal(request.dto.cells.format, 'IIH › MQIMSVS');
  assert.equal(request.dto.cells.data, `IVTNO DISPLAY LAST1 ${tag}`);
  assert.equal(reply.dto.cells.format, 'CIH');
  assert.equal(reply.dto.cells.data, `APPLICATION_ABEND ASRA: ORDPROG reply ${tag}`.slice(0, 80));

  const view = (entry: Entry, where = at) => mq.read(where, entry, options({ mode: 'auto' }), signal()).then(String);
  const imsPage = await view(request);
  assert.match(imsPage, /IMS bridge header \(MQIIH\)/);
  assert.match(imsPage, /^LTERM override\s+LTERM1$/m);
  assert.match(imsPage, /^Commit mode\s+Send then commit \(CM1\)$/m);
  assert.match(imsPage, /^Transaction state\s+Not in conversation$/m);
  const cicsPage = await view(reply);
  assert.match(cicsPage, /CICS bridge header \(MQCIH\)/);
  assert.match(cicsPage, /^Return code\s+MQCRC_APPLICATION_ABEND \(5\)$/m);
  assert.match(cicsPage, /^Abend code\s+ASRA$/m);
  assert.match(cicsPage, /^Transaction\s+ORD1$/m);
  assert.match(cicsPage, /^Facility\s+x'0102030405060708'$/m);

  // A copy is the request still: the bridge header goes with it.
  const pipe = new PassThrough();
  await Promise.all([
    mq.readTo(at, request, options(), pipe, signal()),
    mq.writeFrom(at, 'message', pipe, options({ mode: 'auto' }), signal()),
  ]);
  const copied = await bridged();
  assert.equal(copied.ims.length, 2);
  assert.deepEqual(copied.ims.map((e) => e.dto.cells.format), ['IIH › MQIMSVS', 'IIH › MQIMSVS']);

  // Saved to a file and put back with F5, it is MQCICS again, by its eye-catcher.
  await mq.writeFrom(at, 'reply.bin', Readable.from([cics]), options({ mode: 'auto' }), signal());
  // The reply put at the start has the same body: the file's is the one without the test's CorrelId.
  const fromFile = (await byBody(at, cics)).find((e) =>
    !(e.ref as { message: { md: { correlId: Buffer } } }).message.md.correlId.equals(correlId));
  assert.ok(fromFile, 'the file is on the queue');
  assert.equal(fromFile.dto.cells.format, 'CIH');
  await mq.remove(at, [fromFile]);

  // F4: properties go in front of the IIH, where the bridge does not see them as part of the request.
  await mq.editForm.write(at, copied.ims[1]!, 'usr.Color string red', signal());
  const withProperties = (await bridged()).ims.find((e) => e.dto.cells.format !== 'IIH › MQIMSVS');
  assert.ok(withProperties, 'the copy has properties now');
  assert.equal(withProperties.dto.cells.format, 'RFH2 › IIH › MQIMSVS');
  const page = await view(withProperties);
  assert.match(page, /^  usr\.Color  red$/m);
  assert.match(page, /^LTERM override\s+LTERM1$/m);
  assert.deepEqual(
    (await mq.read(at, withProperties, options({ mode: 'binary' }), signal())).subarray(-ims.length), ims,
    'the IIH and the IMS data are as they were',
  );
  await mq.editForm.write(at, withProperties, '', signal());
  assert.deepEqual((await bridged()).ims.map((e) => e.dto.cells.format), ['IIH › MQIMSVS', 'IIH › MQIMSVS']);

  const done = await bridged();
  await mq.remove(at, [...done.ims, ...done.cics]);
});

test('a command server\'s PCF replies show what they say: in the Data column, and parameter by parameter in F3', async () => {
  const ask = (queue: string): Promise<void> => withQueue(mqi().MQC.MQOO_OUTPUT, (mod, q) => {
    const md = new mod.MQMD();
    md.Format = 'MQADMIN' as Mq.MQMD['Format'];
    md.MsgType = mod.MQC.MQMT_REQUEST;
    md.ReplyToQ = QUEUE;
    // The replies keep the test's CorrelId, so the sweep at the end finds them whatever happens.
    md.Report = mod.MQC.MQRO_PASS_CORREL_ID;
    md.CorrelId = correlId;
    md.CodedCharSetId = 1208;
    const pmo = new mod.MQPMO();
    pmo.Options = mod.MQC.MQPMO_NO_SYNCPOINT;
    mod.PutSync(q, md, pmo, encodeCommand(PCF.MQCMD_INQUIRE_Q, [
      { parameter: PCF.MQCA_Q_NAME, string: queue },
      { parameter: PCF.MQIACF_Q_ATTRS, integers: [PCF.MQIA_CURRENT_Q_DEPTH, PCF.MQIA_Q_TYPE] },
    ]));
  }, 'SYSTEM.ADMIN.COMMAND.QUEUE');
  const replies = async (count: number): Promise<{ at: PaneLocation; entries: Entry[] }> => {
    for (let tries = 0; ; tries++) {
      const { at, entries } = await ours();
      const found = entries.filter((e) => e.dto.cells.format === 'MQADMIN');
      if (found.length >= count || tries >= 50) return { at, entries: found };
      await new Promise((resolve) => { setTimeout(resolve, 100); });
    }
  };

  await ask(QUEUE);
  const { at, entries: [answer] } = await replies(1);
  assert.ok(answer, 'the command server answered');
  assert.equal(answer.dto.cells.data, `INQUIRE_Q: ${QUEUE}`);
  const page = String(await mq.read(at, answer, options({ mode: 'auto' }), signal()));
  assert.match(page, /Body, as PCF/);
  assert.match(page, /^Type +Response$/m);
  assert.match(page, /^Command +MQCMD_INQUIRE_Q \(13\)$/m);
  assert.equal(/^MQCA_Q_NAME +(.+)$/m.exec(page)?.[1], QUEUE);
  assert.match(page, /^MQIA_Q_TYPE +MQQT_LOCAL \(1\)$/m);
  assert.match(page, /^MQIA_CURRENT_Q_DEPTH +\d+$/m);

  // A queue that is not there: why, and then that the command failed.
  await ask('MC.NO.SUCH.QUEUE');
  const { entries } = await replies(3);
  assert.deepEqual(entries.slice(1).map((e) => e.dto.cells.data), ['INQUIRE_Q UNKNOWN_OBJECT_NAME', 'INQUIRE_Q COMMAND_FAILED']);

  await mq.remove(at, entries);
});

/** What an application gets when it asks for a group, or a segmented message, only once all of it is there. */
async function whole(groupId: Buffer, options: (MQC: typeof Mq.MQC) => number): Promise<string[]> {
  const bodies: string[] = [];
  await withQueue(mqi().MQC.MQOO_BROWSE, (mod, q) => {
    const { MQC } = mod;
    for (let first = true; ; first = false) {
      const md = new mod.MQMD();
      md.GroupId = groupId;
      const gmo = new mod.MQGMO();
      gmo.Options = MQC.MQGMO_NO_WAIT | options(MQC) | (first ? MQC.MQGMO_BROWSE_FIRST : MQC.MQGMO_BROWSE_NEXT);
      gmo.MatchOptions = MQC.MQMO_MATCH_GROUP_ID;
      const buffer = Buffer.alloc(1024);
      let rc = 0;
      mod.GetSync(q, md, gmo, buffer, (err, length) => {
        rc = err ? err.mqrc : 0;
        if (!err) bodies.push(buffer.toString('utf8', 0, length));
      });
      if (rc !== 0) {
        assert.equal(rc, MQC.MQRC_NO_MSG_AVAILABLE, `MQRC ${rc}`);
        return;
      }
    }
  });
  return bodies;
}

/** Puts `parts` as one application would: the MQMD's group fields are set by `each`. */
async function putParts(
  groupId: Buffer, parts: string[], each: (md: Mq.MQMD, index: number, MQC: typeof Mq.MQC) => void,
): Promise<void> {
  await withQueue(mqi().MQC.MQOO_OUTPUT, (mod, q) => {
    parts.forEach((part, index) => {
      const md = new mod.MQMD();
      md.CorrelId = correlId;
      md.GroupId = groupId;
      md.Format = mod.MQC.MQFMT_STRING;
      md.CodedCharSetId = 1208;
      each(md, index, mod.MQC);
      const pmo = new mod.MQPMO();
      pmo.Options = mod.MQC.MQPMO_NO_SYNCPOINT;
      mod.PutSync(q, md, pmo, part);
    });
  });
}

/** The messages of `groupId` as the pane lists them. */
async function inGroup(groupId: Buffer): Promise<{ at: PaneLocation; entries: Entry[] }> {
  const { at, entries } = await ours();
  return {
    at, entries: entries.filter((e) => (e.ref as { message: { md: { group?: { groupId: Buffer } } } })
      .message.md.group?.groupId.equals(groupId)),
  };
}

/** F6 onto the same queue, as the transfer queue does it: copied, and then the original deleted. */
async function move(at: PaneLocation, entry: Entry): Promise<void> {
  const pipe = new PassThrough();
  await Promise.all([
    mq.readTo(at, entry, options(), pipe, signal()),
    mq.writeFrom(at, 'moved', pipe, options({ mode: 'auto' }), signal()),
  ]);
  await mq.remove(at, [entry]);
}

test('a group is still whole to an application after F4 on one of its messages and F6 of them all', async () => {
  const groupId = randomBytes(24);
  const parts = ['group one', 'group two', 'group three'];
  await putParts(groupId, parts, (md, index, MQC) => {
    md.MsgSeqNumber = index + 1;
    md.MsgFlags = index === parts.length - 1 ? MQC.MQMF_LAST_MSG_IN_GROUP : MQC.MQMF_MSG_IN_GROUP;
  });
  const logical = (MQC: typeof Mq.MQC): number =>
    MQC.MQGMO_LOGICAL_ORDER | MQC.MQGMO_ALL_MSGS_AVAILABLE | MQC.MQGMO_NO_PROPERTIES;
  assert.deepEqual(await whole(groupId, logical), parts, 'as it was put');

  for (const index of [1, 2]) {
    const { at, entries } = await inGroup(groupId);
    assert.equal(entries.length, 3);
    const entry = entries.find((e) => (e.dto.cells.data ?? '').includes(parts[index]!))!;
    const text = await mq.editForm.read(at, entry, signal());
    await mq.editForm.write(at, entry, `${text}\nusr.Color  string  red\n`, signal());
  }
  assert.deepEqual(await whole(groupId, logical), parts, 'after F4');

  const { at, entries } = await inGroup(groupId);
  assert.equal(entries.length, 3);
  for (const entry of entries) await move(at, entry);
  assert.deepEqual(await whole(groupId, logical), parts, 'after F6');
});

test('a segmented message is still whole after F6, and F4 leaves a segment alone', async () => {
  const groupId = randomBytes(24);
  const parts = ['the first segment, ', 'and the second'];
  await putParts(groupId, parts, (md, index, MQC) => {
    md.Offset = index === 0 ? 0 : parts[0]!.length;
    md.MsgFlags = index === 0 ? MQC.MQMF_SEGMENT : MQC.MQMF_LAST_SEGMENT;
  });
  const complete = (MQC: typeof Mq.MQC): number => MQC.MQGMO_COMPLETE_MSG;
  assert.deepEqual(await whole(groupId, complete), [parts.join('')], 'as it was put');

  const { at, entries } = await inGroup(groupId);
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.throws(() => mq.editForm.name(at, entry), /one segment of a larger message/);
    await move(at, entry);
  }
  assert.deepEqual(await whole(groupId, complete), [parts.join('')], 'after F6');
});
