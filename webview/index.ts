import type {
  EntryDto, FavouriteDto, HostMessage, PaneId, PaneLocation, ProfileDto,
  SearchQuery, TransferJobDto, TransferOptions,
} from '../src/shared/protocol';
import { Pane } from './pane';
import { Dispatcher, type Action } from './keymap';
import {
  datasetDialog, favouritesDialog, filterDialog, helpDialog, historyDialog, modalOpen, prompt, transferDialog,
} from './dialogs';
import { withCommand } from '../src/shared/commandHistory';
import { setHostWorking, setTransfersRunning } from './progress';
import { searchDialog, searchUpdate } from './search';
import { send } from './vscode';

const FKEYS: [key: string, label: string, hint?: string][] = [
  ['F1', 'Help', 'Every shortcut there is — including the ones this bar has no room for'],
  ['F2', 'Refresh', 'Saving a member in the editor refreshes the pane on its own'],
  ['F3', 'View', 'Shift+F3 shows the raw bytes decoded as EBCDIC'],
  ['F4', 'Edit'],
  ['F5', 'Copy', 'Shift+F5 copies without the dialog'],
  ['F6', 'Move', 'Shift+F6 renames in place'],
  ['F7', 'Create'], ['F8', 'Delete'], ['F9', 'Submit'], ['F10', 'Compare'],
];

class App {
  private readonly panes: Record<PaneId, Pane>;
  private active: PaneId = 'left';
  private defaults: TransferOptions = {
    mode: 'auto', codepage: 'IBM-277', longLines: 'abort', onConflict: 'ask', destination: '*',
  };
  private codepages: string[] = [];
  private profiles: ProfileDto[] = [];
  private favourites: FavouriteDto[] = [];
  /** The last Alt+F7, which the next one opens with. For the session only. */
  private lastSearch: SearchQuery = { names: '', text: '', caseSensitive: false, subfolders: true };
  private filterMode = false;
  private filterText = '';
  private pendingCursor: Partial<Record<PaneId, { location: PaneLocation; entryId: string }>> = {};
  private cursorTimer = 0;

  private readonly commandInput = document.createElement('input');
  /** The commands kept, oldest first, and where ↑/↓ stand in them: `length` is the line being typed. */
  private history: string[] = [];
  private historyAt = 0;
  /** What was on the line before the first ↑, for ↓ to come back to. */
  private draft = '';
  private readonly promptLabel = document.createElement('span');
  private readonly statusBar = document.createElement('div');
  private readonly dispatcher = new Dispatcher((action) => void this.run(action));

  constructor(root: HTMLElement) {
    this.panes = {
      left: this.makePane('left'),
      right: this.makePane('right'),
    };

    const panes = document.createElement('div');
    panes.className = 'panes';
    panes.append(this.panes.left.element, this.panes.right.element);

    root.append(panes, this.commandLine(), this.fkeyBar(), this.statusBar);
    this.statusBar.className = 'statusbar';
    this.setActive('left');

    window.addEventListener('keydown', (event) => {
      // A dialog handles its own keys, including the Escape that closes it.
      if (modalOpen()) return;
      if (this.filterMode) return this.handleFilterKey(event);
      if (document.activeElement === this.commandInput && event.key !== 'Escape') return;
      this.dispatcher.fromEvent(event);
    });
    window.addEventListener('message', (event: MessageEvent<HostMessage>) => this.receive(event.data));
    // VS Code focuses the webview's iframe when the panel opens or is tabbed
    // back to, but leaves the focus inside it on <body> — where keydown does
    // fire, but a click is still needed after any dialog or editor took it.
    window.addEventListener('focus', () => this.focusActivePane());
    this.focusActivePane();
    send({ type: 'ready' });
  }

