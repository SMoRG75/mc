import { Create, Delete, Download, Get, HRecall, List, Rename, Upload, Utilities } from '@zowe/zos-files-for-zowe-sdk';
import { DeleteJobs, DownloadJobs, GetJobs, SubmitJobs } from '@zowe/zos-jobs-for-zowe-sdk';
import type { AbstractSession } from '@zowe/imperative';
import { issueConsole } from './console';
import { whenProfileFree } from './profileInUse';
import { issueTso, type TsoReply } from './tso';
import { codesetOf } from './version';

/**
 * Every call the providers make to z/OS, in the shape the z/OSMF SDKs give
 * them — down to taking the session first and answering in z/OSMF's field
 * names.
 *
 * That shape is the contract rather than one of mc's own because z/OSMF is
 * where everything started and what it is tested on: its path stays exactly
 * the SDK calls it always was, and another way in (RSE) is what has to fit
 * around it. Only what the providers use is in here, so a new call shows up
 * as something the other ways in have to answer too.
 */
export interface ZosApi {
  List: Pick<typeof List, 'dataSet' | 'allMembers' | 'fileList'>;
  Get: Pick<typeof Get, 'dataSet' | 'USSFile'>;
  Download: Pick<typeof Download, 'dataSet' | 'ussFile'>;
  Upload: Pick<typeof Upload, 'bufferToDataSet' | 'streamToDataSet' | 'bufferToUssFile' | 'streamToUssFile'>;
  Create: Pick<typeof Create, 'dataSet' | 'dataSetLike' | 'uss'>;
  Delete: Pick<typeof Delete, 'dataSet' | 'ussFile'>;
  Rename: Pick<typeof Rename, 'dataSet' | 'dataSetMember'>;
  HRecall: Pick<typeof HRecall, 'dataSet'>;
  Utilities: Pick<typeof Utilities, 'renameUSSFile'>;
  GetJobs: Pick<typeof GetJobs, 'getJobsCommon' | 'getSpoolFiles' | 'getSpoolContentById' | 'getJcl'>;
  DownloadJobs: Pick<typeof DownloadJobs, 'downloadSpoolContentCommon'>;
  DeleteJobs: Pick<typeof DeleteJobs, 'deleteJob'>;
  SubmitJobs: Pick<typeof SubmitJobs, 'submitJob' | 'submitJcl' | 'submitUSSJob'>;
}

/** `owner[name]`, tried again when the user's ISPF profile was in use. */
function again<T, K extends keyof T>(owner: T, name: K): T[K] {
  const call = (...args: unknown[]) =>
    whenProfileFree(() => (owner[name] as (...given: unknown[]) => Promise<unknown>).apply(owner, args));
  return call as T[K];
}

const UPLOAD_AGAIN = { bufferToUssFile: again(Upload, 'bufferToUssFile') };

/**
 * The SDKs themselves: what a zosmf profile goes through.
 *
 * The file services are what can find the ISPF profile in use. A download is
 * tried again by `pacedDownload`, and an upload from a stream by whoever can
 * read the stream once more. The job services run without that address space.
 */
export const ZOSMF_API: ZosApi = {
  List: { dataSet: again(List, 'dataSet'), allMembers: again(List, 'allMembers'), fileList: again(List, 'fileList') },
  Get: { dataSet: again(Get, 'dataSet'), USSFile: again(Get, 'USSFile') },
  Download,
  Upload: {
    bufferToDataSet: again(Upload, 'bufferToDataSet'),
    // The SDK tags the file in a request of its own, after the upload. When that
    // one is what failed, the file has been saved, and has an ETag this save no
    // longer matches: another attempt would blame somebody else for the change.
    bufferToUssFile: (session, path, data, options) =>
      (options?.etag ? Upload : UPLOAD_AGAIN).bufferToUssFile(session, path, data, options),
    streamToDataSet: (...args) => Upload.streamToDataSet(...args),
    streamToUssFile: (...args) => Upload.streamToUssFile(...args),
  },
  Create: {
    dataSet: again(Create, 'dataSet'), dataSetLike: again(Create, 'dataSetLike'), uss: again(Create, 'uss'),
  },
  Delete: { dataSet: again(Delete, 'dataSet'), ussFile: again(Delete, 'ussFile') },
  Rename: { dataSet: again(Rename, 'dataSet'), dataSetMember: again(Rename, 'dataSetMember') },
  HRecall: { dataSet: again(HRecall, 'dataSet') },
  Utilities: { renameUSSFile: again(Utilities, 'renameUSSFile') },
  GetJobs, DownloadJobs, DeleteJobs, SubmitJobs,
};

/** One profile's way in: the session to pass, and the calls to pass it to. */
export interface ZosHost {
  /** The profile type it was made from — `zosmf` or `rse`. */
  type: string;
  session: AbstractSession;
  api: ZosApi;
  /** What a USS file is tagged with: a code set, `binary`, or undefined for no tag. */
  fileTag(path: string): Promise<string | undefined>;
  /** One TSO command from the command line. */
  tso(command: string): Promise<TsoReply>;
  /** One console command, its messages handed to `write` as they come. */
  console(command: string, write: (lines: string[]) => void): Promise<void>;
}

/** A zosmf profile's way in: the SDKs, and z/OSMF's own TSO and console services. */
export function zosmfHost(session: AbstractSession): ZosHost {
  return {
    type: 'zosmf',
    session,
    api: ZOSMF_API,
    fileTag: (path) => zosmfTag(session, path),
    tso: (command) => issueTso(session, command),
    console: (command, write) => issueConsole(session, command, write),
  };
}

/**
 * Not the SDK's `applyTaggedEncoding`: it says how to read a file, but not
 * which ASCII code set it is in, and writing one back takes the name.
 */
async function zosmfTag(session: AbstractSession, path: string): Promise<string | undefined> {
  const answer = await whenProfileFree(() =>
    Utilities.putUSSPayload(session, path, { request: 'chtag', action: 'list' }));
  const { stdout } = JSON.parse(answer.toString()) as { stdout?: string[] };
  if (typeof stdout?.[0] !== 'string') throw new Error(`z/OSMF did not say what ${path} is tagged with.`);
  return codesetOf(stdout[0]);
}
