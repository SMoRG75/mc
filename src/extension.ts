import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { CommanderPanel } from './commanderPanel';
import { ProviderRegistry } from './core/provider';
import { EditorBridge } from './core/editorBridge';
import { log } from './core/log';
import { settings } from './core/settings';
import { SessionManager } from './zowe/sessions';
import { LocalProvider } from './providers/localProvider';
import { DsProvider } from './providers/dsProvider';
import { UssProvider } from './providers/ussProvider';
import { JesProvider } from './providers/jesProvider';
import { MqProvider } from './providers/mqProvider';
import { configureMqModule, profileConnections, type MqConnections } from './mq/client';
import { installMqSupport } from './mqSupport';

export function activate(context: vscode.ExtensionContext): void {
  // Its own entry in the Output panel's list. How much goes into it is
  // `mc.log.level`, read on every line, so changing it takes effect at once.
  const channel = vscode.window.createOutputChannel('Mainframe Commander');
  log.configure(channel, settings.logLevel);
  const version = (context.extension.packageJSON as { version?: string }).version ?? '?';
  log.info(`Mainframe Commander ${version} on VS Code ${vscode.version}, Node ${process.versions.node}`);

  const sessions = new SessionManager();

  const providers = new ProviderRegistry();
  providers.register(new LocalProvider(settings.pageSize));
  providers.register(new DsProvider(sessions, {
    pageSize: settings.pageSize,
    binaryExtensions: settings.binaryExtensions,
    defaultFilter: settings.dsDefaultFilter,
  }));
  providers.register(new UssProvider(sessions, {
    pageSize: settings.pageSize,
    binaryExtensions: settings.binaryExtensions,
  }));
  providers.register(new JesProvider(sessions, { defaultOwner: settings.jesOwner }));
  // Queue managers keep their connections in the same Zowe team configuration,
  // as `mqi` profiles.
  // ibmmq is the user's, installed where `mc.mq.modulePath` says.
  configureMqModule(settings.mqModulePath);
  const mq = profileConnections(sessions);
  mqConnections = mq;
  providers.register(new MqProvider(mq, {
    pageSize: settings.pageSize,
    binaryExtensions: settings.binaryExtensions,
    formatBodies: settings.mqFormatBodies,
    timeZone: settings.mqTimeZone,
  }));

  const bridge = EditorBridge.register(context, providers, settings.transferDefaults, {
    codepage: settings.ebcdicCodepage,
    recordLength: settings.ebcdicRecordLength,
  }, settings.binaryExtensions);

  context.subscriptions.push(
    channel,
    vscode.commands.registerCommand('mc.showLog', () => channel.show(true)),
    // IBM's ibmmq and MQ client, which mc does not ship, fetched with npm on request.
    vscode.commands.registerCommand('mc.installMq', () => installMqSupport(() => CommanderPanel.profilesChanged())),
    // Two themes, so switching is a toggle rather than a picker. It goes
    // through the setting, which the open panel is already listening to.
    vscode.commands.registerCommand('mc.toggleTheme', () => (
      settings.setTheme(settings.theme() === 'neon' ? 'standard' : 'neon')
    )),
    // Saving a member from an editor changes what the pane behind it is showing.
    bridge.onDidWrite((location) => CommanderPanel.locationChanged(location)),
    vscode.commands.registerCommand('mc.open', () => {
      CommanderPanel.show(context, providers, sessions);
    }),
    // Bound in package.json so the debugger does not start when the user
    // presses F5 with the panel focused.
    vscode.commands.registerCommand('mc.key', (args?: { key?: string }) => {
      if (args?.key) CommanderPanel.forwardKey(args.key);
    }),
    // Nor a changed zowe.config.json, which is not a VS Code setting: profiles
    // added or edited there are read again without reloading the window.
    zoweConfigWatcher(() => {
      sessions.invalidate();
      void mq.closeAll();
      void CommanderPanel.profilesChanged();
    }),
    // A changed team config must not leave stale sessions behind.
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('zowe')) {
        sessions.invalidate();
        void mq.closeAll();
      }
    }),
  );
}

let mqConnections: MqConnections | undefined;

/**
 * Watches the global team configuration — `zowe.config.json` and
 * `zowe.config.user.json` in ZOWE_CLI_HOME, `~/.zowe` by default. A save
 * comes as a burst of events, so they are run together.
 */
function zoweConfigWatcher(changed: () => void): vscode.Disposable {
  const home = process.env.ZOWE_CLI_HOME || path.join(os.homedir(), '.zowe');
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(home), 'zowe.config*.json'),
  );
  let timer: NodeJS.Timeout | undefined;
  const soon = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      log.info('The Zowe configuration changed on disk; profiles are read again.');
      changed();
    }, 300);
  };
  const subscriptions = [watcher.onDidChange(soon), watcher.onDidCreate(soon), watcher.onDidDelete(soon)];
  return vscode.Disposable.from(watcher, ...subscriptions, { dispose: () => clearTimeout(timer) });
}

export async function deactivate(): Promise<void> {
  // The panel disposes its own queue and timers via onDidDispose. Queue
  // managers are told the connections are over rather than left to notice.
  await mqConnections?.closeAll();
}
