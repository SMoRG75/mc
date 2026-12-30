import { Transform, type TransformCallback } from 'node:stream';
import { isUtf8 } from 'node:buffer';
import type { TransferOptions } from '../shared/protocol';
import { TextReader } from './charset';
import { UserFacingError } from './errors';
import type { TextShape } from './provider';

/**
 * Decides text vs binary for `mode: 'auto'`. Getting this wrong is the classic
 * way to corrupt a transfer, so 'auto' only ever says "binary" for extensions
 * the user has listed — anything unrecognised is treated as text, which is
 * recoverable, rather than binary, which silently ruins EBCDIC conversion.
 */
export function isBinary(name: string, binaryExtensions: readonly string[]): boolean {
  const lower = name.toLowerCase();
  return binaryExtensions.some((ext) => lower.endsWith(ext.toLowerCase()));
}

export function resolveMode(
  options: TransferOptions, name: string, binaryExtensions: readonly string[],
): 'text' | 'binary' {
  if (options.mode !== 'auto') return options.mode;
  return isBinary(name, binaryExtensions) ? 'binary' : 'text';
}

/**
 * Text that is only ever looked at, made safe to look at.
 *
 * Spool output carries whatever bytes the program wrote — a record that starts
 * with low-values arrives from z/OSMF as NULs — and VS Code refuses to open
 * anything with a NUL in it as "binary". ISPF browse and SDSF show control
 * characters as dots, and so does this; tabs and line breaks stay as they are.
 */
export function readable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '.');
}

/**
 * What F3 and F4 hand VS Code for text read from the host.
 *
 * A record can hold low-values — a spool file copied into a member keeps them
 * — and the service converts them to NULs, which VS Code takes as the sign of
 * a binary file and refuses to open. A view can show them as dots, as ISPF
 * browse does. An edit cannot: Ctrl+S would write the dots back in their
 * place, so it is refused with the two keys that do work. A file on the binary
 * list is binary by the user's own word and goes through untouched either way.
 *
 * The same goes for bytes that are not UTF-8, such as a file wrongly tagged as
 * it: VS Code puts U+FFFD where it cannot read one, and would save that.
 */
export function forEditor(content: Buffer, name: string, mode: 'view' | 'edit', binary: boolean): Buffer {
  if (binary) return content;
  if (mode === 'edit' && !isUtf8(content)) {
    throw new UserFacingError(
      `${name} has bytes that are not UTF-8, and saving it from here would replace them — `
      + 'F3 shows it, Shift+F3 its raw bytes, and F5 as Binary copies it unchanged.',
    );
  }
  if (!content.includes(0)) return content;
  if (mode === 'view') return Buffer.from(readable(content.toString('utf8')), 'utf8');
  // One sentence with the way out in it: VS Code shows a file system error's
  // message and nothing else.
  throw new UserFacingError(
    `${name} contains x'00' bytes, which VS Code cannot edit as text — `
    + 'F3 shows it with them as dots, Shift+F3 as raw EBCDIC.',
  );
}

/**
 * Fits text into a fixed-record dataset.
 *
 * A 132-character line going into FB 80 is the single most common way to lose
 * data on upload, so the caller must choose deliberately: wrap onto the next
 * record, truncate, or refuse the whole transfer.
 */
export function fitToRecordLength(
  content: string, lrecl: number, longLines: TransferOptions['longLines'],
): string[] {
  const fit = new RecordFit(lrecl, longLines);
  const records = fit.feed(content) + fit.end();
  // Every record ends in a newline, so the split leaves one empty string behind.
  return records ? records.slice(0, -1).split('\n') : [];
}

/**
 * `fitToRecordLength` for a stream: text in, one newline-terminated record per
 * line out, without ever holding more than a record of it. The bytes can be in
 * any of the encodings `TextReader` tells apart.
 *
 * Nothing reaches the output past a line that `abort` refuses — but everything
 * before it already has, so a caller that must not write half a dataset has to
 * let this run to the end before sending anything on.
 */
export class RecordFitter extends Transform {
  private readonly reader = new TextReader();
  private readonly fit: RecordFit;

  constructor(lrecl: number, longLines: TransferOptions['longLines']) {
    super();
    this.fit = new RecordFit(lrecl, longLines);
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    try {
      const out = this.fit.feed(this.reader.write(chunk));
      done(null, out || undefined);
    } catch (err) {
      done(err as Error);
    }
  }

  override _flush(done: TransformCallback): void {
    try {
      const out = this.fit.feed(this.reader.end()) + this.fit.end();
      done(null, out || undefined);
    } catch (err) {
      done(err as Error);
    }
  }
}

