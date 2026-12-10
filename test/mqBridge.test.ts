import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PutDescriptor } from '../src/mq/client';
import { envelopesOf, formatOfBytes, unwrap } from '../src/mq/envelope';
import {
  formatChain, parseHeaders, type CicsBridgeHeader, type ImsBridgeHeader, type Shape,
} from '../src/mq/headers';
import { preview, renderMessage, type BrowsedMessage, type MessageDescriptor } from '../src/mq/message';
import { parseProperties, renderProperties, rewriteProperties } from '../src/mq/properties';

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

interface Bridge {
  big?: boolean;
  ebcdic?: boolean;
  /** What the header says follows; zero encoding and CCSID, as the bridges write them, unless `chained`. */
  format: string;
  chained?: { encoding: number; ccsid: number };
}

const INSTANCE = Buffer.from('00112233445566778899AABBCCDDEEFF', 'hex');

/** An MQIIH, as a program sending to the IMS bridge builds one. */
function iih(o: Bridge & { tranState?: string; commitMode?: string; securityScope?: string; flags?: number }): Buffer {
  const big = o.big ?? false;
  const e = o.ebcdic ?? false;
  const out = Buffer.concat([
    text('IIH ', 4, e), int(1, big), int(84, big), int(o.chained?.encoding ?? 0, big), int(o.chained?.ccsid ?? 0, big),
    text(o.format, 8, e), int(o.flags ?? 0, big),
    text('LTERM1', 8, e), text('MFSMAP1', 8, e), text('MQIMSVS', 8, e), text('SECRET', 8, e), INSTANCE,
    text(o.tranState ?? 'C', 1, e), text(o.commitMode ?? '1', 1, e), text(o.securityScope ?? 'F', 1, e), text('', 1, e),
  ]);
  assert.equal(out.length, 84);
  return out;
}

interface Cics extends Bridge {
  version?: number;
  returnCode?: number;
  compCode?: number;
  reason?: number;
  fn?: Buffer;
  abend?: string;
  transactionId?: string;
  linkType?: number;
  errorOffset?: number;
}

const FACILITY = Buffer.from('0102030405060708', 'hex');

/** An MQCIH, version 2 (180 bytes) unless it says 1 (164). */
function cih(o: Cics): Buffer {
  const big = o.big ?? false;
  const e = o.ebcdic ?? false;
  const version = o.version ?? 2;
  const out = Buffer.concat([
    text('CIH ', 4, e), int(version, big), int(version === 1 ? 164 : 180, big),
    int(o.chained?.encoding ?? 0, big), int(o.chained?.ccsid ?? 0, big), text(o.format, 8, e), int(0, big),
    int(o.returnCode ?? 0, big), int(o.compCode ?? 0, big), int(o.reason ?? 0, big),
    int(0x111, big), int(-2, big), int(o.linkType ?? 1, big), int(-1, big), int(0, big), int(0, big), int(0, big), int(0, big),
    FACILITY, o.fn ?? text('', 4, e), text(o.abend ?? '', 4, e), text('SECRET', 8, e), text('', 8, e),
    text('', 8, e), text('CIC2', 4, e), text('RORD', 4, e), text(o.transactionId ?? 'ORD1', 4, e),
    text('', 4, e), text('', 4, e), text('', 4, e), text('', 4, e), text('', 4, e), text('', 8, e), text('', 8, e),
    ...(version === 1 ? [] : [int(0, big), int(o.errorOffset ?? 0, big), int(0, big), int(0, big)]),
  ]);
  assert.equal(out.length, version === 1 ? 164 : 180);
  return out;
}

function rfh2(folders: string[], next: Shape, big = false): Buffer {
  const data = folders.map((xml) => {
    const bytes = Buffer.from(xml, 'utf8');
    const padded = Buffer.alloc(Math.ceil(bytes.length / 4) * 4, 0x20);
    bytes.copy(padded);
    return Buffer.concat([int(padded.length, big), padded]);
  });
  const length = 36 + data.reduce((n, b) => n + b.length, 0);
  return Buffer.concat([
    text('RFH ', 4), int(2, big), int(length, big), int(next.encoding, big), int(next.ccsid, big),
    text(next.format, 8), int(0, big), int(1208, big), ...data,
  ]);
}

