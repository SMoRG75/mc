/// <reference path="../../node_modules/ibmmq/types/index.d.ts" />
/**
 * The way into a queue manager: MQI through IBM's `ibmmq` package, as a client
 * over a server-connection channel.
 *
 * MQI rather than the mqweb REST API because REST cannot do what an MQ pane is
 * for: it returns only text, refuses binary and dead-letter messages, converts
 * what it does return, and has no MsgId on a put. MQI is the same API MQ
 * Explorer and every MQ tool use.
 *
 * Neither `ibmmq` nor the MQ C client it needs ships with mc (see README,
 * "MQ"): the user installs them, with *Install MQ Support* or by hand, in a
 * folder of their own — `~/.mainframe-commander/mq` unless `mc.mq.modulePath`
 * says otherwise — where `npm install ibmmq` puts IBM's Redistributable
 * Client beside it. `ibmmq` looks for the client the moment it is loaded, so
 * it is loaded on the first MQ request, not with the extension, and either one
 * missing is a sentence in the pane rather than an extension that will not
 * start.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as Mq from 'ibmmq';
import { CredentialsRefused, UserFacingError } from '../core/errors';
import { log } from '../core/log';
import { Serializer } from '../core/serial';
import type { Envelope } from './envelope';
import type { BrowsedMessage, MessageDescriptor, MessageGroup } from './message';
import { decodeMessage, encodeCommand, isLast, NATIVE_ENCODING, PCF, type PcfMessage } from './pcf';
import { QUEUE_ATTRS, queueFromPcf, type QueueInfo } from './queues';

type MqModule = typeof Mq;

let loaded: MqModule | undefined;

/** The major version of `ibmmq` mc is written and tested against. */
export const IBMMQ_MAJOR = 2;

/** Where MQ support is installed unless `mc.mq.modulePath` says otherwise: outside the extension, so it outlives its updates. */
export function defaultModuleFolder(): string {
  return path.join(os.homedir(), '.mainframe-commander', 'mq');
}

let moduleFolder: () => string = () => '';

/** Where to look for `ibmmq`: the setting, read each time, as it may change. Empty means the default folder. */
export function configureMqModule(folder: () => string): void {
  moduleFolder = folder;
}

/** The folder `ibmmq` is looked for in now: `mc.mq.modulePath`, or the default. */
export function mqModuleFolder(): string {
  return moduleFolder().trim() || defaultModuleFolder();
}

/**
 * The `ibmmq` installed in `folder` — in its `node_modules` — as a path to
 * require, or undefined when there is none there.
 */
export function resolveIbmmq(folder: string): string | undefined {
  try {
    return createRequire(path.join(folder, 'package.json')).resolve('ibmmq');
  } catch {
    return undefined;
  }
}

/** Neither the user's folder nor the extension has `ibmmq`: *Install MQ Support* is the way out. */
export class MqNotInstalled extends UserFacingError {
  constructor(folder: string) {
    super(
      'MQ support is not installed.',
      'The MQ panes need IBM\'s ibmmq package, and the IBM MQ client it brings along, which Mainframe '
      + 'Commander does not ship. Run "Mainframe Commander: Install MQ Support" from the Command Palette '
      + '(Ctrl+Shift+P): it installs both with npm, which needs Node.js. Or install them yourself, as the '
      + `README says under "MQ". mc looks in ${folder} (mc.mq.modulePath). After that, press F2.`,
    );
    this.name = 'MqNotInstalled';
  }
}

/** `ibmmq`, loaded the first time it is needed. A failure is not kept: install it and try again. */
export function mqi(): MqModule {
  if (loaded) return loaded;
  const folder = mqModuleFolder();
  // The user's own installation first; then one beside the extension, which
  // is where it is while mc is developed and tested, and never in a .vsix.
  const where = resolveIbmmq(folder) ?? resolveBundled();
  if (!where) throw new MqNotInstalled(folder);
  // An ibmmq that fetched its own client loads that one, and finds the DLLs it
  // needs beside it; an installed client on PATH as well could lend it DLLs of
  // another version. Only without one of its own is an installed one sought.
  if (!fs.existsSync(path.join(packageFolder(where), 'redist'))) findClientOnWindows();
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = require(where) as MqModule;
    checkVersion(where);
    return loaded;
  } catch (err) {
    // ibmmq throws a plain { message } when the client will not load.
    const text = typeof (err as { message?: unknown })?.message === 'string'
      ? (err as { message: string }).message
      : String(err);
    if (/No native build was found/i.test(text)) {
      throw new UserFacingError(
        `The MQ panes do not run on ${process.platform}-${process.arch}.`,
        'They go through the ibmmq package, which is built for Windows x64, Linux x64, '
        + 'macOS on Apple silicon and AIX only.',
      );
    }
    // ibmmq is there, and the client it loads is not: npm did not run its
    // install script, which fetches the client — npm 12 runs none unless
    // allowed — or there is no Redistributable Client for this platform.
    throw new UserFacingError(
      'The IBM MQ client is not installed on this machine.',
      `ibmmq is installed (${packageFolder(where)}), but not IBM's MQ C client it needs. `
      + (process.platform === 'darwin'
        ? 'IBM has no Redistributable Client for macOS: install the IBM MQ client for macOS, as the README says under "MQ".'
        : 'Run "Mainframe Commander: Install MQ Support" again: it lets npm run ibmmq\'s install script, which '
          + 'fetches the client. Or install IBM\'s free Redistributable Client in '
          + (process.platform === 'win32' ? 'C:\\Program Files\\IBM\\MQ' : '/opt/mqm')
          + ', as the README says under "MQ".')
      + ' After that, press F2.\n\n' + text,
    );
  }
}

