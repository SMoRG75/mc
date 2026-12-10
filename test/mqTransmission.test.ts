import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UserFacingError } from '../src/core/errors';
import type { PutDescriptor } from '../src/mq/client';
import { envelopesOf, formatOfBytes, unwrap } from '../src/mq/envelope';
import { formatChain, parseHeaders, type Shape, type TransmissionHeader } from '../src/mq/headers';
import { preview, renderMessage, type BrowsedMessage, type MessageDescriptor } from '../src/mq/message';
import { parseProperties, rewriteProperties } from '../src/mq/properties';

const LE = 546;
const BE = 785;

/** Blank-padded text, in ASCII or IBM-037 for the letters, digits and few signs these tests use. */
function text(value: string, length: number, ebcdic = false): Buffer {
  const out = Buffer.alloc(length, ebcdic ? 0x40 : 0x20);
  const table: Record<string, number> = { ' ': 0x40, '.': 0x4b, _: 0x6d };
  for (let i = 0; i < value.length && i < length; i++) {
    const ch = value[i]!;
    if (!ebcdic) out[i] = ch.charCodeAt(0);
    else if (ch in table) out[i] = table[ch]!;
    else if (/[0-9]/.test(ch)) out[i] = 0xf0 + Number(ch);
    else {
      const c = ch.charCodeAt(0) - 65;
      out[i] = c < 9 ? 0xc1 + c : c < 18 ? 0xd1 + c - 9 : 0xe2 + c - 18;
    }
  }
  return out;
}

function int(value: number, big = false): Buffer {
  const b = Buffer.alloc(4);
  if (big) b.writeInt32BE(value); else b.writeInt32LE(value);
  return b;
}

const MSG_ID = Buffer.from('414D5120514D3120202020202020202000000000000000AA', 'hex');
const CORREL_ID = Buffer.alloc(24, 0x11);

/** An MQXQH with the version-1 MQMD inside, as a queue manager writes one onto a transmission queue. */
function xqh(next: Shape, o: { big?: boolean; ebcdic?: boolean; priority?: number; replyToQ?: string } = {}): Buffer {
  const big = o.big ?? false;
  const e = o.ebcdic ?? false;
  const md = Buffer.concat([
    text('MD', 4, e), int(1, big), int(0, big), int(8, big), int(-1, big), int(0, big),
    int(next.encoding, big), int(next.ccsid, big), text(next.format, 8, e),
    int(o.priority ?? 6, big), int(1, big), MSG_ID, CORREL_ID, int(0, big),
    text(o.replyToQ ?? 'MY.REPLY', 48, e), text('QM1', 48, e), text('MCAPP', 12, e),
    Buffer.alloc(32), text('', 32, e), int(11, big), text('ORDERS', 28, e),
    text('20261210', 8, e), text('21545365', 8, e), text('', 4, e),
  ]);
  assert.equal(md.length, 324);
  return Buffer.concat([text('XQH ', 4, e), int(1, big), text('APP.ORDERS', 48, e), text('QM2', 48, e), md]);
}

function rfh2(folders: string[], next: Shape): Buffer {
  const data = folders.map((xml) => {
    const bytes = Buffer.from(xml, 'utf8');
    const padded = Buffer.alloc(Math.ceil(bytes.length / 4) * 4, 0x20);
    bytes.copy(padded);
    return Buffer.concat([int(padded.length), padded]);
  });
  const length = 36 + data.reduce((n, b) => n + b.length, 0);
  return Buffer.concat([
    text('RFH ', 4), int(2), int(length), int(next.encoding), int(next.ccsid),
    text(next.format, 8), int(0), int(1208), ...data,
  ]);
}

function dlh(next: Shape): Buffer {
  return Buffer.concat([
    text('DLH ', 4), int(1), int(2087), text('QM2', 48), text('QM1', 48),
    int(next.encoding), int(next.ccsid), text(next.format, 8), int(7), text('RUNMQCHL', 28),
    text('20261210', 8), text('22000000', 8),
  ]);
}

