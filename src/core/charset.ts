import { isUtf8 } from 'node:buffer';
import { Transform, type TransformCallback } from 'node:stream';
import { UserFacingError } from './errors';

/**
 * Which characters a text file's bytes stand for, on this side of the host.
 *
 * Everything mc hands z/OS as text is UTF-8. What it is given is usually, but
 * not always: a file from an older Windows program is Windows-1252 ("ANSI"),
 * PowerShell writes UTF-16, and Notepad may put a byte order mark in front.
 * Taking those for plain UTF-8 replaces every national character with U+FFFD,
 * and sends the mark along as a character in front of the first line.
 */

type Decode = (bytes: Buffer, last: boolean) => string;

const BYTE_ORDER_MARKS = [
  { mark: Buffer.from([0xef, 0xbb, 0xbf]), encoding: 'utf-8' },
  { mark: Buffer.from([0xff, 0xfe]), encoding: 'utf-16le' },
  { mark: Buffer.from([0xfe, 0xff]), encoding: 'utf-16be' },
];
const LONGEST_MARK = 3;

/** Windows-1252 from x'80' to x'9F'; the rest of it is Latin-1. A blank is a byte it does not use. */
const WINDOWS_1252 = '€ ‚ƒ„…†‡ˆ‰Š‹Œ Ž  ‘’“”•–—˜™š›œ žŸ';

/**
 * Bytes in, characters out, in pieces that may end anywhere.
 *
 * A byte order mark decides, and is left out. Without one the first character
 * outside ASCII does: a well-formed UTF-8 sequence means UTF-8, anything else
 * Windows-1252. Bytes that then turn out not to be that are refused rather
 * than replaced, because the caller may be about to delete the original.
 */
export class TextReader {
  private decode?: Decode;
  private started = false;
  /** Bytes not yet decoded: too few to tell what they are the start of. */
  private held: Buffer = Buffer.alloc(0);

  /** The text was taken to be Windows-1252, which nothing in it says outright. */
  assumedAnsi = false;

  write(chunk: Buffer): string {
    return this.take(chunk, false);
  }

  end(): string {
    return this.take(Buffer.alloc(0), true);
  }

  private take(chunk: Buffer, last: boolean): string {
    if (this.decode) return this.decode(chunk, last);
    const bytes = this.held.length > 0 ? Buffer.concat([this.held, chunk]) : chunk;
    this.held = Buffer.alloc(0);

    if (!this.started) {
      if (bytes.length < LONGEST_MARK && !last) {
        this.held = bytes;
        return '';
      }
      this.started = true;
      const found = BYTE_ORDER_MARKS.find(({ mark }) => bytes.subarray(0, mark.length).equals(mark));
      if (found) {
        this.decode = unicode(found.encoding);
        return this.decode(bytes.subarray(found.mark.length), last);
      }
    }

    const at = bytes.findIndex((byte) => byte >= 0x80);
    if (at < 0) return bytes.toString('latin1');
    const ascii = bytes.toString('latin1', 0, at);
    const length = sequenceLength(bytes[at]!);
    if (at + length > bytes.length && !last) {
      this.held = bytes.subarray(at);
      return ascii;
    }
    const sequence = bytes.subarray(at, at + length);
    this.assumedAnsi = sequence.length < length || !isUtf8(sequence);
    this.decode = this.assumedAnsi ? windows1252 : unicode('utf-8');
    return ascii + this.decode(bytes.subarray(at), last);
  }
}

/** All of a text at once. */
export function textOf(bytes: Buffer): string {
  const reader = new TextReader();
  return reader.write(bytes) + reader.end();
}

/**
 * Text in whatever `TextReader` reads, passed on as a USS file has it: UTF-8,
 * no byte order mark, and a LF at the end of a line.
 *
 * The SDK would take the CR out of a CRLF too, but only when it runs on
 * Windows, and not when the two arrive in separate chunks.
 */
export class Utf8Stream extends Transform {
  private readonly reader = new TextReader();
  /** A CR the last piece ended in, held back until it shows whether a LF follows. */
  private heldCr = '';

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.pass(() => {
      const text = this.heldCr + this.reader.write(chunk);
      this.heldCr = text.endsWith('\r') ? '\r' : '';
      return text.slice(0, text.length - this.heldCr.length);
    }, done);
  }

  override _flush(done: TransformCallback): void {
    this.pass(() => this.heldCr + this.reader.end(), done);
  }

  private pass(read: () => string, done: TransformCallback): void {
    try {
      const text = read().replace(/\r\n/g, '\n');
      done(null, text ? Buffer.from(text, 'utf8') : undefined);
    } catch (err) {
      done(err as Error);
    }
  }
}

/** How many bytes a UTF-8 sequence starting with `lead` has; 1 for one that cannot start any. */
function sequenceLength(lead: number): number {
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 1;
}

function unicode(encoding: string): Decode {
  // The mark is already off, so one further in is a character like any other.
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  return (bytes, last) => {
    try {
      return decoder.decode(bytes, { stream: !last });
    } catch {
      throw notText();
    }
  };
}

function windows1252(bytes: Buffer): string {
  // eslint-disable-next-line no-control-regex
  return bytes.toString('latin1').replace(/[\u0080-\u009f]/g, (c) => {
    const char = WINDOWS_1252[c.charCodeAt(0) - 0x80]!;
    if (char === ' ') throw notText();
    return char;
  });
}

function notText(): UserFacingError {
  // One sentence with the way out in it: a copy shows the message alone.
  return new UserFacingError(
    'The text is neither valid UTF-8 nor Windows-1252, and converting it would lose characters. '
    + 'Save the file as UTF-8, or copy it as Binary.',
  );
}

/** One of the ASCII-based code sets a USS file can be tagged with, converted here. */
export interface ByteCodec {
  decode(bytes: Buffer): string;
  /** Throws for a character the code set does not have, rather than put another in its place. */
  encode(text: string): Buffer;
}

/** The codec for an `ISO8859-n` tag; undefined for anything else. */
export function byteCodec(codeset: string): ByteCodec | undefined {
  const part = /^ISO8859-(\d+)$/i.exec(codeset)?.[1];
  if (!part) return undefined;
  let upper: string;
  try {
    // Only from x'A0' up. Below that the ISO sets have control characters,
    // where the decoder has the Windows page that extends them.
    const bytes = Buffer.from(Array.from({ length: 0x60 }, (_, i) => 0xa0 + i));
    upper = part === '1' ? bytes.toString('latin1') : new TextDecoder(`iso-8859-${part}`).decode(bytes);
  } catch {
    return undefined;
  }
  const toByte = new Map<string, number>();
  for (let byte = 0; byte < 0xa0; byte += 1) toByte.set(String.fromCharCode(byte), byte);
  [...upper].forEach((char, i) => { if (char !== '\ufffd') toByte.set(char, 0xa0 + i); });

  return {
    decode: (bytes) => bytes.toString('latin1')
      .replace(/[\u00a0-\u00ff]/g, (c) => upper[c.charCodeAt(0) - 0xa0]!),
    encode: (text) => {
      const out: number[] = [];
      let line = 1;
      for (const char of text) {
        const byte = toByte.get(char);
        if (byte === undefined) {
          throw new UserFacingError(
            `'${char}' in line ${line} does not exist in ${codeset}, which the file is tagged with. Nothing was saved.`,
          );
        }
        if (char === '\n') line += 1;
        out.push(byte);
      }
      return Buffer.from(out);
    },
  };
}
