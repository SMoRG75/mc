/**
 * A PCF message body as F3 shows it and the Data column sums it up: the
 * events a queue manager puts on its SYSTEM.ADMIN.*.EVENT queues, the
 * statistics and accounting it writes, the replies of its command server, and
 * the commands sent to it — each parameter by its name, and a value that is
 * one of MQ's constants by that constant's name.
 *
 * The names are IBM's, from `ibmmq`'s tables, which the provider passes in as
 * `ConstantNames`: this file does not load `ibmmq`, so that it can be tested
 * without an MQ client. Without them, numbers are shown as numbers.
 */
import type { Shape } from './headers';
import { PCF, readPcf, type PcfBody, type PcfParameter } from './pcf';

/** The name of MQ constant `value` in the family `prefix` (`MQRC`, `MQIA`, `MQQT` …), when there is one. */
export type ConstantNames = (prefix: string, value: number) => string | undefined;

/** The MQMD formats a PCF message is put with: administration, events, and user-defined PCF. */
const PCF_FORMATS = new Set(['MQADMIN', 'MQEVENT', 'MQPCF']);

export function isPcfFormat(format: string): boolean {
  return PCF_FORMATS.has(format.trim());
}

/** MQCFT_* of the header, in words. */
const TYPE: Record<number, string> = {
  1: 'Command', 2: 'Response', 7: 'Event', 8: 'User', 10: 'Trace route', 12: 'Report',
  16: 'Command (extended response)', 17: 'Response message', 18: 'Response item', 19: 'Response summary',
  21: 'Statistics', 22: 'Accounting', 26: 'Application activity', 27: 'Status',
};
const RESPONSES = new Set<number>([PCF.MQCFT_RESPONSE, PCF.MQCFT_XR_MSG, PCF.MQCFT_XR_ITEM, PCF.MQCFT_XR_SUMMARY]);

/** Where a parameter's name is looked for, by the type of parameter it is. */
const NAME_FAMILIES: Record<number, string[]> = {
  [PCF.MQCFT_INTEGER]: ['MQIA', 'MQIACF', 'MQIACH', 'MQIAMO'],
  [PCF.MQCFT_INTEGER_LIST]: ['MQIA', 'MQIACF', 'MQIACH', 'MQIAMO'],
  [PCF.MQCFT_INTEGER64]: ['MQIAMO64', 'MQIAMO', 'MQIA', 'MQIACF', 'MQIACH'],
  [PCF.MQCFT_INTEGER64_LIST]: ['MQIAMO64', 'MQIAMO', 'MQIA', 'MQIACF', 'MQIACH'],
  [PCF.MQCFT_STRING]: ['MQCA', 'MQCACF', 'MQCACH', 'MQCAMO'],
  [PCF.MQCFT_STRING_LIST]: ['MQCA', 'MQCACF', 'MQCACH', 'MQCAMO'],
  [PCF.MQCFT_BYTE_STRING]: ['MQBACF'],
  [PCF.MQCFT_GROUP]: ['MQGACF'],
};
/** Every family a parameter id can be from, for a value that is one. */
const ANY_PARAMETER = ['MQIA', 'MQIACF', 'MQIACH', 'MQIAMO', 'MQCA', 'MQCACF', 'MQCACH', 'MQCAMO', 'MQBACF', 'MQGACF'];

/**
 * The family of constants an integer parameter's value is one of, by the
 * parameter's name: the ones events, statistics and command replies are
 * mostly made of. A parameter not here is a number, which most are.
 */