function dlh(next: Shape): Buffer {
  return Buffer.concat([
    text('DLH ', 4), int(1), int(2085), text('CICS01.BRIDGE.QUEUE', 48), text('QM1', 48),
    int(next.encoding), int(next.ccsid), text(next.format, 8), int(7), text('RUNMQCHL', 28),
    text('20261210', 8), text('22000000', 8),
  ]);
}

/** An IMS transaction: one LLZZ segment, LL counting itself. */
function llzz(value: string, big = false, ebcdic = false): Buffer {
  const data = text(value, value.length, ebcdic);
  const ll = Buffer.alloc(4);
  if (big) ll.writeUInt16BE(data.length + 4); else ll.writeUInt16LE(data.length + 4);
  return Buffer.concat([ll, data]);
}

const IMS: Shape = { format: 'MQIMS', ccsid: 819, encoding: LE };
const CICS: Shape = { format: 'MQCICS', ccsid: 819, encoding: LE };
const ZOS_IMS: Shape = { format: 'MQIMS', ccsid: 500, encoding: BE };
const ZOS_CICS: Shape = { format: 'MQCICS', ccsid: 500, encoding: BE };
const HRF2: Shape = { format: 'MQHRF2', ccsid: 1208, encoding: LE };
const COMMAREA = Buffer.from('ORDPROG 42 WIDGETS', 'latin1');

function browsed(body: Buffer, shape: Shape): BrowsedMessage {
  const md: MessageDescriptor = {
    msgId: Buffer.alloc(24, 0xaa), correlId: Buffer.alloc(24), format: shape.format, encoding: shape.encoding,
    ccsid: shape.ccsid, persistence: 1, priority: 4, putDate: '20261210', putTime: '21545365', userId: 'mcapp',
    putApplName: 'ORDERS', putApplType: 11, replyToQ: 'ORD.REPLY', replyToQMgr: 'QM1', msgType: 1, expiry: -1,
    backoutCount: 0, feedback: 0,
  };
  return { position: 1, md, length: body.length, head: body };
}

const NAMES = (reason: number): string | undefined =>
  ({ 0: 'MQRC_NONE', 2085: 'MQRC_UNKNOWN_OBJECT_NAME', 2033: 'MQRC_NO_MSG_AVAILABLE' } as Record<number, string>)[reason];

test('an IMS bridge request reads as IIH › MQIMSVS, and what follows is in the IIH\'s own encoding and CCSID', () => {
  const data = Buffer.concat([iih({ format: 'MQIMSVS' }), llzz('IVTNO DISPLAY LAST1')]);
  const parsed = parseHeaders(data, IMS);
  assert.equal(parsed.problem, undefined);
  assert.equal(formatChain(parsed), 'IIH › MQIMSVS');
  const header = parsed.headers[0] as ImsBridgeHeader;
  assert.equal(header.length, 84);
  assert.equal(header.ltermOverride, 'LTERM1');
  assert.equal(header.mfsMapName, 'MFSMAP1');
  assert.equal(header.replyToFormat, 'MQIMSVS');
  assert.deepEqual(header.tranInstanceId, INSTANCE);
  assert.equal(header.tranState, 'C');
  assert.equal(header.commitMode, '1');
  assert.equal(header.securityScope, 'F');
  // Encoding and CCSID are zero in the header: the MQMD's go on.
  assert.deepEqual(header.next, { format: 'MQIMSVS', ccsid: 819, encoding: LE });
  assert.equal(parsed.payload.offset, 84);
  // The Data column reads the segments' text, not their binary LL and ZZ.
  assert.equal(preview(browsed(data, IMS)), 'IVTNO DISPLAY LAST1');
});

