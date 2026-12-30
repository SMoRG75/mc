/**
 * Errors the user is meant to read.
 *
 * z/OSMF reports failures as an HTTP status plus a JSON body whose useful part
 * is buried; Imperative wraps that again. `describeError` digs the readable
 * sentence back out so the pane can show it without a stack trace.
 */
export class UserFacingError extends Error {
  constructor(message: string, readonly detail?: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}

interface ImperativeLike {
  message?: string;
  mDetails?: { msg?: string; causeErrors?: unknown; additionalDetails?: string };
  errorCode?: number | string;
}

export function describeError(err: unknown): { message: string; detail?: string } {
  if (err instanceof UserFacingError) {
    return { message: err.message, detail: err.detail };
  }
  const described = describeRaw(err);
  return tsoTrouble(described) ?? described;
}

/** z/OSMF could not start, as another request of the user's held the ISPF profile: see `tsoTrouble`. */
export function isProfileInUse(err: unknown): boolean {
  const { message, detail } = describeRaw(err);
  return collided(`${message}\n${detail ?? ''}`);
}

const collided = (said: string): boolean => /TSO Prompt when expecting/i.test(said) && /ISPT036/.test(said);

/**
 * z/OSMF runs its file services in a TSO address space of the user's own. When
 * that address space stops — at a prompt, or by not answering at all — every
 * request that needs it fails, a USS listing as much as a data set one, however
 * unrelated the request is to what caused it. z/OSMF's messages name its own
 * internals and nothing the user can do, so they are replaced with what is
 * going on and who can clear it; the original stays at the bottom.
 */
function tsoTrouble(described: { message: string; detail?: string }): { message: string; detail: string } | undefined {
  const original = [described.message, described.detail].filter(Boolean).join('\n');
  const prompt = /TSO Prompt when expecting/i.test(original);
  const silent = /timeout receiving response[\s\S]*TsoServerConnection/i.test(original);
  if (!prompt && !silent) return undefined;

  // TsoServerConnection(USER=IBMUSER, ASID=0x00df, ...) says exactly which one.
  const user = /USER=([A-Z0-9$#@]+)/i.exec(original)?.[1]?.toUpperCase();
  const asid = /ASID=0x([0-9a-f]+)/i.exec(original)?.[1]?.toUpperCase().padStart(4, '0');
  const which = user && asid ? ` for ${user} (ASID X'${asid}')` : ' for your user';

  const stuck = 'Usually an earlier request made TSO ask something nobody can answer, such as '
    + 'DFSMShsm asking whether to recall a migrated data set, and it then answers nothing '
    + 'else either. z/OSMF ends it after its own timeout, and the next request gets a new '
    + 'one: wait a few minutes and press F2. Sooner than that, an operator can cancel it'
    + (asid ? ` — in SDSF DA, the address space with ASID ${asid}` : '')
    + '.\n\n'
    + 'If it comes back every time, the logon procedure z/OSMF starts TSO with (IZUFPROC '
    + 'unless changed) or your TSO profile prompts on every logon — a missing account '
    + 'number, for instance — and a system programmer has to look at it.';

  // The prompt z/OSMF saw is in the body, and one of them has a known cause.
  if (collided(original)) {
    return {
      message: 'z/OSMF could not open your ISPF profile: another request of yours was using it.',
      detail: 'z/OSMF runs file services in a TSO address space that logs on with ISPF. With two '
        + 'requests at once it starts a second address space, which finds your ISPF profile '
        + '(ISPSPROF) held by the first and stops at ISPT036. The other one can have come from '
        + 'Zowe Explorer, Zowe CLI, or an ISPF session of your own, or from Mainframe Commander '
        + 'itself, which reads and writes several files at once. Try again in a moment. If it '
        + 'keeps coming back when you copy or search, set mc.transfer.concurrency to 1.\n\n'
        + original,
    };
  }
  if (prompt) {
    return {
      message: `z/OSMF’s TSO address space${which} is stuck at a prompt.`,
      detail: 'The request itself is not the problem — z/OSMF runs file services in a TSO '
        + `address space, and that one has stopped. ${stuck}\n\n${original}`,
    };
  }
  // A timeout is more often the request than the address space: z/OSMF puts a
  // listing together one entry at a time, and on some systems that is slow
  // enough — about 30 ms an entry on IBM's Z Xplore, where /z holds every
  // user's home — for a big directory not to fit in the 30 seconds it allows.
  return {
    message: `z/OSMF’s TSO address space${which} did not answer within 30 seconds.`,
    detail: 'Either the request was more than it could do in that time, or the address '
      + 'space has stopped.\n\n'
      + 'A listing is the usual case: z/OSMF builds it one entry at a time, and a directory '
      + 'or filter with many thousands of entries can take longer than it allows. Go '
      + 'straight to the directory you want with `cd` on the command line, narrow the filter, '
      + 'or lower `mc.list.pageSize` — a pane only asks for that many entries.\n\n'
      + `If even small requests time out, the address space is stuck. ${stuck}\n\n${original}`,
  };
}

/**
 * The host turned the credentials down: wrong, expired or revoked. Its own
 * class so that nothing that falls back or tries again on a failure does so
 * on this one — every attempt is another failed logon to RACF.
 */
export class CredentialsRefused extends UserFacingError {
  constructor(message: string, detail?: string) {
    super(message, detail);
    this.name = 'CredentialsRefused';
  }
}

/** The host has another version than the one a save was based on; nothing was written. */
export class ChangedOnHost extends UserFacingError {
  constructor() {
    super('It was changed on the host after it was opened.');
    this.name = 'ChangedOnHost';
  }
}

/** z/OSMF or RSE API answered 401, however Imperative chose to report it. */
export function isAuthFailure(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { errorCode?: unknown; message?: unknown };
  return String(e.errorCode) === '401' || /status 401\b/.test(String(e.message ?? ''));
}

/** z/OSMF answered 404, however Imperative chose to report it. */
export function isNotFound(err: unknown): boolean {
  const e = err as { errorCode?: unknown; message?: unknown };
  return String(e.errorCode) === '404' || /status 404\b/.test(String(e.message ?? ''));
}

function describeRaw(err: unknown): { message: string; detail?: string } {
  if (typeof err === 'object' && err !== null) {
    const e = err as ImperativeLike;
    const cause = parseCause(e.mDetails?.causeErrors);
    const message = cause?.message ?? e.mDetails?.msg ?? e.message ?? 'Unknown error';
    const detail = [
      e.errorCode !== undefined ? `Status ${e.errorCode}` : undefined,
      cause?.reason,
      e.mDetails?.additionalDetails,
    ].filter(Boolean).join('\n') || undefined;
    return { message, detail };
  }
  return { message: String(err) };
}

/**
 * z/OSMF puts the interesting text in `details[]` or in `message`, and
 * Imperative hands it over as either a string or an already-parsed object.
 */
function parseCause(cause: unknown): { message: string; reason?: string } | undefined {
  let body: unknown = cause;
  if (typeof cause === 'string') {
    try {
      body = JSON.parse(cause);
    } catch {
      return { message: cause };
    }
  }
  if (typeof body !== 'object' || body === null) return undefined;
  const b = body as { message?: string; details?: unknown; reason?: number; rc?: number };
  const details = Array.isArray(b.details) ? b.details.join('\n') : undefined;
  const message = b.message ?? details;
  if (!message) return undefined;
  const reason = b.rc !== undefined || b.reason !== undefined
    ? `rc=${b.rc ?? '?'} reason=${b.reason ?? '?'}`
    : undefined;
  return { message, reason: [details && b.message ? details : undefined, reason].filter(Boolean).join('\n') || undefined };
}
