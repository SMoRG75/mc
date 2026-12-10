import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeMessage, readPcf, type PcfParameter } from '../src/mq/pcf';
import { pcfSummary, renderPcf, VALUE_FAMILIES, type ConstantNames } from '../src/mq/pcfView';
import { preview, renderMessage, type BrowsedMessage, type MessageDescriptor } from '../src/mq/message';
import type { Shape } from '../src/mq/headers';

// IBM's constants and their names, never ibmmq itself: that needs the MQ client to load.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const C = require('ibmmq/lib/mqidefs.js') as Record<string, number>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const strings = require('ibmmq/lib/mqistrings.js') as Record<string, (value: number) => string>;
const names: ConstantNames = (prefix, value) => strings[`${prefix}_STR`]?.(value) || undefined;
const reasons = (reason: number): string | undefined => names(reason >= 2000 ? 'MQRC' : 'MQFB', reason);

const LE = 546;
const BE = 785;
const EVENT: Shape = { format: 'MQEVENT', ccsid: 1208, encoding: LE };
const ADMIN: Shape = { format: 'MQADMIN', ccsid: 1208, encoding: LE };

/**
 * As QM1 wrote them: a queue-full performance event, and queue statistics
 * for two queues — groups, integer lists and 64-bit lists among them.
 */
const Q_FULL = Buffer.from([
  'BwAAACQAAAABAAAALQAAAAEAAAABAAAAAQAAAAUIAAAGAAAABAAAAEQAAADfBwAAAAAAADAAAABRTTEgICAgICAgICAgICAg',
  'ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAEAAAARAAAANIHAAAAAAAAMAAAAE1DLlBDRi5URU1QICAgICAgICAg',
  'ICAgICAgICAgICAgICAgICAgICAgICAgICAgIAMAAAAQAAAAIwAAABIAAAADAAAAEAAAACQAAAACAAAAAwAAABAAAAAlAAAA',
  'AgAAAAMAAAAQAAAAJgAAAAAAAAA=',
].join(''), 'base64');
const STATISTICS = Buffer.from([
  'FQAAACQAAAADAAAApQAAAAEAAAABAAAAAAAAAAAAAAAJAAAABAAAAEQAAADfBwAAAAAAADAAAABRTTEgICAgICAgICAgICAg',
  'ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAEAAAAIAAAAJcKAAAAAAAACgAAADIwMjYtMTItMTAAAAQAAAAcAAAA',
  'mAoAAAAAAAAIAAAAMjMuNDguMTQEAAAAIAAAAJMKAAAAAAAACgAAADIwMjYtMTItMTAAAAQAAAAcAAAAlAoAAAAAAAAIAAAA',
  'MjMuNDguMTQDAAAAEAAAAB8AAADpAwAAAwAAABAAAADcAgAAAgAAABQAAAAQAAAASx8AABYAAAAEAAAARAAAAOAHAAAAAAAA',
  'MAAAAFNZU1RFTS5BRE1JTi5DT05GSUcuRVZFTlQgICAgICAgICAgICAgICAgICAgICAgIAQAAAAgAAAA1AcAAAAAAAAMAAAA',
  'MjAyNi0xMi0wNiAgBAAAABwAAADVBwAAAAAAAAgAAAAxNy4yOC4yMgMAAAAQAAAAFAAAAAEAAAADAAAAEAAAAAcAAAABAAAA',
  'AwAAABAAAADkAgAAAwAAAAMAAAAQAAAA4wIAAAYAAAAZAAAAIAAAAL8CAAACAAAAAAAAAAAAAAAAAAAAAAAAAAUAAAAYAAAA',
  '3wIAAAIAAAAAAAAAAAAAAAMAAAAQAAAA8gIAAAAAAAAFAAAAGAAAAN4CAAACAAAAAwAAAAAAAAADAAAAEAAAAPMCAAAAAAAA',
  'GQAAACAAAADsAgAAAgAAAFQhAAAAAAAAAAAAAAAAAAAFAAAAGAAAANICAAACAAAAAAAAAAAAAAAZAAAAIAAAAOsCAAACAAAA',
  'AAAAAAAAAAAAAAAAAAAAAAMAAAAQAAAA1QIAAAAAAAAFAAAAGAAAAMECAAACAAAAAAAAAAAAAAAZAAAAIAAAAOkCAAACAAAA',
  'AAAAAAAAAAAAAAAAAAAAAAMAAAAQAAAAxAIAAAAAAAADAAAAEAAAAPcCAAAAAAAAAwAAABAAAAD2AgAAAAAAAAMAAAAQAAAA',
  '+AIAAAAAAAAUAAAAEAAAAEsfAAAWAAAABAAAAEQAAADgBwAAAAAAADAAAABTWVNURU0uQURNSU4uQ09NTUFORC5FVkVOVCAg',
  'ICAgICAgICAgICAgICAgICAgICAEAAAAIAAAANQHAAAAAAAADAAAADIwMjYtMTItMDYgIAQAAAAcAAAA1QcAAAAAAAAIAAAA',
  'MTcuMjguMjIDAAAAEAAAABQAAAABAAAAAwAAABAAAAAHAAAAAQAAAAMAAAAQAAAA5AIAAAQAAAADAAAAEAAAAOMCAAAHAAAA',
  'GQAAACAAAAC/AgAAAgAAAAAAAAAAAAAAAAAAAAAAAAAFAAAAGAAAAN8CAAACAAAAAAAAAAAAAAADAAAAEAAAAPICAAAAAAAA',
  'BQAAABgAAADeAgAAAgAAAAMAAAAAAAAAAwAAABAAAADzAgAAAAAAABkAAAAgAAAA7AIAAAIAAACAAwAAAAAAAAAAAAAAAAAA',
  'BQAAABgAAADSAgAAAgAAAAAAAAAAAAAAGQAAACAAAADrAgAAAgAAAAAAAAAAAAAAAAAAAAAAAAADAAAAEAAAANUCAAAAAAAA',
  'BQAAABgAAADBAgAAAgAAAAAAAAAAAAAAGQAAACAAAADpAgAAAgAAAAAAAAAAAAAAAAAAAAAAAAADAAAAEAAAAMQCAAAAAAAA',
  'AwAAABAAAAD3AgAAAAAAAAMAAAAQAAAA9gIAAAAAAAADAAAAEAAAAPgCAAAAAAAA',
].join(''), 'base64');

