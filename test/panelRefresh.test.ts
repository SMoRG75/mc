import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { PaneLocation } from '../src/shared/protocol';
import { fakeProvider, openPanel, until } from './support/panel';
import { changeSetting, stub } from './support/vscode';

afterEach(() => stub.closePanel());

const JES = { kind: 'jes', profile: 'TEST', path: '' };
const LOCAL = { kind: 'local', profile: '', path: '/' };

test('a job queue slower than the refresh interval is still shown, and goes on being refreshed', async () => {
  let started = 0;
  const quick = fakeProvider('jes', () => ['JOB00001']);
  const slow = fakeProvider('jes', () => [], {
    list: async (loc: PaneLocation, signal: AbortSignal) => {
      started += 1;
      await new Promise((resolve) => setTimeout(resolve, 120));
      signal.throwIfAborted();
      return quick.list(loc, signal);
    },
  });
  const panel = await openPanel([slow, fakeProvider('local', () => [])], {
    'panes.left': JES, 'panes.right': LOCAL, 'jes.autoRefreshSeconds': 0.03,
  });
  await until('listed three times', () => panel.listings('left').length >= 3);
  assert.ok(started <= panel.listings('left').length + 1, 'none was thrown away');
});

test('changed transfer settings reach the webview, for an F5 that asks nothing', async () => {
  const panel = await openPanel([fakeProvider('local', () => [])], { 'panes.left': LOCAL, 'panes.right': LOCAL });
  await until('init', () => panel.posted().some((m) => m.type === 'init'));
  const init = panel.posted().find((m) => m.type === 'init');
  assert.ok(init?.type === 'init' && init.skipDialog === false);

  changeSetting('transfer.skipDialog', true);
  changeSetting('transfer.codepage', 'IBM-037');
  const last = panel.posted().filter((m) => m.type === 'transferSettings').at(-1);
  assert.ok(last?.type === 'transferSettings');
  assert.equal(last.skipDialog, true);
  assert.equal(last.defaults.codepage, 'IBM-037');
});