export const VALUE_FAMILIES: Record<string, string> = {
  MQIA_Q_TYPE: 'MQQT',
  MQIA_DEFINITION_TYPE: 'MQQDT',
  MQIA_USAGE: 'MQUS',
  MQIA_DEF_PERSISTENCE: 'MQPER',
  MQIA_TOPIC_DEF_PERSISTENCE: 'MQPER',
  MQIA_INHIBIT_GET: 'MQQA_GET',
  MQIA_INHIBIT_PUT: 'MQQA_PUT',
  MQIA_SHAREABILITY: 'MQQA_SHAREABLE',
  MQIA_HARDEN_GET_BACKOUT: 'MQQA_BACKOUT',
  MQIA_MSG_DELIVERY_SEQUENCE: 'MQMDS',
  MQIA_TRIGGER_CONTROL: 'MQTC',
  MQIA_TRIGGER_TYPE: 'MQTT',
  MQIA_SCOPE: 'MQSCO',
  MQIA_INDEX_TYPE: 'MQIT',
  MQIA_DEF_BIND: 'MQBND',
  MQIA_DEF_INPUT_OPEN_OPTION: 'MQOO',
  MQIA_DEF_PUT_RESPONSE_TYPE: 'MQPRT',
  MQIA_DEF_READ_AHEAD: 'MQREADA',
  MQIA_PROPERTY_CONTROL: 'MQPROP',
  MQIA_DIST_LISTS: 'MQDL',
  MQIA_NPM_CLASS: 'MQNPM',
  MQIA_QSG_DISP: 'MQQSGD',
  MQIA_CLWL_USEQ: 'MQCLWL',
  MQIA_PLATFORM: 'MQPL',
  MQIA_SYNCPOINT: 'MQSP',
  MQIA_CHANNEL_AUTO_DEF: 'MQCHAD',
  MQIA_ADOPTNEWMCA_CHECK: 'MQADOPT_CHECK',
  MQIA_ADOPTNEWMCA_TYPE: 'MQADOPT_TYPE',
  MQIA_ACTIVITY_RECORDING: 'MQRECORDING',
  MQIA_TRACE_ROUTE_RECORDING: 'MQRECORDING',
  MQIA_CMD_SERVER_CONTROL: 'MQSVC_CONTROL',
  MQIA_CHINIT_CONTROL: 'MQSVC_CONTROL',
  MQIA_SERVICE_CONTROL: 'MQSVC_CONTROL',
  MQIA_Q_SERVICE_INTERVAL_EVENT: 'MQQSIE',
  MQIA_MEDIA_IMAGE_RECOVER_Q: 'MQIMGRCOV',
  MQIA_MEDIA_IMAGE_RECOVER_OBJ: 'MQIMGRCOV',
  MQIA_STREAM_QUEUE_QOS: 'MQST',
  MQIA_CAP_EXPIRY: 'MQCEX',
  MQIA_MAX_Q_FILE_SIZE: 'MQQFS',
  MQIA_APPL_TYPE: 'MQAT',
  MQIACF_EVENT_APPL_TYPE: 'MQAT',
  MQIACF_EVENT_ORIGIN: 'MQEVO',
  MQIACF_REASON_QUALIFIER: 'MQRQ',
  MQIACF_COMMAND: 'MQCMD',
  MQIACF_OBJECT_TYPE: 'MQOT',
  MQIACF_COMP_CODE: 'MQCC',
  MQIACF_REASON_CODE: 'MQRC',
  MQIACF_OPEN_OPTIONS: 'MQOO',
  MQIACH_CHANNEL_TYPE: 'MQCHT',
  MQIACH_CHANNEL_STATUS: 'MQCHS',
  MQIACH_XMIT_PROTOCOL_TYPE: 'MQXPT',
  MQIACH_MCA_TYPE: 'MQMCAT',
  MQIACH_DATA_CONVERSION: 'MQCDC',
  MQIACH_PUT_AUTHORITY: 'MQPA',
  MQIACH_LISTENER_CONTROL: 'MQSVC_CONTROL',
};

/** The families whose values are bits to be named one by one: open options. */
const FLAG_FAMILIES = new Set(['MQOO']);

/** The family of an integer parameter's value, by its name; MQIACF_PARAMETER_ID and the *_ATTRS lists name parameters. */
function valueFamily(name: string): string | undefined {
  if (VALUE_FAMILIES[name]) return VALUE_FAMILIES[name];
  // The switches for each kind of event: MQIA_LOCAL_EVENT, MQIA_Q_DEPTH_HIGH_EVENT …
  if (/^MQIA_\w+_EVENT$/.test(name)) return 'MQEVR';
  if (/^MQIA_(STATISTICS|MONITORING|ACCOUNTING)_(Q|MQI|CHANNEL|AUTO_CLUSSDR|CONN_OVERRIDE)$/.test(name)) return 'MQMON';
  return undefined;
}

function parameterName(type: number, parameter: number, names?: ConstantNames): string {
  for (const family of NAME_FAMILIES[type] ?? ANY_PARAMETER) {
    const name = names?.(family, parameter);
    if (name) return name;
  }
  return String(parameter);
}

/** `MQQT_LOCAL (1)`, or the number alone when it has no name here. */
function constant(family: string | undefined, value: number, names?: ConstantNames): string {
  if (!family) return String(value);
  if (family === 'PARAMETER') {
    const name = ANY_PARAMETER.map((f) => names?.(f, value)).find(Boolean);
    return name ? `${name} (${value})` : String(value);
  }
  if (FLAG_FAMILIES.has(family) && value !== 0) {
    const bits: string[] = [];
    for (let bit = 0; bit < 32; bit++) {
      const flag = (value >>> bit) & 1 ? (1 << bit) >>> 0 : 0;
      if (flag) bits.push(names?.(family, flag | 0) || `x'${flag.toString(16).toUpperCase()}'`);
    }
    return `${bits.join(' + ')} (${value})`;
  }
  const name = names?.(family, value);
  return name ? `${name} (${value})` : String(value);
}