/** How a hand-built message is written: as on Linux or Windows, or as on z/OS. */
interface Build {
  big?: boolean;
  ebcdic?: boolean;
}

/** Blank-padded text, in ASCII or IBM-037 for the letters, digits and few signs these tests use. */
function text(value: string, length: number, ebcdic = false): Buffer {
  const out = Buffer.alloc(length, ebcdic ? 0x40 : 0x20);
  const table: Record<string, number> = { ' ': 0x40, '.': 0x4b, _: 0x6d, '-': 0x60 };
  for (let i = 0; i < value.length && i < length; i++) {
    const ch = value[i]!;
    if (!ebcdic) out[i] = ch.charCodeAt(0);
    else if (ch in table) out[i] = table[ch]!;
    else if (/[0-9]/.test(ch)) out[i] = 0xf0 + Number(ch);
    else {
      const c = ch.toUpperCase().charCodeAt(0) - 65;
      out[i] = c < 9 ? 0xc1 + c : c < 18 ? 0xd1 + c - 9 : 0xe2 + c - 18;
    }
  }
  return out;
}

function ints(values: number[], o: Build = {}): Buffer {
  const b = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => (o.big ? b.writeInt32BE(v, 4 * i) : b.writeInt32LE(v, 4 * i)));
  return b;
}

/** An MQCFH. */
function cfh(
  type: number, command: number, reason: number, count: number, o: Build = {},
  more: { seq?: number; last?: boolean; cc?: number; version?: number } = {},
): Buffer {
  return ints([type, 36, more.version ?? 1, command, more.seq ?? 1, more.last === false ? 0 : 1,
    more.cc ?? (reason ? 1 : 0), reason, count], o);
}