/** `ibmmq` as the extension itself can find it — in development, its own node_modules. */
function resolveBundled(): string | undefined {
  try {
    return require.resolve('ibmmq');
  } catch {
    return undefined;
  }
}

/** The folder of the package `main` is the entry point of: where its package.json is. */
function packageFolder(main: string): string {
  let dir = path.dirname(main);
  for (let up = 0; up < 4 && !fs.existsSync(path.join(dir, 'package.json')); up++) dir = path.dirname(dir);
  return dir;
}

/** Says in the log which `ibmmq` was loaded, and warns of a major version mc has not been tested with. */
function checkVersion(main: string): void {
  const dir = packageFolder(main);
  let version = 'unknown';
  try {
    version = String((JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: unknown }).version);
  } catch {
    // No package.json to read: the version stays unknown, and that is all.
  }
  const client = fs.existsSync(path.join(dir, 'redist')) ? 'with the MQ client it fetched' : 'with an installed MQ client';
  log.info(`MQ: ibmmq ${version} from ${dir}, ${client}.`);
  if (Number(version.split('.')[0]) !== IBMMQ_MAJOR) {
    log.warn(`MQ: ibmmq ${version} is not version ${IBMMQ_MAJOR}, which Mainframe Commander is tested with; `
      + `if the MQ panes misbehave, install ibmmq@${IBMMQ_MAJOR} instead.`);
  }
}

/**
 * Puts the MQ client's `bin64` on PATH, on Windows, when it is not there yet.
 *
 * `ibmmq` loads `mqm.dll` from `C:\Program Files\IBM\MQ\bin64` by its full
 * path, but Windows looks for the DLLs that one needs — the rest of the client,
 * in the same folder — only along PATH, so the load fails with "Win32 error
 * 126". IBM's installer puts the folder on PATH; the Redistributable Client,
 * which is only unpacked, does not. Some of the client is loaded later still
 * (TLS, data conversion), so the folder stays on PATH rather than being taken
 * off again after the load.
 */
function findClientOnWindows(): void {
  if (process.platform !== 'win32') return;
  const candidates = [
    process.env.MQ_INSTALLATION_PATH && path.join(process.env.MQ_INSTALLATION_PATH, 'bin64'),
    'C:\\Program Files\\IBM\\MQ\\bin64',
  ].filter((dir): dir is string => Boolean(dir));
  const onPath = (process.env.PATH ?? '').split(';').map((dir) => path.normalize(dir).toLowerCase());
  for (const dir of candidates) {
    if (!fs.existsSync(path.join(dir, 'mqm.dll'))) continue;
    if (!onPath.includes(path.normalize(dir).toLowerCase())) {
      process.env.PATH = `${dir};${process.env.PATH ?? ''}`;
      log.debug(`MQ client found in ${dir}; put on PATH for its DLLs.`);
    }
    return;
  }
}

/** What an `mqi` Zowe profile says about where the queue manager is and how to log on. */
export interface MqProfile {
  name: string;
  host: string;
  port: number;
  /** Empty: whichever queue manager the channel leads to. */
  queueManager: string;
  channel: string;
  user?: string;
  password?: string;
  /** TLS: the CipherSpec the channel has, and where the certificates are. */
  cipherSpec?: string;
  keyRepository?: string;
  certificateLabel?: string;
}

/** An `mqi` profile's properties, checked. */
export function mqProfile(name: string, args: Record<string, unknown>): MqProfile {
  const text = (key: string): string | undefined => {
    const value = args[key];
    return value === undefined || value === null || String(value).trim() === '' ? undefined : String(value).trim();
  };
  const host = text('host');
  const channel = text('channel');
  const missing = [!host && 'host', !channel && 'channel'].filter(Boolean);
  if (missing.length > 0) {
    throw new UserFacingError(
      `The Zowe profile '${name}' has no ${missing.join(' or ')}.`,
      'An mqi profile needs host, port, queueManager and channel, and user and password '
      + 'unless the channel maps users itself. The README, under "MQ", has an example.',
    );
  }
  const port = Number(text('port') ?? 1414);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new UserFacingError(`The Zowe profile '${name}' has port '${text('port')}', which is no TCP port.`);
  }
  return {
    name,
    host: host!,
    port,
    queueManager: text('queueManager') ?? '',
    channel: channel!,
    user: text('user'),
    password: text('password'),
    cipherSpec: text('cipherSpec'),
    keyRepository: text('keyRepository'),
    certificateLabel: text('certificateLabel'),
  };
}

/** What the queue manager said about itself once connected. */
export interface QmgrInfo {
  name: string;
  platform: number;
  commandLevel: number;
  ccsid: number;
  commandQueue: string;
}

export const MQPL_ZOS = 1;

/** Reason codes that mean the connection is gone, and a new one may well work. */
const BROKEN = new Set([2009, 2018, 2161, 2162, 2202]);

