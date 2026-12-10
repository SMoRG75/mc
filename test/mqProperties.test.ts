import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UserFacingError } from '../src/core/errors';
import { folderProperties, formatChain, parseHeaders, type Rfh2Header, type Shape } from '../src/mq/headers';
import { parseProperties, renderProperties, rewriteProperties } from '../src/mq/properties';

const LE = 546;
const BE = 785;
const WHERE = { qmgr: 'QM1', queue: 'DEV.QUEUE.1', position: 3, msgId: '414D51' };

function int(value: number, big = false): Buffer {
  const b = Buffer.alloc(4);
  if (big) b.writeInt32BE(value); else b.writeInt32LE(value);
  return b;
}

function ascii(value: string, length: number): Buffer {
  return Buffer.from(value.padEnd(length, ' '), 'latin1');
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
    ascii('RFH ', 4), int(2), int(length), int(next.encoding), int(next.ccsid),
    ascii(next.format, 8), int(0), int(1208), ...data,
  ]);
}

function dlh(next: Shape): Buffer {
  return Buffer.concat([
    ascii('DLH ', 4), int(1), int(2085), ascii('NO.SUCH.REPLY', 48), ascii('QM1', 48),
    int(next.encoding), int(next.ccsid), ascii(next.format, 8), int(7), ascii('QM1', 28),
    ascii('20261209', 8), ascii('17450000', 8),
  ]);
}

const MCD = '<mcd><Msd>jms_text</Msd></mcd>';
const USR = '<usr><Color>red</Color><Count dt="i4">3</Count><Gone xsi:nil="true"/><Pad>  x  </Pad></usr>';
const BODY = Buffer.from('order 42', 'utf8');
const STR: Shape = { format: 'MQSTR', ccsid: 1208, encoding: LE };
const HRF2: Shape = { format: 'MQHRF2', ccsid: 1208, encoding: LE };

function withProperties(): Buffer {
  return Buffer.concat([rfh2([MCD, USR], STR), BODY]);
}

function propertiesOf(body: Buffer, md: Shape) {
  const parsed = parseHeaders(body, md);
  assert.equal(parsed.problem, undefined);
  const header = parsed.headers.find((h): h is Rfh2Header => h.kind === 'rfh2');
  return { parsed, folders: header?.folders ?? [], properties: (header?.folders ?? []).flatMap((xml) => folderProperties(xml) ?? []) };
}