function cfin(parameter: number, value: number, o: Build = {}): Buffer {
  return ints([C.MQCFT_INTEGER!, 16, parameter, value], o);
}

/** An MQCFST of `value`'s length, padded to a multiple of four with blanks — or, as some writers do, with NULs. */
function cfst(parameter: number, value: string, o: Build = {}, length = value.length, nul = false): Buffer {
  const padded = Math.ceil(length / 4) * 4;
  const chars = Buffer.alloc(padded, nul ? 0 : o.ebcdic ? 0x40 : 0x20);
  text(value, length, o.ebcdic).copy(chars);
  return Buffer.concat([ints([C.MQCFT_STRING!, 20 + padded, parameter, 0, length], o), chars]);
}

function cfil(parameter: number, values: number[], o: Build = {}): Buffer {
  return ints([C.MQCFT_INTEGER_LIST!, 16 + 4 * values.length, parameter, values.length, ...values], o);
}

function cfgr(parameter: number, count: number, o: Build = {}): Buffer {
  return ints([C.MQCFT_GROUP!, 16, parameter, count], o);
}

function browsed(body: Buffer, shape: Shape): BrowsedMessage {
  const md: MessageDescriptor = {
    msgId: Buffer.alloc(24, 0xaa), correlId: Buffer.alloc(24), format: shape.format, encoding: shape.encoding,
    ccsid: shape.ccsid, persistence: 0, priority: 0, putDate: '20261210', putTime: '23481400', userId: '',
    putApplName: 'QM1', putApplType: 7, replyToQ: '', replyToQMgr: 'QM1', msgType: 8, expiry: -1, backoutCount: 0,
    feedback: 0,
  };
  return { position: 1, md, length: body.length, head: body.subarray(0, 2048) };
}

function page(body: Buffer, shape: Shape, layout = true): string {
  return renderMessage({ qmgr: 'QM1', queue: 'SYSTEM.ADMIN.PERFM.EVENT' }, browsed(body, shape), body, reasons, { layout, constants: names });
}

test('a queue-full event from QM1 says what happened and to what, and F3 names every parameter', () => {
  assert.equal(preview(browsed(Q_FULL, EVENT), 80, reasons, names), 'Q_FULL: MC.PCF.TEMP');
  const shown = page(Q_FULL, EVENT);
  assert.match(shown, /Body, as PCF/);
  assert.match(shown, /^Type +Event$/m);
  assert.match(shown, /^Command +MQCMD_PERFM_EVENT \(45\)$/m);
  assert.match(shown, /^Reason +MQRC_Q_FULL \(2053\)$/m);
  assert.match(shown, /^Completion code +MQCC_WARNING \(1\)$/m);
  assert.match(shown, /^Message +1, the last$/m);
  assert.match(shown, /^MQCA_Q_MGR_NAME +QM1$/m);
  assert.match(shown, /^MQCA_BASE_OBJECT_NAME +MC\.PCF\.TEMP$/m);
  assert.match(shown, /^MQIA_HIGH_Q_DEPTH +2$/m);
  assert.ok(shown.endsWith('MQIA_MSG_DEQ_COUNT     0'));
});