const SENTENCES: Record<number, (verb: string, profile: MqProfile) => [string, string?]> = {
  2035: (verb, p) => verb === 'CONNX'
    ? [`The queue manager refused ${p.user ? `user ${p.user}` : 'the connection'} on channel ${p.channel}.`,
      'Either the password is wrong or has expired, or the channel\'s CHLAUTH rules or the user\'s '
      + 'authority to connect turn it away. mc sends nothing more with the same credentials, since '
      + 'on z/OS every attempt is a failed logon; put new ones in the profile with '
      + '`zowe config secure` and press F2. If the password was right, the queue manager\'s '
      + 'error log (AMQERR01.LOG, or CSQX/ICH messages on z/OS) says which rule it was.']
    : ['You are not authorised to do that.', 'Browsing needs +browse (z/OS: READ on the queue\'s '
      + 'profile), listing queues needs +inq and access to the command queue.'],
  2059: (_v, p) => [`No queue manager${p.queueManager ? ` ${p.queueManager}` : ''} answers at ${p.host}(${p.port}).`,
    'Its listener is not running, it is down, or a firewall is in the way.'],
  2538: (_v, p) => [`${p.host}(${p.port}) cannot be reached.`, 'The host name does not resolve, or nothing listens on that port.'],
  2540: (_v, p) => [`The queue manager has no channel called ${p.channel}.`,
    'A client connects through a server-connection (SVRCONN) channel; channel names are case-sensitive.'],
  2537: (_v, p) => [`Channel ${p.channel} is not taking connections.`, 'It is stopped, or has as many instances as it may have.'],
  2058: (_v, p) => [`The queue manager on channel ${p.channel} is not ${p.queueManager}.`,
    'Set queueManager in the profile to its name, or leave it out to take whichever one answers.'],
  2393: () => ['The TLS handshake failed.', 'Check cipherSpec against the channel\'s SSLCIPH, and the certificates in keyRepository.'],
  2381: () => ['The key repository could not be opened.', 'keyRepository names the .kdb (without the extension) and needs its .sth beside it.'],
  2085: () => ['There is no such queue.', 'It may have been deleted since the list was made — press F2.'],
  2016: () => ['Get is inhibited on this queue, which stops browsing too.', 'An administrator has set GET(DISABLED) on it.'],
  2033: () => ['The message is no longer on the queue.', 'Something got it since the list was made — press F2.'],
  2009: () => ['The connection to the queue manager was lost.', 'Press F2 to connect again.'],
  2051: () => ['Put is inhibited on this queue.', 'An administrator has set PUT(DISABLED) on it.'],
  2053: () => ['The queue is full.', 'It holds as many messages as its MAXDEPTH allows.'],
  2030: () => ['The message is longer than the queue takes.', 'Its MAXMSGL is lower; an administrator can raise it.'],
  2031: () => ['The message is longer than the queue manager takes.', 'Its MAXMSGL is lower; an administrator can raise it.'],
  2045: () => ['Messages cannot be put on or got from that kind of queue.', 'A model queue is only a template.'],
};

/** An `MQError` as something the user can act on, with the reason code kept at the bottom. */
export function describeMqError(err: unknown, profile: MqProfile): Error {
  const mqErr = err as Partial<Mq.MQError> | undefined;
  if (!mqErr || typeof mqErr.mqrc !== 'number') return err instanceof Error ? err : new Error(String(err));
  const verb = mqErr.verb ?? '';
  const code = `MQRC ${mqErr.mqrc}${mqErr.mqrcstr ? ` ${mqErr.mqrcstr}` : ''} from ${verb || 'MQ'}`;
  const sentence = SENTENCES[mqErr.mqrc]?.(verb, profile);
  if (!sentence) return new UserFacingError(`MQ said ${mqErr.mqrcstr ?? mqErr.mqrc} (${verb}).`, code);
  const [message, detail] = sentence;
  const full = detail ? `${detail}\n\n${code}` : code;
  return mqErr.mqrc === 2035 && verb === 'CONNX' ? new CredentialsRefused(message, full) : new UserFacingError(message, full);
}

function reason(err: unknown): number | undefined {
  const rc = (err as { mqrc?: unknown } | undefined)?.mqrc;
  return typeof rc === 'number' ? rc : undefined;
}

const yieldToHost = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How long the command server gets to answer a PCF inquiry before the pane gives up. */
const PCF_TIMEOUT_MS = 30_000;

/**
 * One client connection to one queue manager, used by one call at a time.
 *
 * MQGET is `ibmmq`'s synchronous GetSync, the only single get it offers: its
 * Get is a consumer callback that keeps running. GetSync blocks the extension
 * host for one round trip, so every get here is NO_WAIT and is followed by a
 * turn of the event loop; waiting for a PCF reply polls rather than waits
 * inside MQ.
 */
export class MqConnection {
  private replyQueue?: Mq.MQObject;
  private replyName = '';

  private constructor(
    private readonly mq: MqModule,
    private readonly hConn: Mq.MQQueueManager,
    readonly profile: MqProfile,
    readonly info: QmgrInfo,
  ) {}

  static async open(profile: MqProfile): Promise<MqConnection> {
    const mq = mqi();
    const { MQC } = mq;
    const cno = new mq.MQCNO();
    cno.Options = MQC.MQCNO_CLIENT_BINDING;
    cno.ApplName = 'Mainframe Commander';
    const cd = new mq.MQCD();
    cd.ConnectionName = `${profile.host}(${profile.port})`;
    cd.ChannelName = profile.channel;
    if (profile.cipherSpec) {
      cd.SSLCipherSpec = profile.cipherSpec;
      const sco = new mq.MQSCO();
      if (profile.keyRepository) sco.KeyRepository = profile.keyRepository;
      if (profile.certificateLabel) sco.CertificateLabel = profile.certificateLabel;
      cno.SSLConfig = sco;
    }
    cno.ClientConn = cd;
    if (profile.user) {
      const csp = new mq.MQCSP();
      csp.UserId = profile.user;
      csp.Password = profile.password ?? '';
      cno.SecurityParms = csp;
    }

    const hConn = await new Promise<Mq.MQQueueManager>((resolve, reject) => {
      mq.Connx(profile.queueManager, cno, (err, conn) => (err ? reject(err) : resolve(conn)));
    });
    try {
      const info = await inquireQmgr(mq, hConn);
      log.info(`MQ profile '${profile.name}': connected to ${info.name} at ${profile.host}(${profile.port}) `
        + `on ${profile.channel}${profile.user ? ` as ${profile.user}` : ''}`
        + `${profile.cipherSpec ? `, TLS ${profile.cipherSpec}` : ''}; command level ${info.commandLevel}, `
        + `platform ${info.platform}.`);
      return new MqConnection(mq, hConn, profile, info);
    } catch (err) {
      await disconnect(mq, hConn);
      throw err;
    }
  }