const STR: Shape = { format: 'MQSTR', ccsid: 1208, encoding: LE };
const HRF2: Shape = { format: 'MQHRF2', ccsid: 1208, encoding: LE };
const XMIT: Shape = { format: 'MQXMIT', ccsid: 850, encoding: LE };
const BODY = Buffer.from('order 42 on its way', 'utf8');

/** As a queue manager on Linux puts one there: XQH › RFH2 › MQSTR. */
function onTransmissionQueue(): Buffer {
  return Buffer.concat([xqh(HRF2), rfh2(['<usr><Color>red</Color></usr>'], STR), BODY]);
}

function browsed(body: Buffer, shape: Shape): BrowsedMessage {
  const md: MessageDescriptor = {
    msgId: MSG_ID, correlId: CORREL_ID, format: shape.format, encoding: shape.encoding, ccsid: shape.ccsid,
    persistence: 1, priority: 6, putDate: '20261210', putTime: '21545365', userId: 'mqm', putApplName: 'amqrmppa',
    putApplType: 7, replyToQ: '', replyToQMgr: '', msgType: 8, expiry: -1, backoutCount: 0, feedback: 0,
  };
  return { position: 1, md, length: body.length, head: body };
}

test('a message on a transmission queue reads as XQH › RFH2 › MQSTR, with the MQMD it was put with', () => {
  const parsed = parseHeaders(onTransmissionQueue(), XMIT);
  assert.equal(parsed.problem, undefined);
  assert.equal(formatChain(parsed), 'XQH › RFH2 › MQSTR');
  const header = parsed.headers[0] as TransmissionHeader;
  assert.equal(header.remoteQueue, 'APP.ORDERS');
  assert.equal(header.remoteQmgr, 'QM2');
  assert.deepEqual(header.next, HRF2);
  assert.equal(header.original.priority, 6);
  assert.equal(header.original.replyToQ, 'MY.REPLY');
  assert.deepEqual(header.original.msgId, MSG_ID);
  assert.equal(header.original.putApplName, 'ORDERS');
});

test('one from z/OS reads in EBCDIC and big-endian, the MQMD inside it too', () => {
  const data = Buffer.concat([
    xqh({ format: 'MQSTR', ccsid: 500, encoding: BE }, { big: true, ebcdic: true, priority: 3 }),
    Buffer.from([0xc8, 0x85, 0x93, 0x93, 0x96]),
  ]);
  const parsed = parseHeaders(data, { format: 'MQXMIT', ccsid: 500, encoding: BE });
  assert.equal(formatChain(parsed), 'XQH › MQSTR');
  const header = parsed.headers[0] as TransmissionHeader;
  assert.equal(header.remoteQueue, 'APP.ORDERS');
  assert.equal(header.original.priority, 3);
  assert.deepEqual(header.next, { format: 'MQSTR', ccsid: 500, encoding: BE });
});

test('the Data column says where it is going, and F3 shows the header with the original MQMD', () => {
  const data = onTransmissionQueue();
  const message = browsed(data, XMIT);
  assert.equal(preview(message), '→ APP.ORDERS at QM2: order 42 on its way');
  const page = renderMessage({ qmgr: 'QM1', queue: 'QM2' }, message, data);
  assert.match(page, /Transmission header \(MQXQH\)/);
  assert.match(page, /^Going to\s+APP\.ORDERS at QM2$/m);
  assert.match(page, /^Put by\s+MCAPP 'ORDERS' \(Windows\)$/m);
  assert.match(page, /^Reply to\s+MY\.REPLY at QM1$/m);
  assert.match(page, /^  usr\.Color  red$/m);
  assert.ok(page.endsWith('order 42 on its way'));
});

test('a header cut off, or not what the MQMD said, is reported rather than read past', () => {
  assert.match(parseHeaders(onTransmissionQueue().subarray(0, 200), XMIT).problem ?? '', /transmission header is cut off/);
  assert.match(parseHeaders(BODY, XMIT).problem ?? '', /says a transmission header follows, and none does/);
});

