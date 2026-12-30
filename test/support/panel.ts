import assert from 'node:assert/strict';
import type * as vscode from 'vscode';
import { CommanderPanel } from '../../src/commanderPanel';
import { ProviderRegistry, type PaneProvider } from '../../src/core/provider';
import type { HostMessage, PaneId, PaneKind, PaneLocation } from '../../src/shared/protocol';
import type { SessionManager } from '../../src/zowe/sessions';
import { stub } from './vscode';

/** A provider with rows named `rows()`, and whatever else a test gives it. */
export function fakeProvider(kind: PaneKind, rows: () => string[], more: Partial<PaneProvider> = {}): PaneProvider {
  return {
    kind,
    label: (loc: PaneLocation) => loc.profile,
    capabilities: () => ({ write: true, delete: true, rename: true, create: true, submit: true }),
    list: async () => ({
      title: '', columns: [], status: '', truncated: false,
      entries: rows().map((name) => ({ ref: {}, dto: { id: name, name, kind: 'file', cells: {} } })),
    }),
    ...more,
  } as unknown as PaneProvider;
}

/** The panel, open on `config`'s panes with both of them listed. Close it with `stub.closePanel()`. */
export async function openPanel(providers: PaneProvider[], config: Record<string, unknown>) {
  stub.reset();
  stub.config = { 'jes.autoRefreshSeconds': 0, ...config };
  const registry = new ProviderRegistry();
  for (const provider of providers) registry.register(provider);
  const memento = { get: () => undefined, update: async () => undefined };
  const context = { extensionUri: { scheme: 'file', path: '/' }, globalState: memento, subscriptions: [] };
  CommanderPanel.show(
    context as unknown as vscode.ExtensionContext, registry,
    { profiles: async () => [] } as unknown as SessionManager,
  );
  const posted = () => stub.posted as unknown as HostMessage[];
  const listings = (pane: PaneId) => posted().flatMap((m) => (m.type === 'listing' && m.pane === pane ? [m.listing] : []));
  stub.receive!({ type: 'ready' });
  return { posted, listings, receive: (message: unknown) => stub.receive!(message) };
}

export async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(done(), what);
}