  private makePane(id: PaneId): Pane {
    return new Pane(id, {
      activate: (entry) => {
        this.setActive(id);
        send(entry.kind === 'up'
          ? { type: 'up', pane: id }
          : { type: 'enter', pane: id, entryId: entry.id });
      },
      focus: (pane) => this.setActive(pane),
      navigate: (location: PaneLocation) => send({ type: 'navigate', pane: id, location }),
      switchKind: (kind) => send({ type: 'switchKind', pane: id, kind }),
      cursorMoved: (pane, entryId) => this.rememberCursor(pane, entryId),
      editFilter: (pane) => {
        this.setActive(pane);
        void this.editFilter();
      },
    });
  }

  /**
   * Tells the host where the cursor is, so the next session starts there.
   *
   * Held back briefly because the cursor moves on every arrow key: someone
   * paging through a PDS with twenty thousand members would otherwise send a
   * message per keypress, and only the last one is worth anything.
   */
  private rememberCursor(pane: PaneId, entryId: string): void {
    // The location is captured now, not when the timer fires: by then the pane
    // may have moved on, and the row belongs to the listing it was read in.
    const location = this.panes[pane].location;
    if (!location) return;
    this.pendingCursor[pane] = { location, entryId };
    window.clearTimeout(this.cursorTimer);
    this.cursorTimer = window.setTimeout(() => {
      for (const [target, pending] of Object.entries(this.pendingCursor)) {
        if (pending) send({ type: 'cursor', pane: target as PaneId, ...pending });
      }
      this.pendingCursor = {};
    }, 400);
  }

