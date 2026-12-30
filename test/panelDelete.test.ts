import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entry } from '../src/core/provider';
import type { PaneKind, PaneLocation } from '../src/shared/protocol';
import { fakeProvider, openPanel, until } from './support/panel';
import { stub } from './support/vscode';

afterEach(() => stub.closePanel());

const TEST = { kind: 'ds', profile: 'TEST', path: 'USER.*' };
const PROD = { kind: 'ds', profile: 'PROD', path: 'USER.*' };

test('F8 deletes where the question was asked, though the pane has moved on since', async () => {
  const removed: { kind: PaneKind; profile: string; path: string; ids: string[] }[] = [];
  const provider = (kind: PaneKind) => fakeProvider(kind, () => ['USER.OLD'], {
    submit: async () => ['JOB00001'],
    remove: async (loc: PaneLocation, entries: Entry[]) => {
      removed.push({ kind, profile: loc.profile, path: loc.path, ids: entries.map((e) => e.dto.id) });
    },
  });
  const panel = await openPanel([provider('ds'), provider('jes')], { 'panes.left': TEST, 'panes.right': PROD });
  await until('both panes listed', () => panel.listings('left').length > 0 && panel.listings('right').length > 0);

  let answer!: (button: string) => void;
  stub.answer = () => new Promise((resolve) => { answer = resolve; });
  panel.receive({ type: 'delete', pane: 'left', entryIds: ['USER.OLD'] });
  await until('asked', () => stub.warnings.length === 1);
  assert.match(stub.warnings[0]!.text, /Delete USER\.OLD in TEST\?/);

  // The submit in the other pane points this one at PROD's job queue.
  panel.receive({ type: 'submit', pane: 'right', entryIds: ['USER.OLD'] });
  await until('the pane moved', () => panel.listings('left').some((l) => l.location.kind === 'jes'));
  answer('Delete');
  await until('deleted', () => removed.length > 0);
  assert.deepEqual(removed, [{ kind: 'ds', profile: 'TEST', path: 'USER.*', ids: ['USER.OLD'] }]);
});

test('F8 that fails halfway shows what is left, in both panes, and then why it stopped', async () => {
  let rows = ['A', 'B', 'C'];
  const ds = fakeProvider('ds', () => rows, {
    remove: async () => {
      rows = ['B', 'C'];
      throw new Error('B is in use');
    },
  });
  const panel = await openPanel([ds], { 'panes.left': TEST, 'panes.right': TEST, confirmDelete: false });
  await until('both panes listed', () => panel.listings('left').length > 0 && panel.listings('right').length > 0);

  panel.receive({ type: 'delete', pane: 'left', entryIds: ['A', 'B', 'C'] });
  await until('the error', () => panel.posted().some((m) => m.type === 'error'));
  for (const pane of ['left', 'right'] as const) {
    assert.deepEqual(panel.listings(pane).at(-1)!.entries.map((e) => e.name), ['B', 'C'], pane);
  }
  // A listing clears the pane's message line, so the error has to come last.
  const kinds = panel.posted().map((m) => m.type);
  assert.ok(kinds.lastIndexOf('error') > kinds.lastIndexOf('listing'));
});
