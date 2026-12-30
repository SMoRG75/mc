/**
 * How a message keeps its MQMD on the way from one MQ pane to another.
 *
 * A transfer is a stream of bytes from the source's `readTo` into the
 * target's `writeFrom`, and both are handed the same stream. So the source
 * files the message's descriptor under that stream, and an MQ target finds it
 * there once the body is in: the format, CCSID and encoding that say what the
 * bytes are, and the CorrelId and reply-to that say what they belong to. A
 * file from anywhere else has none, and is put with what its name says.
 *
 * A WeakMap, so a stream that ends somewhere else — on disk, in a search —
 * takes its descriptor with it when it goes.
 */
import { UserFacingError } from '../core/errors';
import type { PutDescriptor } from './client';
import {
  FORMAT_CICS, FORMAT_DEAD_LETTER, FORMAT_IMS, FORMAT_RFH2, FORMAT_XMIT, type Header, type OriginalDescriptor, type Shape,
} from './headers';
import { NATIVE_ENCODING } from './pcf';

const descriptors = new WeakMap<object, PutDescriptor>();

export function attachDescriptor(stream: object, descriptor: PutDescriptor): void {
  descriptors.set(stream, descriptor);
}

export function descriptorOf(stream: object): PutDescriptor | undefined {
  return descriptors.get(stream);
}

/**
 * A header a message wears for a while and takes off at its destination: the
 * dead-letter header of a message that could not be delivered, and the
 * transmission header of one on its way to another queue manager.
 */
export interface Envelope {
  kind: 'dlh' | 'xqh';
  length: number;
  /** The format, CCSID and encoding of what it covers. */
  next: Shape;
  /** A transmission header's MQMD: the message's own, as it was put. */
  original?: OriginalDescriptor;
}

/**
 * The envelopes a message starts with, outermost first, as `parseHeaders`
 * found them. A bridge header (MQIIH, MQCIH) is no envelope: it is the
 * request itself, what IMS or CICS is to run, and goes where the message goes.
 */
export function envelopesOf(headers: readonly Header[]): Envelope[] {
  const envelopes: Envelope[] = [];
  for (const header of headers) {
    if (header.kind !== 'dlh' && header.kind !== 'xqh') break;
    envelopes.push({
      kind: header.kind, length: header.length, next: header.next,
      ...(header.kind === 'xqh' ? { original: header.original } : {}),
    });
  }
  return envelopes;
}

/**
 * What goes onto a queue for a message copied from another MQ pane.
 *
 * Onto an ordinary queue it goes as the message it was before anything
 * wrapped it — as a dead-letter handler retries one, and as the queue manager
 * at the other end of a channel unpacks one: without its dead-letter and
 * transmission headers, in the format, CCSID and encoding they kept, and with
 * the persistence, priority, expiry, CorrelId and reply-to the transmission
 * header's MQMD had.
 *
 * Onto a transmission queue it goes as something a channel can send: still in
 * its transmission header, which says where to. A dead-letter header in front
 * comes off; with no transmission header under it, it is refused rather than
 * put — the channel would only send it to the dead-letter queue.
 */
export function unwrap(
  body: Buffer, descriptor: PutDescriptor, target: { name: string; transmission: boolean },
): { body: Buffer; descriptor: PutDescriptor } {
  let { envelopes = [] } = descriptor;
  let out = body;
  let put: PutDescriptor = { ...descriptor, envelopes: undefined };
  while (envelopes[0] && !(target.transmission && envelopes[0].kind === 'xqh')) {
    const [envelope] = envelopes;
    out = out.subarray(envelope.length);
    put = { ...put, ...envelope.next };
    const o = envelope.original;
    if (o) {
      put = {
        ...put,
        persistence: o.persistence, priority: o.priority, expiry: o.expiry, correlId: o.correlId,
        replyToQ: o.replyToQ, replyToQMgr: o.replyToQMgr, msgType: o.msgType, feedback: o.feedback,
        // The outer message's, which is not the one going on.
        group: undefined,
      };
    }
    envelopes = envelopes.slice(1);
  }
  if (target.transmission && put.format.trim() !== FORMAT_XMIT) {
    throw new UserFacingError(
      `${target.name} is a transmission queue, and takes only messages with a transmission header.`,
      'A channel sends what is on it to another queue manager, and one without the header saying where to '
      + 'would go to the dead-letter queue instead. Put it to a remote queue definition, which adds the header, '
      + 'or copy it from another transmission queue.',
    );
  }
  return { body: out, descriptor: put };
}

/**
 * The format a file is put with when it starts with an MQ header — a message
 * saved from a transmission or dead-letter queue, headers and all, or a
 * request to the IMS or CICS bridge — so that it goes back as what it was:
 * integers in the byte order its version field reads in, and in EBCDIC where
 * its eye-catcher is.
 */
export function formatOfBytes(body: Buffer): Shape | undefined {
  if (body.length < 8) return undefined;
  const ids: [string, string, number][] = [
    ['XQH ', FORMAT_XMIT, 0xe7], ['DLH ', FORMAT_DEAD_LETTER, 0xc4], ['RFH ', FORMAT_RFH2, 0xd9],
    ['IIH ', FORMAT_IMS, 0xc9], ['CIH ', FORMAT_CICS, 0xc3],
  ];
  for (const [id, format, ebcdicFirst] of ids) {
    const ascii = body.subarray(0, 4).toString('latin1') === id;
    const ebcdic = body[0] === ebcdicFirst && body.subarray(1, 4).equals(EBCDIC_TAILS[id]!);
    if (!ascii && !ebcdic) continue;
    const little = [1, 2].includes(body.readInt32LE(4));
    const big = [1, 2].includes(body.readInt32BE(4));
    if (!little && !big) return undefined;
    return { format, ccsid: ebcdic ? 500 : 1208, encoding: little ? NATIVE_ENCODING : BIG_ENDIAN };
  }
  return undefined;
}

const EBCDIC_TAILS: Record<string, Buffer> = {
  'XQH ': Buffer.from([0xd8, 0xc8, 0x40]),
  'DLH ': Buffer.from([0xd3, 0xc8, 0x40]),
  'RFH ': Buffer.from([0xc6, 0xc8, 0x40]),
  'IIH ': Buffer.from([0xc9, 0xc8, 0x40]),
  'CIH ': Buffer.from([0xc9, 0xc8, 0x40]),
};

/** MQENC_NATIVE on z/OS: big-endian integers, IBM hex floats. */
const BIG_ENDIAN = 785;