test('F4 shows the properties one to a line: name, type, value — null bare, odd blanks quoted', () => {
  const text = renderProperties(WHERE, withProperties(), HRF2);
  assert.match(text, /^# Properties of message 3 on DEV\.QUEUE\.1 at QM1, MsgId x'414D51'$/m);
  const lines = text.split('\n').filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(lines, [
    'mcd.Msd    string  jms_text',
    'usr.Color  string  red',
    'usr.Count  i4      3',
    'usr.Gone   null',
    'usr.Pad    string  "  x  "',
  ]);
});

test('what F4 shows reads back as the properties it showed', () => {
  const { properties } = propertiesOf(withProperties(), HRF2);
  assert.deepEqual(parseProperties(renderProperties(WHERE, withProperties(), HRF2)), properties);
});

test('a message without properties says how to add one', () => {
  assert.match(renderProperties(WHERE, BODY, STR), /has no properties\. Add a line, as: usr\.Color {2}string {2}red/);
});

test('a mistake is refused with its line before anything is put', () => {
  const refused = (text: string, pattern: RegExp) => assert.throws(() => parseProperties(text), (err: unknown) =>
    err instanceof UserFacingError && pattern.test(err.message));
  refused('# comment\nColor string red', /^Line 2: 'Color' is not a property name/);
  refused('usr.Color text red', /'text' is not a property type — those are string, boolean/);
  refused('usr.Small i1 128', /i1 is a whole number from -128 to 127/);
  refused('usr.Big i8 9223372036854775808', /i8 is a whole number/);
  refused('usr.Rate r8 fast', /r8 is a number/);
  refused('usr.On boolean yes', /a boolean is true or false/);
  refused('usr.Blob bin.hex ABC', /bin\.hex is bytes in hex/);
  refused('usr.Gone null x', /a null property has no value/);
  refused('usr.Name string "open', /quoted value is not closed/);
  refused('usr.A string 1\nusr.A string 2', /^Line 2: usr\.A is there twice/);
  refused('usr.A string 1\nusr.A.B string 2', /usr\.A is a property, so usr\.A\.B cannot be inside it/);
  refused('usr.Color', /needs a name, a type and a value/);
  // Names are case-sensitive in MQ, so these are two properties.
  assert.equal(parseProperties('usr.a string 1\nusr.A string 2').length, 2);
});

test('saving what was shown changes nothing, and puts nothing', () => {
  const body = withProperties();
  const result = rewriteProperties(body, HRF2, parseProperties(renderProperties(WHERE, body, HRF2)));
  assert.equal(result.changed, false);
  assert.equal(result.body, body);
});

test('a changed property rewrites its folder; the others keep their bytes, and the body is untouched', () => {
  const body = withProperties();
  const edited = renderProperties(WHERE, body, HRF2)
    .replace(/usr\.Color +string +red/, 'usr.Color  string  blue & <green>')
    .replace(/usr\.Count +i4 +3/, 'usr.Count  i8  4000000000')
    .concat('usr.New.Deep  boolean  true\n');
  const result = rewriteProperties(body, HRF2, parseProperties(edited));
  assert.equal(result.changed, true);
  assert.deepEqual(result.shape, HRF2);
  const { parsed, folders, properties } = propertiesOf(result.body, result.shape);
  assert.equal(formatChain(parsed), 'RFH2 › MQSTR');
  assert.equal(folders[0], MCD);
  assert.equal(folders[1], '<usr><Color>blue &amp; &lt;green&gt;</Color><Count dt="i8">4000000000</Count>'
    + '<Gone xsi:nil="true"/><Pad>  x  </Pad><New><Deep dt="boolean">true</Deep></New></usr>');
  assert.deepEqual(properties.find((p) => p.name === 'usr.Color')?.value, 'blue & <green>');
  assert.equal((parsed.headers[0] as Rfh2Header).length % 4, 0);
  assert.deepEqual(result.body.subarray(parsed.payload.offset), BODY);
});

test('a new folder goes after the ones there were; one emptied goes away', () => {
  const result = rewriteProperties(withProperties(), HRF2, parseProperties('usr.Color string red\nmyapp.Id i4 7'));
  const { folders } = propertiesOf(result.body, result.shape);
  assert.deepEqual(folders, ['<usr><Color>red</Color></usr>', '<myapp content=\'properties\'><Id dt="i4">7</Id></myapp>']);
});

test("a folder of the application's own keeps content='properties', or MQ would stop reading it as properties", () => {
  // As the queue manager writes a folder for a property called myapp.Region.
  const own = "<myapp content='properties'><Region>EMEA</Region></myapp>";
  const body = Buffer.concat([rfh2([USR, own], STR), BODY]);
  const result = rewriteProperties(body, HRF2, parseProperties('usr.Color string red\nmyapp.Region string APAC'));
  const { folders } = propertiesOf(result.body, result.shape);
  assert.deepEqual(folders, ['<usr><Color>red</Color></usr>', "<myapp content='properties'><Region>APAC</Region></myapp>"]);
});

test('taking every property away takes the RFH2 with it, and the MQMD says MQSTR again', () => {
  const result = rewriteProperties(withProperties(), HRF2, []);
  assert.deepEqual(result.shape, STR);
  assert.deepEqual(result.body, BODY);
});

test('a property on a message without any puts an RFH2 in front of its body', () => {
  const result = rewriteProperties(BODY, STR, parseProperties('usr.Color string red'));
  assert.deepEqual(result.shape, HRF2);
  const { parsed, properties } = propertiesOf(result.body, result.shape);
  assert.equal(formatChain(parsed), 'RFH2 › MQSTR');
  assert.deepEqual(properties, [{ name: 'usr.Color', value: 'red' }]);
  assert.deepEqual(result.body.subarray(parsed.payload.offset), BODY);
});

test('on a message from z/OS the new RFH2 is EBCDIC and big-endian, as the MQMD before it', () => {
  const ebcdic = Buffer.from([0xc8, 0x85, 0x93, 0x93, 0x96]); // Hello, IBM-500
  const md: Shape = { format: 'MQSTR', ccsid: 500, encoding: BE };
  const result = rewriteProperties(ebcdic, md, parseProperties('usr.Color string red'));
  assert.deepEqual(result.shape, { format: 'MQHRF2', ccsid: 500, encoding: BE });
  assert.deepEqual(result.body.subarray(0, 4), Buffer.from([0xd9, 0xc6, 0xc8, 0x40])); // 'RFH ' in EBCDIC
  assert.equal(result.body.readInt32BE(4), 2);
  const { parsed, properties } = propertiesOf(result.body, result.shape);
  assert.deepEqual(parsed.payload, { format: 'MQSTR', ccsid: 500, encoding: BE, offset: result.body.length - 5 });
  assert.deepEqual(properties, [{ name: 'usr.Color', value: 'red' }]);
});

test('behind a dead-letter header, the header is told an RFH2 now follows it — or no longer does', () => {
  const dead: Shape = { format: 'MQDEAD', ccsid: 1208, encoding: LE };
  const plain = Buffer.concat([dlh(STR), BODY]);
  const added = rewriteProperties(plain, dead, parseProperties('usr.Color string red'));
  assert.deepEqual(added.shape, dead);
  assert.equal(formatChain(propertiesOf(added.body, dead).parsed), 'DLH › RFH2 › MQSTR');

  const removed = rewriteProperties(added.body, dead, []);
  assert.deepEqual(removed.body, plain);
});

test('headers that cannot be read to the end are not rewritten', () => {
  const cut = withProperties().subarray(0, 20);
  assert.throws(() => rewriteProperties(cut, HRF2, []), /cannot be read to the end/);
});
