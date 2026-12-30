import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import {
  reportsProgress,
  type ClientMessage, type DatasetSpec, type HostMessage, type ListingDto, type PaneId, type PaneKind,
  type PaneLocation, type SearchHitDto, type SearchQuery, type TransferJobDto, type TransferOptions,
} from './shared/protocol';
import { findEntry, type Entry, type Locate, type NewFile, type PaneProvider, type ProviderRegistry } from './core/provider';
import { asHistory, trimmed, withCommand } from './shared/commandHistory';
import { TransferQueue, type TransferRequest } from './core/transferQueue';
import { planCopy, removeMovedFolders, type ConflictAnswer, type MovedFolder } from './core/treeCopy';
import { search } from './core/search';
import { EditorBridge, type OpenMode } from './core/editorBridge';
import { CopybookPanel } from './copybookPanel';
import { parseCopybook, type Layout } from './core/copybook';
import { readTemplateFile, withoutTemplate } from './core/templateFile';
import { isEbcdicCodepage, looksLikeText } from './core/ebcdic';
import { fixedRecords, rdwRecords, type Records } from './core/records';
import { CursorHistory } from './core/cursorHistory';
import { AskOnce } from './core/askOnce';
import { MqNotInstalled } from './mq/client';
import { describeError, UserFacingError } from './core/errors';
import { log } from './core/log';
import {
  asRememberedPanes, defaultLocalPath, sameLocation, settings,
  type RememberedPane, type RememberedPanes,
} from './core/settings';
import type { SessionManager } from './zowe/sessions';
import type { ZosHost } from './zowe/zosApi';

const VIEW_TYPE = 'mainframeCommander';

/**
 * Where the panes were last pointing, in the extension's own storage.
 *
 * Not in `mc.panes.*`: that is the user saying where to start, and it lives in
 * a settings.json that may well be under git. This changes on every navigation,
 * which is a different kind of thing and belongs in a memento.
 */
const REMEMBERED_PANES = 'panes.last';
/** Global state, like the panes: the commands are the user's, not the workspace's. */
const COMMAND_HISTORY = 'commandLine.history';
/** Which copybook Alt+F3 last laid each data set out with, by `copybookKey`. */
const COPYBOOKS = 'copybooks.byData';
/** How many of those are kept; the oldest go first. */
const COPYBOOKS_KEPT = 200;
/** Global state: the MQ world's warning has been read and accepted, once for all workspaces. */
const MQ_ACCEPTED = 'mq.warningAccepted';

/** Where a copybook was found, so Alt+F3 can find it again without the other pane. */
interface CopybookRef {
  location: PaneLocation;
  entryId: string;
  name: string;
}

/** How often a running search sends what it has found to the dialog. */
const SEARCH_REPORT_MS = 150;

/** How often, at most, finished transfers make a pane list itself again. */
const REFRESH_MS = 300;

/**
 * Where `tso` writes. Made the first time it is needed, so the Output panel's
 * list has no empty entry for someone who never types one, and kept when the
 * panel closes: the answers are still worth reading.
 */
let tsoChannel: vscode.OutputChannel | undefined;
/** Where `console` writes; made and kept the same way. */
let consoleChannel: vscode.OutputChannel | undefined;

interface PaneState {
  location: PaneLocation;
  entries: Entry[];
  /** The row the cursor is on in `location`, as the webview last reported it. */
  cursor?: string;
  /**
   * Where the cursor was in each location this pane has visited, so stepping
   * into a PDS and back out lands on the member you came from, not at the top.
   */
  history: CursorHistory;
  /**
   * The last place the pane stood in each world, so Alt+2 comes back to the PDS
   * you were reading rather than to the dataset filter. Four entries at most,
   * and only for the session — the same reasoning as the cursor history.
   */
  lastByKind: Partial<Record<PaneKind, PaneLocation>>;
  /**
   * A remembered cursor waiting to be handed back, cleared once it has been.
   * Set only when the pane moves: a plain refresh must not carry one, or
   * F2 would yank the cursor back from wherever the user had moved it.
   */
  restore?: string;
  /**
   * The part of `location` that `l` narrowed the listing to. F2 keeps it;
   * moving anywhere, and `l` on its own, drop it.
   */
  locate?: Locate;
  /** Cancels the in-flight listing when the user navigates away from it. */
  inFlight?: AbortController;
  /** Where the webview's header stands: the last location it was sent. */
  shown?: PaneLocation;
}

/**
 * The webview panel and everything it talks to.
 *
 * Deliberately the only stateful place in the extension: providers are pure,
 * the queue only knows about bytes, and this class holds "where each pane is
 * pointing and what it last listed" so that an entry id coming back from the
 * webview can be resolved to a real provider entry.
 */
export class CommanderPanel {
  private static current?: CommanderPanel;

  private readonly panes: Record<PaneId, PaneState>;
  private readonly queue: TransferQueue;
  /** The MQ world is new: said before a pane first opens on it, until accepted. */
  private readonly mqWarning: AskOnce;
  /** Install MQ Support offered once a session, not on every listing that finds it missing. */
  private mqInstallOffered = false;
  private readonly disposables: vscode.Disposable[] = [];
  private jesTimer?: NodeJS.Timeout;
  /** The last state written, so a JES pane refreshing itself does not rewrite it. */
  private remembered = '';
  /** Recalls being waited on, so closing the panel stops the waiting. */
  private readonly recalls = new Set<AbortController>();
  /** Searches running, by the id the webview gave them, so they can be stopped. */
  private readonly searches = new Map<string, AbortController>();
  /** Pending re-listings, so a copy of 500 files does not list the pane 500 times. */
  private readonly refreshTimers: Partial<Record<PaneId, NodeJS.Timeout>> = {};
  /**
   * How many things the user is waiting for. A count rather than a flag: F5 on
   * top of a listing that is still running is two, and the pointer goes back to
   * normal when the last of them is done, not when the first one is.
   */
  private working = 0;
  /** The command line's history, oldest first, as kept in global state. */
  private commandHistory: string[];
  /** Allocation dialogs the webview is showing for a copy, by the id sent with them. */
  private readonly allocations = new Map<string, (spec: DatasetSpec | undefined) => void>();

