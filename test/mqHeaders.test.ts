import { test } from 'node:test';
import assert from 'node:assert/strict';
import { folderProperties, formatChain, parseHeaders } from '../src/mq/headers';
import { preview, renderMessage, type BrowsedMessage, type MessageDescriptor } from '../src/mq/message';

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

function int(value: number, big: boolean): Buffer {
  const b = Buffer.alloc(4);
  if (big) b.writeInt32BE(value); else b.writeInt32LE(value);
  return b;
}

function dlh(o: { reason: number; dest: string; format: string; ccsid: number; encoding: number; big?: boolean; ebcdic?: boolean }): Buffer {
  const big = o.big ?? false;
  const e = o.ebcdic ?? false;
  return Buffer.concat([
    text('DLH ', 4, e), int(1, big), int(o.reason, big), text(o.dest, 48, e), text('QM1', 48, e),
    int(o.encoding, big), int(o.ccsid, big), text(o.format, 8, e), int(7, big), text('RUNMQCHL', 28, e),
    text('20261209', 8, e), text('17450000', 8, e),
  ]);
}

function rfh2(folders: string[], next: { format: string; ccsid: number; encoding: number }): Buffer {
  const data = folders.map((xml) => {
    const bytes = Buffer.from(xml, 'utf8');
    const padded = Buffer.alloc(Math.ceil(bytes.length / 4) * 4, 0x20);
    bytes.copy(padded);
    return Buffer.concat([int(padded.length, false), padded]);
  });
  const length = 36 + data.reduce((n, b) => n + b.length, 0);
  return Buffer.concat([
    text('RFH ', 4), int(2, false), int(length, false), int(next.encoding, false), int(next.ccsid, false),
    text(next.format, 8), int(0, false), int(1208, false), ...data,
  ]);
}

test('a dead letter from z/OS reads in EBCDIC and big-endian, and says where it was going', () => {
  const data = Buffer.concat([
    dlh({ reason: 2085, dest: 'APP.ORDERS', format: 'MQSTR', ccsid: 500, encoding: BE, big: true, ebcdic: true }),
    Buffer.from([0xc8, 0x85, 0x93, 0x93, 0x96]),
  ]);
  const parsed = parseHeaders(data, { format: 'MQDEAD  ', ccsid: 500, encoding: BE });
  assert.equal(parsed.problem, undefined);
  const [header] = parsed.headers;
  assert.equal(header?.kind, 'dlh');
  assert.ok(header?.kind === 'dlh');
  assert.equal(header.reason, 2085);
  assert.equal(header.destQueue, 'APP.ORDERS');
  assert.equal(header.putApplName, 'RUNMQCHL');
  assert.deepEqual(parsed.payload, { format: 'MQSTR', ccsid: 500, encoding: BE, offset: 172 });
});

test('a chain of headers is followed to the payload: DLH, then RFH2, then text', () => {
  const body = Buffer.from('{"order": 42}', 'utf8');
  const data = Buffer.concat([
    dlh({ reason: 2053, dest: 'APP.FULL', format: 'MQHRF2', ccsid: 1208, encoding: LE }),
    rfh2(['<mcd><Msd>jms_text</Msd></mcd>', '<usr><Color>red</Color><Count dt="i4">3</Count></usr>'],
      { format: 'MQSTR', ccsid: 1208, encoding: LE }),
    body,
  ]);
  const parsed = parseHeaders(data, { format: 'MQDEAD', ccsid: 819, encoding: LE });
  assert.deepEqual(parsed.headers.map((h) => h.kind), ['dlh', 'rfh2']);
  assert.equal(formatChain(parsed), 'DLH › RFH2 › MQSTR');
  assert.deepEqual(data.subarray(parsed.payload.offset), body);
  const folders = parsed.headers[1]!.kind === 'rfh2' ? parsed.headers[1]!.folders : [];
  assert.equal(folders[1], '<usr><Color>red</Color><Count dt="i4">3</Count></usr>');
});

test('a header cut off where the listing stopped reading is said to be, not read past', () => {
  const data = dlh({ reason: 2053, dest: 'Q', format: 'MQSTR', ccsid: 1208, encoding: LE }).subarray(0, 100);
  const parsed = parseHeaders(data, { format: 'MQDEAD', ccsid: 1208, encoding: LE });
  assert.deepEqual(parsed.headers, []);
  assert.match(parsed.problem ?? '', /cut off/);
  // And a format that promises a header with none there is not believed.
  assert.match(parseHeaders(Buffer.alloc(200), { format: 'MQHRF2', ccsid: 1208, encoding: LE }).problem ?? '', /none does/);
});

test('folder XML flattens to properties, with types and nulls; what is not XML is left alone', () => {
  assert.deepEqual(folderProperties('<usr><Color>red &amp; blue</Color><Count dt="i4">3</Count><Gone xsi:nil="true"/></usr>'), [
    { name: 'usr.Color', value: 'red & blue' },
    { name: 'usr.Count', value: '3', type: 'i4' },
    { name: 'usr.Gone', value: '', nil: true },
  ]);
  assert.deepEqual(folderProperties('<jms><Dst>queue:///APP.Q</Dst><Tms>1765300000000</Tms></jms>')?.map((p) => p.name), ['jms.Dst', 'jms.Tms']);
  assert.equal(folderProperties('<usr><a>1</b></usr>'), undefined);
});

function md(patch: Partial<MessageDescriptor>): MessageDescriptor {
  return {
    msgId: Buffer.alloc(24, 1), correlId: Buffer.alloc(24), format: 'MQSTR', encoding: LE, ccsid: 1208,
    persistence: 1, priority: 0, putDate: '20261209', putTime: '17450000', userId: 'mqm', putApplName: 'runmqchl',
    putApplType: 7, replyToQ: '', replyToQMgr: '', msgType: 8, expiry: -1, backoutCount: 0, feedback: 0, ...patch,
  };
}

test('a dead letter lists with its reason and destination, and F3 shows its headers and properties', () => {
  const data = Buffer.concat([
    dlh({ reason: 2085, dest: 'NO.SUCH.QUEUE', format: 'MQHRF2', ccsid: 1208, encoding: LE }),
    rfh2(['<usr><Color>red</Color></usr>'], { format: 'MQSTR', ccsid: 1208, encoding: LE }),
    Buffer.from('hello', 'utf8'),
  ]);
  const message: BrowsedMessage = { position: 1, md: md({ format: 'MQDEAD' }), length: data.length, head: data };
  const names = (reason: number) => (reason === 2085 ? 'MQRC_UNKNOWN_OBJECT_NAME' : undefined);
  assert.equal(preview(message, 80, names), 'UNKNOWN_OBJECT_NAME → NO.SUCH.QUEUE: hello');
  const page = renderMessage({ qmgr: 'QM1', queue: 'DEV.DEAD.LETTER.QUEUE' }, message, data, names);
  assert.match(page, /Dead-letter header \(MQDLH\)/);
  assert.match(page, /^Reason\s+MQRC_UNKNOWN_OBJECT_NAME \(2085\)$/m);
  assert.match(page, /^Was going to\s+NO\.SUCH\.QUEUE at QM1$/m);
  assert.match(page, /Properties \(MQRFH2\)/);
  assert.match(page, /^  usr\.Color  red$/m);
  assert.match(page, /Body — MQSTR, CCSID 1208/);
  assert.ok(page.endsWith('hello'));
});
