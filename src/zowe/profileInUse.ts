import { setTimeout as sleep } from 'node:timers/promises';
import { isProfileInUse } from '../core/errors';
import { log } from '../core/log';

/** How long to wait before each new attempt. The other request is usually done within a second or two. */
const WAITS_MS: readonly number[] = [500, 1000, 2000];

/**
 * Runs `call` — one z/OSMF file-service request — again when z/OSMF could not
 * open the user's ISPF profile because another request had it.
 *
 * `Serializer` keeps listings and the like from colliding with each other, but
 * content is read and written in parallel, and Zowe Explorer or a TSO logon can
 * be what is in the way. It is safe for a delete or a create too: the address
 * space that was to do the work never got started, so nothing has been done.
 *
 * What `call` does has to be repeatable from the start. A stream that has been
 * read is not, so whoever passes one in makes a new one for each attempt.
 */
export async function whenProfileFree<T>(
  call: () => Promise<T>, signal?: AbortSignal, waits: readonly number[] = WAITS_MS,
): Promise<T> {
  for (const wait of waits) {
    try {
      return await call();
    } catch (err) {
      if (!isProfileInUse(err)) throw err;
      log.info(`z/OSMF found the ISPF profile in use; trying again in ${wait} ms.`);
    }
    await sleep(wait, undefined, { signal }).catch(() => undefined);
    signal?.throwIfAborted();
  }
  return call();
}
