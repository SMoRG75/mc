import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JesProvider } from '../src/providers/jesProvider';
import type { SessionManager } from '../src/zowe/sessions';

const list = (jobs: number) => new JesProvider({
  host: async () => ({
    session: { ISession: { user: 'me' } },
    api: {
      GetJobs: {
        getJobsCommon: async () => Array.from({ length: jobs }, (_, i) => ({ jobname: 'A', jobid: `JOB${i}` })),
      },
    },
  }),
} as unknown as SessionManager, { defaultOwner: () => '' }).list(
  { kind: 'jes', profile: 'p', path: '' }, new AbortController().signal,
);

test('a job list as long as z/OSMF makes them says there may be more', async () => {
  const full = await list(1000);
  assert.equal(full.truncated, true);
  assert.equal(full.status, 'The first 1000 jobs, and there may be more: Ctrl+F narrows it down');
  const whole = await list(999);
  assert.equal(whole.truncated, false);
  assert.equal(whole.status, '999 jobs');
  // An RSE API that has no such limit.
  const more = await list(1006);
  assert.equal(more.truncated, false);
  assert.equal(more.status, '1006 jobs');
});