/** What an integer, or each of a list of them, is shown as. */
function integerFamily(name: string): string | undefined {
  if (name === 'MQIACF_PARAMETER_ID' || /^MQIA(CF|CH)?_\w+_ATTRS$/.test(name)) return 'PARAMETER';
  return valueFamily(name);
}

function valueText(p: PcfParameter, name: string, names?: ConstantNames): string {
  const v = p.value;
  switch (p.type) {
    case PCF.MQCFT_INTEGER:
      return constant(integerFamily(name), v as number, names);
    case PCF.MQCFT_INTEGER_LIST: {
      const family = integerFamily(name);
      return (v as number[]).map((n) => constant(family, n, names)).join(', ');
    }
    case PCF.MQCFT_INTEGER64:
      return String(v);
    case PCF.MQCFT_INTEGER64_LIST:
      return (v as bigint[]).join(', ');
    case PCF.MQCFT_STRING:
      return v as string;
    case PCF.MQCFT_STRING_LIST:
      return (v as string[]).join(', ');
    case PCF.MQCFT_BYTE_STRING:
      return `x'${(v as Buffer).toString('hex').toUpperCase()}'`;
    default:
      return `(a parameter of type ${p.type}, ${(v as Buffer).length} bytes)`;
  }
}

/** The reason in the header: an MQRC_, or a command server's MQRCCF_. */
function reasonName(reason: number, names?: ConstantNames): string | undefined {
  return names?.('MQRC', reason) || names?.('MQRCCF', reason) || undefined;
}

/**
 * The lines F3 shows for a PCF body: the header in words, then every
 * parameter, one to a line by name, a group's indented under it. Undefined
 * for a body that is not PCF — whatever its format says — which is then
 * shown in hex.
 */
export function renderPcf(body: Buffer, shape: Shape, names?: ConstantNames): { lines: string[]; problem?: string; end: number } | undefined {
  if (!isPcfFormat(shape.format)) return undefined;
  const pcf = readPcf(body, shape.encoding, shape.ccsid);
  if (!pcf) return undefined;
  const reason = reasonName(pcf.reason, names);
  const command = names?.('MQCMD', pcf.command);
  const header: [string, string][] = [
    ['Type', TYPE[pcf.type] ?? `MQCFT ${pcf.type}`],
    ['Command', command ? `${command} (${pcf.command})` : String(pcf.command)],
  ];
  if (pcf.reason !== 0 || pcf.compCode !== 0) {
    header.push(['Reason', reason ? `${reason} (${pcf.reason})` : String(pcf.reason)]);
    const cc = names?.('MQCC', pcf.compCode);
    header.push(['Completion code', cc ? `${cc} (${pcf.compCode})` : String(pcf.compCode)]);
  }
  header.push(['Message', `${pcf.msgSeqNumber}, ${pcf.control === PCF.MQCFC_LAST ? 'the last' : 'more follow'}${configHalf(pcf)}`]);
  header.push(['Parameters', String(pcf.count)]);
  return {
    lines: [...pairs(header), ...(pcf.parameters.length > 0 ? ['', ...parameterLines(pcf.parameters, '', names)] : [])],
    ...(pcf.problem ? { problem: pcf.problem } : {}),
    end: pcf.end,
  };
}

/** A configuration change comes as two events: the object as it was, then as it is. */
function configHalf(pcf: PcfBody): string {
  if (pcf.type !== PCF.MQCFT_EVENT || pcf.reason !== PCF.MQRC_CONFIG_CHANGE_OBJECT) return '';
  return pcf.msgSeqNumber === 1 ? ' — the object before the change' : ' — the object after the change';
}

function parameterLines(parameters: readonly PcfParameter[], indent: string, names?: ConstantNames): string[] {
  const lines: string[] = [];
  let run: [string, string][] = [];
  const flush = (): void => {
    lines.push(...pairs(run).map((line) => `${indent}${line}`.trimEnd()));
    run = [];
  };
  for (const p of parameters) {
    const name = parameterName(p.type, p.parameter, names);
    if (p.type === PCF.MQCFT_GROUP) {
      flush();
      lines.push(`${indent}${name}`, ...parameterLines(p.value as PcfParameter[], `${indent}  `, names));
      continue;
    }
    run.push([name, valueText(p, name, names)]);
  }
  flush();
  return lines;
}