test('queue statistics read group by group, with their lists and 64-bit counts', () => {
  assert.equal(
    preview(browsed(STATISTICS, ADMIN), 80, reasons, names), 'STATISTICS_Q: QM1 2026-12-10 23.48.14–23.48.14, 2 objects',
  );
  const shown = page(STATISTICS, ADMIN);
  assert.match(shown, /^Type +Statistics$/m);
  assert.doesNotMatch(shown, /^Reason/m);
  const groups = shown.split('\n').filter((line) => line === 'MQGACF_Q_STATISTICS_DATA');
  assert.equal(groups.length, 2);
  assert.match(shown, /^ {2}MQCA_Q_NAME +SYSTEM\.ADMIN\.CONFIG\.EVENT$/m);
  assert.match(shown, /^ {2}MQCA_Q_NAME +SYSTEM\.ADMIN\.COMMAND\.EVENT$/m);
  assert.match(shown, /^ {2}MQIA_Q_TYPE +MQQT_LOCAL \(1\)$/m);
  assert.match(shown, /^ {2}MQIA_DEFINITION_TYPE +MQQDT_PREDEFINED \(1\)$/m);
  assert.match(shown, /^ {2}MQIAMO64_PUT_BYTES +8532, 0$/m);

  const pcf = readPcf(STATISTICS, LE, 1208)!;
  assert.equal(pcf.problem, undefined);
  const [, second] = pcf.parameters.filter((p) => p.type === C.MQCFT_GROUP);
  assert.equal((second!.value as PcfParameter[]).length, 22);
});

test('an event from z/OS reads in EBCDIC and big-endian', () => {
  const o: Build = { big: true, ebcdic: true };
  const data = Buffer.concat([
    cfh(C.MQCFT_EVENT!, C.MQCMD_PERFM_EVENT!, C.MQRC_Q_DEPTH_HIGH!, 4, o),
    cfst(C.MQCA_Q_MGR_NAME!, 'CSQ1', o, 48),
    cfst(C.MQCA_BASE_OBJECT_NAME!, 'PAYROLL.REQUEST', o, 48),
    cfin(C.MQIA_HIGH_Q_DEPTH!, 800, o),
    cfin(C.MQIA_TIME_SINCE_RESET!, 61, o),
  ]);
  const shape: Shape = { format: 'MQEVENT', ccsid: 500, encoding: BE };
  assert.equal(preview(browsed(data, shape), 80, reasons, names), 'Q_DEPTH_HIGH: PAYROLL.REQUEST');
  const shown = page(data, shape);
  assert.match(shown, /^MQCA_Q_MGR_NAME +CSQ1$/m);
  assert.match(shown, /^MQIA_HIGH_Q_DEPTH +800$/m);
});

test('a command event names the command, its object and who gave it, its attribute list by name', () => {
  const data = Buffer.concat([
    cfh(C.MQCFT_EVENT!, C.MQCMD_COMMAND_EVENT!, C.MQRC_COMMAND_PCF!, 2, {}, { version: 3, cc: 0 }),
    cfgr(C.MQGACF_COMMAND_CONTEXT!, 3),
    cfst(C.MQCACF_EVENT_USER_ID!, 'mcapp', {}, 12),
    cfin(C.MQIACF_EVENT_ORIGIN!, C.MQEVO_MSG!),
    cfin(C.MQIACF_COMMAND!, C.MQCMD_INQUIRE_Q!),
    cfgr(C.MQGACF_COMMAND_DATA!, 2),
    cfst(C.MQCA_Q_NAME!, 'DEV.QUEUE.1', {}, 48),
    cfil(C.MQIACF_Q_ATTRS!, [C.MQCA_Q_DESC!, C.MQIA_CURRENT_Q_DEPTH!]),
  ]);
  assert.equal(preview(browsed(data, EVENT), 80, reasons, names), 'COMMAND_PCF: INQUIRE_Q DEV.QUEUE.1 by mcapp');
  const shown = page(data, EVENT);
  assert.match(shown, /^MQGACF_COMMAND_CONTEXT$/m);
  assert.match(shown, /^ {2}MQIACF_EVENT_ORIGIN +MQEVO_MSG \(3\)$/m);
  assert.match(shown, /^ {2}MQIACF_COMMAND +MQCMD_INQUIRE_Q \(13\)$/m);
  assert.match(shown, /^MQGACF_COMMAND_DATA$/m);
  assert.match(shown, /^ {2}MQIACF_Q_ATTRS +MQCA_Q_DESC \(2013\), MQIA_CURRENT_Q_DEPTH \(3\)$/m);
});

