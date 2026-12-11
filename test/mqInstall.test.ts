import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { configureMqModule, defaultModuleFolder, mqModuleFolder, resolveIbmmq } from '../src/mq/client';
import { allowingIbmmq, IBMMQ_SPEC, NPM_ARGS, npmMissing } from '../src/mq/install';

test('npm installs the major version of ibmmq mc is tested with', () => {
  assert.equal(IBMMQ_SPEC, 'ibmmq@2');
  assert.deepEqual(NPM_ARGS, ['install', 'ibmmq@2', '--no-audit', '--no-fund']);
});

test('a folder of its own gets a package.json that lets ibmmq run its install script', () => {
  const made = JSON.parse(allowingIbmmq(undefined)!) as Record<string, unknown>;
  assert.equal(made.private, true);
  assert.deepEqual(made.allowScripts, { ibmmq: true });
  assert.deepEqual(JSON.parse(allowingIbmmq('  \n')!).allowScripts, { ibmmq: true });
});

test('a package.json already there keeps what it has, and gains the one permission', () => {
  const existing = JSON.stringify({ name: 'mine', dependencies: { ibmmq: '^2.1.10' }, allowScripts: { other: true } });
  const merged = JSON.parse(allowingIbmmq(existing)!) as Record<string, unknown>;
  assert.equal(merged.name, 'mine');
  assert.deepEqual(merged.dependencies, { ibmmq: '^2.1.10' });
  assert.deepEqual(merged.allowScripts, { other: true, ibmmq: true });
  // Written again, it is the same: nothing to write.
  assert.equal(allowingIbmmq(allowingIbmmq(existing)), allowingIbmmq(existing));
});

test('a package.json that is no JSON object is not overwritten', () => {
  assert.equal(allowingIbmmq('{ not json'), undefined);
  assert.equal(allowingIbmmq('[1, 2]'), undefined);
  assert.equal(allowingIbmmq('"text"'), undefined);
});

test('no npm is told from npm failing', () => {
  assert.equal(npmMissing(9009, ''), true, 'cmd.exe: not recognized');
  assert.equal(npmMissing(127, ''), true, 'sh: not found');
  assert.equal(npmMissing(1, "'npm' is not recognized as an internal or external command"), true);
  assert.equal(npmMissing(1, 'npm error code E404'), false);
  assert.equal(npmMissing(0, ''), false);
});

test('ibmmq is looked for in the folder mc.mq.modulePath names, or in the default one', () => {
  configureMqModule(() => '');
  assert.equal(mqModuleFolder(), defaultModuleFolder());
  assert.equal(defaultModuleFolder(), path.join(os.homedir(), '.mainframe-commander', 'mq'));
  configureMqModule(() => '  D:\\tools\\mq  ');
  assert.equal(mqModuleFolder(), 'D:\\tools\\mq');
  configureMqModule(() => '');
});

test('the ibmmq in a folder\'s node_modules is found, and a folder without one says so', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-mq-'));
  try {
    assert.equal(resolveIbmmq(folder), undefined);
    const pkg = path.join(folder, 'node_modules', 'ibmmq');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'ibmmq', version: '2.1.11', main: 'lib/mqi.js' }));
    fs.mkdirSync(path.join(pkg, 'lib'));
    fs.writeFileSync(path.join(pkg, 'lib', 'mqi.js'), 'module.exports = {};');
    assert.equal(resolveIbmmq(folder), path.join(pkg, 'lib', 'mqi.js'));
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
