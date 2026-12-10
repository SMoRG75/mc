/**
 * Programmable Command Format: how a queue manager is asked what queues it
 * has, and how it reports events, statistics and command replies on its own
 * queues. A PCF message is an MQCFH header followed by parameters, every field
 * a four-byte integer in the message's encoding and every string blank-padded
 * in its CCSID.
 *
 * `ibmmq` carries the constants but nothing that builds or reads these
 * messages, so they are done here — by hand, and with no `ibmmq` in sight, so
 * that the tests can run on a machine without the MQ client.
 */
import { decodeCcsid } from './codepages';

/* The values are IBM's (cmqc.h / cmqcfc.h); a test checks them against ibmmq's. */
export const PCF = {
  MQCFT_COMMAND: 1,
  MQCFT_RESPONSE: 2,
  MQCFT_INTEGER: 3,
  MQCFT_STRING: 4,
  MQCFT_INTEGER_LIST: 5,
  MQCFT_STRING_LIST: 6,
  MQCFT_BYTE_STRING: 9,
  MQCFT_COMMAND_XR: 16,
  MQCFT_XR_MSG: 17,
  MQCFT_XR_ITEM: 18,
  MQCFT_XR_SUMMARY: 19,
  MQCFT_GROUP: 20,
  MQCFT_EVENT: 7,
  MQCFT_STATISTICS: 21,
  MQCFT_ACCOUNTING: 22,
  MQCFT_INTEGER64: 23,
  MQCFT_INTEGER64_LIST: 25,
  MQCFH_STRUC_LENGTH: 36,
  MQCFH_VERSION_3: 3,
  MQCFC_LAST: 1,
  MQCFC_NOT_LAST: 0,
  MQCC_OK: 0,
  MQCMD_INQUIRE_Q: 13,
  MQCA_Q_NAME: 2016,
  MQCA_Q_DESC: 2013,
  MQCA_BASE_OBJECT_NAME: 2002,
  MQCA_REMOTE_Q_NAME: 2018,
  MQCA_REMOTE_Q_MGR_NAME: 2017,
  MQCA_XMIT_Q_NAME: 2024,
  MQCA_Q_MGR_NAME: 2015,
  MQCA_PROCESS_NAME: 2012,
  MQCA_NAMELIST_NAME: 2010,
  MQCA_AUTH_INFO_NAME: 2045,
  MQCA_SERVICE_NAME: 2077,
  MQCA_CLUSTER_NAME: 2029,
  MQCA_TOPIC_NAME: 2092,
  MQCACH_CHANNEL_NAME: 3501,
  MQCACH_LISTENER_NAME: 3554,
  MQCACF_SUB_NAME: 3152,
  MQCACF_APPL_NAME: 3024,
  MQCACF_EVENT_USER_ID: 3045,
  MQCAMO_START_DATE: 2711,
  MQCAMO_START_TIME: 2712,
  MQCAMO_END_TIME: 2708,
  MQIACF_COMMAND: 1021,
  MQIAMO_OBJECT_COUNT: 732,
  MQRC_CONFIG_CHANGE_OBJECT: 2368,
  MQIA_Q_TYPE: 20,
  MQIA_CURRENT_Q_DEPTH: 3,
  MQIA_MAX_Q_DEPTH: 15,
  MQIA_INHIBIT_GET: 9,
  MQIA_INHIBIT_PUT: 10,
  MQIA_OPEN_INPUT_COUNT: 17,
  MQIA_OPEN_OUTPUT_COUNT: 18,
  MQIA_USAGE: 12,
  MQIA_DEFINITION_TYPE: 7,
  MQQDT_TEMPORARY_DYNAMIC: 3,
  MQIACF_Q_ATTRS: 1002,
  MQQT_LOCAL: 1,
  MQQT_MODEL: 2,
  MQQT_ALIAS: 3,
  MQQT_REMOTE: 6,
  MQQT_CLUSTER: 7,
  MQQA_GET_INHIBITED: 1,
  MQQA_PUT_INHIBITED: 1,
  MQUS_TRANSMISSION: 1,
  MQENC_INTEGER_MASK: 0x0f,
  MQENC_INTEGER_NORMAL: 1,
  MQENC_INTEGER_REVERSED: 2,
} as const;