test('a configuration change is two events: the object before, and after', () => {
  const half = (seq: number, events: number): Buffer => Buffer.concat([
    cfh(C.MQCFT_EVENT!, C.MQCMD_CONFIG_EVENT!, C.MQRC_CONFIG_CHANGE_OBJECT!, 3, {}, { version: 2, seq, last: seq === 2, cc: 0 }),
    cfin(C.MQIACF_OBJECT_TYPE!, C.MQOT_Q_MGR!),
    cfst(C.MQCA_Q_MGR_NAME!, 'QM1', {}, 48),
    cfin(C.MQIA_LOCAL_EVENT!, events),
  ]);
  assert.equal(preview(browsed(half(1, 0), EVENT), 80, reasons, names), 'CONFIG_CHANGE_OBJECT: QM1, before');
  assert.equal(preview(browsed(half(2, 1), EVENT), 80, reasons, names), 'CONFIG_CHANGE_OBJECT: QM1, after');
  const before = page(half(1, 0), EVENT);
  assert.match(before, /^Message +1, more follow — the object before the change$/m);
  assert.match(before, /^MQIACF_OBJECT_TYPE +MQOT_Q_MGR \(5\)$/m);
  assert.match(before, /^MQIA_LOCAL_EVENT +MQEVR_DISABLED \(0\)$/m);
  assert.match(page(half(2, 1), EVENT), /^MQIA_LOCAL_EVENT +MQEVR_ENABLED \(1\)$/m);
});

test('a command server\'s replies: the answer, and a failure in two messages, as QM1 sends them', () => {
  const answer = Buffer.concat([
    cfh(C.MQCFT_RESPONSE!, C.MQCMD_INQUIRE_Q!, 0, 2),
    cfst(C.MQCA_Q_NAME!, 'DEV.QUEUE.1', {}, 48),
    cfin(C.MQIA_CURRENT_Q_DEPTH!, 3),
  ]);
  assert.equal(preview(browsed(answer, ADMIN), 80, reasons, names), 'INQUIRE_Q: DEV.QUEUE.1');
  const why = cfh(C.MQCFT_RESPONSE!, C.MQCMD_INQUIRE_Q!, C.MQRC_UNKNOWN_OBJECT_NAME!, 0, {}, { last: false, cc: 2 });
  const failed = cfh(C.MQCFT_RESPONSE!, C.MQCMD_INQUIRE_Q!, C.MQRCCF_COMMAND_FAILED!, 0, {}, { seq: 2, cc: 2 });
  assert.equal(preview(browsed(why, ADMIN), 80, reasons, names), 'INQUIRE_Q UNKNOWN_OBJECT_NAME');
  assert.equal(preview(browsed(failed, ADMIN), 80, reasons, names), 'INQUIRE_Q COMMAND_FAILED');
  const shown = page(why, ADMIN);
  assert.match(shown, /^Type +Response$/m);
  assert.match(shown, /^Reason +MQRC_UNKNOWN_OBJECT_NAME \(2085\)$/m);
  assert.match(shown, /^Completion code +MQCC_FAILED \(2\)$/m);
  assert.match(shown, /^Message +1, more follow$/m);
  assert.ok(shown.endsWith('Parameters       0'), 'nothing after a reply with no parameters');
  assert.match(page(failed, ADMIN), /^Reason +MQRCCF_COMMAND_FAILED \(3008\)$/m);
});

test('a string as long as it is, padded with NULs as QM1 pads some, reads without them', () => {
  const data = Buffer.concat([
    cfh(C.MQCFT_EVENT!, C.MQCMD_Q_MGR_EVENT!, C.MQRC_Q_MGR_ACTIVE!, 2),
    cfst(C.MQCA_Q_MGR_NAME!, 'QM1', {}, 48),
    cfst(C.MQCACF_HOST_NAME!, 'box', {}, 3, true),
  ]);
  assert.match(page(data, EVENT), /^MQCACF_HOST_NAME +box$/m);
  assert.equal(preview(browsed(data, EVENT), 80, reasons, names), 'Q_MGR_ACTIVE: QM1');
});