  static show(
    context: vscode.ExtensionContext,
    providers: ProviderRegistry,
    sessions: SessionManager,
  ): CommanderPanel {
    if (CommanderPanel.current) {
      // preserveFocus: false — reopening the command should hand the keyboard
      // back to the panes, not leave it wherever it was.
      CommanderPanel.current.panel.reveal(undefined, false);
      CommanderPanel.current.post({ type: 'focus' });
      return CommanderPanel.current;
    }
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE, 'Mainframe Commander', vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist', 'webview')],
      },
    );
    CommanderPanel.current = new CommanderPanel(panel, context, providers, sessions);
    return CommanderPanel.current;
  }

  /** Keys VS Code binds globally are forwarded here instead of being swallowed. */
  static forwardKey(key: string): void {
    CommanderPanel.current?.post({ type: 'key', key });
  }

  /**
   * Re-lists any pane standing where something was just written. Static for the
   * same reason as `forwardKey`: the editor bridge outlives the panel, which is
   * only created when the user opens it.
   */
  static locationChanged(location: PaneLocation): void {
    const panel = CommanderPanel.current;
    if (!panel) return;
    for (const pane of ['left', 'right'] as PaneId[]) {
      if (sameLocation(panel.panes[pane].location, location)) void panel.refresh(pane);
    }
  }

  /**
   * The Zowe profiles changed on disk: the selectors list them again, and both
   * panes list again through them — a pane that could not find its profile
   * finds it now, and one whose profile is gone says so.
   */
  static async profilesChanged(): Promise<void> {
    const panel = CommanderPanel.current;
    if (!panel) return;
    panel.post({ type: 'profiles', profiles: await panel.sessions.profiles().catch(() => []) });
    for (const pane of ['left', 'right'] as PaneId[]) void panel.refresh(pane);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly providers: ProviderRegistry,
    private readonly sessions: SessionManager,
  ) {
    this.commandHistory = trimmed(asHistory(context.globalState.get(COMMAND_HISTORY)), settings.commandHistorySize());
    const remembered = asRememberedPanes(context.globalState.get(REMEMBERED_PANES));
    const restore = (pane: PaneId): PaneState => {
      const location = settings.startLocation(pane, remembered);
      // A cursor is only meaningful in the listing it was remembered in. When
      // the location came from mc.panes.* instead, the remembered row is
      // somewhere else entirely and starting on it would be nonsense.
      const saved = remembered?.[pane];
      const cursor = saved && sameLocation(saved.location, location) ? saved.cursor : undefined;
      const history = new CursorHistory();
      // Seeded, so navigating away from the restored location and back returns
      // to the same row rather than only working from the second visit on.
      if (cursor) history.remember(location, cursor);

      // The other three worlds, with their rows. Kept whatever `mc.panes.*`
      // says: the setting decides where the pane starts, not where it stood in
      // a world it is not starting in.
      const lastByKind: Partial<Record<PaneKind, PaneLocation>> = {};
      for (const world of saved?.worlds ?? []) {
        lastByKind[world.location.kind] = world.location;
        if (world.cursor) history.remember(world.location, world.cursor);
      }
      // Last, so the world the pane is actually opening in is the one it starts
      // in — the setting may have moved it since.
      lastByKind[location.kind] = location;

      return { location, entries: [], cursor, restore: cursor, history, lastByKind };
    };
    this.panes = { left: restore('left'), right: restore('right') };
    this.mqWarning = new AskOnce(context.globalState, MQ_ACCEPTED, warnAboutMq);

    this.queue = new TransferQueue(
      settings.concurrency,
      (jobs) => this.post({ type: 'transfers', jobs }),
      (job) => this.onTransferFinished(job),
    );

    panel.webview.html = this.html();
    this.disposables.push(
      panel.webview.onDidReceiveMessage((msg: ClientMessage) => void this.handle(msg)),
      // Tabbing back to the panel focuses the iframe but nothing in it; the
      // webview needs the nudge to put focus on the active pane again.
      panel.onDidChangeViewState(() => {
        if (panel.active) this.post({ type: 'focus' });
      }),
      // The saved views are a setting, so they also change when the user edits
      // settings.json by hand — and the pane header has to follow either way.
      // Our own writes come back through here too, which is why saving one does
      // not post anything itself.
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('mc.favourites')) {
          this.post({ type: 'favourites', favourites: settings.favourites() });
        }
        if (event.affectsConfiguration('mc.transfer')) {
          this.post({ type: 'transferSettings', ...transferSettings() });
        }
        if (event.affectsConfiguration('mc.theme')) {
          this.post({ type: 'theme', theme: settings.theme() });
        }
        if (event.affectsConfiguration('mc.commandLine.historySize')) {
          this.setCommandHistory(trimmed(this.commandHistory, settings.commandHistorySize()));
        }
      }),
      panel.onDidDispose(() => this.dispose()),
    );
    this.scheduleJesRefresh();
  }

  private dispose(): void {
    CommanderPanel.current = undefined;
    if (this.jesTimer) clearInterval(this.jesTimer);
    for (const timer of Object.values(this.refreshTimers)) clearTimeout(timer);
    for (const running of this.searches.values()) running.abort();
    for (const waiting of this.recalls) waiting.abort();
    // A copy waiting on a dialog that is gone leaves those files out.
    for (const answer of this.allocations.values()) answer(undefined);
    this.allocations.clear();
    this.queue.cancelAll();
    for (const d of this.disposables) d.dispose();
  }

  /* ---------------------------------------------------------------- */
  /* messages                                                          */
  /* ---------------------------------------------------------------- */

  private async handle(msg: ClientMessage): Promise<void> {
    // Everything below is awaited, so this is also where the work ends — which
    // is the only place that can honestly say the pointer may go back.
    const progress = reportsProgress(msg.type);
    if (progress && this.working++ === 0) this.post({ type: 'working', working: true });
    try {
      switch (msg.type) {
        case 'ready':
          this.post({
            type: 'init',
            panes: { left: this.panes.left.location, right: this.panes.right.location },
            profiles: await this.sessions.profiles().catch(() => []),
            ...transferSettings(),
            favourites: settings.favourites(),
            commandHistory: this.commandHistory,
          });
          this.post({ type: 'focus' });
          await Promise.all([this.refresh('left'), this.refresh('right')]);
          break;

        case 'navigate':
          this.goTo(msg.pane, msg.location);
          await this.refresh(msg.pane);
          break;

        case 'switchKind': {
          const state = this.panes[msg.pane];
          const here = state.location;
          // The root of a world, on the profile the pane is already using: what
          // a world it has never been to opens on, and what a second press
          // means once it is there. A profile the new world cannot be on gives
          // way to that world's default.
          const profile = await this.sessions.fits(msg.kind, here.profile) ? here.profile : '';
          const root: PaneLocation = { kind: msg.kind, profile, path: '' };
          this.goTo(msg.pane, here.kind === msg.kind
            ? root
            : state.lastByKind[msg.kind] ?? root);
          await this.refresh(msg.pane);
          break;
        }

        case 'up': {
          const state = this.panes[msg.pane];
          const parent = this.provider(msg.pane).parent(state.location);
          if (parent) {
            this.goTo(msg.pane, parent);
            await this.refresh(msg.pane);
          }
          break;
        }

        case 'enter':
          await this.enter(msg.pane, msg.entryId);
          break;

        case 'refresh':
          await this.refresh(msg.pane);
          break;

        case 'open':
          await this.openInEditor(msg.pane, msg.entryId, msg.mode);
          break;

        case 'copy':
        case 'move':
          await this.transfer(msg.from, msg.entryIds, msg.options, msg.type === 'move');
          break;

        case 'delete':
          await this.remove(msg.pane, msg.entryIds);
          break;

        case 'rename': {
          const entry = this.entry(msg.pane, msg.entryId);
          const loc = this.panes[msg.pane].location;
          await this.provider(msg.pane).rename(loc, entry, msg.newName, async (name) =>
            (await askConflict(name, loc.path, false))?.answer === 'overwrite');
          await this.refresh(msg.pane);
          break;
        }

        case 'create': {
          const state = this.panes[msg.pane];
          const created = await this.provider(msg.pane).create(
            state.location, msg.name, msg.dataset,
          );
          await this.refresh(msg.pane);
          // The name that was typed is not always the name that was made — and a
          // dataset allocated outside the pane's own filter refreshes into the
          // same listing as before, which looks exactly like nothing happened.
          if (msg.dataset && !state.entries.some((e) => e.dto.name === created)) {
            void vscode.window.showInformationMessage(
              `${created} was allocated, but it is outside the filter '${state.location.path}'.`,
            );
          }
          break;
        }

        case 'submit':
          await this.submit(msg.pane, msg.entryIds);
          break;

        case 'viewCopybook':
          await this.viewWithCopybook(msg.pane, msg.entryId, msg.copybookEntryId);
          break;

        case 'compare':
          await this.compare(msg.leftEntryId, msg.rightEntryId);
          break;

        case 'cursor':
          this.rememberCursorAt(msg.pane, msg.location, msg.entryId);
          break;

        case 'cancelTransfer':
          this.queue.cancel(msg.id);
          break;

        case 'allocated': {
          const answer = this.allocations.get(msg.id);
          this.allocations.delete(msg.id);
          answer?.(msg.spec);
          break;
        }

        case 'commandLine':
          // Kept before it runs: a command that failed is the one most worth
          // getting back to correct.
          this.setCommandHistory(withCommand(this.commandHistory, msg.line, settings.commandHistorySize()));
          await this.runCommandLine(msg.pane, msg.line);
          break;

        case 'setFilter': {
          const provider = this.provider(msg.pane);
          if (!provider.applyFilter) break;
          this.goTo(msg.pane, provider.applyFilter(this.panes[msg.pane].location, msg.values));
          await this.refresh(msg.pane);
          break;
        }

        case 'saveFavourite':
          // The name is the identity, so saving over one replaces it — that is
          // how a saved filter gets adjusted without leaving two tabs that
          // claim to be the same view.
          await settings.saveFavourites([
            ...settings.favourites().filter((f) => f.name !== msg.name),
            { name: msg.name, location: msg.location },
          ]);
          break;

        case 'search':
          // Not awaited: it runs for as long as it runs, and reports as it goes.
          this.startSearch(msg.pane, msg.id, msg.query);
          break;

        case 'stopSearch':
          this.searches.get(msg.id)?.abort();
          break;

        case 'reveal': {
          this.goTo(msg.pane, msg.location);
          // The row the search found, rather than the one the pane last had
          // its cursor on here.
          const state = this.panes[msg.pane];
          state.restore = msg.entryId;
          state.cursor = msg.entryId;
          await this.refresh(msg.pane);
          break;
        }

        case 'removeFavourite':
          await settings.saveFavourites(
            settings.favourites().filter((f) => f.name !== msg.name),
          );
          break;
      }
    } catch (err) {
      const { message, detail } = describeError(err);
      this.post({ type: 'error', pane: 'pane' in msg ? msg.pane : null, message, detail });
    } finally {
      if (progress && --this.working === 0) this.post({ type: 'working', working: false });
    }
  }

  /* ---------------------------------------------------------------- */
  /* actions                                                           */
  /* ---------------------------------------------------------------- */

  /** `toFirst`: with nothing to restore, the cursor goes to the first row — where `l` landed. */
  private async refresh(pane: PaneId, toFirst = false): Promise<void> {
    const state = this.panes[pane];
    // Every way into the MQ world lists it first — Alt+5, a favourite, the
    // history, a pane that opens where it was left — so this is where it is
    // asked. Not accepted, the pane goes back where it came from.
    if (state.location.kind === 'mq' && !(await this.mqWarning.accepted().catch(() => false))) {
      this.goTo(pane, this.awayFromMq(pane));
    }
    state.inFlight?.abort();
    const controller = new AbortController();
    state.inFlight = controller;

    this.post({ type: 'busy', pane, busy: true });
    try {
      const provider = this.provider(pane);
      const { locate } = state;
      const listing = await provider.list(state.location, controller.signal, locate ? { locate } : undefined);
      if (controller.signal.aborted) return;
      state.entries = listing.entries;
      this.post({
        type: 'listing',
        pane,
        listing: {
          location: state.location,
          title: locate ? `${listing.title} · ${locate.label}` : listing.title,
          columns: listing.columns,
          entries: listing.entries.map((e) => e.dto),
          status: listing.status,
          truncated: listing.truncated,
          capabilities: provider.capabilities(state.location),
          views: listing.views,
          filter: listing.filter,
          cursor: state.restore ?? (toFirst ? listing.entries[0]?.dto.id : undefined),
        },
      });
      state.shown = state.location;
      state.restore = undefined;
      this.rememberPanes();
    } catch (err) {
      if (controller.signal.aborted) return;
      const { message, detail } = describeError(err);
      // A world or profile that cannot be listed still has to be the one the
      // header shows. Left on the last one, the profile selector offers the
      // profile the pane already seems to be on, and there is no way off the
      // one that fails.
      if (state.shown?.kind !== state.location.kind || state.shown.profile !== state.location.profile) {
        this.post({ type: 'listing', pane, listing: emptyListing(state.location) });
        state.shown = state.location;
        state.entries = [];
      }
      this.post({ type: 'error', pane, message, detail });
      if (err instanceof MqNotInstalled) this.offerMqInstall();
    } finally {
      if (state.inFlight === controller) state.inFlight = undefined;
      if (!controller.signal.aborted) this.post({ type: 'busy', pane, busy: false });
    }
  }

  /** The MQ world without ibmmq: a button to install it, beside the pane's own message. */
  private offerMqInstall(): void {
    if (this.mqInstallOffered) return;
    this.mqInstallOffered = true;
    const install = 'Install MQ Support';
    void vscode.window.showInformationMessage(
      'The MQ panes need IBM\'s ibmmq package and MQ client, which are installed separately.', install,
    ).then((choice) => {
      if (choice === install) void vscode.commands.executeCommand('mc.installMq');
    });
  }

  /** Where a pane goes when the MQ world's warning is not accepted: where it was, or somewhere that is not MQ. */
  private awayFromMq(pane: PaneId): PaneLocation {
    const state = this.panes[pane];
    if (state.shown && state.shown.kind !== 'mq') return state.shown;
    const elsewhere = (['local', 'ds', 'uss', 'jes'] as const).map((kind) => state.lastByKind[kind]).find(Boolean);
    if (elsewhere) return elsewhere;
    const configured = settings.configuredStartLocation(pane);
    return configured.kind !== 'mq' ? configured : { kind: 'local', profile: '', path: defaultLocalPath() };
  }

  /**
   * Points a pane somewhere else, bringing back the row the cursor was on there
   * last time. Every location change goes through here — that is what makes the
   * history complete rather than a special case for Backspace.
   */
  private goTo(pane: PaneId, location: PaneLocation): void {
    const state = this.panes[pane];
    state.location = location;
    state.locate = undefined;
    state.lastByKind[location.kind] = location;
    state.restore = state.history.recall(location);
    state.cursor = state.restore;
  }

  /**
   * Files a cursor position under the listing it was read in.
   *
   * `location` is the message's, not the pane's: a debounced report can arrive
   * after the pane has moved on, and it still says something true about where
   * it came from.
   */
  private rememberCursorAt(pane: PaneId, location: PaneLocation, entryId: string): void {
    const state = this.panes[pane];
    state.history.remember(location, entryId);
    if (sameLocation(location, state.location)) {
      state.cursor = entryId;
      this.rememberPanes();
    }
  }

  /**
   * Keeps the command line's history and tells the webview. Written at once,
   * as the panes are: VS Code is usually closed with the panel still open.
   */
  private setCommandHistory(lines: string[]): void {
    const changed = lines.length !== this.commandHistory.length
      || lines.some((line, i) => line !== this.commandHistory[i]);
    this.commandHistory = lines;
    if (changed) void this.context.globalState.update(COMMAND_HISTORY, lines.length > 0 ? lines : undefined);
    // Always: the webview has already put the line in its own copy, which
    // this corrects to the size the setting allows — none at all for 0.
    this.post({ type: 'commandHistory', lines });
  }

  /**
   * Keeps where the panes are pointing, so the next session opens there.
   *
   * Written on every listing that succeeded rather than when the panel closes:
   * VS Code is usually shut down with the panel still open, and nothing
   * guarantees an async write started from `onDidDispose` ever finishes. Saving
   * as we go also means a path that failed to list is not what you come back
   * to — only somewhere that actually worked is worth reopening on.
   */
  private rememberPanes(): void {
    const state: RememberedPanes = {
      left: this.rememberedPane('left'),
      right: this.rememberedPane('right'),
      from: {
        left: settings.configuredStartLocation('left'),
        right: settings.configuredStartLocation('right'),
      },
    };
    const json = JSON.stringify(state);
    if (json === this.remembered) return;
    this.remembered = json;
    void this.context.globalState.update(REMEMBERED_PANES, state);
  }

  /**
   * One pane's position: where it is, and where it stood in every world it has
   * been to, each with the row it was on. The rows come out of the cursor
   * history rather than being tracked a second time — it is already the thing
   * that knows them.
   */
  private rememberedPane(pane: PaneId): RememberedPane {
    const state = this.panes[pane];
    return {
      location: state.location,
      cursor: state.cursor,
      worlds: Object.values(state.lastByKind)
        .filter((location): location is PaneLocation => location !== undefined)
        .map((location) => ({ location, cursor: state.history.recall(location) })),
    };
  }

  /** Into a folder, library or job; a file opens in the editor instead. */
  private async enter(pane: PaneId, entryId: string): Promise<void> {
    const state = this.panes[pane];
    const entry = this.entry(pane, entryId);
    if (await this.offerRecall(pane, entry, 'enter')) return;
    const next = this.provider(pane).enter(state.location, entry);
    if (next) {
      // The row being entered is where the cursor belongs when the user
      // comes back up, and it is known here and now — the webview's own
      // report is on a timer this navigation is about to invalidate.
      this.rememberCursorAt(pane, state.location, entryId);
      this.goTo(pane, next);
      await this.refresh(pane);
    } else {
      // Where F4 edits something other than the content — an MQ message's
      // properties — Enter shows the content, which is what it is pressed for.
      await this.openInEditor(pane, entryId, this.provider(pane).editForm ? 'view' : 'edit');
    }
  }

  /**
   * Enter, F3 and F4 on a migrated data set: ask whether to recall it, and if
   * so start it and return true. False for anything that is at hand.
   */
  private async offerRecall(pane: PaneId, entry: Entry, then: 'enter' | OpenMode): Promise<boolean> {
    const provider = this.provider(pane);
    const location = this.panes[pane].location;
    const item = provider.describe(location, entry);
    if (!item.offline) return false;
    if (!provider.recall) throw new UserFacingError(`${item.name} is ${item.offline} and cannot be read.`);
    const answer = await vscode.window.showInformationMessage(
      `${item.name} is migrated. Recall it?`,
      {
        modal: true,
        detail: 'DFSMShsm has moved it off disk, and it has to come back before it can be read. '
          + 'From disk that takes seconds, from tape it can take many minutes — you can carry on '
          + 'meanwhile, and it opens once it is back if the pane is still here.',
      },
      'Recall',
    );
    if (answer === 'Recall') this.recallInBackground(pane, entry, then);
    return true;
  }

  /**
   * Waits for a recall with a notification that can be dismissed, then shows
   * the data set: refreshes the panes standing where it is, and does what was
   * asked of it — provided the pane is still there, since jumping somewhere
   * minutes later would be the wrong kind of surprise.
   */
  private recallInBackground(pane: PaneId, entry: Entry, then?: 'enter' | OpenMode): void {
    const provider = this.provider(pane);
    const location = this.panes[pane].location;
    const name = provider.describe(location, entry).name;
    const stop = new AbortController();
    this.recalls.add(stop);
    log.info(`Recall requested: ${name}`);

    const waited = vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `Recalling ${name}…`,
      cancellable: true,
    }, async (_progress, token) => {
      token.onCancellationRequested(() => stop.abort());
      await provider.recall!(location, entry, stop.signal);
    });

    void Promise.resolve(waited).then(async () => {
      log.info(`Recalled: ${name}`);
      if (CommanderPanel.current !== this) return;
      const here = (['left', 'right'] as PaneId[]).filter((p) => sameLocation(this.panes[p].location, location));
      await Promise.all(here.map((p) => this.refresh(p)));
      if (then && here.includes(pane)) {
        if (then === 'enter') await this.enter(pane, entry.dto.id);
        else await this.openInEditor(pane, entry.dto.id, then);
      } else {
        void vscode.window.showInformationMessage(`${name} has been recalled.`);
      }
    }).catch((err: unknown) => {
      if (stop.signal.aborted) {
        log.info(`Stopped waiting for the recall of ${name}`);
        if (CommanderPanel.current === this) {
          void vscode.window.showInformationMessage(
            `Stopped waiting for ${name}. DFSMShsm still has the request; F2 shows it once it is back.`,
          );
        }
        return;
      }
      if (CommanderPanel.current !== this) return;
      const { message, detail } = describeError(err);
      this.post({ type: 'error', pane, message, detail });
    }).finally(() => this.recalls.delete(stop));
  }

  private async openInEditor(pane: PaneId, entryId: string, mode: OpenMode): Promise<void> {
    const state = this.panes[pane];
    const entry = this.entry(pane, entryId);
    if (await this.offerRecall(pane, entry, mode)) return;

    // Shift+F3 has to go through the bridge even on local disk: the point of it
    // is that nothing but the bridge is allowed to interpret the bytes.
    if (state.location.kind === 'local' && mode !== 'ebcdic') {
      // vscode.open rather than openTextDocument: a file on disk gets the editor
      // VS Code itself would pick. openTextDocument refuses a binary file — an
      // MQ message copied down with its headers is one — where vscode.open shows
      // VS Code's own notice with Open Anyway and the hex editor, and an image
      // as an image.
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(entryId), { preview: mode === 'view' });
      return;
    }
    if (mode === 'ebcdic' && state.location.kind === 'jes') {
      throw new UserFacingError(
        'Spool output is already converted before it leaves JES.',
        'There are no EBCDIC bytes left to decode here — F3 shows the same content as text.',
      );
    }

    const provider = this.provider(pane);
    const form = mode === 'edit' ? provider.editForm : undefined;
    const name = form ? form.name(state.location, entry) : provider.describe(state.location, entry).name;
    const uri = EditorBridge.uri(
      state.location, entryId,
      // The page is in the tab title because it is a decision, not a property of
      // the file: the same bytes read as IBM-037 and as IBM-277 are both valid.
      mode === 'ebcdic' ? `${name} [${settings.ebcdicCodepage()}]` : name,
      mode,
    );
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: mode !== 'edit' });
  }

  private async transfer(
    from: PaneId, entryIds: string[], options: TransferOptions, move: boolean,
  ): Promise<void> {
    const to: PaneId = from === 'left' ? 'right' : 'left';
    const source = this.provider(from);
    const target = this.provider(to);
    const sourceLoc = this.panes[from].location;
    const targetLoc = this.panes[to].location;

    if (!target.capabilities(targetLoc).write) {
      throw new Error(`Cannot write to ${target.label(targetLoc)}.`);
    }
    if (move && source.kind === 'jes') {
      // JES deletes whole jobs, never a spool file, so a move would copy
      // everything and then fail at every delete.
      throw new UserFacingError(
        'Job output can be copied, not moved.',
        'F5 copies it; F8 purges the job afterwards.',
      );
    }
    if (move && !source.capabilities(sourceLoc).delete) {
      throw new UserFacingError(`Nothing can be deleted in ${source.label(sourceLoc)}, so nothing can be moved from it.`);
    }

    // The codepage the user picked becomes the default for next time. Failing to
    // save a preference is worth saying out loud, but never worth stopping the
    // transfer that is already under way.
    settings.rememberCodepage(options.codepage).catch((err: unknown) => {
      const { message } = describeError(err);
      this.post({
        type: 'error', pane: from,
        message: `The codepage ${options.codepage} could not be saved as the default: ${message}`,
      });
    });

    const plan = await planCopy({
      source, sourceLoc, target, targetLoc,
      entries: entryIds.map((id) => this.entry(from, id)),
      options, move, binaryExtensions: settings.binaryExtensions(),
      ask: (name, where, many) => askConflict(name, target.label(where), many),
      allocate: (name, _where, file) => this.askAllocation(name, file, move),
      signal: new AbortController().signal,
    });
    if (plan.problems.length > 0) {
      const count = plan.problems.length;
      const message = `${count} item${count === 1 ? ' was' : 's were'} left out of the ${move ? 'move' : 'copy'}`;
      if (move) {
        // The source pane lists itself again as each file goes, which would
        // wipe this off its footer before anyone had read it.
        warnLasting(message, plan.problems);
      } else {
        this.post({ type: 'error', pane: from, message: `${message}.`, detail: plan.problems.join('\n') });
      }
    }
    // The new folders are there already; the files arrive as the queue runs.
    if (plan.foldersMade > 0) this.refreshSoon(to);
    const finished = this.queue.enqueue(plan.requests);
    if (plan.moved.length > 0) void finished.then(() => this.removeMoved(source, plan.moved));
  }

  /**
   * The F7 dialog in the webview, filled in for a file a copy is about to
   * allocate a data set for, and the answer: the same dialog the user knows,
   * with the same fields, rather than a second way of describing a data set.
   */
  private askAllocation(name: string, file: NewFile, move: boolean): Promise<DatasetSpec | undefined> {
    const id = randomBytes(8).toString('hex');
    return new Promise((resolve) => {
      this.allocations.set(id, resolve);
      this.post({ type: 'allocate', id, name, move, spec: file.dataset, note: file.ask ?? '' });
    });
  }

  /**
   * Deletes the source folders a move has emptied, once its transfers are
   * over, and says which were kept. Not awaited by F6: the transfers can take
   * minutes, and the panel has to go on answering in the meantime.
   *
   * Said in a notification rather than the pane's footer: it comes when the
   * move is over, which may be long after F6, and the panes list themselves
   * again right after it, which clears a footer.
   */
  private async removeMoved(source: PaneProvider, moved: MovedFolder[]): Promise<void> {
    try {
      const kept = await removeMovedFolders(source, moved, new AbortController().signal);
      if (kept.length > 0) {
        const names = kept.map((line) => line.slice(0, line.indexOf(':')));
        warnLasting(
          `${kept.length} folder${kept.length === 1 ? ' was' : 's were'} not moved in full, and kept: `
            + `${names.slice(0, 3).join(', ')}${names.length > 3 ? ', …' : ''}`,
          kept,
        );
      }
    } catch (err) {
      const { message, detail } = describeError(err);
      warnLasting(`The move could not finish: ${message}`, detail ? [detail] : []);
    } finally {
      for (const pane of ['left', 'right'] as PaneId[]) {
        if (moved.some((m) => sameLocation(this.panes[pane].location, m.parentLoc))) this.refreshSoon(pane);
      }
    }
  }

  /**
   * Re-lists the panes a finished transfer touched. By location rather than by
   * pane: a file copied three folders down changes nothing either pane shows,
   * unless one of them is standing in that folder.
   */
  private onTransferFinished(job: TransferRequest): void {
    for (const pane of ['left', 'right'] as PaneId[]) {
      const here = this.panes[pane].location;
      if (sameLocation(here, job.targetLoc) || (job.move && sameLocation(here, job.sourceLoc))) {
        this.refreshSoon(pane);
      }
    }
  }

  /**
   * Lists `pane` again shortly, once for however many asked in the meantime.
   * A pending one is left to run rather than pushed back: a long copy of small
   * files would otherwise keep the pane unchanged until the very end.
   */
  private refreshSoon(pane: PaneId): void {
    if (this.refreshTimers[pane]) return;
    this.refreshTimers[pane] = setTimeout(() => {
      this.refreshTimers[pane] = undefined;
      void this.refresh(pane);
    }, REFRESH_MS);
  }

  /**
   * Alt+F7 below where `pane` is standing. Hits and progress go to the dialog
   * in batches a few times a second; the last message carries `done`.
   */
  private startSearch(pane: PaneId, id: string, query: SearchQuery): void {
    const stop = new AbortController();
    this.searches.set(id, stop);
    const provider = this.provider(pane);
    const root = this.panes[pane].location;
    const started = performance.now();
    log.info(`Search below ${root.kind}:${root.profile || '-'}:${root.path || '/'}`
      + ` for names '${query.names || '*'}'${query.text ? ` containing '${query.text}'` : ''}`);

    let hits: SearchHitDto[] = [];
    let found = 0;
    let progress = { folders: 0, files: 0, current: '' };
    let timer: NodeJS.Timeout | undefined;
    const flush = () => {
      timer = undefined;
      const batch = hits;
      hits = [];
      this.post({ type: 'search', id, hits: batch, ...progress });
    };
    const soon = () => { timer ??= setTimeout(flush, SEARCH_REPORT_MS); };

    void search({
      provider, root, query,
      // Read as F3 reads, except that the binary list decides what is text:
      // a search for words in a load module finds nothing worth showing.
      options: { ...settings.transferDefaults(), mode: 'auto' },
      binaryExtensions: settings.binaryExtensions(),
      concurrency: settings.concurrency(),
      signal: stop.signal,
      onHit: (hit) => { hits.push(hit); found += 1; soon(); },
      onProgress: (folders, files, current) => { progress = { folders, files, current }; soon(); },
    }).catch((err: unknown) => ({ stopped: false, notes: [describeError(err).message] }))
      .then((outcome) => {
        clearTimeout(timer);
        this.searches.delete(id);
        this.post({ type: 'search', id, hits, folders: progress.folders, files: progress.files, done: outcome });
        log.info(`Search ${outcome.stopped ? 'stopped' : 'finished'}: ${found} found in ${progress.folders} folders`
          + ` and ${progress.files} files, ${Math.round(performance.now() - started)} ms`,
        outcome.notes.join('\n') || undefined);
      });
  }

  private async remove(pane: PaneId, entryIds: string[]): Promise<void> {
    // Settled before asking: a submit in the other pane can move this one while
    // the question is up, and the answer is about what the question showed.
    const provider = this.provider(pane);
    const { location } = this.panes[pane];
    const entries = entryIds.map((id) => this.entry(pane, id));
    if (settings.confirmDelete()) {
      const what = entries.length === 1
        ? entries[0]!.dto.name
        : `${entries.length} items`;
      const answer = await vscode.window.showWarningMessage(
        `Delete ${what} in ${provider.label(location)}?`,
        { modal: true, detail: 'This cannot be undone.' }, 'Delete',
      );
      if (answer !== 'Delete') return;
    }
    try {
      await provider.remove(location, entries);
    } finally {
      // Also when it stopped halfway: what went before that is gone, and a row
      // still showing it would be deleted again, or trusted to be there.
      const here = (['left', 'right'] as PaneId[]).filter((p) => sameLocation(this.panes[p].location, location));
      await Promise.all(here.map((p) => this.refresh(p)));
    }
  }

  private async submit(pane: PaneId, entryIds: string[]): Promise<void> {
    const provider = this.provider(pane);
    if (!provider.submit) throw new Error('Nothing can be submitted from here.');
    const ids = await provider.submit(
      this.panes[pane].location, entryIds.map((id) => this.entry(pane, id)),
    );
    const other: PaneId = pane === 'left' ? 'right' : 'left';
    void vscode.window.showInformationMessage(`Submitted: ${ids.join(', ')}`);

    // Point the other pane at the job queue so the result is one glance away.
    this.goTo(other, { kind: 'jes', profile: this.panes[pane].location.profile, path: '' });
    await this.refresh(other);
  }

  private async compare(leftEntryId: string, rightEntryId: string): Promise<void> {
    const left = this.compareSide('left', leftEntryId);
    const right = this.compareSide('right', rightEntryId);
    await vscode.commands.executeCommand(
      'vscode.diff', left.uri, right.uri, `${left.label} ↔ ${right.label}`,
    );
  }

  /**
   * Alt+F3: the records of the row under the cursor, laid out by a copybook.
   *
   * The copybook is the file under the cursor in the other pane — a member of
   * the copy library, or a .cpy on disk — which is how F10 and F5 already read
   * the two panes. Once it has been used for a data set it is remembered, so
   * the next Alt+F3 on that data set needs nothing in the other pane.
   */
  private async viewWithCopybook(pane: PaneId, entryId: string, copybookEntryId: string | undefined): Promise<void> {
    const location = this.panes[pane].location;
    const provider = this.provider(pane);
    const entry = this.entry(pane, entryId);
    if (location.kind === 'jes') {
      throw new UserFacingError(
        'Spool output has no records for a copybook to lay out.',
        'Alt+F3 is for a data set or a file whose records a copybook describes.',
      );
    }
    if (entry.dto.kind === 'dir') {
      throw new UserFacingError(`'${entry.dto.name}' is a folder. Alt+F3 lays out the records of a data set or a file.`);
    }
    if (provider.describe(location, entry).offline) {
      throw new UserFacingError(
        `'${entry.dto.name}' is migrated — recall it first.`,
        'Enter on it offers to, and so does `recall` on the command line.',
      );
    }
    const codepage = settings.ebcdicCodepage();
    if (!isEbcdicCodepage(codepage)) {
      throw new UserFacingError(
        `Alt+F3 decodes the records itself, and ${codepage} is not an EBCDIC page it can decode with.`,
        "Set 'mc.view.ebcdicCodepage' to the page the data is in — IBM-277 or IBM-1142 in Denmark.",
      );
    }

    const recfm = provider.recordFormat?.(location, entry)?.toUpperCase();
    if (recfm?.startsWith('U')) {
      throw new UserFacingError(
        `${entry.dto.id} has undefined-length records (RECFM=U) — a load library, usually.`,
        'There are no records of a fixed length for a copybook to lay out. Shift+F3 shows the bytes.',
      );
    }

    const key = copybookKey(location, entry.dto.id);
    const remembered = this.rememberedCopybooks();
    let source: CopybookRef;
    let copybookEntry: Entry;
    if (copybookEntryId) {
      const other: PaneId = pane === 'left' ? 'right' : 'left';
      const otherLocation = this.panes[other].location;
      copybookEntry = this.entry(other, copybookEntryId);
      source = {
        location: otherLocation,
        entryId: copybookEntryId,
        name: this.provider(other).describe(otherLocation, copybookEntry).name,
      };
    } else {
      const last = remembered[key];
      if (!last) {
        throw new UserFacingError(
          'Which copybook? Put the cursor on it in the other pane, then press Alt+F3 again.',
          'The copybook is the file the other pane\'s cursor is on: a member of the copy library, '
          + 'or a .cpy file on disk. Once used for this data set it is remembered, and Alt+F3 '
          + 'with the other pane on \'..\' uses it again.',
        );
      }
      source = last;
      copybookEntry = await this.findEntry(last);
    }

    const signal = new AbortController().signal;
    const copybookProvider = this.providers.get(source.location.kind);
    const text = (await copybookProvider.read(
      source.location, copybookEntry, { ...settings.transferDefaults(), mode: 'text' }, signal,
    )).toString('utf8');
    let layouts: Layout[];
    try {
      layouts = parseCopybook(text, source.name.replace(/\.[^.]*$/, ''));
    } catch (err) {
      if (err instanceof UserFacingError) {
        throw new UserFacingError(`${source.name} is not a copybook Alt+F3 can read. ${err.message}`, err.detail);
      }
      throw err;
    }

    const notes: string[] = [];
    let records: Records;
    if (provider.readRecords) {
      records = await provider.readRecords(location, entry, signal);
    } else {
      // A file on disk or in USS has no records of its own. One sent down with
      // FTP's SITE RDW still has the length z/OS kept in front of each; any
      // other is cut at the copybook's length, as if it came from records that long.
      const bytes = await provider.read(location, entry, { ...settings.transferDefaults(), mode: 'binary' }, signal);
      const rdw = rdwRecords(bytes);
      if (rdw && rdw.count > 0) {
        records = rdw;
        notes.push(`${entry.dto.name} has a record descriptor word in front of each record, and is split on those.`);
      } else {
        const length = Math.max(1, ...layouts.map((l) => l.size));
        records = fixedRecords(bytes, length);
        notes.push(`${entry.dto.name} has no records of its own, so it is cut every ${length} bytes — the copybook's length.`);
      }
      if (looksLikeText(bytes)) {
        notes.push('These bytes look like ASCII text, not EBCDIC: a file converted on its way down shows as nonsense here.');
      }
    }
    if (!records.varying && records.count > 1 && records.length(records.count - 1) !== records.length(0)) {
      notes.push(`The last record is ${records.length(records.count - 1)} bytes, not ${records.length(0)}.`);
    }
    const lrecl = provider.recordLength?.(location, entry);

    const copybookId = `${source.location.kind}|${source.location.profile}|${source.entryId}`;
    CopybookPanel.show({
      extensionUri: this.context.extensionUri,
      state: this.context.globalState,
      key: `${key}|${copybookId}`,
      copybookKey: copybookId,
    }, {
      // A member by its whole name; a file by its own, not its path.
      dataName: location.kind === 'ds' ? entry.dto.id : entry.dto.name,
      copybookName: source.name,
      records,
      shape: recfm && lrecl ? `${recfm} ${lrecl}` : '',
      notes,
      layouts,
      codepage,
      source: withoutTemplate(text),
      shared: readTemplateFile(text),
    });

    // Remembered last, once it has worked: a copybook that did not parse is not
    // one to fall back on next time. Re-inserted so the order is most recent last.
    const { [key]: _old, ...rest } = remembered;
    const kept = Object.entries({ ...rest, [key]: source }).slice(-COPYBOOKS_KEPT);
    await this.context.globalState.update(COPYBOOKS, Object.fromEntries(kept));
  }

  private rememberedCopybooks(): Record<string, CopybookRef> {
    const stored = this.context.globalState.get<unknown>(COPYBOOKS);
    if (!stored || typeof stored !== 'object') return {};
    const out: Record<string, CopybookRef> = {};
    for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
      const ref = value as Partial<CopybookRef> | undefined;
      if (ref && typeof ref.entryId === 'string' && typeof ref.name === 'string'
        && ref.location && typeof ref.location.kind === 'string' && typeof ref.location.path === 'string') {
        out[key] = { location: { kind: ref.location.kind, profile: ref.location.profile ?? '', path: ref.location.path }, entryId: ref.entryId, name: ref.name };
      }
    }
    return out;
  }

  /** A remembered copybook's row, listed afresh: the pane it came from has moved on. */
  private async findEntry(ref: CopybookRef): Promise<Entry> {
    const entry = await findEntry(
      this.providers.get(ref.location.kind), ref.location, ref.entryId, new AbortController().signal,
    );
    if (!entry) {
      throw new UserFacingError(
        `The copybook last used for this, ${ref.name}, is not there any more.`,
        'Put the cursor on the copybook in the other pane and press Alt+F3 again.',
      );
    }
    return entry;
  }

  /**
   * One half of the diff.
   *
   * A local file is diffed as the file it is rather than through the bridge:
   * `file:` gives VS Code the real document, so the diff is editable and does
   * not cost a listing of the whole directory just to find one row again.
   */
  private compareSide(pane: PaneId, entryId: string): { uri: vscode.Uri; label: string } {
    const location = this.panes[pane].location;
    const provider = this.provider(pane);
    const entry = this.entry(pane, entryId);
    if (entry.dto.kind === 'dir') {
      throw new UserFacingError(
        `'${entry.dto.name}' is a folder — F10 compares two files.`,
      );
    }
    if (provider.describe(location, entry).offline) {
      throw new UserFacingError(
        `'${entry.dto.name}' is migrated — recall it first.`,
        'Enter on it offers to, and so does `recall` on the command line.',
      );
    }
    const name = provider.describe(location, entry).name;
    return {
      uri: location.kind === 'local'
        ? vscode.Uri.file(entryId)
        : EditorBridge.uri(location, entryId, name, 'view'),
      label: `${provider.label(location)}: ${name}`,
    };
  }

  /**
   * The command line under the panes. Only the verbs that have a real
   * equivalent are wired; anything else is refused rather than guessed at.
   */
  private async runCommandLine(pane: PaneId, line: string): Promise<void> {
    if (line.trim().startsWith('/')) {
      // SDSF's way of giving a console command, which is what the fingers know.
      await this.runConsole(pane, line.trim().slice(1).trim(), line.trim());
      return;
    }
    const [verb, ...rest] = line.trim().split(/\s+/);
    const argument = rest.join(' ');
    switch ((verb ?? '').toLowerCase()) {
      case '':
        return;
      case 'cd': {
        const provider = this.provider(pane);
        const from = this.panes[pane].location;
        const { location, cursor } = provider.resolve
          ? await provider.resolve(from, argument)
          : { location: { ...from, path: argument }, cursor: undefined };
        this.goTo(pane, location);
        if (cursor) {
          // A member or a sequential data set: the listing it is in, standing on it.
          const state = this.panes[pane];
          state.restore = cursor;
          state.cursor = cursor;
        }
        await this.refresh(pane);
        return;
      }
      case 'submit': {
        const entry = this.panes[pane].entries.find(
          (e) => e.dto.name.toUpperCase() === argument.toUpperCase(),
        );
        if (!entry) throw new Error(`'${argument}' is not in the pane.`);
        await this.submit(pane, [entry.dto.id]);
        return;
      }
      case 'refresh':
        await this.refresh(pane);
        return;
      case 'l':
      case 'locate': {
        // ISPF's L in a member or data set list, asked of the host: a library
        // of thousands of members is listed a page at a time, and the one
        // wanted is seldom on the first.
        const state = this.panes[pane];
        if (argument) {
          const provider = this.provider(pane);
          if (!provider.locate) {
            throw new UserFacingError('l works in a data set pane.', 'Ctrl+S narrows the rows listed here.');
          }
          state.locate = await provider.locate(state.location, argument);
        } else {
          // On its own: the whole of it again, from the top.
          state.locate = undefined;
        }
        await this.refresh(pane, true);
        return;
      }
      case 'history':
        if (!argument) {
          this.post({ type: 'showHistory' });
          return;
        }
        if (argument.toLowerCase() !== 'clear') {
          throw new UserFacingError(`'history ${argument}' is not a history command.`, '`history` lists the commands kept; `history clear` forgets them.');
        }
        this.setCommandHistory([]);
        return;
      case 'recall':
      case 'hrecall': {
        // TSO's name for it works too, since that is what the fingers know.
        const entry = this.panes[pane].entries.find(
          (e) => e.dto.name.toUpperCase() === argument.replace(/'/g, '').toUpperCase(),
        );
        if (!entry) throw new Error(`'${argument}' is not in the pane.`);
        const provider = this.provider(pane);
        if (!provider.describe(this.panes[pane].location, entry).offline) {
          throw new UserFacingError(`${entry.dto.name} is not migrated.`);
        }
        this.recallInBackground(pane, entry);
        return;
      }
      case 'tso':
        await this.runTso(pane, argument);
        return;
      case 'console':
        await this.runConsole(pane, argument, line.trim());
        return;
      default:
        throw new Error(`Unknown command '${verb}'. Known commands: cd, l (locate), submit, recall, refresh, history, tso, console (or /).`);
    }
  }

  /**
   * `console <command>`, or `/<command>` as in SDSF: one operator command
   * through z/OSMF's console service, on the host the pane is on. RSE API has
   * no console, so a pane on an rse profile is told to use a zosmf one. Written to
   * an Output channel of its own as the messages come in, the way `tso` is.
   *
   * Nothing asks first, whatever the command — the console's own authority
   * decides what the user may do, as it would at any other console — but the
   * echo names the profile, and a USS path typed with no `cd` in front is
   * refused rather than sent off as a command.
   */
  private async runConsole(pane: PaneId, command: string, typed: string): Promise<void> {
    if (!command) throw new UserFacingError('console needs a command, as in: console D IPLINFO — or /D IPLINFO');
    if (typed.startsWith('/') && /^\/\S*\//.test(typed)) {
      throw new UserFacingError(
        `'${typed.split(/\s+/)[0]}' looks like a path, not a console command.`,
        `cd ${typed} goes there; a console command is / and the command, as in /D T.`,
      );
    }
    const { profile, host } = await this.commandHost(pane);
    const output = this.consoleOutput();
    output.appendLine(`${profile || host.session.ISession.hostname}> ${command}`);
    output.show(true);
    try {
      await this.sessions.console(host.session, () => host.console(command, (lines) => {
        for (const line of lines) output.appendLine(line);
      }));
    } catch (err) {
      output.appendLine(`*** ${describeError(err).message}`);
      throw err;
    } finally {
      output.appendLine('');
    }
  }

  /**
   * `tso <command>`: one command through z/OSMF's TSO service or RSE API's,
   * on the host and profile the pane is on. The answer goes to an Output channel of its own, brought
   * forward without taking the keyboard from the command line, so the next
   * command can be typed straight away.
   */
  private async runTso(pane: PaneId, command: string): Promise<void> {
    if (!command) throw new UserFacingError('tso needs a command, as in: tso LISTCAT LEVEL(IBMUSER)');
    const { profile, host } = await this.commandHost(pane);
    const output = this.tsoOutput();
    // Which host it went to is part of the answer: TEST and PROD look alike.
    output.appendLine(`${profile || host.session.ISession.hostname}> ${command}`);
    output.show(true);
    try {
      const reply = await this.sessions.tso(host.session, () => host.tso(command));
      for (const line of reply.lines) output.appendLine(line);
      if (reply.waiting) {
        throw new UserFacingError(
          `${command.split(/\s+/)[0]!.toUpperCase()} stopped to ask for something, and mc cannot answer TSO prompts.`,
          'Give the command everything it needs on the one line.',
        );
      }
    } catch (err) {
      // The channel is the record of the session, so it gets the failure too.
      output.appendLine(`*** ${describeError(err).message}`);
      throw err;
    } finally {
      output.appendLine('');
    }
  }

  /**
   * The profile a host command goes to: the active pane's, or the other
   * pane's when the active one is on the local disk. With both on the local
   * disk, the default profile. Through that pane's way in — z/OSMF or RSE
   * API, whichever its profile is.
   */
  private async commandHost(pane: PaneId): Promise<{ profile: string; host: ZosHost }> {
    const other: PaneId = pane === 'left' ? 'right' : 'left';
    // A queue manager is no z/OS host to send commands to.
    const remote = [pane, other].map((p) => this.panes[p].location).find((l) => l.kind !== 'local' && l.kind !== 'mq');
    const profile = remote?.profile ?? '';
    return { profile, host: await this.sessions.host(remote?.kind ?? 'ds', profile) };
  }

  private consoleOutput(): vscode.OutputChannel {
    if (!consoleChannel) {
      consoleChannel = vscode.window.createOutputChannel('Mainframe Commander: Console');
      this.context.subscriptions.push(consoleChannel);
    }
    return consoleChannel;
  }

  private tsoOutput(): vscode.OutputChannel {
    if (!tsoChannel) {
      tsoChannel = vscode.window.createOutputChannel('Mainframe Commander: TSO');
      this.context.subscriptions.push(tsoChannel);
    }
    return tsoChannel;
  }

  private scheduleJesRefresh(): void {
    const seconds = settings.jesRefreshSeconds();
    if (seconds <= 0) return;
    this.jesTimer = setInterval(() => {
      if (!this.panel.visible) return;
      for (const pane of ['left', 'right'] as PaneId[]) {
        const { location, inFlight } = this.panes[pane];
        // A refresh aborts the one before it, so a queue that takes longer to
        // list than the interval would never be shown.
        if (location.kind === 'jes' && !inFlight) void this.refresh(pane);
      }
    }, seconds * 1000);
  }

  /* ---------------------------------------------------------------- */
  /* plumbing                                                          */
  /* ---------------------------------------------------------------- */

  private provider(pane: PaneId): PaneProvider {
    return this.providers.get(this.panes[pane].location.kind);
  }

  private entry(pane: PaneId, entryId: string): Entry {
    const entry = this.panes[pane].entries.find((e) => e.dto.id === entryId);
    if (!entry) throw new Error('That row no longer exists — the pane has been refreshed.');
    return entry;
  }

  private post(message: HostMessage): void {
    // Everything the user is told went wrong, with the detail the status bar
    // only shows on hover — the log is where it is still there afterwards.
    if (message.type === 'error') log.error(message.message, message.detail);
    void this.panel.webview.postMessage(message);
  }

  private html(): string {
    const webview = this.panel.webview;
    const asset = (file: string) => webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', file),
    );
    const nonce = nonceOf(16);
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';
  style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};
  img-src ${webview.cspSource};">
