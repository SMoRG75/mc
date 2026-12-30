import { test } from 'node:test';
import { PassThrough, Readable } from 'node:stream';
import assert from 'node:assert/strict';
import { describeMqError, MqConnection, mqProfile, type MqProfile } from '../src/mq/client';
import { decodeCcsid } from '../src/mq/codepages';
import {
  hexDump, preview, putTime, putTimestamp, renderMessage, zoneNow, type BrowsedMessage, type MessageDescriptor,
} from '../src/mq/message';
import { decodeMessage, encodeCommand, PCF } from '../src/mq/pcf';
import { inquiryName, matches, queueFromPcf, renderQueue } from '../src/mq/queues';
import { MqProvider, parseLocation, toPath } from '../src/providers/mqProvider';
import { CredentialsRefused, UserFacingError } from '../src/core/errors';
import type { MqConnections, PutDescriptor } from '../src/mq/client';

/* ------------------------------------------------------------------ */
/* PCF                                                                 */
/* ------------------------------------------------------------------ */

test('the PCF constants are the ones the MQ headers have', () => {
  // The constants only, never ibmmq itself: that needs the MQ client to load.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const defs = require('ibmmq/lib/mqidefs.js') as Record<string, unknown>;
  for (const [name, value] of Object.entries(PCF)) {
    assert.equal(defs[name], value, name);
  }
});

/** A PCF reply as a queue manager would send it, in either byte order. */
function reply(
  options: { big?: boolean; type?: number; control?: number; compCode?: number; reason?: number; ccsid?: number },
  params: ({ int: [number, number] } | { str: [number, Buffer] })[],
): Buffer {
  const big = options.big ?? false;
  const int = (value: number): Buffer => {
    const b = Buffer.alloc(4);
    if (big) b.writeInt32BE(value); else b.writeInt32LE(value);
    return b;
  };
  const parts = [
    int(options.type ?? PCF.MQCFT_RESPONSE), int(36), int(3), int(PCF.MQCMD_INQUIRE_Q), int(1),
    int(options.control ?? PCF.MQCFC_LAST), int(options.compCode ?? 0), int(options.reason ?? 0), int(params.length),
  ];
  for (const p of params) {
    if ('int' in p) {
      parts.push(int(PCF.MQCFT_INTEGER), int(16), int(p.int[0]), int(p.int[1]));
    } else {
      const padded = Math.ceil(p.str[1].length / 4) * 4;
      const body = Buffer.alloc(padded, big ? 0x40 : 0x20);
      p.str[1].copy(body);
      parts.push(int(PCF.MQCFT_STRING), int(20 + padded), int(p.str[0]), int(options.ccsid ?? 0), int(p.str[1].length), body);
    }
  }
  return Buffer.concat(parts);
}

test('an inquiry goes out as a version 3 command with its parameters', () => {
  const data = encodeCommand(PCF.MQCMD_INQUIRE_Q, [
    { parameter: PCF.MQCA_Q_NAME, string: 'APP.*' },
    { parameter: PCF.MQIACF_Q_ATTRS, integers: [PCF.MQCA_Q_NAME, PCF.MQIA_CURRENT_Q_DEPTH] },
  ]);
  const decoded = decodeMessage(data, 546, 1208);
  assert.equal(decoded.type, PCF.MQCFT_COMMAND);
  assert.equal(decoded.command, PCF.MQCMD_INQUIRE_Q);
  assert.equal(data.readInt32LE(8), PCF.MQCFH_VERSION_3);
  assert.equal(decoded.params.get(PCF.MQCA_Q_NAME), 'APP.*');
  assert.deepEqual(decoded.params.get(PCF.MQIACF_Q_ATTRS), [PCF.MQCA_Q_NAME, PCF.MQIA_CURRENT_Q_DEPTH]);
  // Every structure keeps to a multiple of four bytes.
  assert.equal(data.length % 4, 0);
});

