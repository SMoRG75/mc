// Runs the unit tests.
//
// Node can execute TypeScript directly, but only as ES modules: type stripping
// removes the types and leaves `import` alone, so a file that imports one of
// ours is resolved by the ESM loader, which demands file extensions the source
// does not carry. The source is CommonJS on purpose — that is what the
// extension host loads — so the tests go through the bundler that already
// builds it rather than a second module system.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import * as esbuild from 'esbuild';

const OUT = 'out/test';

// The webview's tests are apart because they are typed with the DOM, as it is.
const tests = ['', 'webview/'].flatMap((dir) => readdirSync(`test/${dir}`)
  .filter((name) => name.endsWith('.test.ts')).map((name) => dir + name));
if (tests.length === 0) {
  console.error('No test files in test/.');
  process.exit(1);
}

await esbuild.build({
  entryPoints: tests.map((name) => `test/${name}`),
  outdir: OUT,
  outbase: 'test',
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: 'inline',
  logLevel: 'warning',
  // Only an extension host has the real one. The stand-in has what the tests
  // use and nothing else, so reaching for more still fails loudly.
  alias: { vscode: './test/support/vscode.ts' },
  // Nothing under test touches these; a test that reaches one should fail
  // loudly rather than pull the host API into the bundle. ibmmq is native and
  // looks for the MQ client as it loads: only its constants are read, from
  // node_modules, never the module itself.
  external: ['@zowe/secrets-for-zowe-sdk', 'ibmmq', 'happy-dom'],
});

const run = spawnSync(
  process.execPath,
  ['--test', '--enable-source-maps', ...tests.map((name) => `${OUT}/${name.replace(/\.ts$/, '.cjs')}`)],
  { stdio: 'inherit' },
);
process.exit(run.status ?? 1);
