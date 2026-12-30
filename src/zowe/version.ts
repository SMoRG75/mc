import { Writable } from 'node:stream';
import type { IZosFilesResponse } from '@zowe/zos-files-for-zowe-sdk';
import { ChangedOnHost } from '../core/errors';
import { pacedDownload } from './flow';

/**
 * Reading a file with the ETag its next save has to match, and saving it on
 * that condition — in the shape both the z/OSMF SDK and the RSE plug-in
 * answer in.
 */

/** Downloads into memory, with the ETag of what was downloaded. */
export async function openVersion(
  signal: AbortSignal, download: (stream: Writable) => Promise<IZosFilesResponse>,
): Promise<{ content: Buffer; etag?: string }> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  const response = await pacedDownload(sink, signal, download);
  return { content: Buffer.concat(chunks), etag: etagOf(response) };
}

/** Runs an upload sent with an ETag; `ChangedOnHost` when the host's is another by now. */
export async function saveVersion(upload: () => Promise<IZosFilesResponse>): Promise<string | undefined> {
  try {
    return etagOf(await upload());
  } catch (err) {
    if (isMismatch(err)) throw new ChangedOnHost();
    throw err;
  }
}

export function etagOf(response: IZosFilesResponse): string | undefined {
  const etag = (response.apiResponse as { etag?: unknown } | undefined)?.etag;
  // The RSE plug-in makes a string of an ETag that is not there.
  return typeof etag === 'string' && etag !== '' && etag !== 'undefined' ? etag : undefined;
}

/** 412 from z/OSMF; the RSE plug-in compares some ETags itself, and says 409. */
function isMismatch(err: unknown): boolean {
  const e = err as { errorCode?: unknown; message?: unknown } | undefined;
  return String(e?.errorCode) === '412' || /status (409|412)\b/.test(String(e?.message ?? ''));
}

/**
 * The code set a USS file is tagged with, from what `chtag -p` prints about it
 * or RSE API answers: `binary`, a name such as `ISO8859-1` or `IBM-1047`, or
 * undefined for a file without a tag.
 */
export function codesetOf(said: string): string | undefined {
  // The path comes last, and may itself have the name of a code set in it.
  const words = said.split('/')[0]!.trim().split(/\s+/);
  const word = /^[tmb-]$/.test(words[0]!) ? words[1] : words[0];
  if (words[0] === 'b' || /^binary$/i.test(word ?? '')) return 'binary';
  if (!word || words[0] === '-' || /^(untagged|T=(on|off))$/i.test(word)) return undefined;
  return word;
}