test('without the names, numbers are shown as numbers', () => {
  assert.equal(pcfSummary(Q_FULL, EVENT), '2053: MC.PCF.TEMP');
  const lines = renderPcf(Q_FULL, EVENT)!.lines;
  assert.ok(lines.some((line) => /^Command +45$/.test(line)), lines.join('\n'));
  assert.ok(lines.some((line) => /^Reason +2053$/.test(line)), lines.join('\n'));
  assert.ok(lines.some((line) => /^2002 +MC\.PCF\.TEMP$/.test(line)), lines.join('\n'));
});

test('a PCF message read as far as it holds together, the rest in hex; one that is no PCF at all in hex', () => {
  const broken = Buffer.from(Q_FULL);
  broken.writeInt32LE(400, 36 + 68 + 4); // the second parameter's length, now past the end
  const shown = page(broken, EVENT);
  assert.match(shown, /^MQCA_Q_MGR_NAME +QM1$/m);
  assert.match(shown, /A PCF parameter at offset 104 says it is 400 bytes long, which does not fit\. From offset 104 on, in hex:/);
  assert.match(shown, /^00000000 {2}04000000 90010000 D2070000/m);

  const notPcf = Buffer.from('just text, though the MQMD says MQADMIN', 'latin1');
  assert.match(page(notPcf, ADMIN), /Body, in hex/);
  assert.equal(renderPcf(notPcf, ADMIN, names), undefined);

  // The listing reads the start of each message: a summary needs no more.
  assert.equal(pcfSummary(STATISTICS.subarray(0, 300), ADMIN, names), 'STATISTICS_Q: QM1 2026-12-10 23.48.14–23.48.14, 2 objects');
  const cut = readPcf(STATISTICS.subarray(0, 300), LE, 1208)!;
  assert.equal(cut.short, undefined, 'cut inside a parameter: it does not fit');
  assert.ok(cut.problem);
});

test('with mc.mq.formatBodies off, a PCF message is shown in hex like any other body', () => {
  assert.match(page(Q_FULL, EVENT, false), /Body, in hex/);
});

test('the command server\'s own replies still read as before, a short one as far as it goes', () => {
  const answer = Buffer.concat([cfh(C.MQCFT_RESPONSE!, C.MQCMD_INQUIRE_Q!, 0, 3), cfst(C.MQCA_Q_NAME!, 'DEV.QUEUE.1', {}, 48)]);
  const decoded = decodeMessage(answer, LE, 1208);
  assert.equal(decoded.params.get(C.MQCA_Q_NAME!), 'DEV.QUEUE.1');
  const grouped = decodeMessage(Buffer.concat([
    cfh(C.MQCFT_EVENT!, C.MQCMD_COMMAND_EVENT!, C.MQRC_COMMAND_PCF!, 1),
    cfgr(C.MQGACF_COMMAND_DATA!, 1), cfin(C.MQIA_CURRENT_Q_DEPTH!, 9),
  ]), LE, 1208);
  const group = grouped.params.get(C.MQGACF_COMMAND_DATA!) as { params: Map<number, unknown> };
  assert.equal(group.params.get(C.MQIA_CURRENT_Q_DEPTH!), 9);
});

test('every parameter this names a value table for is one of IBM\'s, and every table is in ibmmq', () => {
  for (const [parameter, family] of Object.entries(VALUE_FAMILIES)) {
    assert.equal(typeof C[parameter], 'number', `${parameter} is an MQ constant`);
    assert.equal(typeof strings[`${family}_STR`], 'function', `${family} has names in ibmmq`);
  }
  for (const family of ['MQEVR', 'MQMON', 'MQCMD', 'MQRC', 'MQRCCF', 'MQCC', 'MQIA', 'MQIACF', 'MQIACH', 'MQIAMO',
    'MQIAMO64', 'MQCA', 'MQCACF', 'MQCACH', 'MQCAMO', 'MQBACF', 'MQGACF']) {
    assert.equal(typeof strings[`${family}_STR`], 'function', `${family} has names in ibmmq`);
  }
});