  private commandLine(): HTMLElement {
    const row = document.createElement('div');
    row.className = 'cmdline';
    this.promptLabel.className = 'prompt';
    this.commandInput.spellcheck = false;
    this.commandInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        const line = this.commandInput.value;
        // Here as well as at the host, so ↑ straight after Enter already has it.
        this.setCommandHistory(withCommand(this.history, line, Infinity));
        send({ type: 'commandLine', pane: this.active, line });
        this.commandInput.value = '';
      } else if (event.key === 'Escape') {
        this.commandInput.blur();
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        this.browseHistory(event.key === 'ArrowUp' ? -1 : 1);
      }
    });
    // Typing makes what is on the line the thing to come back to with ↓.
    this.commandInput.addEventListener('input', () => { this.historyAt = this.history.length; });
    row.append(this.promptLabel, this.commandInput);
    return row;
  }

  /**
   * ↑ and ↓ on the command line, as in a shell: back through the commands kept,
   * and forward again to whatever was being typed before the first ↑.
   */
  private browseHistory(step: -1 | 1): void {
    const next = this.historyAt + step;
    if (next < 0 || next > this.history.length) return;
    if (this.historyAt === this.history.length) this.draft = this.commandInput.value;
    this.historyAt = next;
    this.putOnCommandLine(next === this.history.length ? this.draft : this.history[next] ?? '');
  }

  private setCommandHistory(lines: string[]): void {
    this.history = lines;
    this.historyAt = lines.length;
  }

  private putOnCommandLine(line: string): void {
    this.commandInput.value = line;
    this.commandInput.focus();
    this.commandInput.setSelectionRange(line.length, line.length);
  }

  /** `history`: the commands kept, newest first; the one picked goes on the line to run or change. */
  private async showHistory(): Promise<void> {
    const choice = await historyDialog([...this.history].reverse());
    if (choice?.type === 'clear') {
      send({ type: 'commandLine', pane: this.active, line: 'history clear' });
    } else if (choice?.type === 'pick') {
      this.historyAt = this.history.length;
      this.putOnCommandLine(choice.line);
    }
  }

  private fkeyBar(): HTMLElement {
    const bar = document.createElement('div');
    bar.className = 'fkeys';
    bar.append(...FKEYS.map(([key, label, hint]) => {
      const button = document.createElement('button');
      button.className = 'fk';
      button.innerHTML = `<b>${key}</b>${label}`;
      if (hint) button.title = hint;
      // Clicking the bar must not take the keyboard away from the pane —
      // otherwise the next Enter presses the button again.
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => this.dispatcher.fromHost(key));
      return button;
    }));
    return bar;
  }

  /* ---------------------------------------------------------------- */

  private receive(message: HostMessage): void {
    switch (message.type) {
      case 'init':
        this.defaults = message.defaults;
        this.codepages = message.codepages;
        this.profiles = message.profiles;
        for (const pane of ['left', 'right'] as PaneId[]) this.panes[pane].setProfiles(this.profiles);
        this.setFavourites(message.favourites);
        this.setCommandHistory(message.commandHistory);
        break;
      case 'commandHistory':
        this.setCommandHistory(message.lines);
        break;
      case 'showHistory':
        void this.showHistory();
        break;
      case 'favourites':
        this.setFavourites(message.favourites);
        break;
      case 'theme':
        document.body.dataset.theme = message.theme;
        break;
      case 'profiles':
        this.profiles = message.profiles;
        for (const pane of ['left', 'right'] as PaneId[]) this.panes[pane].setProfiles(this.profiles);
        break;
      case 'listing':
        this.panes[message.pane].setListing(message.listing);
        this.updatePrompt();
        break;
      case 'busy':
        this.panes[message.pane].setBusy(message.busy);
        break;
      case 'working':
        setHostWorking(message.working);
        break;
      case 'error':
        // A message with no pane comes from something that spans both — compare,
        // a cancelled transfer. Dropping those was how F10 could fail in silence;
        // the active pane is where the user pressed the key, so it is where the
        // answer belongs.
        this.panes[message.pane ?? this.active].setError(message.message, message.detail);
        break;
      case 'transfers':
        this.renderTransfers(message.jobs);
        break;
      case 'key':
        // VS Code keeps forwarding F-keys while a dialog is up; F6 on top of an
        // open move dialog must not open a second one.
        if (!modalOpen()) this.dispatcher.fromHost(message.key);
        break;
      case 'focus':
        this.focusActivePane();
        break;
      case 'search':
        searchUpdate(message);
        break;
      case 'allocate': {
        const { id, name, spec, note } = message;
        void datasetDialog(name, { spec, note }).then((answer) => {
          send({ type: 'allocated', id, spec: answer?.spec });
        });
        break;
      }
    }
  }

  private renderTransfers(jobs: TransferJobDto[]): void {
    const running = jobs.filter((job) => job.state === 'running' || job.state === 'queued');
    const failed = jobs.filter((job) => job.state === 'failed');
    // A transfer outlives the message that started it, so the queue is the one
    // that has to keep the pointer waiting for as long as bytes are moving.
    setTransfersRunning(running.length > 0);
    this.statusBar.replaceChildren();

    if (running.length > 0) {
      const first = running[0]!;
      const label = document.createElement('span');
      label.textContent = first.label;
      const bar = document.createElement('span');
      bar.className = 'prog';
      const fill = document.createElement('i');
      fill.style.width = `${Math.round((first.progress ?? 0) * 100)}%`;
      bar.append(fill);
      const count = document.createElement('span');
      count.textContent = `${jobs.length - running.length + 1} of ${jobs.length}`;
      this.statusBar.append(label, bar);
      if (first.bytes) {
        // A member or a spool file has no byte size to fill the bar against,
        // so the amount so far is the only sign that anything is moving.
        const moved = document.createElement('span');
        moved.textContent = formatBytes(first.bytes);
        this.statusBar.append(moved);
      }
      this.statusBar.append(count);
    }
    for (const job of failed) {
      const error = document.createElement('span');
      error.className = 'error';
      error.textContent = `${job.label}: ${job.error ?? 'failed'}`;
      this.statusBar.append(error);
    }
  }

  /* ---------------------------------------------------------------- */

  private async run(action: Action): Promise<void> {
    const pane = this.panes[this.active];
    const other: PaneId = this.active === 'left' ? 'right' : 'left';

    switch (action) {
      case 'up': return pane.moveCursor(-1);
      case 'down': return pane.moveCursor(1);
      case 'pageUp': return pane.moveCursor(-pane.pageSize);
      case 'pageDown': return pane.moveCursor(pane.pageSize);
      case 'home': return pane.setCursor(0);
      case 'end': return pane.setCursor(pane.entryCount - 1);
      case 'switchPane': return this.setActive(other);
      case 'mark': return pane.toggleMark();
      case 'markAll': return pane.markAll(false);
      case 'invertMark': return pane.markAll(true);
      case 'refresh': return send({ type: 'refresh', pane: this.active });
      case 'parent': return send({ type: 'up', pane: this.active });
      case 'cancel': return this.exitFilter();
      case 'nextView': {
        const location = pane.nextView;
        if (location) send({ type: 'navigate', pane: this.active, location });
        return;
      }
      case 'quickFilter': return this.enterFilter();
      case 'sortNext': return pane.sortByNextColumn();
      case 'sortReverse': return pane.reverseSort();
      case 'focusCommandLine': return this.commandInput.focus();
      case 'editFilter': return this.editFilter();
      case 'favourites': return this.showFavourites();
      case 'search': {
        const location = pane.location;
        if (!location) return;
        const where = [location.profile, location.path].filter(Boolean).join(' ') || 'here';
        const hit = await searchDialog(this.active, where, this.lastSearch, (query) => {
          this.lastSearch = query;
        });
        if (hit) send({ type: 'reveal', pane: this.active, location: hit.location, entryId: hit.entryId });
        return;
      }
      case 'help': {
        await helpDialog();
        return;
      }

      // Alt+1..5, on the pane the cursor is in, and the same thing as clicking
      // the tab: back to where the pane last was in that world, or to the top
      // of it when it is already there.
      case 'kindLocal': return pane.showKind('local');
      case 'kindDs': return pane.showKind('ds');
      case 'kindUss': return pane.showKind('uss');
      case 'kindJes': return pane.showKind('jes');
      case 'kindMq': return pane.showKind('mq');

      case 'enter': {
        const entry = pane.cursorEntry;
        if (!entry) return;
        return send(entry.kind === 'up'
          ? { type: 'up', pane: this.active }
          : { type: 'enter', pane: this.active, entryId: entry.id });
      }

      case 'view':
      case 'viewEbcdic':
      case 'edit': {
        const entry = pane.cursorEntry;
        if (!entry || entry.kind === 'up') return;
        const mode = action === 'view' ? 'view' : action === 'edit' ? 'edit' : 'ebcdic';
        return send({ type: 'open', pane: this.active, entryId: entry.id, mode });
      }

      case 'viewCopybook': {
        const entry = pane.cursorEntry;
        if (!entry || entry.kind === 'up') return;
        if (entry.kind === 'dir') {
          return pane.setError(`'${entry.name}' is a folder. Alt+F3 lays out the records of a data set or a file.`);
        }
        // The copybook is whatever file the other pane's cursor is on; on '..'
        // or a folder there is none, and the host falls back to the last one.
        const copybook = this.panes[other].cursorEntry;
        return send({
          type: 'viewCopybook', pane: this.active, entryId: entry.id,
          copybookEntryId: copybook && (copybook.kind === 'file' || copybook.kind === 'link') ? copybook.id : undefined,
        });
      }

      case 'copy':
      case 'copyNoDialog':
      case 'move': {
        const ids = pane.selectionIds;
        if (ids.length === 0) return;
        const target = this.panes[other].location;
        // A move always shows the dialog: it deletes, and the dialog is where
        // the user sees what and where to before it does.
        const options = action === 'copyNoDialog'
          ? this.defaults
          : await transferDialog(
            this.defaults, this.codepages, describeSelection(pane.selection),
            target?.profile || 'local disk', target?.kind === 'ds' ? target.path : '',
            action === 'move',
          );
        if (!options) return;
        // The host writes the pick to the settings; holding on to it here keeps
        // the next dialog in this session showing the same choice.
        this.defaults = { ...this.defaults, codepage: options.codepage };
        return send({ type: action === 'move' ? 'move' : 'copy', from: this.active, entryIds: ids, options });
      }

      case 'rename': {
        const entry = pane.cursorEntry;
        if (!entry || entry.kind === 'up') return;
        // A whole dataset gets the same TSO reading as an allocation, so the
        // suggestion is quoted: it is already the complete name.
        const location = pane.location;
        const dataset = location?.kind === 'ds' && isDatasetFilter(location.path);
        const current = entry.renameName ?? entry.name;
        const name = await prompt(
          `Rename ${current}`,
          dataset ? `'${current}'` : current,
          dataset ? 'Without apostrophes your user id goes in front as the first qualifier.' : '',
        );
        if (!name) return;
        return send({ type: 'rename', pane: this.active, entryId: entry.id, newName: name });
      }

      case 'create': {
        const location = pane.location;
        if (!location || pane.capabilities?.create === false) return;

        // F7 means three different things, and only one of them needs a form:
        // allocating a dataset is a decision about RECFM, LRECL and space that
        // cannot be undone afterwards. A member or a directory is just a name.
        if (location.kind === 'ds' && isDatasetFilter(location.path)) {
          const allocation = await datasetDialog(highLevelQualifier(location.path));
          if (!allocation) return;
          return send({
            type: 'create', pane: this.active,
            name: allocation.name, dataset: allocation.spec,
          });
        }
        const name = await prompt(
          location.kind === 'ds' ? 'Name of the new member' : 'Name of the new folder',
        );
        if (!name) return;
        return send({ type: 'create', pane: this.active, name });
      }

      case 'delete': {
        const ids = pane.selectionIds;
        if (ids.length > 0) send({ type: 'delete', pane: this.active, entryIds: ids });
        return;
      }

      case 'submit': {
        const ids = pane.selectionIds;
        if (ids.length > 0) send({ type: 'submit', pane: this.active, entryIds: ids });
        return;
      }

      case 'compare': {
        // F10 is the one key that reads both panes at once, so it is also the
        // one that can find nothing to do in the pane the user is not looking
        // at. Saying which side is wrong beats doing nothing.
        const left = this.panes.left.cursorEntry;
        const right = this.panes.right.cursorEntry;
        const refusal = uncomparable(left, 'left') ?? uncomparable(right, 'right');
        if (refusal) return pane.setError(refusal);
        send({ type: 'compare', leftEntryId: left!.id, rightEntryId: right!.id });
        return;
      }

      case 'swapPanes': {
        const left = this.panes.left.location;
        const right = this.panes.right.location;
        if (left && right) {
          send({ type: 'navigate', pane: 'left', location: right });
          send({ type: 'navigate', pane: 'right', location: left });
        }
        return;
      }
    }
  }

  /* ---- filter and saved views -------------------------------------- */

  /**
   * Ctrl+F, and a click on the path bar: the pane's filter as fields.
   *
   * Only the worlds that are a filter rather than a path declare one — on JES
   * that is owner, job name and queue, which is otherwise a `owner=…;prefix=…`
   * path to be typed out on the command line.
   */
  private async editFilter(): Promise<void> {
    const pane = this.panes[this.active];
    const spec = pane.filterSpec;
    if (!spec) {
      return pane.setError('There is nothing to filter here — Ctrl+F works on a JES pane.');
    }
    const values = await filterDialog(spec);
    if (values) send({ type: 'setFilter', pane: this.active, values });
  }

  /**
   * Ctrl+D: the saved views, and the offer to add the one on screen.
   *
   * The pane's own title is the suggested name — `JES2 · owner=SANJ · prefix=BK*`
   * says exactly what is being saved, and is worth editing down to 'My backups'.
   */
  private async showFavourites(): Promise<void> {
    const pane = this.panes[this.active];
    const location = pane.location;
    if (!location) return;
    const choice = await favouritesDialog(this.favourites, pane.title);
    if (!choice) return;
    if (choice.type === 'go') {
      send({ type: 'navigate', pane: this.active, location: choice.location });
    } else if (choice.type === 'save') {
      send({ type: 'saveFavourite', name: choice.name, location });
    } else {
      send({ type: 'removeFavourite', name: choice.name });
    }
  }

  private setFavourites(favourites: FavouriteDto[]): void {
    this.favourites = favourites;
    for (const pane of ['left', 'right'] as PaneId[]) this.panes[pane].setFavourites(favourites);
  }

  /* ---- quick filter ------------------------------------------------ */

  private enterFilter(): void {
    this.filterMode = true;
    this.filterText = '';
    document.body.classList.add('filtering');
  }

  private exitFilter(): void {
    if (!this.filterMode) return;
    this.filterMode = false;
    this.filterText = '';
    document.body.classList.remove('filtering');
    this.panes[this.active].setFilter('');
  }

  private handleFilterKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') return this.exitFilter();
    if (event.key === 'Enter') {
      this.filterMode = false;
      document.body.classList.remove('filtering');
      return;
    }
    if (event.key === 'Backspace') this.filterText = this.filterText.slice(0, -1);
    else if (event.key.length === 1) this.filterText += event.key;
    else return;
    event.preventDefault();
    this.panes[this.active].setFilter(this.filterText);
  }

  private setActive(pane: PaneId): void {
    this.active = pane;
    this.panes.left.setActive(pane === 'left');
    this.panes.right.setActive(pane === 'right');
    this.updatePrompt();
    this.focusActivePane();
  }

  /**
   * Hands the keyboard to the active pane — unless the user is already typing
   * somewhere on purpose, in which case taking focus would be the bug.
   */
  private focusActivePane(): void {
    if (modalOpen() || document.activeElement === this.commandInput) return;
    this.panes[this.active].focus();
  }

  private updatePrompt(): void {
    const location = this.panes[this.active].location;
    if (!location) return;
    const profile = location.profile || (location.kind === 'local' ? 'local' : 'default');
    this.promptLabel.textContent = `${profile}:${location.path || '/'}>`;
  }
}