  get zos(): boolean {
    return this.info.platform === MQPL_ZOS;
  }

  async close(): Promise<void> {
    if (this.replyQueue) await closeObject(this.mq, this.replyQueue).catch(() => undefined);
    this.replyQueue = undefined;
    await disconnect(this.mq, this.hConn);
  }

  /** The reply queue's name, which a listing leaves out: it is mc's, not the user's. */
  get ownReplyQueue(): string {
    return this.replyName;
  }

  /** The queues whose names the queue manager matches against `generic`. */
  async inquireQueues(generic: string, signal: AbortSignal): Promise<QueueInfo[]> {
    const replies = await this.command(PCF.MQCMD_INQUIRE_Q, [
      { parameter: PCF.MQCA_Q_NAME, string: generic },
      { parameter: PCF.MQIACF_Q_ATTRS, integers: [...QUEUE_ATTRS] },
    ], signal);
    const queues: QueueInfo[] = [];
    for (const reply of replies) {
      if (reply.compCode !== PCF.MQCC_OK) {
        // Nothing matched: an answer, not a failure — 2085 off z/OS, NONE_FOUND on it.
        if (reply.reason === 2085 || reply.reason === 3200) continue;
        // z/OS sends a message per item plus a summary; only failures say why.
        if (reply.type === PCF.MQCFT_XR_MSG || reply.type === PCF.MQCFT_XR_SUMMARY || reply.type === PCF.MQCFT_RESPONSE) {
          throw Object.assign(new Error(`PCF ${reply.reason}`), { mqrc: reply.reason, verb: 'INQUIRE_Q' });
        }
        continue;
      }
      const queue = queueFromPcf(reply.params);
      if (queue) queues.push(queue);
    }
    return queues;
  }

