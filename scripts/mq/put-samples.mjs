// Puts a set of sample messages on a queue of the test queue manager that
// setup-wsl.sh made, one of each kind mc's MQ pane shows something different
// for: plain text, EBCDIC, bytes, JSON and XML laid out by F3, a body that only
// looks like JSON, properties of every type F4 edits, a request to the IMS
// bridge and a reply from the CICS bridge (built by hand: QM1 has neither IMS nor
// CICS behind it), a genuine dead letter, a message on its way to QM2, held
// on transmission queue QM2 with its header, and the command server's PCF
// replies to an inquiry about the queue and about one that is not there.
// From the repository, with the IBM MQ client installed (see the README):
//
//   node scripts/mq/put-samples.mjs [queue]
//
// The queue is DEV.QUEUE.1 unless named. MQ_HOST, MQ_PORT, MQ_QMGR, MQ_CHANNEL,
// MQ_APP_USER and MQ_APP_PASSWORD point it elsewhere; their defaults are what
// setup-wsl.sh sets up. It connects as a client, over the channel, as mc does.
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';

const queue = process.argv[2] ?? 'DEV.QUEUE.1';
const host = process.env.MQ_HOST ?? 'localhost';
const port = process.env.MQ_PORT ?? '1414';
const qmgr = process.env.MQ_QMGR ?? 'QM1';
const channel = process.env.MQ_CHANNEL ?? 'DEV.APP.SVRCONN';
const user = process.env.MQ_APP_USER ?? 'mcapp';
const password = process.env.MQ_APP_PASSWORD ?? 'passw0rd';

// ibmmq loads the MQ C client the moment it is required, and on Windows the
// unpacked Redistributable Client is not on PATH: the same place mc looks.
if (process.platform === 'win32') {
  const bin = path.join(process.env.MQ_INSTALLATION_PATH ?? 'C:\\Program Files\\IBM\\MQ', 'bin64');
  if (fs.existsSync(path.join(bin, 'mqm.dll'))) process.env.PATH = `${bin};${process.env.PATH}`;
}
const mq = createRequire(import.meta.url)('ibmmq');
const { MQC } = mq;

const chars = (value, length) => Buffer.from(value.padEnd(length).slice(0, length), 'latin1');
const int = (value) => { const b = Buffer.alloc(4); b.writeInt32LE(value); return b; };

/**
 * A request to the IMS bridge in an IMS conversation: an MQIIH, 84 bytes, and
 * one LLZZ segment holding the transaction code and its input.
 */
function imsRequest() {
  const header = Buffer.concat([
    chars('IIH', 4), int(1), int(84), int(0), int(0), chars('MQIMSVS', 8), int(0),
    chars('LTERM1', 8), chars('', 8), chars('MQIMSVS', 8), chars('', 8),
    Buffer.from('C3E2D8D4C1404040000000000000002A', 'hex'), chars('C', 1), chars('0', 1), chars('C', 1), chars(' ', 1),
  ]);
  const segment = Buffer.from('IVTCV DISPLAY LAST1', 'latin1');
  const ll = Buffer.alloc(4);
  ll.writeUInt16LE(segment.length + 4);
  return Buffer.concat([header, ll, segment]);
}

/** What the CICS bridge sends back for a program link whose program abended ASRA: an MQCIH, version 2, and the COMMAREA. */
function cicsAbend() {
  const header = Buffer.concat([
    chars('CIH', 4), int(2), int(180), int(0), int(0), chars('', 8), int(0),
    int(5), int(2), int(0), int(0x111), int(-2), int(1), int(-1), int(0), int(0), int(0), int(0x1100),
    Buffer.from('00000001ABCD0001', 'hex'), chars('', 4), chars('ASRA', 4), chars('', 8), chars('', 8),
    chars('', 8), chars('', 4), chars('', 4), chars('ORD1', 4), chars('', 4), chars('', 4), chars('', 4),
    chars('', 4), chars('', 4), chars('', 8), chars('', 8), int(0), int(0), int(0), int(0),
  ]);
  return Buffer.concat([header, Buffer.from('ORDPROG order 1008 not priced', 'latin1')]);
}