/** What `readTo` hands the target for a message read off a queue. */
function from(data: Buffer, shape: Shape): PutDescriptor {
  return { ...shape, priority: 0, persistence: 0, envelopes: envelopesOf(parseHeaders(data, shape).headers) };
}

test('onto an ordinary queue it goes as it was put: without the XQH, with its own MQMD', () => {
  const data = onTransmissionQueue();
  const { body, descriptor } = unwrap(data, from(data, XMIT), { name: 'DEV.QUEUE.1', transmission: false });
  assert.deepEqual(body, data.subarray(428));
  assert.equal(descriptor.format, 'MQHRF2');
  assert.equal(descriptor.priority, 6);
  assert.equal(descriptor.persistence, 1);
  assert.equal(descriptor.replyToQ, 'MY.REPLY');
  assert.deepEqual(descriptor.correlId, CORREL_ID);
  assert.equal(descriptor.envelopes, undefined);
});

test('onto a transmission queue it goes as it is; a dead-letter header in front comes off', () => {
  const data = onTransmissionQueue();
  const kept = unwrap(data, from(data, XMIT), { name: 'QM2', transmission: true });
  assert.equal(kept.body, data);
  assert.equal(kept.descriptor.format, 'MQXMIT');

  // A message a channel could not deliver: DLH › XQH. Back onto a transmission queue, without the DLH.
  const dead = Buffer.concat([dlh(XMIT), data]);
  const deadShape: Shape = { format: 'MQDEAD', ccsid: 1208, encoding: LE };
  const retried = unwrap(dead, from(dead, deadShape), { name: 'QM2', transmission: true });
  assert.deepEqual(retried.body, data);
  assert.equal(retried.descriptor.format, 'MQXMIT');
  // And onto an ordinary queue, without either.
  assert.equal(unwrap(dead, from(dead, deadShape), { name: 'DEV.QUEUE.1', transmission: false }).descriptor.format, 'MQHRF2');
});

test('a message without a transmission header is refused by a transmission queue', () => {
  const plain = Buffer.concat([rfh2(['<usr><Color>red</Color></usr>'], STR), BODY]);
  assert.throws(() => unwrap(plain, from(plain, HRF2), { name: 'QM2', transmission: true }), (err: unknown) =>
    err instanceof UserFacingError && /QM2 is a transmission queue, and takes only messages with a transmission header/.test(err.message));
  assert.throws(() => unwrap(BODY, STR, { name: 'QM2', transmission: true }), UserFacingError);
});

test('a file that starts with an MQ header is put with its format', () => {
  assert.deepEqual(formatOfBytes(onTransmissionQueue()), { format: 'MQXMIT', ccsid: 1208, encoding: LE });
  const zos = xqh({ format: 'MQSTR', ccsid: 500, encoding: BE }, { big: true, ebcdic: true });
  assert.deepEqual(formatOfBytes(zos), { format: 'MQXMIT', ccsid: 500, encoding: BE });
  assert.deepEqual(formatOfBytes(rfh2([], STR)), { format: 'MQHRF2', ccsid: 1208, encoding: LE });
  assert.deepEqual(formatOfBytes(dlh(STR)), { format: 'MQDEAD', ccsid: 1208, encoding: LE });
  assert.equal(formatOfBytes(BODY), undefined);
  assert.equal(formatOfBytes(Buffer.from('XQH is just a word here')), undefined);
});

test('F4 behind the XQH tells the MQMD inside it what now follows', () => {
  const data = onTransmissionQueue();
  const bare = rewriteProperties(data, XMIT, []);
  assert.deepEqual(bare.shape, XMIT);
  assert.equal(formatChain(parseHeaders(bare.body, XMIT)), 'XQH › MQSTR');

  const again = rewriteProperties(bare.body, XMIT, parseProperties('usr.Color string blue'));
  const parsed = parseHeaders(again.body, XMIT);
  assert.equal(formatChain(parsed), 'XQH › RFH2 › MQSTR');
  assert.deepEqual(again.body.subarray(parsed.payload.offset), BODY);
});