test('IMS data of several segments reads as their text; one cut off by the listing as far as it goes', () => {
  const data = Buffer.concat([iih({ format: 'MQIMSVS' }), llzz('IVTNO'), llzz('DISPLAY LAST1')]);
  assert.equal(preview(browsed(data, IMS)), 'IVTNO DISPLAY LAST1');
  assert.equal(preview(browsed(data.subarray(0, data.length - 3), IMS)), 'IVTNO DISPLAY LA');
  // An LL that cannot be one is not taken for segments.
  const odd = Buffer.concat([iih({ format: 'MQIMSVS' }), Buffer.from([0, 0, 0, 0]), Buffer.from('IVTNO', 'latin1')]);
  assert.equal(preview(browsed(odd, IMS)), "x'000000004956544E4F'");
});

test('one from z/OS reads in EBCDIC and big-endian', () => {
  const data = Buffer.concat([
    iih({ format: 'MQIMSVS', big: true, ebcdic: true, tranState: '', commitMode: '0', securityScope: 'C', flags: 0x21 }),
    llzz('IVTNO DISPLAY LAST1', true, true),
  ]);
  const parsed = parseHeaders(data, ZOS_IMS);
  assert.equal(formatChain(parsed), 'IIH › MQIMSVS');
  const header = parsed.headers[0] as ImsBridgeHeader;
  assert.equal(header.ltermOverride, 'LTERM1');
  assert.equal(header.flags, 0x21);
  assert.equal(header.tranState, '');
  assert.deepEqual(header.next, { format: 'MQIMSVS', ccsid: 500, encoding: BE });
  assert.equal(preview(browsed(data, ZOS_IMS)), 'IVTNO DISPLAY LAST1');

  const page = renderMessage({ qmgr: 'QM1', queue: 'IMS.BRIDGE' }, browsed(data, ZOS_IMS), data);
  assert.match(page, /IMS bridge header \(MQIIH\)/);
  assert.match(page, /^LTERM override\s+LTERM1$/m);
  assert.match(page, /^MFS map name\s+MFSMAP1$/m);
  assert.match(page, /^Reply format\s+MQIMSVS$/m);
  assert.match(page, /^Transaction instance\s+x'00112233445566778899AABBCCDDEEFF'$/m);
  assert.match(page, /^Transaction state\s+Not in conversation$/m);
  assert.match(page, /^Commit mode\s+Commit then send \(CM0\)$/m);
  assert.match(page, /^Security scope\s+Check$/m);
  assert.match(page, /^Flags\s+Pass expiration, CM0 request-response$/m);
  assert.doesNotMatch(page, /SECRET/);
});

test('a CICS bridge request reads as CIH, version 2, with what the bridge is to run', () => {
  const data = Buffer.concat([cih({ format: '' }), COMMAREA]);
  const parsed = parseHeaders(data, CICS);
  assert.equal(parsed.problem, undefined);
  assert.equal(formatChain(parsed), 'CIH');
  const header = parsed.headers[0] as CicsBridgeHeader;
  assert.equal(header.length, 180);
  assert.equal(header.version, 2);
  assert.equal(header.transactionId, 'ORD1');
  assert.equal(header.uowControl, 0x111);
  assert.equal(header.getWaitInterval, -2);
  assert.equal(header.outputDataLength, -1);
  assert.equal(header.remoteSysId, 'CIC2');
  assert.equal(header.remoteTransId, 'RORD');
  assert.deepEqual(header.facility, FACILITY);
  assert.equal(parsed.payload.offset, 180);

  const message = browsed(data, CICS);
  // A request says nothing first: there is nothing wrong to tell.
  assert.equal(preview(message), 'ORDPROG 42 WIDGETS');
  const page = renderMessage({ qmgr: 'QM1', queue: 'CICS01.BRIDGE.QUEUE' }, message, data);
  assert.match(page, /CICS bridge header \(MQCIH\)/);
  assert.match(page, /^Return code\s+MQCRC_OK \(0\)$/m);
  assert.doesNotMatch(page, /^Completion code/m);
  assert.match(page, /^Transaction\s+ORD1$/m);
  assert.match(page, /^Facility\s+x'0102030405060708'$/m);
  assert.match(page, /^Link type\s+Program \(DPL\)$/m);
  assert.match(page, /^UOW control\s+Only$/m);
  assert.match(page, /^Get wait interval\s+As the bridge is set up$/m);
  assert.match(page, /^Output data length\s+As input$/m);
  assert.match(page, /^Remote sysid\s+CIC2$/m);
  assert.match(page, /^Remote transid\s+RORD$/m);
  assert.match(page, /^Version\s+2$/m);
  assert.doesNotMatch(page, /SECRET/);
});

