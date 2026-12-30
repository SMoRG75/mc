import { test } from 'node:test';
import assert from 'node:assert/strict';
import type * as vscode from 'vscode';
import { CommanderPanel } from '../src/commanderPanel';
import { ProviderRegistry, type Entry, type PaneProvider } from '../src/core/provider';
import type { PaneKind, PaneLocation } from '../src/shared/protocol';
import type { SessionManager } from '../src/zowe/sessions';
import { stub } from './support/vscode';

test('F8 deletes where the question was asked, though the pane has moved on since', async () => {
  stub.reset();
  const removed: { kind: PaneKind; profile: string; path: string; ids: string[] }[] = [];
  const provider = (kind: PaneKind): PaneProvider => ({
    kind,
    label: (loc: PaneLocation) => loc.profile,
    capabilities: () => ({ write: true, delete: true, rename: true, create: true, submit: true }),
    list: async () => ({
      title: '', columns: [], status: '', truncated: false,
      entries: [{ ref: {}, dto: { id: 'USER.OLD', name: 'USER.OLD', kind: 'file', sortKey: '', cells: {} } }],
    }),
    submit: async () => ['JOB00001'],
    remove: async (loc: PaneLocation, entries: Entry[]) => {
      removed.push({ kind, profile: loc.profile, path: loc.path, ids: entries.map((e) => e.dto.id) });
    },
  } as unknown as PaneProvider);
  const providers = new ProviderRegistry();
  providers.register(provider('ds'));
  providers.register(provider('jes'));

  stub.config = {
    'panes.left': { kind: 'ds', profile: 'TEST', path: 'USER.*' },
    'panes.right': { kind: 'ds', profile: 'PROD', path: 'USER.*' },
    'jes.autoRefreshSeconds': 0,
  };
  const memento = { get: () => undefined, update: async () => undefined };
  const context = { extensionUri: { scheme: 'file', path: '/' }, globalState: memento, subscriptions: [] };
  CommanderPanel.show(
    context as unknown as vscode.ExtensionContext, providers,
    { profiles: async () => [] } as unknown as SessionManager,
  );

  const until = async (what: string, done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(done(), what);
  };
  const listed = (kind: PaneKind, pane: string) => stub.posted.some((m) => {
    const message = m as unknown as { type: string; pane?: string; listing?: { location: PaneLocation } };
    return message.type === 'listing' && message.pane === pane && message.listing?.location.kind === kind;
  });
  stub.receive!({ type: 'ready' });
  await until('both panes listed', () => listed('ds', 'left') && listed('ds', 'right'));

  let answer!: (button: string) => void;
  stub.answer = () => new Promise((resolve) => { answer = resolve; });
  stub.receive!({ type: 'delete', pane: 'left', entryIds: ['USER.OLD'] });
  await until('asked', () => stub.warnings.length === 1);
  assert.match(stub.warnings[0]!.text, /Delete USER\.OLD in TEST\?/);

  // The submit in the other pane points this one at PROD's job queue.
  stub.receive!({ type: 'submit', pane: 'right', entryIds: ['USER.OLD'] });
  await until('the pane moved', () => listed('jes', 'left'));
  answer('Delete');
  await until('deleted', () => removed.length > 0);
  assert.deepEqual(removed, [{ kind: 'ds', profile: 'TEST', path: 'USER.*', ids: ['USER.OLD'] }]);
});