test('a reply from z/OS that was not converted still reads: big-endian, EBCDIC', () => {
  const ebcdic = Buffer.from([0xc1, 0xd7, 0xd7, 0x4b, 0xd9, 0xc5, 0xd8]); // APP.REQ in IBM-037
  const data = reply({ big: true, type: PCF.MQCFT_XR_ITEM, control: PCF.MQCFC_NOT_LAST, ccsid: 37 }, [
    { str: [PCF.MQCA_Q_NAME, ebcdic] },
    { int: [PCF.MQIA_CURRENT_Q_DEPTH, 42] },
  ]);
  const decoded = decodeMessage(data, 273, 37);
  assert.equal(decoded.type, PCF.MQCFT_XR_ITEM);
  assert.equal(decoded.control, PCF.MQCFC_NOT_LAST);
  assert.equal(decoded.params.get(PCF.MQCA_Q_NAME), 'APP.REQ');
  assert.equal(decoded.params.get(PCF.MQIA_CURRENT_Q_DEPTH), 42);
});

test('a parameter of a type not known is skipped by its length', () => {
  const data = reply({}, [{ int: [PCF.MQIA_Q_TYPE, PCF.MQQT_LOCAL] }]);
  // Turn the one parameter into an unknown type 99 and add a known one after it.
  data.writeInt32LE(99, 36);
  const extra = reply({}, [{ int: [PCF.MQIA_MAX_Q_DEPTH, 5000] }]).subarray(36);
  const both = Buffer.concat([data, extra]);
  both.writeInt32LE(2, 32);
  const decoded = decodeMessage(both, 546, 1208);
  assert.equal(decoded.params.has(PCF.MQIA_Q_TYPE), false);
  assert.equal(decoded.params.get(PCF.MQIA_MAX_Q_DEPTH), 5000);
});

test('a parameter that runs past the end of the message is an error, not garbage', () => {
  const data = reply({}, [{ int: [PCF.MQIA_Q_TYPE, 1] }]);
  data.writeInt32LE(400, 40);
  assert.throws(() => decodeMessage(data, 546, 1208), /does not fit/);
});

/* ------------------------------------------------------------------ */
/* Queues                                                              */
/* ------------------------------------------------------------------ */

test('the queue manager is asked for the prefix, and the pane matches the rest', () => {
  assert.equal(inquiryName(''), '*');
  assert.equal(inquiryName('app.*'), 'APP.*');
  assert.equal(inquiryName('APP.*.REPLY'), 'APP.*');
  assert.equal(inquiryName('*.REPLY'), '*');
  assert.equal(inquiryName('DEV.QUEUE.1'), 'DEV.QUEUE.1');
  assert.ok(matches('APP.ORDERS.REPLY', 'APP.*.REPLY'));
  assert.ok(!matches('APP.ORDERS.REQUEST', 'APP.*.REPLY'));
  assert.ok(matches('DEV.QUEUE.1', 'dev.queue.1'));
  // A dot is a dot, not any character.
  assert.ok(!matches('DEVXQUEUE', 'DEV.QUEUE'));
});

test('a queue is read out of its PCF reply', () => {
  const params = decodeMessage(reply({}, [
    { str: [PCF.MQCA_Q_NAME, Buffer.from('DEV.QUEUE.1')] },
    { int: [PCF.MQIA_Q_TYPE, PCF.MQQT_LOCAL] },
    { int: [PCF.MQIA_CURRENT_Q_DEPTH, 3] },
    { int: [PCF.MQIA_MAX_Q_DEPTH, 5000] },
    { int: [PCF.MQIA_INHIBIT_GET, 1] },
    { str: [PCF.MQCA_Q_DESC, Buffer.from('')] },
  ]), 546, 1208).params;
  const queue = queueFromPcf(params)!;
  assert.equal(queue.name, 'DEV.QUEUE.1');
  assert.equal(queue.depth, 3);
  assert.equal(queue.getInhibited, true);
  assert.equal(queue.putInhibited, false);
  assert.match(renderQueue('QM1', queue), /^Depth\s+3 of at most 5000$/m);
  assert.match(renderQueue('QM1', queue), /^Get\s+Inhibited$/m);
});

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

function md(patch: Partial<MessageDescriptor> = {}): MessageDescriptor {
  return {
    msgId: Buffer.from('414d5120514d31202020202020202020a1b2c3d4e5f60718', 'hex'),
    correlId: Buffer.alloc(24),
    format: 'MQSTR   ',
    encoding: 546,
    ccsid: 1208,
    persistence: 1,
    priority: 4,
    putDate: '20261206',
    putTime: '13451234',
    userId: 'mcapp       ',
    putApplName: 'amqsput                     ',
    putApplType: 6,
    replyToQ: '',
    replyToQMgr: '',
    msgType: 8,
    expiry: -1,
    backoutCount: 0,
    feedback: 0,
    ...patch,
  };
}