/**
 * A PCF Inquire Queue for `name`, asking for its depth and type: an MQCFH,
 * the name as an MQCFST and the attributes as an MQCFIL, in this machine's
 * integers.
 */
function inquireQueue(name) {
  const ints = (...values) => {
    const b = Buffer.alloc(4 * values.length);
    values.forEach((v, i) => b.writeInt32LE(v, 4 * i));
    return b;
  };
  return Buffer.concat([
    ints(MQC.MQCFT_COMMAND, 36, 3, MQC.MQCMD_INQUIRE_Q, 1, MQC.MQCFC_LAST, 0, 0, 2),
    ints(MQC.MQCFT_STRING, 68, MQC.MQCA_Q_NAME, 0, 48), chars(name, 48),
    ints(MQC.MQCFT_INTEGER_LIST, 24, MQC.MQIACF_Q_ATTRS, 2, MQC.MQIA_CURRENT_Q_DEPTH, MQC.MQIA_Q_TYPE),
  ]);
}

/** A sample: its body, and how it is put. `properties` are set through a message handle. */
const samples = [
  { label: 'plain text', body: 'Hello from put-samples — æøå\nsecond line' },
  { label: 'EBCDIC text, CCSID 500', body: Buffer.from([0xc8, 0x85, 0x93, 0x93, 0x96, 0x40, 0xa9, 0xe1, 0xd6, 0xe2]), ccsid: 500 },
  { label: 'bytes, no format', body: Buffer.from([0x00, 0x01, 0x02, 0xff, 0x41, 0x42, 0x43, 0x00]), format: '' },
  {
    label: 'JSON, laid out by F3',
    body: '{"order":1001,"customer":{"name":"Ann Berg","id":12345678901234567890},'
      + '"lines":[{"sku":"A-1","qty":2,"price":1.0},{"sku":"B-7","qty":1,"price":249.5}],"notes":[],"express":true}',
  },
  {
    label: 'XML in the xmlnsc domain',
    body: '<?xml version="1.0" encoding="UTF-8"?><order id="1002"><customer>Ann Berg</customer><!-- two lines -->'
      + '<lines><line sku="A-1" qty="2"/><line sku="B-7" qty="1"><note><![CDATA[fragile <glass>]]></note></line></lines></order>',
    properties: { 'mcd.Msd': 'xmlnsc' },
  },
  { label: 'JSON sent as JMS text', body: '{"event":"shipped","order":1003,"at":"2026-12-09T23:00:00Z"}', properties: { 'mcd.Msd': 'jms_text' } },
  { label: 'JSON cut short, shown as it came', body: '{"order":1004,"lines":[{"sku":"A-1"' },
  { label: 'a record in the mrm domain, not XML', body: '<ACCT0001 ANN BERG          DK 0042', properties: { 'mcd.Msd': 'mrm' } },
  {
    label: 'properties of every type F4 edits',
    body: 'order 1005 with properties',
    properties: {
      Color: 'red', Count: 3, Express: true, Token: Buffer.from('CAFE', 'hex'), Gone: null, 'myapp.Region': 'EMEA',
    },
  },
  { label: 'a request to the IMS bridge (MQIIH)', body: imsRequest(), format: 'MQIMS' },
  { label: 'a reply from the CICS bridge, abended ASRA (MQCIH)', body: cicsAbend(), format: 'MQCICS' },
];

const connect = () => new Promise((resolve, reject) => {
  const cno = new mq.MQCNO();
  cno.Options = MQC.MQCNO_CLIENT_BINDING;
  const cd = new mq.MQCD();
  cd.ConnectionName = `${host}(${port})`;
  cd.ChannelName = channel;
  cno.ClientConn = cd;
  const csp = new mq.MQCSP();
  csp.UserId = user;
  csp.Password = password;
  cno.SecurityParms = csp;
  mq.Connx(qmgr, cno, (err, hConn) => (err ? reject(err) : resolve(hConn)));
});

const open = (hConn, name, options) => new Promise((resolve, reject) => {
  const od = new mq.MQOD();
  od.ObjectName = name;
  mq.Open(hConn, od, options, (err, handle) => (err ? reject(err) : resolve(handle)));
});