<link rel="stylesheet" href="${asset('style.css')}">
<title>Mainframe Commander</title>
</head>
<body data-theme="${settings.theme()}">
<div id="app"></div>
<script type="module" nonce="${nonce}" src="${asset('index.js')}"></script>
</body>
</html>`;
  }
}


/**
 * A warning that stays until it is dismissed, with the particulars — one line
 * each, too many for a notification — in the log, which its button opens.
 */
function warnLasting(message: string, lines: string[]): void {
  log.warn(message, lines.join('\n') || undefined);
  void vscode.window.showWarningMessage(`${message}.`, ...(lines.length > 0 ? ['Show Log'] : []))
    .then((answer) => { if (answer) void vscode.commands.executeCommand('mc.showLog'); });
}

/**
 * The overwrite question. With more than one thing being copied, it also
 * offers to answer for the rest — a folder of 200 files that are mostly there
 * already is otherwise 200 dialogs.
 */
async function askConflict(name: string, where: string, many: boolean): Promise<ConflictAnswer | undefined> {
  const choices = many ? ['Overwrite', 'Skip', 'Overwrite All', 'Skip All'] : ['Overwrite', 'Skip'];
  const answer = await vscode.window.showWarningMessage(
    `${name} already exists in ${where}.`, { modal: true }, ...choices,
  );
  switch (answer) {
    case 'Overwrite': return { answer: 'overwrite', all: false };
    case 'Skip': return { answer: 'skip', all: false };
    case 'Overwrite All': return { answer: 'overwrite', all: true };
    case 'Skip All': return { answer: 'skip', all: true };
    default: return undefined;
  }
}

/**
 * A CSP nonce has to be unguessable, so it comes from the CSPRNG rather than
 * from `Math.random()` — which is seeded predictably and is not a security
 * primitive. 16 bytes is the amount the CSP spec asks for; base64 keeps it to
 * source-expression characters.
 */
/**
 * The MQ world is new, and has been tried against a test queue manager far
 * more than against real ones: said, once, before a pane first opens on it.
 * Browsing changes nothing on a queue; what does is named, so that it is
 * done on production data knowingly or not at all.
 */
async function warnAboutMq(): Promise<boolean> {
  const understood = 'I Understand';
  const answer = await vscode.window.showWarningMessage(
    'The MQ world is new, and has not been tested enough yet.',
    {
      modal: true,
      detail: 'Try it against a test queue manager first, and be careful on one that holds production data. '
        + 'Looking changes nothing: the queue list, the message list and F3 only browse. '
        + 'What does change a queue manager\'s data is F5 and F6, which put messages; F6 and F8, which take them '
        + 'off their queue for good; and F4, which gets a message and puts it back with new properties.\n\n'
        + 'This is asked once. Cancel goes back to where the pane was.',
    },
    understood,
  );
  return answer === understood;
}

function nonceOf(bytes: number): string {
  return randomBytes(bytes).toString('base64');
}

/**
 * What a remembered copybook is filed under: the data's world, profile and
 * name. A generation of a GDG is filed under the whole group — tomorrow's
 * G0043V00 has the same layout as today's G0042V00.
 */
function copybookKey(location: PaneLocation, name: string): string {
  return `${location.kind}|${location.profile}|${name.replace(/\.G\d{4}V\d{2}$/i, '.G*')}`;
}

/** A place with nothing to show and nothing to be done there, for a listing that failed. */
function emptyListing(location: PaneLocation): ListingDto {
  return {
    location,
    title: location.path,
    columns: [],
    entries: [],
    status: '',
    truncated: false,
    capabilities: { write: false, delete: false, rename: false, create: false, submit: false },
  };
}

/** What the webview starts a copy with, and whether it asks first. */
function transferSettings(): { defaults: TransferOptions; codepages: string[]; skipDialog: boolean } {
  return {
    defaults: settings.transferDefaults(), codepages: settings.codepages(), skipDialog: settings.skipDialog(),
  };
}

export function transferDefaults(): TransferOptions {
  return settings.transferDefaults();
}

export type { TransferJobDto };