  /**
   * Sends one PCF command to the command server and collects every reply to
   * it, up to the one marked last.
   */
  private async command(
    command: number, params: Parameters<typeof encodeCommand>[1], signal: AbortSignal,
  ): Promise<PcfMessage[]> {
    const { mq } = this;
    const { MQC } = mq;
    const reply = await this.ensureReplyQueue();

    const md = new mq.MQMD();
    md.Format = MQC.MQFMT_ADMIN;
    md.MsgType = MQC.MQMT_REQUEST;
    md.ReplyToQ = this.replyName;
    md.Encoding = NATIVE_ENCODING;
    md.CodedCharSetId = 1208;
    // A request the command server never gets to should not sit there for ever.
    md.Expiry = PCF_TIMEOUT_MS / 100;
    md.Report = MQC.MQRO_PASS_DISCARD_AND_EXPIRY | MQC.MQRO_DISCARD_MSG;
    const od = new mq.MQOD();
    od.ObjectName = this.info.commandQueue;
    const pmo = new mq.MQPMO();
    pmo.Options = MQC.MQPMO_NO_SYNCPOINT | MQC.MQPMO_NEW_MSG_ID | MQC.MQPMO_NEW_CORREL_ID | MQC.MQPMO_FAIL_IF_QUIESCING;
    await new Promise<void>((resolve, reject) => {
      mq.Put1(this.hConn, od, md, pmo, encodeCommand(command, params), (err) => (err ? reject(err) : resolve()));
    });
    const correlId = Buffer.from(md.MsgId);

    const replies: PcfMessage[] = [];
    const deadline = Date.now() + PCF_TIMEOUT_MS;
    let pause = 10;
    let buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      signal.throwIfAborted();
      const got = new mq.MQMD();
      got.CorrelId = correlId;
      got.Encoding = NATIVE_ENCODING;
      got.CodedCharSetId = 1208;
      const gmo = new mq.MQGMO();
      gmo.Options = MQC.MQGMO_NO_WAIT | MQC.MQGMO_CONVERT | MQC.MQGMO_NO_SYNCPOINT | MQC.MQGMO_FAIL_IF_QUIESCING;
      gmo.MatchOptions = MQC.MQMO_MATCH_CORREL_ID;
      const { rc, length } = getSync(mq, reply, got, gmo, buffer);
      if (rc === 2033) {
        if (Date.now() > deadline) {
          throw new UserFacingError(
            `${this.info.name}'s command server did not answer within ${PCF_TIMEOUT_MS / 1000} seconds.`,
            this.zos
              ? 'On z/OS it runs in the queue manager\'s address space; DISPLAY CMDSERV shows whether it is up.'
              : 'It may not be running: `dspmqcsv` shows it, `strmqcsv` starts it.',
          );
        }
        await sleep(pause);
        pause = Math.min(pause * 2, 200);
        continue;
      }
      if (rc === 2080) {
        buffer = Buffer.alloc(length);
        continue;
      }
      if (rc !== 0 && rc !== 2110) throw Object.assign(new Error(`MQGET ${rc}`), { mqrc: rc, verb: 'GET' });
      // 2110 FORMAT_ERROR: it could not be converted, and is read as it came.
      const message = decodeMessage(buffer.subarray(0, length), got.Encoding, got.CodedCharSetId);
      replies.push(message);
      if (isLast(message)) return replies;
      pause = 10;
      await yieldToHost();
    }
  }

  private async ensureReplyQueue(): Promise<Mq.MQObject> {
    if (this.replyQueue) return this.replyQueue;
    const { mq } = this;
    const od = new mq.MQOD();
    od.ObjectName = this.zos ? 'SYSTEM.COMMAND.REPLY.MODEL' : 'SYSTEM.DEFAULT.MODEL.QUEUE';
    // The names MQ itself defaults to on each side, which is what a security
    // setup that lets tools make reply queues at all is most likely to allow.
    od.DynamicQName = this.zos ? 'CSQ.*' : 'AMQ.*';
    const queue = await openObject(mq, this.hConn, od, mq.MQC.MQOO_INPUT_EXCLUSIVE | mq.MQC.MQOO_FAIL_IF_QUIESCING);
    this.replyQueue = queue;
    this.replyName = (od.ObjectName ?? '').trim();
    return queue;
  }

  /**
   * The messages on `queue`, in the order a browse meets them, at most
   * `limit` of them, with the first `headBytes` of each.
   */
  async browse(
    queue: string, limit: number, headBytes: number, signal: AbortSignal,
  ): Promise<{ messages: BrowsedMessage[]; more: boolean }> {
    const { mq } = this;
    const { MQC } = mq;
    const od = new mq.MQOD();
    od.ObjectName = queue;
    const handle = await openObject(mq, this.hConn, od, MQC.MQOO_BROWSE | MQC.MQOO_FAIL_IF_QUIESCING);
    try {
      const messages: BrowsedMessage[] = [];
      const buffer = Buffer.alloc(headBytes);
      for (;;) {
        signal.throwIfAborted();
        const md = new mq.MQMD();
        const gmo = new mq.MQGMO();
        gmo.Options = (messages.length === 0 ? MQC.MQGMO_BROWSE_FIRST : MQC.MQGMO_BROWSE_NEXT)
          | MQC.MQGMO_NO_WAIT | MQC.MQGMO_ACCEPT_TRUNCATED_MSG | MQC.MQGMO_FAIL_IF_QUIESCING | PROPERTIES;
        const { rc, length } = getSync(mq, handle, md, gmo, buffer);
        if (rc === 2033) return { messages, more: false };
        if (rc !== 0 && rc !== 2079) throw Object.assign(new Error(`MQGET ${rc}`), { mqrc: rc, verb: 'GET' });
        // One past the limit is read only to know whether there is more.
        if (messages.length >= limit) return { messages, more: true };
        messages.push({
          position: messages.length + 1,
          md: descriptor(md),
          length,
          head: Buffer.from(buffer.subarray(0, Math.min(length, buffer.length))),
        });
        await yieldToHost();
      }
    } finally {
      await closeObject(mq, handle).catch(() => undefined);
    }
  }

  /**
   * Puts one message on `queue`, and says its MsgId. Always a new MsgId, as
   * MQ gives every put: a copy that kept the original's would be two messages
   * no one can tell apart. The context — who put it, when, from where — is the
   * user's own; setting another's needs authority few users have.
   */
  async put(queue: string, body: Buffer, descriptor: PutDescriptor): Promise<Buffer> {
    const { mq } = this;
    const { MQC } = mq;
    const md = this.descriptorFor(descriptor);
    const od = new mq.MQOD();
    od.ObjectName = queue;
    const pmo = new mq.MQPMO();
    pmo.Options = MQC.MQPMO_NO_SYNCPOINT | MQC.MQPMO_NEW_MSG_ID | MQC.MQPMO_FAIL_IF_QUIESCING;
    await new Promise<void>((resolve, reject) => {
      mq.Put1(this.hConn, od, md, pmo, body, (err) => (err ? reject(err) : resolve()));
    });
    return Buffer.from(md.MsgId);
  }

  /**
   * F4's Ctrl+S: the message got off `queue` and `body` put in its place, in
   * one unit of work, so that either both happen or neither does — a failed
   * put leaves the original where it was. The new one keeps the MsgId and
   * CorrelId; it goes to the back of the queue, as every put does.
   *
   * The get comes first. Under syncpoint the put would be invisible to it
   * anyway, but there is no reason to rely on that with the same MsgId on both.
   */
  async replace(
    queue: string, original: { msgId: Buffer; correlId: Buffer }, body: Buffer, descriptor: PutDescriptor,
  ): Promise<void> {
    const { mq } = this;
    const { MQC } = mq;
    const od = new mq.MQOD();
    od.ObjectName = queue;
    const handle = await openObject(
      mq, this.hConn, od, MQC.MQOO_INPUT_AS_Q_DEF | MQC.MQOO_OUTPUT | MQC.MQOO_FAIL_IF_QUIESCING,
    );
    try {
      const got = new mq.MQMD();
      got.MsgId = original.msgId;
      got.CorrelId = original.correlId;
      const gmo = new mq.MQGMO();
      gmo.Options = MQC.MQGMO_NO_WAIT | MQC.MQGMO_SYNCPOINT | MQC.MQGMO_ACCEPT_TRUNCATED_MSG | MQC.MQGMO_FAIL_IF_QUIESCING;
      gmo.MatchOptions = MQC.MQMO_MATCH_MSG_ID | MQC.MQMO_MATCH_CORREL_ID;
      const { rc } = getSync(mq, handle, got, gmo, Buffer.alloc(1));
      if (rc === 2033) {
        throw new UserFacingError(
          'The message is no longer on the queue, so nothing was changed.',
          'An application got it after the editor was opened. F2 shows the queue as it is now.',
        );
      }
      if (rc !== 0 && rc !== 2079) throw Object.assign(new Error(`MQGET ${rc}`), { mqrc: rc, verb: 'GET' });

      const md = this.descriptorFor(descriptor);
      const pmo = new mq.MQPMO();
      pmo.Options = MQC.MQPMO_SYNCPOINT | MQC.MQPMO_FAIL_IF_QUIESCING;
      await new Promise<void>((resolve, reject) => {
        mq.Put(handle, md, pmo, body, (err) => (err ? reject(err) : resolve()));
      });
      await new Promise<void>((resolve, reject) => {
        mq.Cmit(this.hConn, (err) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      await new Promise<void>((resolve) => { mq.Back(this.hConn, () => resolve()); });
      throw err;
    } finally {
      await closeObject(mq, handle).catch(() => undefined);
    }
  }

  private descriptorFor(descriptor: PutDescriptor): Mq.MQMD {
    const { mq } = this;
    const { MQC } = mq;
    const md = new mq.MQMD();
    md.Format = descriptor.format as Mq.MQMD['Format'];
    md.CodedCharSetId = descriptor.ccsid;
    md.Encoding = descriptor.encoding;
    md.Persistence = descriptor.persistence ?? MQC.MQPER_PERSISTENCE_AS_Q_DEF;
    md.Priority = descriptor.priority ?? MQC.MQPRI_PRIORITY_AS_Q_DEF;
    md.Expiry = descriptor.expiry !== undefined && descriptor.expiry > 0 ? descriptor.expiry : MQC.MQEI_UNLIMITED;
    md.MsgType = descriptor.msgType ?? MQC.MQMT_DATAGRAM;
    if (descriptor.feedback) md.Feedback = descriptor.feedback;
    if (descriptor.correlId) md.CorrelId = descriptor.correlId;
    if (descriptor.replyToQ?.trim()) {
      md.ReplyToQ = descriptor.replyToQ.trim();
      md.ReplyToQMgr = descriptor.replyToQMgr?.trim() ?? '';
    }
    if (descriptor.msgId) md.MsgId = descriptor.msgId;
    if (descriptor.report) md.Report = descriptor.report;
    if (descriptor.group) {
      md.GroupId = descriptor.group.groupId;
      md.MsgSeqNumber = descriptor.group.msgSeqNumber;
      md.Offset = descriptor.group.offset;
      md.MsgFlags = descriptor.group.msgFlags;
      md.OriginalLength = descriptor.group.originalLength;
    }
    return md;
  }

  /**
   * Gets each of `messages` off `queue`, found by MsgId and CorrelId, and
   * says how many were still there. Only enough of each is read to take it
   * off: a truncated get with ACCEPT_TRUNCATED_MSG removes the whole message.
   */
  async take(queue: string, messages: readonly { msgId: Buffer; correlId: Buffer }[], signal: AbortSignal): Promise<number> {
    const { mq } = this;
    const { MQC } = mq;
    const od = new mq.MQOD();
    od.ObjectName = queue;
    const handle = await openObject(mq, this.hConn, od, MQC.MQOO_INPUT_AS_Q_DEF | MQC.MQOO_FAIL_IF_QUIESCING);
    try {
      let taken = 0;
      const buffer = Buffer.alloc(1);
      for (const message of messages) {
        signal.throwIfAborted();
        const md = new mq.MQMD();
        md.MsgId = message.msgId;
        md.CorrelId = message.correlId;
        const gmo = new mq.MQGMO();
        gmo.Options = MQC.MQGMO_NO_WAIT | MQC.MQGMO_NO_SYNCPOINT | MQC.MQGMO_ACCEPT_TRUNCATED_MSG
          | MQC.MQGMO_FAIL_IF_QUIESCING;
        gmo.MatchOptions = MQC.MQMO_MATCH_MSG_ID | MQC.MQMO_MATCH_CORREL_ID;
        const { rc } = getSync(mq, handle, md, gmo, buffer);
        // Gone already — got by someone else since the list was made — is what
        // deleting it was for.
        if (rc === 2033) continue;
        if (rc !== 0 && rc !== 2079) throw Object.assign(new Error(`MQGET ${rc}`), { mqrc: rc, verb: 'GET' });
        taken += 1;
      }
      return taken;
    } finally {
      await closeObject(mq, handle).catch(() => undefined);
    }
  }

  /** One message, whole, found by its MsgId and CorrelId — browsed, so it stays on the queue. */
  async read(
    queue: string, msgId: Buffer, correlId: Buffer, expected: number, signal: AbortSignal, requireUnique = false,
  ): Promise<{ md: MessageDescriptor; body: Buffer }> {
    const { mq } = this;
    const { MQC } = mq;
    const od = new mq.MQOD();
    od.ObjectName = queue;
    const handle = await openObject(mq, this.hConn, od, MQC.MQOO_BROWSE | MQC.MQOO_FAIL_IF_QUIESCING);
    try {
      let buffer = Buffer.alloc(Math.max(expected, 1024));
      for (;;) {
        signal.throwIfAborted();
        const md = new mq.MQMD();
        md.MsgId = msgId;
        md.CorrelId = correlId;
        const gmo = new mq.MQGMO();
        gmo.Options = MQC.MQGMO_BROWSE_FIRST | MQC.MQGMO_NO_WAIT | MQC.MQGMO_FAIL_IF_QUIESCING | PROPERTIES;
        gmo.MatchOptions = MQC.MQMO_MATCH_MSG_ID | MQC.MQMO_MATCH_CORREL_ID;
        const { rc, length } = getSync(mq, handle, md, gmo, buffer);
        // It grew? Then it is another message with the same ids; read that one whole.
        if (rc === 2080) {
          buffer = Buffer.alloc(length);
          continue;
        }
        if (rc !== 0) throw Object.assign(new Error(`MQGET ${rc}`), { mqrc: rc, verb: 'GET' });
        if (requireUnique) {
          // A second match may have been beyond the pane's page limit.
          const next = new mq.MQMD();
          next.MsgId = msgId;
          next.CorrelId = correlId;
          const check = new mq.MQGMO();
          check.Options = MQC.MQGMO_BROWSE_NEXT | MQC.MQGMO_NO_WAIT | MQC.MQGMO_ACCEPT_TRUNCATED_MSG
            | MQC.MQGMO_FAIL_IF_QUIESCING;
          check.MatchOptions = MQC.MQMO_MATCH_MSG_ID | MQC.MQMO_MATCH_CORREL_ID;
          const result = getSync(mq, handle, next, check, Buffer.alloc(1));
          if (result.rc === 0 || result.rc === 2079) {
            throw new UserFacingError('Another message has the same MsgId and CorrelId, so nothing was saved.');
          }
          if (result.rc !== 2033) throw Object.assign(new Error(`MQGET ${result.rc}`), { mqrc: result.rc, verb: 'GET' });
        }
        return { md: descriptor(md), body: Buffer.from(buffer.subarray(0, length)) };
      }
    } finally {
      await closeObject(mq, handle).catch(() => undefined);
    }
  }
}

/** What a put sets in the MQMD: the descriptor of a message being copied, or a file's. */
export interface PutDescriptor {
  /**
   * The dead-letter and transmission headers the body starts with, for the
   * target to take off or keep: see `unwrap` in envelope.ts.
   */
  envelopes?: Envelope[];
  format: string;
  ccsid: number;
  encoding: number;
  persistence?: number;
  priority?: number;
  /** Tenths of a second, or -1 for unlimited. */
  expiry?: number;
  correlId?: Buffer;
  replyToQ?: string;
  replyToQMgr?: string;
  msgType?: number;
  feedback?: number;
  /**
   * Only for `replace`: the MsgId it keeps, and the reports it asked for. A
   * copy gets a MsgId of its own and asks for none, or every copy of a
   * message that wanted a confirm-on-arrival would send one.
   */
  msgId?: Buffer;
  report?: number;
  /** Kept by a copy as well: a program waiting for the whole group needs every message in it. */
  group?: MessageGroup;
}

/**
 * MQGMO_PROPERTIES_FORCE_MQRFH2: a message's properties come back in an RFH2
 * at the front of the body, whatever the queue's PROPCTL says. Otherwise a
 * property set with MQSETMP is shown to an application with no message handle
 * — which is what browsing here is — only if the queue manager thinks it looks
 * like JMS, and the rest are quietly left out. A put of the same bytes makes
 * them properties again.
 */
const PROPERTIES = 0x02000000;

/**
 * The name of an MQRC_ or MQFB_ value — a dead letter's reason is either —
 * from `ibmmq`'s tables, once it has been loaded; undefined before that, or
 * for a value it has no name for.
 */
export function reasonName(reason: number): string | undefined {
  if (!loaded) return undefined;
  return loaded.Lookup(reason >= 2000 ? 'MQRC' : 'MQFB', reason) || undefined;
}

/**
 * The name of an MQ constant by its family — `constantName('MQQT', 1)` is
 * `MQQT_LOCAL` — from `ibmmq`'s tables, once it has been loaded; undefined
 * before that, or for a family or value it has no name for. What the PCF
 * view names parameters and their values with.
 */
export function constantName(prefix: string, value: number): string | undefined {
  if (!loaded) return undefined;
  return loaded.Lookup(prefix, value) || undefined;
}

/** MQGET with no wait, its reason code returned rather than thrown: 2033 and 2079 are answers here. */
function getSync(
  mq: MqModule, handle: Mq.MQObject, md: Mq.MQMD, gmo: Mq.MQGMO, buffer: Buffer,
): { rc: number; length: number } {
  let rc = 0;
  let length = 0;
  mq.GetSync(handle, md, gmo, buffer, (err, datalen) => {
    rc = err ? err.mqrc : 0;
    length = datalen ?? 0;
  });
  return { rc, length };
}

function descriptor(md: Mq.MQMD): MessageDescriptor {
  return {
    msgId: Buffer.from(md.MsgId),
    correlId: Buffer.from(md.CorrelId),
    format: String(md.Format ?? ''),
    encoding: Number(md.Encoding),
    ccsid: Number(md.CodedCharSetId),
    persistence: Number(md.Persistence),
    priority: Number(md.Priority),
    putDate: md.PutDate ?? '',
    putTime: md.PutTime ?? '',
    userId: md.UserIdentifier ?? '',
    putApplName: md.PutApplName ?? '',
    putApplType: Number(md.PutApplType),
    replyToQ: md.ReplyToQ ?? '',
    replyToQMgr: md.ReplyToQMgr ?? '',
    msgType: Number(md.MsgType),
    expiry: Number(md.Expiry),
    backoutCount: md.BackoutCount ?? 0,
    feedback: Number(md.Feedback),
    report: Number(md.Report),
    ...(Number(md.MsgFlags) ? {
      group: {
        groupId: Buffer.from(md.GroupId),
        msgSeqNumber: Number(md.MsgSeqNumber),
        offset: Number(md.Offset),
        msgFlags: Number(md.MsgFlags),
        originalLength: Number(md.OriginalLength),
      },
    } : {}),
  };
}

function openObject(mq: MqModule, hConn: Mq.MQQueueManager, od: Mq.MQOD, options: number): Promise<Mq.MQObject> {
  return new Promise((resolve, reject) => {
    mq.Open(hConn, od, options, (err, handle) => (err ? reject(err) : resolve(handle)));
  });
}

function closeObject(mq: MqModule, handle: Mq.MQObject): Promise<void> {
  return new Promise((resolve, reject) => {
    mq.Close(handle, 0, (err) => (err ? reject(err) : resolve()));
  });
}

function disconnect(mq: MqModule, hConn: Mq.MQQueueManager): Promise<void> {
  return new Promise((resolve) => {
    mq.Disc(hConn, (err) => {
      if (err) log.debug(`MQDISC: ${err.message}`);
      resolve();
    });
  });
}

/** The queue manager's name, platform, command level and command queue. */
async function inquireQmgr(mq: MqModule, hConn: Mq.MQQueueManager): Promise<QmgrInfo> {
  const { MQC } = mq;
  const od = new mq.MQOD();
  od.ObjectType = MQC.MQOT_Q_MGR;
  const handle = await openObject(mq, hConn, od, MQC.MQOO_INQUIRE | MQC.MQOO_FAIL_IF_QUIESCING);
  try {
    const selectors = [
      new mq.MQAttr(MQC.MQCA_Q_MGR_NAME),
      new mq.MQAttr(MQC.MQIA_PLATFORM),
      new mq.MQAttr(MQC.MQIA_COMMAND_LEVEL),
      new mq.MQAttr(MQC.MQIA_CODED_CHAR_SET_ID),
      new mq.MQAttr(MQC.MQCA_COMMAND_INPUT_Q_NAME),
    ];
    const answered = await new Promise<Mq.MQAttr[]>((resolve, reject) => {
      mq.Inq(handle, selectors, (err, attrs) => (err ? reject(err) : resolve(attrs)));
    });
    const value = (i: number): string | number => answered[i]?.value ?? '';
    return {
      name: String(value(0)).trim(),
      platform: Number(value(1)),
      commandLevel: Number(value(2)),
      ccsid: Number(value(3)),
      commandQueue: String(value(4)).trim() || 'SYSTEM.ADMIN.COMMAND.QUEUE',
    };
  } finally {
    await closeObject(mq, handle).catch(() => undefined);
  }
}

/**
 * The open connections, one per profile, and the rules for them: one call at
 * a time on each, a lost connection made again once, and credentials a queue
 * manager has refused never sent again.
 */
export class MqConnections {
  private readonly connections = new Map<string, { key: string; connection: Promise<MqConnection> }>();
  private readonly calls = new Serializer();
  private readonly refused = new Set<string>();

  /**
   * `reread` drops the profiles read so far, so that new credentials are seen
   * by the next request after a refusal.
   */
  constructor(
    private readonly profileOf: (name: string) => Promise<MqProfile>,
    private readonly reread: () => void,
  ) {}

  /**
   * Runs `call` on the connection for `profileName`. A connection found lost
   * is made again and a `call` that only reads is run once more. One that
   * puts or gets is not: the connection may have broken after the queue
   * manager did it, and a second go would put the message twice or take
   * another one.
   */
  async run<T>(
    profileName: string, call: (connection: MqConnection) => Promise<T>, signal?: AbortSignal,
    { retry = true }: { retry?: boolean } = {},
  ): Promise<T> {
    const profile = await this.profileOf(profileName);
    return this.calls.run(profileName, async () => {
      try {
        return await call(await this.connection(profileName, profile));
      } catch (err) {
        const rc = reason(err);
        if (rc !== undefined && BROKEN.has(rc) && !retry) await this.drop(profileName);
        if (rc === undefined || !BROKEN.has(rc) || !retry || !this.connections.has(profileName)) {
          throw describeMqError(err, profile);
        }
        log.info(`MQ profile '${profileName}': the connection was lost (MQRC ${rc}); connecting again.`);
        await this.drop(profileName);
        try {
          return await call(await this.connection(profileName, profile));
        } catch (again) {
          throw describeMqError(again, profile);
        }
      }
    }, signal);
  }

  /** The queue manager a profile leads to, as the last connection to it found it. */
  async info(profileName: string): Promise<QmgrInfo> {
    return this.run(profileName, async (connection) => connection.info);
  }

  private async connection(profileName: string, profile: MqProfile): Promise<MqConnection> {
    const key = fingerprint(profile);
    const cached = this.connections.get(profileName);
    if (cached?.key === key) return cached.connection;
    if (cached) await this.drop(profileName);

    if (this.refused.has(key)) {
      throw new CredentialsRefused(
        `The queue manager has already refused ${profile.user ? `user ${profile.user}` : 'these credentials'} `
        + `(profile '${profile.name}').`,
        'mc sends nothing more with them, since on z/OS every attempt is a failed logon. Put new ones '
        + 'in the profile with `zowe config secure` and press F2.',
      );
    }
    const connection = MqConnection.open(profile);
    this.connections.set(profileName, { key, connection });
    connection.catch((err: unknown) => {
      if (this.connections.get(profileName)?.connection === connection) this.connections.delete(profileName);
      if (reason(err) === 2035) {
        this.refused.add(key);
        this.reread();
        log.warn(`MQ profile '${profile.name}': the queue manager refused the connection (MQRC 2035); `
          + 'nothing more is sent with these credentials until the profile has others.');
      }
    });
    return connection;
  }

  private async drop(profileName: string): Promise<void> {
    const cached = this.connections.get(profileName);
    this.connections.delete(profileName);
    if (!cached) return;
    try {
      await (await cached.connection).close();
    } catch {
      // It never opened, or is already gone: nothing to close.
    }
  }

  /** Disconnects everything; the next request connects with the profiles as they are then. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.connections.keys()].map((name) => this.drop(name)));
  }
}

/** Who connects where with what, hashed, so a password is kept nowhere it was not already. */
function fingerprint(profile: MqProfile): string {
  return createHash('sha256').update(JSON.stringify(profile)).digest('hex');
}

/**
 * The connections the MQ panes use, on the `mqi` profiles in the Zowe team
 * configuration. A refusal reads the profiles again, so that new credentials
 * put there with `zowe config secure` are seen at the next F2.
 */
export function profileConnections(sessions: {
  profileArgs(kind: 'mq', name: string): Promise<{ name: string; args: Record<string, unknown> }>;
  invalidate(): void;
}): MqConnections {
  return new MqConnections(
    async (name) => {
      const { name: profile, args } = await sessions.profileArgs('mq', name);
      return mqProfile(profile, args);
    },
    () => sessions.invalidate(),
  );
}