/** Why F10 cannot use this row, or undefined when it can. */
function uncomparable(entry: EntryDto | undefined, side: 'left' | 'right'): string | undefined {
  if (!entry || entry.kind === 'up') {
    return `F10 compares the row the cursor is on in each pane — the ${side} one is on '..'.`;
  }
  if (entry.kind === 'dir') {
    return `'${entry.name}' in the ${side} pane is a folder. F10 compares two files.`;
  }
  return undefined;
}

/** Same rule as the provider's: a wildcard or an empty path is a filter. */
function isDatasetFilter(path: string): boolean {
  return path === '' || path.includes('*') || path.includes('%');
}

/**
 * What to put in the name field.
 *
 * The filter the pane is showing is nearly always the prefix the new dataset
 * belongs under, so `IBMUSER.PROD.*` offers `IBMUSER.PROD.` and the user types
 * the last qualifier. The opening apostrophe is TSO's: without it the host puts
 * the user's own high-level qualifier in front, which is right when the field is
 * empty and wrong when it already carries a full prefix.
 */
function highLevelQualifier(filter: string): string {
  const stem = filter.replace(/\.?[*%][^.]*$/, '').replace(/\.$/, '');
  return stem ? `'${stem}.` : '';
}

/** `1 file`, `3 folders`, `2 folders and 5 files`. */
function describeSelection(entries: EntryDto[]): string {
  const folders = entries.filter((entry) => entry.kind === 'dir').length;
  const files = entries.length - folders;
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  if (folders === 0) return count(files, 'file');
  if (files === 0) return count(folders, 'folder');
  return `${count(folders, 'folder')} and ${count(files, 'file')}`;
}

/** 1,234 B, 12.3 MB — binary units, as the transfer is measured in them. */
function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0
    ? `${value.toLocaleString('en-US')} B`
    : `${value.toFixed(1)} ${units[unit]}`;
}

new App(document.getElementById('app') as HTMLElement);