test('a CICS reply from z/OS with an abend says so first in the Data column, version 1 too', () => {
  const data = Buffer.concat([
    cih({ format: '', big: true, ebcdic: true, version: 1, returnCode: 5, compCode: 2, abend: 'ASRA' }),
    text('ORDPROG', 7, true),
  ]);
  const parsed = parseHeaders(data, ZOS_CICS);
  assert.equal(parsed.problem, undefined);
  const header = parsed.headers[0] as CicsBridgeHeader;
  assert.equal(header.length, 164);
  assert.equal(header.errorOffset, undefined);
  assert.equal(header.abendCode, 'ASRA');
  assert.deepEqual(header.next, { format: '', ccsid: 500, encoding: BE });

  const message = browsed(data, ZOS_CICS);
  assert.equal(preview(message), 'APPLICATION_ABEND ASRA: ORDPROG');
  const page = renderMessage({ qmgr: 'QM1', queue: 'ORD.REPLY' }, message, data);
  assert.match(page, /^Return code\s+MQCRC_APPLICATION_ABEND \(5\)$/m);
  assert.match(page, /^Abend code\s+ASRA$/m);
  assert.match(page, /^Version\s+1$/m);

  // An abend with return code OK still leads.
  const ok = Buffer.concat([cih({ format: '', abend: 'AEI0' }), COMMAREA]);
  assert.equal(preview(browsed(ok, CICS)), 'ABEND AEI0: ORDPROG 42 WIDGETS');
});

test('an MQ error in the bridge names the call and the reason; a CICS EXEC error shows EIBRESP', () => {
  const mq = Buffer.concat([
    cih({ format: '', returnCode: 2, compCode: 2, reason: 2085, fn: text('OPEN', 4), errorOffset: 12 }), COMMAREA,
  ]);
  const message = browsed(mq, CICS);
  assert.equal(preview(message, 80, NAMES), 'MQ_API_ERROR UNKNOWN_OBJECT_NAME: ORDPROG 42 WIDGETS');
  assert.equal(preview(message), 'MQ_API_ERROR 2085: ORDPROG 42 WIDGETS');
  const page = renderMessage({ qmgr: 'QM1', queue: 'ORD.REPLY' }, message, mq, NAMES);
  assert.match(page, /^Completion code\s+MQCC_FAILED \(2\)$/m);
  assert.match(page, /^Reason\s+MQRC_UNKNOWN_OBJECT_NAME \(2085\)$/m);
  assert.match(page, /^Function\s+MQOPEN$/m);
  assert.match(page, /^Error at offset\s+12$/m);

  const exec = Buffer.concat([
    cih({ format: '', returnCode: 1, compCode: 13, reason: 1, fn: Buffer.from([0x0e, 0x02, 0, 0]) }), COMMAREA,
  ]);
  // EIBRESP2 is CICS's number, not an MQ reason: no name for it, even where one would match.
  assert.equal(preview(browsed(exec, CICS), 80, NAMES), 'CICS_EXEC_ERROR: ORDPROG 42 WIDGETS');
  const execPage = renderMessage({ qmgr: 'QM1', queue: 'ORD.REPLY' }, browsed(exec, CICS), exec, NAMES);
  assert.match(execPage, /^EIBRESP\s+13$/m);
  assert.match(execPage, /^EIBRESP2\s+1$/m);
  assert.match(execPage, /^Function\s+x'0E020000'$/m);
});