/** The encoding PCF requests go out in: integers as this machine has them. */
export const NATIVE_ENCODING = 546; // MQENC_NATIVE on x64 and arm64: reversed integers.

export type PcfValue = number | bigint | string | number[] | bigint[] | string[] | Buffer | PcfGroup;

export interface PcfGroup {
  group: number;
  params: Map<number, PcfValue>;
}

/** One PCF message, header and parameters. */
export interface PcfMessage {
  type: number;
  command: number;
  msgSeqNumber: number;
  control: number;
  compCode: number;
  reason: number;
  params: Map<number, PcfValue>;
}

/** A parameter of a command going out. Strings only need to be ASCII here. */
export type PcfParam =
  | { parameter: number; integer: number }
  | { parameter: number; string: string }
  | { parameter: number; integers: number[] };

/**
 * A command, encoded in this machine's integers and with its strings in
 * CCSID 1208 — what the MQMD the caller puts it with has to say.
 *
 * Version 3 of the header: z/OS's command server takes nothing older, and
 * every other platform has taken it since MQ 6.
 */
export function encodeCommand(command: number, params: readonly PcfParam[]): Buffer {
  const parts: Buffer[] = [];
  const header = Buffer.alloc(PCF.MQCFH_STRUC_LENGTH);
  [
    PCF.MQCFT_COMMAND, PCF.MQCFH_STRUC_LENGTH, PCF.MQCFH_VERSION_3, command,
    1, PCF.MQCFC_LAST, PCF.MQCC_OK, 0, params.length,
  ].forEach((value, i) => header.writeInt32LE(value, i * 4));
  parts.push(header);

  for (const param of params) {
    if ('integer' in param) {
      const b = Buffer.alloc(16);
      [PCF.MQCFT_INTEGER, 16, param.parameter, param.integer].forEach((v, i) => b.writeInt32LE(v, i * 4));
      parts.push(b);
    } else if ('integers' in param) {
      const length = 16 + 4 * param.integers.length;
      const b = Buffer.alloc(length);
      [PCF.MQCFT_INTEGER_LIST, length, param.parameter, param.integers.length, ...param.integers]
        .forEach((v, i) => b.writeInt32LE(v, i * 4));
      parts.push(b);
    } else {
      const text = Buffer.from(param.string, 'utf8');
      const length = 20 + Math.ceil(text.length / 4) * 4;
      const b = Buffer.alloc(length, 0x20);
      // CCSID 0: the string is in the message's own CCSID.
      [PCF.MQCFT_STRING, length, param.parameter, 0, text.length].forEach((v, i) => b.writeInt32LE(v, i * 4));
      text.copy(b, 20);
      parts.push(b);
    }
  }
  return Buffer.concat(parts);
}

/** One parameter as it stands in a PCF message: a group holds the ones that follow it. */
export interface PcfParameter {
  /** MQCFT_*: integer, string, list, group … */
  type: number;
  /** MQCA_*, MQIA_*, MQGACF_* … */
  parameter: number;
  /** A type this does not know: its bytes, as they are. */
  value: number | bigint | string | number[] | bigint[] | string[] | Buffer | PcfParameter[];
}

/** A PCF message read in order, as far as it goes. */
export interface PcfBody {
  /** MQCFT_*: command, response, event, statistics … */
  type: number;
  version: number;
  command: number;
  msgSeqNumber: number;
  control: number;
  compCode: number;
  reason: number;
  /** How many parameters the header says there are, groups counting as one. */
  count: number;
  parameters: PcfParameter[];
  /** Why the parameters stop short of the header's count, when they do: cut off, or one that does not fit. */
  problem?: string;
  /** The message simply ends before its last parameter — as the start a listing reads does. */
  short?: boolean;
  /** Where reading stopped. */
  end: number;
}