const close = (handle) => new Promise((resolve) => { mq.Close(handle, 0, () => resolve()); });

/** A message handle holding `properties`; a name without a folder goes in usr. */
function handleWith(hConn, properties) {
  let handle;
  mq.CrtMh(hConn, new mq.MQCMHO(), (err, mh) => { if (err) throw err; handle = mh; });
  for (const [name, value] of Object.entries(properties)) {
    mq.SetMp(hConn, handle, new mq.MQSMPO(), name, new mq.MQPD(), value);
  }
  return handle;
}

function put(hConn, q, sample, md = new mq.MQMD()) {
  md.Format = sample.format ?? MQC.MQFMT_STRING;
  md.CodedCharSetId = sample.ccsid ?? 1208;
  const pmo = new mq.MQPMO();
  pmo.Options = MQC.MQPMO_NO_SYNCPOINT;
  if (sample.properties) pmo.OriginalMsgHandle = handleWith(hConn, sample.properties);
  mq.PutSync(q, md, pmo, sample.body);
  return md;
}

const hConn = await connect();
try {
  const q = await open(hConn, queue, MQC.MQOO_OUTPUT | MQC.MQOO_INPUT_SHARED);
  try {
    for (const sample of samples) {
      put(hConn, q, sample);
      console.log(`put ${sample.label}`);
    }

    // A genuine dead letter: a message that asks for a confirm-on-arrival
    // report with its full data, sent to a reply queue that is not there.
    // Getting it makes the queue manager send the report, which can only go
    // to the dead-letter queue — with a DLH the queue manager wrote itself.
    const md = new mq.MQMD();
    md.Report = MQC.MQRO_COA_WITH_FULL_DATA | MQC.MQRO_PASS_CORREL_ID;
    md.ReplyToQ = 'NO.SUCH.REPLY';
    put(hConn, q, { body: 'order 1006, gone to the dead-letter queue', properties: { Color: 'red' } }, md);
    const got = new mq.MQMD();
    got.MsgId = md.MsgId;
    const gmo = new mq.MQGMO();
    gmo.Options = MQC.MQGMO_NO_WAIT | MQC.MQGMO_NO_SYNCPOINT | MQC.MQGMO_ACCEPT_TRUNCATED_MSG;
    gmo.MatchOptions = MQC.MQMO_MATCH_MSG_ID;
    mq.GetSync(q, got, gmo, Buffer.alloc(1024), (err) => { if (err && err.mqrc !== 2079) throw err; });
    console.log("put a dead letter, by way of a report to NO.SUCH.REPLY: see the queue manager's dead-letter queue");

    // Through the remote queue definition: the queue manager wraps it in a
    // transmission header and leaves it on QM2, which no channel empties.
    const remote = await open(hConn, 'DEV.REMOTE.1', MQC.MQOO_OUTPUT);
    try {
      const sent = new mq.MQMD();
      sent.Priority = 6;
      sent.ReplyToQ = 'APP.REPLIES';
      put(hConn, remote, { body: 'order 1007, on its way to QM2', properties: { Color: 'green' } }, sent);
      console.log('put a message on its way to APP.ORDERS at QM2: see transmission queue QM2');
    } finally {
      await close(remote);
    }

    // The command server answers onto the queue: one reply for the queue, and
    // for a queue that is not there two — why, and that the command failed.
    const commands = await open(hConn, 'SYSTEM.ADMIN.COMMAND.QUEUE', MQC.MQOO_OUTPUT);
    try {
      for (const name of [queue, 'NO.SUCH.QUEUE']) {
        const asked = new mq.MQMD();
        asked.MsgType = MQC.MQMT_REQUEST;
        asked.ReplyToQ = queue;
        put(hConn, commands, { body: inquireQueue(name), format: MQC.MQFMT_ADMIN }, asked);
      }
      console.log(`asked the command server about ${queue} and NO.SUCH.QUEUE: its PCF replies come onto ${queue}`);
    } finally {
      await close(commands);
    }
  } finally {
    await close(q);
  }
} finally {
  await new Promise((resolve) => { mq.Disc(hConn, () => resolve()); });
}
