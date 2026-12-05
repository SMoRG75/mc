import { UserFacingError } from './errors';

/**
 * A data set's records, as Alt+F3 holds them: one buffer, and where each
 * record in it starts and ends.
 *
 * Fixed-length records need nothing but the LRECL. Variable-length ones carry
 * their length in front of them — but only if they were asked for that way:
 * a binary read gives the records back to back with nothing between them, and
 * then there is no telling where one ends. z/OSMF's record mode puts a length
 * in front of each, and a file sent down by FTP with `SITE RDW` keeps the
 * record descriptor words z/OS had there in the first place.
 */
export interface Records {
  readonly count: number;
  /** Whether records differ in length — and so whether a length is worth showing. */
  readonly varying: boolean;
  at(index: number): Uint8Array;
  length(index: number): number;
}

export function fixedRecords(bytes: Uint8Array, lrecl: number): Records {
  const width = Math.max(1, lrecl);
  const count = Math.ceil(bytes.length / width);
  const at = (index: number) => bytes.subarray(index * width, Math.min((index + 1) * width, bytes.length));
  return { count, varying: false, at, length: (index) => at(index).length };
}

/**
 * What z/OSMF sends for `X-IBM-Data-Type: record`: each record preceded by
 * four bytes, big-endian, giving its length.
 *
 * The length is the record's own, without the four bytes. The documentation
 * does not say so in as many words, so a length that counts them too is tried
 * when the first reading does not end exactly where the data does.
 */
export function lengthPrefixed(bytes: Uint8Array): Records {
  const found = walk(bytes, (at) => readUint32(bytes, at)) ?? walk(bytes, (at) => readUint32(bytes, at) - 4);
  if (!found) {
    throw new UserFacingError(
      'The records z/OSMF sent could not be told apart.',
      'In record mode each record comes with its length in front of it, and these lengths '
      + 'do not add up to the data that came. Shift+F3 shows the bytes as they are.',
    );
  }
  return found;
}

/**
 * Records with the RDW z/OS keeps in front of a variable-length record: two
 * bytes of length, the RDW's own four included, then two bytes of zeros.
 * Undefined when the bytes are not that — which a file of fixed records almost
 * never is by accident, since every RDW has to have its zeros and the lengths
 * have to come out at the very end.
 */
export function rdwRecords(bytes: Uint8Array): Records | undefined {
  if (bytes.length < 4) return undefined;
  return walk(bytes, (at) => {
    if (bytes[at + 2] !== 0 || bytes[at + 3] !== 0) return -1;
    const length = (bytes[at]! << 8) | bytes[at + 1]!;
    return length >= 4 ? length - 4 : -1;
  });
}

/**
 * Steps from prefix to prefix, `lengthAt` giving the length of the data after
 * each one, or less than 0 when there is no prefix there. Undefined unless
 * the last record ends where the bytes do.
 */
function walk(bytes: Uint8Array, lengthAt: (at: number) => number): Records | undefined {
  const starts: number[] = [];
  const lengths: number[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (at + 4 > bytes.length) return undefined;
    const length = lengthAt(at);
    if (length < 0 || at + 4 + length > bytes.length) return undefined;
    starts.push(at + 4);
    lengths.push(length);
    at += 4 + length;
  }
  return variable(bytes, Uint32Array.from(starts), Uint32Array.from(lengths));
}

function variable(bytes: Uint8Array, starts: Uint32Array, lengths: Uint32Array): Records {
  return {
    count: starts.length,
    varying: true,
    at: (index) => bytes.subarray(starts[index]!, starts[index]! + lengths[index]!),
    length: (index) => lengths[index]!,
  };
}

function readUint32(bytes: Uint8Array, at: number): number {
  return ((bytes[at]! << 24) >>> 0) + (bytes[at + 1]! << 16) + (bytes[at + 2]! << 8) + bytes[at + 3]!;
}

/** The record length most records have: what a layout is best picked by. */
export function commonestLength(records: Records, sample = 2000): number | undefined {
  const seen = new Map<number, number>();
  const step = Math.max(1, Math.floor(records.count / sample));
  for (let index = 0; index < records.count; index += step) {
    const length = records.length(index);
    seen.set(length, (seen.get(length) ?? 0) + 1);
  }
  let best: number | undefined;
  let most = 0;
  for (const [length, times] of seen) {
    if (times > most) { best = length; most = times; }
  }
  return best;
}