/**
 * The line splitting and fitting shared by both of the above.
 *
 * Text arrives in pieces that may end anywhere — halfway through a line, or
 * between the CR and LF of one line break — and the output has to be the same
 * as if it had arrived whole. What is kept between pieces is bounded by the
 * record length, so a file with no line breaks at all cannot fill memory.
 */
class RecordFit {
  /** The current line, cut down to what can still become a record. */
  private line = '';
  /** Its real length, which is more than `line` holds once it has overflowed. */
  private length = 0;
  /** Characters seen since the last line break — an empty line is still a line. */
  private open = false;
  /** 1-based number of the current line, for the message `abort` gives. */
  private number = 1;
  /** The last piece ended in a CR, so an LF at the start of the next belongs to it. */
  private afterCr = false;

  constructor(
    private readonly lrecl: number,
    private readonly longLines: TransferOptions['longLines'],
  ) {}

  feed(text: string): string {
    let start = this.afterCr && text.startsWith('\n') ? 1 : 0;
    this.afterCr = false;
    let out = '';
    const breaks = /\r\n?|\n/g;
    breaks.lastIndex = start;
    for (let match = breaks.exec(text); match; match = breaks.exec(text)) {
      out += this.append(text.slice(start, match.index)) + this.close();
      start = match.index + match[0].length;
      if (match[0] === '\r' && start === text.length) this.afterCr = true;
    }
    return out + this.append(text.slice(start));
  }

  /** The last line, if the text did not end with a line break. */
  end(): string {
    return this.open ? this.close() : '';
  }

  private append(piece: string): string {
    if (!piece) return '';
    this.open = true;
    this.length += piece.length;
    if (this.longLines !== 'wrap') {
      // Past the record length, `truncate` throws the rest away and `abort`
      // only needs to know how long the line was.
      if (this.line.length < this.lrecl) this.line += piece.slice(0, this.lrecl - this.line.length);
      return '';
    }
    this.line += piece;
    let out = '';
    // Strictly longer: a line of exactly the record length stays whole until
    // it ends, so an exact multiple does not leave an empty record behind.
    while (this.line.length > this.lrecl) {
      out += `${this.line.slice(0, this.lrecl)}\n`;
      this.line = this.line.slice(this.lrecl);
    }
    return out;
  }

  private close(): string {
    if (this.length > this.lrecl && this.longLines === 'abort') {
      throw new UserFacingError(
        `Line ${this.number} is ${this.length} characters, but a record in the destination holds ${this.lrecl}.`,
        'Choose Wrap or Truncate in the transfer dialog, or allocate the dataset with a larger LRECL.',
      );
    }
    const record = `${this.line}\n`;
    this.line = '';
    this.length = 0;
    this.open = false;
    this.number += 1;
    return record;
  }
}

/**
 * How long the lines of `source` are, counted the way `RecordFitter` counts
 * them — the same breaks, the same characters — so a data set shaped by this
 * takes the file without a line to wrap. Undefined for something with a NUL
 * in it, which is not text whatever its name says.
 *
 * Read to the end either way, because it is also where a file whose characters
 * cannot be converted is caught, before any of it has been sent.
 */
export async function measureText(
  source: AsyncIterable<Buffer>, signal?: AbortSignal,
): Promise<TextShape | undefined> {
  const reader = new TextReader();
  let text = true;
  let longest = 0;
  let lines = 0;
  let bytes = 0;
  let current = 0;
  let open = false;
  let afterCr = false;
  const take = (piece: string): void => {
    for (let i = 0; i < piece.length; i += 1) {
      const c = piece.charCodeAt(i);
      if (c === 0) text = false;
      if (c === 0x0a && afterCr) {
        afterCr = false;
        continue;
      }
      afterCr = c === 0x0d;
      if (c === 0x0a || c === 0x0d) {
        longest = Math.max(longest, current);
        lines += 1;
        current = 0;
        open = false;
      } else {
        current += 1;
        open = true;
      }
    }
  };
  for await (const chunk of source) {
    signal?.throwIfAborted();
    bytes += chunk.length;
    take(reader.write(chunk));
  }
  take(reader.end());
  if (!text) return undefined;
  if (open) {
    longest = Math.max(longest, current);
    lines += 1;
  }
  return { longest, lines, bytes, ...(reader.assumedAnsi ? { assumedAnsi: true } : {}) };
}

/** Reads `source` to the end, throwing if its characters cannot be converted. */
export async function checkText(
  source: AsyncIterable<Buffer>, signal?: AbortSignal,
): Promise<Pick<TextShape, 'assumedAnsi'>> {
  const reader = new TextReader();
  for await (const chunk of source) {
    signal?.throwIfAborted();
    reader.write(chunk);
  }
  reader.end();
  return { assumedAnsi: reader.assumedAnsi };
}