/**
 * A PCF message read parameter by parameter in the order it has them —
 * which `decodeMessage`'s map does not keep, nor a group that comes twice —
 * in the encoding and CCSID its MQMD says it is in. Undefined for one too
 * short for its header, or whose header is no MQCFH; one cut off or broken
 * further on is read up to there, and says so.
 */
export function readPcf(data: Buffer, encoding: number, ccsid: number): PcfBody | undefined {
  if (data.length < PCF.MQCFH_STRUC_LENGTH) return undefined;
  const reader = new Reader(data, (encoding & PCF.MQENC_INTEGER_MASK) !== PCF.MQENC_INTEGER_NORMAL, ccsid);
  const version = reader.int(8);
  // Every version of the MQCFH is 36 bytes; anything else is not one.
  if (reader.int(4) !== PCF.MQCFH_STRUC_LENGTH || version < 1 || version > 3) return undefined;
  const count = reader.int(32);
  reader.at = PCF.MQCFH_STRUC_LENGTH;
  const parameters: PcfParameter[] = [];
  const problem = readParams(reader, count, parameters);
  const short = problem !== undefined && problem.startsWith(ENDS);
  return {
    type: reader.int(0),
    version,
    command: reader.int(12),
    msgSeqNumber: reader.int(16),
    control: reader.int(20),
    compCode: reader.int(24),
    reason: reader.int(28),
    count,
    parameters,
    end: reader.at,
    ...(problem ? { problem } : {}),
    ...(short ? { short } : {}),
  };
}

/**
 * A PCF message as it came back, read in the encoding and CCSID its MQMD says
 * it is in. Conversion on the way back is asked for, but a queue manager that
 * could not convert sends it as it was, and that has to read just as well.
 */
export function decodeMessage(data: Buffer, encoding: number, ccsid: number): PcfMessage {
  const body = readPcf(data, encoding, ccsid);
  if (!body) throw new Error(`A PCF reply of ${data.length} bytes does not start with a PCF header.`);
  // A reply that ends before the count its header gives is read as far as it
  // goes, as it always was; a parameter that does not fit is an error.
  if (body.problem && !body.short) throw new Error(body.problem);
  return {
    type: body.type,
    command: body.command,
    msgSeqNumber: body.msgSeqNumber,
    control: body.control,
    compCode: body.compCode,
    reason: body.reason,
    params: byParameter(body.parameters),
  };
}

/** Parameters by their id, the last of a name winning; types this does not know left out. */
function byParameter(parameters: readonly PcfParameter[]): Map<number, PcfValue> {
  const params = new Map<number, PcfValue>();
  for (const p of parameters) {
    if (p.type === PCF.MQCFT_GROUP) {
      params.set(p.parameter, { group: p.parameter, params: byParameter(p.value as PcfParameter[]) });
    } else if (KNOWN.has(p.type)) {
      params.set(p.parameter, p.value as PcfValue);
    }
  }
  return params;
}

const KNOWN = new Set<number>([
  PCF.MQCFT_INTEGER, PCF.MQCFT_INTEGER64, PCF.MQCFT_STRING, PCF.MQCFT_INTEGER_LIST, PCF.MQCFT_INTEGER64_LIST,
  PCF.MQCFT_STRING_LIST, PCF.MQCFT_BYTE_STRING, PCF.MQCFT_GROUP,
]);

