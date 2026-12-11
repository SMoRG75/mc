// Runs the provider tests against a real z/OSMF.
//
// Separate from `npm test` on purpose: these need a host, credentials and a
// data set to write into, and CI has none of them. They go through the same
// esbuild step as the unit tests, for the same reason (see run-tests.mjs),
// and use the Zowe profile the extension would — zowe.config.json and the
// credential manager — so nothing about the connection is test-only.
//
//   MC_HOST_PDS      A PDS the tests may write members into. They only ever
//                    create, change and delete members whose names start with
//                    MCT, and never touch the data set itself.
//   MC_HOST_USS_DIR  A USS directory the tests may write into. Likewise, only
//                    files and directories whose names start with mct.
//   MC_HOST_VB_PDS   A PDS with variable-length records (RECFM=VB), for Alt+F3's
//                    record mode. Only an MCT member is ever written there; the
//                    test that needs it is skipped without it.
//   MC_HOST_PROFILE  The zosmf profile to use; the default profile if unset.
//   MC_HOST_DEBUG    Set to anything to see every z/OSMF request.
//
//   MC_HOST_MQ_PROFILE  An mqi profile, for the MQ tests: a queue manager.
//   MC_HOST_MQ_QUEUE    A local queue on it the MQ tests may put messages on.
//                       They take off again only the ones they put, by their
//                       CorrelId; DEV.QUEUE.1 on the WSL test queue manager.
//   MC_HOST_MQ_REMOTE   A remote queue definition whose transmission queue
//                       no channel empties, for the transmission-queue test.
//   MC_HOST_MQ_MODULE   A folder ibmmq was installed in, as Install MQ Support
//                       does, to test with that one and the MQ client it
//                       fetched rather than the repository's own.
//
// At least one of MC_HOST_PDS and MC_HOST_USS_DIR is needed for the z/OS
// tests; the tests for the other are skipped. JES is only ever read. The MQ
// tests run when MC_HOST_MQ_PROFILE is set, and are the only ones that run
// when neither of the other two is.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import * as esbuild from 'esbuild';

const zos = Boolean(process.env.MC_HOST_PDS || process.env.MC_HOST_USS_DIR);
const mq = Boolean(process.env.MC_HOST_MQ_PROFILE && process.env.MC_HOST_MQ_QUEUE);
if (!zos && !mq) {
  console.error('Set MC_HOST_PDS to a PDS the tests may write MCT* members into, '
    + 'MC_HOST_USS_DIR to a USS directory they may write mct* files into, or both; '
    + 'or MC_HOST_MQ_PROFILE and MC_HOST_MQ_QUEUE for the MQ tests.');
  process.exit(1);
}

const DIR = 'test/host';
const OUT = 'out/test-host';
const tests = readdirSync(DIR)
  .filter((name) => name.endsWith('.host.ts'))
  .filter((name) => (name === 'mq.host.ts' ? mq : zos));

await esbuild.build({
  entryPoints: tests.map((name) => `${DIR}/${name}`),
  outdir: OUT,
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: 'inline',
  logLevel: 'warning',
  // The credential manager is a native module and has to be loaded from
  // node_modules at run time, as it is in the extension.
  external: ['vscode', '@zowe/secrets-for-zowe-sdk', 'ibmmq'],
});

const run = spawnSync(
  process.execPath,
  [
    '--test', '--enable-source-maps', '--test-concurrency=1',
    ...tests.map((name) => `${OUT}/${name.replace(/\.ts$/, '.cjs')}`),
  ],
  { stdio: 'inherit' },
);
process.exit(run.status ?? 1);