test('a bridge header whose encoding and CCSID are filled in is taken at its word', () => {
  // A z/OS CIH in EBCDIC, saying UTF-8 properties follow, then EBCDIC text.
  const data = Buffer.concat([
    cih({ format: 'MQHRF2', big: true, ebcdic: true, chained: { encoding: BE, ccsid: 1208 } }),
    rfh2(['<usr><Order>42</Order></usr>'], { format: 'MQSTR', ccsid: 500, encoding: BE }, true),
    text('HELLO', 5, true),
  ]);
  const parsed = parseHeaders(data, ZOS_CICS);
  assert.equal(parsed.problem, undefined);
  assert.equal(formatChain(parsed), 'CIH › RFH2 › MQSTR');
  assert.deepEqual(parsed.headers[0]!.next, { format: 'MQHRF2', ccsid: 1208, encoding: BE });
  assert.equal(preview(browsed(data, ZOS_CICS)), 'HELLO');
});

test('a bridge header cut off, too short, or not there is reported rather than read past', () => {
  const full = Buffer.concat([iih({ format: 'MQIMSVS' }), llzz('IVTNO')]);
  assert.match(parseHeaders(full.subarray(0, 60), IMS).problem ?? '', /IMS bridge header is cut off/);
  assert.match(parseHeaders(COMMAREA, IMS).problem ?? '', /says an IMS bridge header follows, and none does/);
  const cics = cih({ format: '' });
  assert.match(parseHeaders(cics.subarray(0, 170), CICS).problem ?? '', /CICS bridge header is cut off/);
  assert.match(parseHeaders(COMMAREA, CICS).problem ?? '', /says a CICS bridge header follows, and none does/);
  const short = Buffer.from(cics);
  short.writeInt32LE(100, 8);
  assert.match(parseHeaders(short, CICS).problem ?? '', /says it is 100 bytes long, which is shorter than its version 1/);
});

/** What `readTo` hands the target for a message read off a queue. */
function from(data: Buffer, shape: Shape): PutDescriptor {
  return { ...shape, priority: 0, persistence: 0, envelopes: envelopesOf(parseHeaders(data, shape).headers) };
}

test('a bridge header is the request, not an envelope: a copy keeps it, and only a DLH in front comes off', () => {
  const request = Buffer.concat([cih({ format: '' }), COMMAREA]);
  assert.deepEqual(envelopesOf(parseHeaders(request, CICS).headers), []);
  const kept = unwrap(request, from(request, CICS), { name: 'DEV.QUEUE.2', transmission: false });
  assert.equal(kept.body, request);
  assert.equal(kept.descriptor.format, 'MQCICS');

  // One the bridge queue would not take: DLH › CIH. Retried, it goes as the request it was.
  const dead = Buffer.concat([dlh(CICS), request]);
  const deadShape: Shape = { format: 'MQDEAD', ccsid: 819, encoding: LE };
  assert.equal(formatChain(parseHeaders(dead, deadShape)), 'DLH › CIH');
  assert.deepEqual(envelopesOf(parseHeaders(dead, deadShape).headers).map((e) => e.kind), ['dlh']);
  const retried = unwrap(dead, from(dead, deadShape), { name: 'CICS01.BRIDGE.QUEUE', transmission: false });
  assert.deepEqual(retried.body, request);
  assert.equal(retried.descriptor.format, 'MQCICS');
  assert.equal(retried.descriptor.ccsid, 819);
});