function browsed(body: Buffer, patch: Partial<MessageDescriptor> = {}): BrowsedMessage {
  return { position: 1, md: md(patch), length: body.length, head: body };
}

test('the put time reads as a date and a time', () => {
  assert.equal(putTimestamp(md()), '2026-12-06 13:45:12.34');
  assert.equal(putTimestamp(md({ putDate: '        ' })), '');
});

test('a put time is shown in the zone asked for, summer time and all, with the zone\'s short name', () => {
  // QM1 writes UTC; Copenhagen is an hour ahead in winter, two in summer.
  assert.deepEqual(putTime('20261206', '13451234', 'Europe/Copenhagen'), { text: '2026-12-06 14:45:12.34', zone: 'CET' });
  assert.deepEqual(putTime('20260701', '13451234', 'Europe/Copenhagen'), { text: '2026-07-01 15:45:12.34', zone: 'CEST' });
  // The night summer time begins, and the night a year ends.
  assert.deepEqual(putTime('20260329', '00300000', 'Europe/Copenhagen'), { text: '2026-03-29 01:30:00.00', zone: 'CET' });
  assert.deepEqual(putTime('20260329', '01300000', 'Europe/Copenhagen'), { text: '2026-03-29 03:30:00.00', zone: 'CEST' });
  assert.deepEqual(putTime('20261231', '233000', 'Europe/Copenhagen'), { text: '2027-01-01 00:30:00', zone: 'CET' });
  // Each English names its own zones; one with none gets its offset.
  assert.deepEqual(putTime('20261206', '13451234', 'America/New_York'), { text: '2026-12-06 08:45:12.34', zone: 'EST' });
  assert.deepEqual(putTime('20261206', '13451234', 'Asia/Kolkata'), { text: '2026-12-06 19:15:12.34', zone: 'GMT+5:30' });
  // UTC as it was written, and a zone that is no zone taken as UTC.
  assert.deepEqual(putTime('20261206', '13451234', 'UTC'), { text: '2026-12-06 13:45:12.34', zone: 'UTC' });
  assert.deepEqual(putTime('20261206', '13451234', 'Not/AZone'), { text: '2026-12-06 13:45:12.34', zone: 'UTC' });
  assert.equal(putTime('        ', '13451234', 'Europe/Copenhagen'), undefined);
  assert.equal(zoneNow('Europe/Copenhagen', new Date(Date.UTC(2026, 6, 1))), 'CEST');
  assert.equal(zoneNow('Not/AZone'), 'UTC');
});

test('F3 shows the put time in the zone asked for, UTC unless asked', () => {
  const body = Buffer.from('Hello', 'utf8');
  assert.match(renderMessage({ qmgr: 'QM1', queue: 'Q' }, browsed(body), body), /^Put\s+2026-12-06 13:45:12\.34 UTC$/m);
  const local = renderMessage({ qmgr: 'QM1', queue: 'Q' }, browsed(body), body, undefined, { timeZone: 'Europe/Copenhagen' });
  assert.match(local, /^Put\s+2026-12-06 14:45:12\.34 CET$/m);
  const blank = renderMessage({ qmgr: 'QM1', queue: 'Q' }, browsed(body, { putDate: '' }), body);
  assert.match(blank, /^Put\s+\(unknown\)$/m);
});

test('the Put column names its zone; a message from the other half of the year says its own', async () => {
  const winter = browsed(Buffer.from('in January'), { putDate: '20260115', putTime: '12000000' });
  const summer = { ...browsed(Buffer.from('in July'), { putDate: '20260715', putTime: '12000000' }), position: 2 };
  const connections = {
    run: (_profile: string, use: (c: unknown) => unknown) => use({
      browse: async () => ({ messages: [winter, summer], more: false }),
      info: { name: 'QM1' },
    }),
  } as unknown as MqConnections;
  const provider = new MqProvider(connections, {
    pageSize: () => 100, binaryExtensions: () => [], timeZone: () => 'Europe/Copenhagen',
  });
  const listing = await provider.list({ kind: 'mq', profile: 'qm1', path: 'queue=DEV.QUEUE.1' }, new AbortController().signal);
  const title = listing.columns?.find((c) => c.id === 'put')?.title;
  const now = zoneNow('Europe/Copenhagen');
  assert.equal(title, `Put (${now})`);
  const [january, july] = listing.entries.map((e) => e.dto.cells?.put);
  // Whichever half of the year this runs in, the other half's message says so.
  assert.equal(january, now === 'CET' ? '2026-01-15 13:00:00.00' : '2026-01-15 13:00:00.00 CET');
  assert.equal(july, now === 'CEST' ? '2026-07-15 14:00:00.00' : '2026-07-15 14:00:00.00 CEST');
});