/** Reads `count` parameters into `into`; what stopped it short, if anything did. */
function readParams(reader: Reader, count: number, into: PcfParameter[]): string | undefined {
  for (let n = 0; n < count; n++) {
    const start = reader.at;
    if (start + 12 > reader.data.length) {
      return `${ENDS} ${start}, ${count - n} of its parameters short.`;
    }
    const type = reader.int(start);
    const length = reader.int(start + 4);
    const parameter = reader.int(start + 8);
    if (length < 12 || start + length > reader.data.length) {
      return `A PCF parameter at offset ${start} says it is ${length} bytes long, which does not fit.`;
    }
    reader.at = start + length;
    try {
      const value = readValue(reader, type, start, length);
      if (value === GROUP) {
        // A group's parameters follow it rather than sit inside its length.
        const members: PcfParameter[] = [];
        into.push({ type, parameter, value: members });
        const problem = readParams(reader, reader.int(start + 12), members);
        if (problem) return problem;
      } else {
        into.push({ type, parameter, value });
      }
    } catch {
      // A count or length inside the parameter that runs past its end.
      return `A PCF parameter at offset ${start} does not hold what its own fields say.`;
    }
  }
  return undefined;
}

const ENDS = 'The PCF message ends at offset';
const GROUP = Symbol('group');

function readValue(reader: Reader, type: number, start: number, length: number): PcfParameter['value'] | typeof GROUP {
  const end = start + length;
  const inside = (offset: number, size: number): number => {
    if (size < 0 || offset + size > end) throw new RangeError('past the parameter');
    return offset;
  };
  switch (type) {
    case PCF.MQCFT_INTEGER:
      return reader.int(inside(start + 12, 4));
    case PCF.MQCFT_INTEGER64:
      return reader.int64(inside(start + 16, 8));
    case PCF.MQCFT_STRING: {
      const ccsid = reader.int(start + 12);
      const stringLength = reader.int(inside(start + 16, 4));
      return reader.string(inside(start + 20, stringLength), stringLength, ccsid);
    }
    case PCF.MQCFT_INTEGER_LIST: {
      const items = reader.int(start + 12);
      inside(start + 16, 4 * items);
      return Array.from({ length: items }, (_, i) => reader.int(start + 16 + 4 * i));
    }
    case PCF.MQCFT_INTEGER64_LIST: {
      const items = reader.int(start + 12);
      inside(start + 16, 8 * items);
      return Array.from({ length: items }, (_, i) => reader.int64(start + 16 + 8 * i));
    }
    case PCF.MQCFT_STRING_LIST: {
      const ccsid = reader.int(inside(start + 12, 4));
      const items = reader.int(inside(start + 16, 4));
      const stringLength = reader.int(inside(start + 20, 4));
      inside(start + 24, stringLength * items);
      return Array.from({ length: items }, (_, i) => reader.string(start + 24 + stringLength * i, stringLength, ccsid));
    }
    case PCF.MQCFT_BYTE_STRING: {
      const stringLength = reader.int(inside(start + 12, 4));
      return Buffer.from(reader.data.subarray(inside(start + 16, stringLength), start + 16 + stringLength));
    }
    case PCF.MQCFT_GROUP:
      inside(start + 12, 4);
      return GROUP;
    default:
      // A type this does not know is skipped by its length, which every
      // parameter starts with for exactly that reason.
      return Buffer.from(reader.data.subarray(start + 12, end));
  }
}

class Reader {
  at = 0;

  constructor(readonly data: Buffer, private readonly little: boolean, private readonly ccsid: number) {}

  int(offset: number): number {
    return this.little ? this.data.readInt32LE(offset) : this.data.readInt32BE(offset);
  }

  int64(offset: number): bigint {
    return this.little ? this.data.readBigInt64LE(offset) : this.data.readBigInt64BE(offset);
  }

  string(offset: number, length: number, ccsid: number): string {
    const bytes = this.data.subarray(offset, offset + length);
    // Blank padding, in whichever character set the blank is.
    return (decodeCcsid(bytes, ccsid || this.ccsid, this.little) ?? bytes.toString('latin1')).replace(/[\s\0]+$/, '');
  }
}

/** The command a reply answers is over once this one is in. */
export function isLast(message: PcfMessage): boolean {
  return message.control === PCF.MQCFC_LAST;
}