function pairs(rows: [string, string][]): string[] {
  if (rows.length === 0) return [];
  const width = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, value]) => `${label.padEnd(width)}  ${value}`);
}

/**
 * What a message is about, by the first of these it names, in this order —
 * by number, so that it is found with or without the names.
 */
const SUBJECTS = [
  PCF.MQCA_BASE_OBJECT_NAME, PCF.MQCA_Q_NAME, PCF.MQCACH_CHANNEL_NAME, PCF.MQCA_TOPIC_NAME, PCF.MQCA_PROCESS_NAME,
  PCF.MQCA_NAMELIST_NAME, PCF.MQCA_AUTH_INFO_NAME, PCF.MQCACH_LISTENER_NAME, PCF.MQCA_SERVICE_NAME,
  PCF.MQCA_CLUSTER_NAME, PCF.MQCACF_SUB_NAME, PCF.MQCA_Q_MGR_NAME,
];

/** The first string and the first integer of each parameter id, groups opened. */
function flatten(parameters: readonly PcfParameter[]): { strings: Map<number, string>; integers: Map<number, number> } {
  const strings = new Map<number, string>();
  const integers = new Map<number, number>();
  const walk = (list: readonly PcfParameter[]): void => {
    for (const p of list) {
      if (p.type === PCF.MQCFT_GROUP) walk(p.value as PcfParameter[]);
      else if (p.type === PCF.MQCFT_STRING && !strings.has(p.parameter)) strings.set(p.parameter, p.value as string);
      else if (p.type === PCF.MQCFT_INTEGER && !integers.has(p.parameter)) integers.set(p.parameter, p.value as number);
    }
  };
  walk(parameters);
  return { strings, integers };
}

function short(name: string | undefined, value: number): string {
  return name ? name.replace(/^MQ[A-Z]+_/, '') : String(value);
}

/**
 * What the Data column says of a PCF message, from as much of its start as
 * the listing read: an event by what happened and to what —
 * `Q_FULL: APP.ORDERS` — a reply by the command and what it was about, or
 * why it failed; statistics and accounting by the interval they cover.
 * Undefined for a body that is not PCF.
 */
export function pcfSummary(head: Buffer, shape: Shape, names?: ConstantNames): string | undefined {
  if (!isPcfFormat(shape.format)) return undefined;
  const pcf = readPcf(head, shape.encoding, shape.ccsid);
  if (!pcf) return undefined;
  const { strings, integers } = flatten(pcf.parameters);
  const text = (parameter: number): string => strings.get(parameter) ?? '';
  const subject = SUBJECTS.map(text).find(Boolean) ?? '';
  const command = short(names?.('MQCMD', pcf.command), pcf.command);
  const reason = short(reasonName(pcf.reason, names), pcf.reason);
  const join = (what: string, about: string): string => (about ? `${what}: ${about}` : what);

  if (pcf.type === PCF.MQCFT_EVENT) {
    const done = integers.get(PCF.MQIACF_COMMAND);
    if (done !== undefined) {
      // A command event: which command, on what, and whose.
      const user = text(PCF.MQCACF_EVENT_USER_ID);
      const on = SUBJECTS.slice(0, -1).map(text).find(Boolean);
      const what = [short(names?.('MQCMD', done), done), on].filter(Boolean).join(' ');
      return join(reason, `${what}${user ? ` by ${user}` : ''}`);
    }
    const half = pcf.reason === PCF.MQRC_CONFIG_CHANGE_OBJECT ? (pcf.msgSeqNumber === 1 ? ', before' : ', after') : '';
    return join(reason, `${subject}${half}`);
  }
  if (pcf.type === PCF.MQCFT_STATISTICS || pcf.type === PCF.MQCFT_ACCOUNTING) {
    const from = `${text(PCF.MQCAMO_START_DATE)} ${text(PCF.MQCAMO_START_TIME)}`.trim();
    const to = text(PCF.MQCAMO_END_TIME);
    const count = integers.get(PCF.MQIAMO_OBJECT_COUNT);
    const objects = count !== undefined ? `, ${count} objects` : '';
    const about = pcf.type === PCF.MQCFT_ACCOUNTING ? text(PCF.MQCACF_APPL_NAME) || subject : text(PCF.MQCA_Q_MGR_NAME);
    return join(command, [about, from && `${from}${to ? `–${to}` : ''}`].filter(Boolean).join(' ') + objects);
  }
  if (RESPONSES.has(pcf.type) && pcf.reason !== 0) return join(`${command} ${reason}`, subject);
  return join(command, subject);
}