test('a text message shows as text, in the list and in F3', () => {
  const body = Buffer.from('Hello from QM1\nsecond line', 'utf8');
  const message = browsed(body);
  assert.equal(preview(message), 'Hello from QM1.second line');
  const page = renderMessage({ qmgr: 'QM1', queue: 'DEV.QUEUE.1' }, message, body);
  assert.match(page, /^Queue\s+DEV\.QUEUE\.1 at QM1$/m);
  assert.match(page, /^Format\s+MQSTR$/m);
  assert.match(page, /^Put by\s+mcapp 'amqsput' \(UNIX\)$/m);
  assert.ok(page.endsWith('Hello from QM1\nsecond line'));
});

test('an EBCDIC text message from z/OS is decoded in its own CCSID', () => {
  const body = Buffer.from([0xc8, 0x85, 0x93, 0x93, 0x96]); // Hello in IBM-037
  assert.equal(preview(browsed(body, { ccsid: 37, encoding: 273 })), 'Hello');
  assert.equal(decodeCcsid(body, 500), 'Hello');
});

test('a message from a Windows application, in CCSID 850, reads as text', () => {
  const body = Buffer.from([0x91, 0x9b, 0x86, 0x20, 0x41]); // æøå A in IBM-850
  assert.equal(preview(browsed(body, { ccsid: 850 })), 'æøå A');
  assert.equal(decodeCcsid(Buffer.from([0x81, 0x94]), 437), 'üö');
});