test('a file that starts with a bridge header is put with its format', () => {
  assert.deepEqual(formatOfBytes(iih({ format: 'MQIMSVS' })), { format: 'MQIMS', ccsid: 1208, encoding: LE });
  assert.deepEqual(
    formatOfBytes(iih({ format: 'MQIMSVS', big: true, ebcdic: true })), { format: 'MQIMS', ccsid: 500, encoding: BE },
  );
  assert.deepEqual(formatOfBytes(cih({ format: '' })), { format: 'MQCICS', ccsid: 1208, encoding: LE });
  assert.deepEqual(
    formatOfBytes(cih({ format: '', big: true, ebcdic: true, version: 1 })), { format: 'MQCICS', ccsid: 500, encoding: BE },
  );
  assert.equal(formatOfBytes(Buffer.from('CIH is just a word here')), undefined);
});

test('F4 on RFH2 › IIH rewrites the RFH2 in front, and a new one goes in front of the IIH, not behind it', () => {
  const header = iih({ format: 'MQIMSVS' });
  const segment = llzz('IVTNO DISPLAY LAST1');
  const data = Buffer.concat([rfh2(['<usr><Color>red</Color></usr>'], IMS), header, segment]);
  assert.equal(formatChain(parseHeaders(data, HRF2)), 'RFH2 › IIH › MQIMSVS');
  assert.match(renderProperties({ qmgr: 'QM1', queue: 'IMS.BRIDGE', position: 1, msgId: 'AA' }, data, HRF2), /usr\.Color\s+string\s+red/);

  const blue = rewriteProperties(data, HRF2, parseProperties('usr.Color string blue'));
  assert.equal(blue.changed, true);
  assert.equal(formatChain(parseHeaders(blue.body, HRF2)), 'RFH2 › IIH › MQIMSVS');
  assert.ok(blue.body.subarray(blue.body.length - 84 - segment.length).equals(Buffer.concat([header, segment])));

  const bare = rewriteProperties(data, HRF2, []);
  assert.deepEqual(bare.shape, IMS);
  assert.deepEqual(bare.body, Buffer.concat([header, segment]));

  const again = rewriteProperties(bare.body, IMS, parseProperties('usr.Color string green'));
  assert.equal(again.shape.format, 'MQHRF2');
  const parsed = parseHeaders(again.body, again.shape);
  assert.equal(formatChain(parsed), 'RFH2 › IIH › MQIMSVS');
  assert.deepEqual(parsed.headers[0]!.next, { format: 'MQIMS', ccsid: 819, encoding: LE });
  // The IIH and the IMS data behind it are as they were, byte for byte.
  assert.deepEqual(again.body.subarray(parsed.headers[1]!.offset), Buffer.concat([header, segment]));
});

test('F4 on CIH › RFH2 tells the CIH what now follows, in its own byte order and characters', () => {
  const str: Shape = { format: 'MQSTR', ccsid: 500, encoding: BE };
  const body = text('HELLO', 5, true);
  const data = Buffer.concat([
    cih({ format: 'MQHRF2', big: true, ebcdic: true, chained: { encoding: BE, ccsid: 1208 } }),
    rfh2(['<usr><Order>42</Order></usr>'], str, true),
    body,
  ]);
  const changed = rewriteProperties(data, ZOS_CICS, parseProperties('usr.Order i4 43'));
  assert.equal(formatChain(parseHeaders(changed.body, ZOS_CICS)), 'CIH › RFH2 › MQSTR');
  assert.deepEqual(changed.shape, ZOS_CICS);

  const bare = rewriteProperties(data, ZOS_CICS, []);
  assert.deepEqual(bare.shape, ZOS_CICS);
  const parsed = parseHeaders(bare.body, ZOS_CICS);
  assert.equal(formatChain(parsed), 'CIH › MQSTR');
  assert.deepEqual(parsed.headers[0]!.next, str);
  // Written where an MQCIH keeps them: big-endian, and the format in EBCDIC.
  assert.equal(bare.body.readInt32BE(12), BE);
  assert.equal(bare.body.readInt32BE(16), 500);
  assert.deepEqual(bare.body.subarray(20, 28), text('MQSTR', 8, true));
  assert.deepEqual(bare.body.subarray(180), body);
  assert.equal(preview(browsed(bare.body, ZOS_CICS)), 'HELLO');
});
