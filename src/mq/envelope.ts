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
import type { PutDescriptor } from './client';

const descriptors = new WeakMap<object, PutDescriptor>();

export function attachDescriptor(stream: object, descriptor: PutDescriptor): void {
  descriptors.set(stream, descriptor);
}

export function descriptorOf(stream: object): PutDescriptor | undefined {
  return descriptors.get(stream);
}