test('a binary message shows in hex, with the characters beside it', () => {
  const body = Buffer.from([0x00, 0x01, 0x02, 0xff, ...Buffer.from('ABCDEFGHIJKL')]);
  const message = browsed(body, { format: '        ' });
  assert.match(preview(message), /^x'000102FF41/);
  const page = renderMessage({ qmgr: 'QM1', queue: 'Q' }, message, body);
  assert.match(page, /Body, in hex/);
  assert.match(page, /^00000000  000102FF 41424344 45464748 494A4B4C  \.\.\.ÿABCDEFGHIJKL$/m);
});

test('a hex dump of an EBCDIC message shows EBCDIC characters', () => {
  const [line] = hexDump(Buffer.from([0xc1, 0xc2, 0xc3]), 500);
  assert.equal(line, '00000000  C1C2C3                               ABC');
});

/* ------------------------------------------------------------------ */
/* Profiles and errors                                                 */
/* ------------------------------------------------------------------ */

test('an mqi profile needs a host and a channel, and port defaults to 1414', () => {
  const profile = mqProfile('qm1', { host: 'localhost', channel: 'DEV.APP.SVRCONN', queueManager: 'QM1', user: 'mcapp', password: 'x' });
  assert.equal(profile.port, 1414);
  assert.equal(profile.queueManager, 'QM1');
  assert.throws(() => mqProfile('qm1', { host: 'localhost' }), /has no channel/);
  assert.throws(() => mqProfile('qm1', { host: 'h', channel: 'C', port: 'abc' }), /no TCP port/);
});

test('a refused connection is a refusal of the credentials; other reason codes get a sentence', () => {
  const profile: MqProfile = { name: 'qm1', host: 'mvs1', port: 1414, queueManager: 'MQT1', channel: 'APP.SVRCONN', user: 'SANJ' };
  const refused = describeMqError({ mqrc: 2035, mqrcstr: 'MQRC_NOT_AUTHORIZED', verb: 'CONNX' }, profile);
  assert.ok(refused instanceof CredentialsRefused);
  assert.match(refused.message, /refused user SANJ on channel APP\.SVRCONN/);
  const down = describeMqError({ mqrc: 2059, mqrcstr: 'MQRC_Q_MGR_NOT_AVAILABLE', verb: 'CONNX' }, profile);
  assert.ok(down instanceof UserFacingError);
  assert.match(down.message, /No queue manager MQT1 answers at mvs1\(1414\)/);
  assert.match((down as UserFacingError).detail ?? '', /MQRC 2059 MQRC_Q_MGR_NOT_AVAILABLE from CONNX/);
  const odd = describeMqError({ mqrc: 2195, mqrcstr: 'MQRC_UNEXPECTED_ERROR', verb: 'GET' }, profile);
  assert.match(odd.message, /MQRC_UNEXPECTED_ERROR/);
});

/* ------------------------------------------------------------------ */
/* The pane                                                            */
/* ------------------------------------------------------------------ */

test('an MQ pane path carries the queue filter and the queue', () => {
  const at = (path: string) => ({ kind: 'mq' as const, profile: 'qm1', path });
  assert.deepEqual(parseLocation(at('')), { queues: '', system: false });
  assert.deepEqual(parseLocation(at('queues=APP.*;system=show;queue=APP.REQ')), { queues: 'APP.*', system: true, queue: 'APP.REQ' });
  // A bare name is a queue, slashes and all.
  assert.deepEqual(parseLocation(at('APP/ORDERS')), { queues: '', system: false, queue: 'APP/ORDERS' });
  assert.equal(toPath({ queues: '*', system: false }), '');
  assert.equal(toPath({ queues: 'APP.*', system: true, queue: 'APP.REQ' }), 'queues=APP.*;system=show;queue=APP.REQ');

  const provider = new MqProvider({} as MqConnections, { pageSize: () => 100, binaryExtensions: () => [] });
  const inQueue = at('queues=APP.*;queue=APP.REQ');
  assert.equal(provider.parent(inQueue)?.path, 'queues=APP.*');
  assert.equal(provider.parent(at('queues=APP.*')), undefined);
  assert.equal(provider.resolve(at('queues=APP.*'), 'APP.REPLY').location.path, 'queues=APP.*;queue=APP.REPLY');
  assert.deepEqual(provider.resolve(inQueue, '..'), { location: at('queues=APP.*'), cursor: 'APP.REQ' });
  assert.equal(provider.applyFilter(inQueue, { queues: 'DEV.*', system: 'hide' }).path, 'queues=DEV.*');
});

test('messages are put and deleted inside a queue; on the list, queues are only copied into', async () => {
  const provider = new MqProvider({} as MqConnections, { pageSize: () => 100, binaryExtensions: () => [] });
  const at = (path: string) => ({ kind: 'mq' as const, profile: 'qm1', path });
  assert.deepEqual(provider.capabilities(at('queue=DEV.QUEUE.1')), { write: true, delete: true, rename: false, create: false, submit: false });
  assert.deepEqual(provider.capabilities(at('')), { write: true, delete: false, rename: false, create: false, submit: false });
  assert.equal(provider.ordered, true);
  const options = { mode: 'auto', codepage: 'IBM-037', longLines: 'wrap', onConflict: 'ask', destination: '*' } as const;
  await assert.rejects(
    provider.writeFrom(at(''), 'a.txt', Readable.from([Buffer.from('x')]), options, new AbortController().signal),
    /onto a queue, not onto the list of queues/,
  );
  await assert.rejects(provider.write(), /cannot be changed/);
  await assert.rejects(provider.remove(at(''), []), /does not delete queues/);
});

test('a text file is put as the UTF-8 its descriptor says, however it was saved', async () => {
  const put: Buffer[] = [];
  const connections = {
    run: (_profile: string, use: (c: unknown) => unknown) => use({
      inquireQueues: async () => [], put: async (_queue: string, body: Buffer) => { put.push(body); },
    }),
  } as unknown as MqConnections;
  const provider = new MqProvider(connections, { pageSize: () => 10, binaryExtensions: () => ['.bin'] });
  const queue = { kind: 'mq' as const, profile: 'qm1', path: 'queue=DEV.QUEUE.1' };
  const options = { mode: 'auto', codepage: 'IBM-277', longLines: 'wrap', onConflict: 'ask', destination: '*' } as const;
  const send = (name: string, bytes: Buffer) =>
    provider.writeFrom(queue, name, Readable.from([bytes]), options, new AbortController().signal);
  await send('a.txt', Buffer.from('blåbær', 'latin1'));
  await send('b.txt', Buffer.from('\ufeffblåbær'));
  await send('c.bin', Buffer.from('blåbær', 'latin1'));
  assert.deepEqual(put, [Buffer.from('blåbær'), Buffer.from('blåbær'), Buffer.from('blåbær', 'latin1')]);
});

test('a saved MQ entry id never switches to a different CorrelId when the first message goes', async () => {
  const first = browsed(Buffer.from('one'), { correlId: Buffer.alloc(24, 1) });
  const second = browsed(Buffer.from('two'), { correlId: Buffer.alloc(24, 2) });
  const messages = [first, second];
  const connections = {
    run: (_profile: string, use: (c: unknown) => unknown) => use({
      browse: async () => ({ messages, more: false }), info: { name: 'QM1' },
    }),
  } as unknown as MqConnections;
  const provider = new MqProvider(connections, { pageSize: () => 10, binaryExtensions: () => [] });
  const loc = { kind: 'mq' as const, profile: 'qm1', path: 'queue=DEV.QUEUE.1' };
  const list = async () => (await provider.list(loc, new AbortController().signal)).entries;
  const before = await list();
  messages.shift();
  const after = await list();
  assert.ok(!after.some((e) => e.dto.id === before[0]!.dto.id));
  assert.equal(after[0]!.dto.id, before[1]!.dto.id);
  messages.push(second);
  const twins = await list();
  assert.notEqual(twins[0]!.dto.id, twins[1]!.dto.id);
  for (const twin of twins) assert.throws(() => provider.editForm.name(loc, twin), /same MsgId and CorrelId/);
});

test('saving properties checks for a second MQ match beyond the visible page', async () => {
  const calls: number[] = [];
  let second = 2079; // truncated second match
  const mq = {
    MQC: { MQGMO_BROWSE_FIRST: 1, MQGMO_BROWSE_NEXT: 2, MQMO_MATCH_MSG_ID: 4, MQMO_MATCH_CORREL_ID: 8 },
    MQOD: class {}, MQMD: class {}, MQGMO: class {},
    Open: (_conn: unknown, _od: unknown, _options: number, done: (err: null, handle: object) => void) => done(null, {}),
    Close: (_handle: unknown, _options: number, done: () => void) => done(),
    GetSync: (
      _handle: unknown, _md: unknown, gmo: { Options: number; MatchOptions: number }, _b: Buffer,
      done: (err: { mqrc: number } | null, length: number) => void,
    ) => {
      const browse = gmo.Options & 3; // FIRST or NEXT, ignoring the property flags
      calls.push(browse);
      assert.equal(gmo.MatchOptions, 12);
      done(browse === 1 ? null : { mqrc: second }, 1);
    },
  };
  const connection: MqConnection = Object.assign(Object.create(MqConnection.prototype), { mq });
  const { msgId, correlId } = md();
  const read = () => connection.read('DEV.Q', msgId, correlId, 1, new AbortController().signal, true);
  await assert.rejects(read(), /same MsgId and CorrelId/);
  second = 2033; // no other match
  assert.equal((await read()).body.length, 1);
  assert.deepEqual(calls, [1, 2, 1, 2]);
});

/** `ibmmq` as far as a browse, a put and a replace go, with one message on the queue. */
function fakeMq(onQueue: Record<string, unknown>) {
  const put: Record<string, unknown>[] = [];
  const done = (...args: unknown[]) => (args.at(-1) as (err: null) => void)(null);
  let reads = 0;
  const mq = {
    MQC: new Proxy({}, { get: () => 0 }),
    MQOD: class {}, MQMD: class { MsgId = Buffer.alloc(24); }, MQGMO: class {}, MQPMO: class {},
    Open: (_c: unknown, _od: unknown, _o: number, opened: (err: null, handle: object) => void) => opened(null, {}),
    Close: done, Cmit: done, Back: done,
    GetSync: (_h: unknown, got: object, _gmo: unknown, _b: Buffer, answer: (err: unknown, length: number) => void) => {
      reads += 1;
      Object.assign(got, onQueue);
      answer(reads > 1 ? { mqrc: 2033 } : null, 1);
    },
    Put: (_h: unknown, sent: Record<string, unknown>, ...rest: unknown[]) => { put.push({ ...sent }); done(...rest); },
    Put1: (_h: unknown, _od: unknown, sent: Record<string, unknown>, ...rest: unknown[]) => { put.push({ ...sent }); done(...rest); },
  };
  const connection: MqConnection = Object.assign(Object.create(MqConnection.prototype), { mq, info: { name: 'QM1' } });
  return { connection, put };
}

const GROUP = {
  GroupId: Buffer.alloc(24, 7), MsgSeqNumber: 2, Offset: 0,
  MsgFlags: 0x8, // MQMF_MSG_IN_GROUP
  OriginalLength: -1,
};
const ON_QUEUE = {
  MsgId: Buffer.alloc(24, 1), CorrelId: Buffer.alloc(24), Format: 'MQSTR', Encoding: 546, CodedCharSetId: 1208,
  Persistence: 1, Priority: 4, MsgType: 8, Expiry: -1, Feedback: 0, Report: 0,
};
const groupOf = (sent: Record<string, unknown>) =>
  Object.fromEntries(Object.keys(GROUP).map((field) => [field, sent[field]]));

test('a message keeps its place in its group when it is put back and when it is copied', async () => {
  const signal = new AbortController().signal;
  const { connection, put } = fakeMq({ ...ON_QUEUE, ...GROUP });
  const { messages: [message] } = await connection.browse('Q', 10, 100, signal);
  const shape = { format: 'MQSTR', ccsid: 1208, encoding: 546 };
  await connection.put('Q', Buffer.from('x'), { ...shape, group: message!.md.group });
  assert.deepEqual(groupOf(put[0]!), GROUP);

  // The way there: F4's save, and a copy from one MQ pane to another.
  const sent: PutDescriptor[] = [];
  const connections = {
    run: (_profile: string, use: (c: unknown) => unknown) => use({
      info: { name: 'QM1' }, browse: async () => ({ messages: [message], more: false }),
      read: async () => ({ md: message!.md, body: Buffer.from('x') }), inquireQueues: async () => [],
      replace: async (_q: string, _o: unknown, _b: Buffer, descriptor: PutDescriptor) => { sent.push(descriptor); },
      put: async (_q: string, _b: Buffer, descriptor: PutDescriptor) => { sent.push(descriptor); },
    }),
  } as unknown as MqConnections;
  const provider = new MqProvider(connections, { pageSize: () => 10, binaryExtensions: () => [] });
  const loc = { kind: 'mq' as const, profile: 'qm1', path: 'queue=DEV.QUEUE.1' };
  const entry = (await provider.list(loc, signal)).entries[0]!;
  await provider.editForm.write(loc, entry, 'usr.Color  string  red', signal);
  const options = { mode: 'auto', codepage: 'IBM-277', longLines: 'wrap', onConflict: 'ask', destination: '*' } as const;
  const pipe = new PassThrough();
  await Promise.all([provider.readTo(loc, entry, options, pipe, signal), provider.writeFrom(loc, 'm', pipe, options, signal)]);
  assert.deepEqual(sent.map((d) => d.group), [message!.md.group, message!.md.group]);
});

test('a message in no group is put without one, and a segment is not edited', async () => {
  const signal = new AbortController().signal;
  const { connection, put } = fakeMq({ ...ON_QUEUE, ...GROUP, GroupId: Buffer.alloc(24), MsgFlags: 0 });
  const { messages: [message] } = await connection.browse('Q', 10, 100, signal);
  assert.equal(message!.md.group, undefined);
  await connection.put('Q', Buffer.from('x'), { format: 'MQSTR', ccsid: 1208, encoding: 546, group: undefined });
  assert.equal(put[0]!.GroupId, undefined);

  const segment = browsed(Buffer.from('x'), {
    group: { groupId: Buffer.alloc(24, 7), msgSeqNumber: 1, offset: 100, msgFlags: 0x2, originalLength: -1 },
  });
  const connections = {
    run: (_profile: string, use: (c: unknown) => unknown) => use({
      browse: async () => ({ messages: [segment], more: false }), info: { name: 'QM1' },
    }),
  } as unknown as MqConnections;
  const provider = new MqProvider(connections, { pageSize: () => 10, binaryExtensions: () => [] });
  const loc = { kind: 'mq' as const, profile: 'qm1', path: 'queue=DEV.QUEUE.1' };
  const [entry] = (await provider.list(loc, signal)).entries;
  assert.throws(() => provider.editForm.name(loc, entry!), /one segment of a larger message/);
});
