import type {
  DatasetSpec, EntryDto, FavouriteDto, FilterDto, PaneLocation, TransferOptions,
} from '../src/shared/protocol';
import { isDatasetFilter, transferLengthError } from '../src/shared/protocol';
import { SHORTCUTS } from './keymap';

let openCount = 0;

/**
 * True while a dialog is up.
 *
 * The app listens for keys on `window` and calls preventDefault on everything
 * the keymap claims — Enter, Tab, Backspace, Space. A focused text field inside
 * a dialog would never see them, so the keymap has to stand down while a dialog
 * owns the keyboard.
 */
export function modalOpen(): boolean {
  return openCount > 0;
}

/**
 * Builds a modal, resolves with its result, and always cleans itself up.
 * `onClose` runs however it closes — a button, Escape or a click outside — for
 * a dialog with something of its own to stop.
 */
export function modal<T>(
  build: (resolve: (value: T | undefined) => void) => HTMLElement,
  onClose?: () => void,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    // Where the keyboard was, so closing the dialog gives it back to the pane
    // instead of dropping focus on <body>.
    const returnFocus = document.activeElement as HTMLElement | null;
    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    let done = false;
    const finish = (value: T | undefined) => {
      if (done) return;
      done = true;
      onClose?.();
      openCount -= 1;
      backdrop.remove();
      box.remove();
      returnFocus?.focus?.({ preventScroll: true });
      resolve(value);
    };
    const box = build(finish);
    box.classList.add('modal');
    backdrop.addEventListener('mousedown', () => finish(undefined));
    openCount += 1;
    document.body.append(backdrop, box);
    box.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') finish(undefined);
    });
    (box.querySelector('input, button') as HTMLElement | null)?.focus();
  });
}

export function prompt(title: string, value = '', hint = ''): Promise<string | undefined> {
  return modal<string>((resolve) => {
    const box = document.createElement('form');
    box.innerHTML = `
      <div class="mh">${escapeHtml(title)}</div>
      <div class="mb"><input class="field" type="text" spellcheck="false">
        ${hint ? `<p class="hint flush">${escapeHtml(hint)}</p>` : ''}</div>
      <div class="mf">
        <button type="button" class="btn" data-cancel>Cancel</button>
        <button type="submit" class="btn pri">OK</button>
      </div>`;
    const input = box.querySelector('input') as HTMLInputElement;
    input.value = value;
    box.querySelector('[data-cancel]')?.addEventListener('click', () => resolve(undefined));
    box.addEventListener('submit', (event) => {
      event.preventDefault();
      resolve(input.value.trim() || undefined);
    });
    return box;
  });
}

export function confirm(title: string, detail: string): Promise<boolean | undefined> {
  return modal<boolean>((resolve) => {
    const box = document.createElement('div');
    box.innerHTML = `
      <div class="mh">${escapeHtml(title)}</div>
      <div class="mb"><p>${escapeHtml(detail)}</p></div>
      <div class="mf">
        <button class="btn" data-no>Cancel</button>
        <button class="btn pri" data-yes>OK</button>
      </div>`;
    box.querySelector('[data-no]')?.addEventListener('click', () => resolve(undefined));
    box.querySelector('[data-yes]')?.addEventListener('click', () => resolve(true));
    return box;
  });
}

/**
 * Ctrl+F: the pane's filter as fields.
 *
 * Entirely driven by what the provider declared, so this one dialog is the JES
 * owner/prefix form without knowing that is what it is. The values come back
 * keyed by the same field ids.
 */
export function filterDialog(spec: FilterDto): Promise<Record<string, string> | undefined> {
  return modal<Record<string, string>>((resolve) => {
    const box = document.createElement('form');
    box.innerHTML = `
      <div class="mh">${escapeHtml(spec.title)}<span>Ctrl+F</span></div>
      <div class="mb">
        ${spec.fields.map((field) => `
          <label class="row"><span>${escapeHtml(field.label)}</span>
            ${field.choices
    ? `<select class="field" name="${escapeHtml(field.id)}">${field.choices.map((choice) => `
                  <option value="${escapeHtml(choice.value)}"${choice.value === field.value ? ' selected' : ''}>
                    ${escapeHtml(choice.label)}</option>`).join('')}</select>`
    : `<input class="field" name="${escapeHtml(field.id)}" spellcheck="false"
                 autocapitalize="off" value="${escapeHtml(field.value)}">`}</label>
          ${field.hint ? `<p class="hint">${escapeHtml(field.hint)}</p>` : ''}`).join('')}
      </div>
      <div class="mf">
        <button type="button" class="btn" data-cancel>Cancel</button>
        <button type="submit" class="btn pri">Show</button>
      </div>`;

    const form = box as HTMLFormElement;
    box.querySelector('[data-cancel]')?.addEventListener('click', () => resolve(undefined));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const data = new FormData(form);
      resolve(Object.fromEntries(
        spec.fields.map((field) => [field.id, String(data.get(field.id) ?? field.value)]),
      ));
    });
    // The field is nearly always being replaced rather than edited.
    queueMicrotask(() => (box.querySelector('input') as HTMLInputElement | null)?.select());
    return box;
  });
}

/**
 * F1: every shortcut there is, on one screen.
 *
 * The F-key bar along the bottom only has room for the nine keys it shows, and
 * the ones that are worth the most here — Ctrl+F, Ctrl+D, Alt+1..4 — are exactly
 * the ones it cannot show. There is nothing to fill in: the Close button holds
 * the keyboard, so Enter and Space close it as readily as Escape does.
 */
/**
 * The ubi.dk logo, at the foot of the left column — the column the F-key bar
 * starts the right-hand one after, which is what `break-after` in the CSS
 * holds it to. The image itself is in the stylesheet, so esbuild ships it.
 */
const BRAND = '<div class="brand" role="img" aria-label="ubi.dk — doing smart things the easy way"></div>';

export function helpDialog(): Promise<undefined> {
  return modal<undefined>((resolve) => {
    const box = document.createElement('div');
    box.className = 'help';
    box.innerHTML = `
      <div class="mh">Shortcuts<span>F1</span></div>
      <div class="mb"><div class="cols">
        ${SHORTCUTS.map((section) => `
          ${section.title === 'The F-key bar' ? BRAND : ''}
          <section>
            <h4>${escapeHtml(section.title)}</h4>
            <dl>${section.rows.map(([keys, what]) => `
              <dt>${escapeHtml(keys)}</dt><dd>${escapeHtml(what)}</dd>`).join('')}</dl>
            ${section.note ? `<p class="hint flush">${escapeHtml(section.note)}</p>` : ''}
          </section>`).join('')}
      </div></div>
      <div class="mf">
        <button class="btn pri" data-close>Close</button>
      </div>`;
    box.querySelector('[data-close]')?.addEventListener('click', () => resolve(undefined));
    return box;
  });
}

/** What Ctrl+D was closed with. */
export type FavouriteChoice =
  | { type: 'go'; location: PaneLocation }
  | { type: 'save'; name: string }
  | { type: 'remove'; name: string };

/**
 * Ctrl+D: the saved views, and the chance to add the one on screen.
 *
 * Every button closes the dialog. Removing two of them is therefore two trips —
 * which is the right trade for a list that is read far more often than it is
 * edited, and keeps the dialog free of any state of its own.
 */
export function favouritesDialog(
  favourites: FavouriteDto[], suggestedName: string,
): Promise<FavouriteChoice | undefined> {
  return modal<FavouriteChoice>((resolve) => {
    const box = document.createElement('form');
    box.className = 'favs';
    box.innerHTML = `
      <div class="mh">Saved views<span>Ctrl+D</span></div>
      <div class="mb">
        ${favourites.length === 0
    ? '<p class="hint flush">Nothing saved yet. Name what the pane is showing below and it turns up here — and as a tab in the pane header whenever you are in that world.</p>'
    : `<div class="favlist">${favourites.map((favourite, index) => `
            <div class="fav">
              <button type="button" class="favgo" data-go="${index}">
                <b>${escapeHtml(favourite.name)}</b>
                <i>${escapeHtml(describeLocation(favourite.location))}</i>
              </button>
              <button type="button" class="favdel" data-remove="${index}" title="Remove">✕</button>
            </div>`).join('')}</div>`}
        <label class="row"><span>Save this view as</span>
          <input class="field" name="name" spellcheck="false" placeholder="Name"></label>
        <p class="hint">Saving over a name that is taken replaces it.</p>
      </div>
      <div class="mf">
        <button type="button" class="btn" data-cancel>Close</button>
        <button type="submit" class="btn pri">Save</button>
      </div>`;

    const form = box as HTMLFormElement;
    const input = form.elements.namedItem('name') as HTMLInputElement;
    input.value = suggestedName;

    for (const button of box.querySelectorAll('[data-go]')) {
      button.addEventListener('click', () => {
        const favourite = favourites[Number((button as HTMLElement).dataset.go)];
        if (favourite) resolve({ type: 'go', location: favourite.location });
      });
    }
    for (const button of box.querySelectorAll('[data-remove]')) {
      button.addEventListener('click', () => {
        const favourite = favourites[Number((button as HTMLElement).dataset.remove)];
        if (favourite) resolve({ type: 'remove', name: favourite.name });
      });
    }
    box.querySelector('[data-cancel]')?.addEventListener('click', () => resolve(undefined));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = input.value.trim();
      resolve(name ? { type: 'save', name } : undefined);
    });
    // The suggested name says exactly what is being saved, and is nearly always
    // worth shortening — so it is selected, not just focused.
    queueMicrotask(() => input.select());
    return box;
  });
}

export type HistoryChoice = { type: 'pick'; line: string } | { type: 'clear' };

/**
 * `history` on the command line: the commands kept, newest first. The one
 * picked goes on the command line rather than running at once — it may be a
 * console command, and it is nearly always one to change a little first.
 */
export function historyDialog(lines: string[]): Promise<HistoryChoice | undefined> {
  return modal<HistoryChoice>((resolve) => {
    const box = document.createElement('div');
    box.className = 'favs';
    box.innerHTML = `
      <div class="mh">Command history<span>history</span></div>
      <div class="mb">
        ${lines.length === 0
    ? '<p class="hint flush">Nothing kept yet. Commands you run on the command line turn up here, and ↑ and ↓ there go through them. <code>mc.commandLine.historySize</code> says how many are kept.</p>'
    : `<div class="favlist">${lines.map((line, index) => `
            <div class="fav">
              <button type="button" class="favgo" data-pick="${index}"><b>${escapeHtml(line)}</b></button>
            </div>`).join('')}</div>
        <p class="hint flush">Enter puts the command on the command line, to run or change first. ↑ and ↓ move in the list.</p>`}
      </div>
      <div class="mf">
        ${lines.length > 0 ? '<button type="button" class="btn" data-clear>Clear history</button>' : ''}
        <button type="button" class="btn pri" data-cancel>Close</button>
      </div>`;

    const picks = [...box.querySelectorAll<HTMLButtonElement>('[data-pick]')];
    picks.forEach((button, index) => {
      button.addEventListener('click', () => resolve({ type: 'pick', line: lines[index] ?? '' }));
      button.addEventListener('keydown', (event) => {
        const to = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1 : -1;
        if (to < 0 || to >= picks.length) return;
        event.preventDefault();
        picks[to]?.focus();
      });
    });
    box.querySelector('[data-clear]')?.addEventListener('click', () => resolve({ type: 'clear' }));
    box.querySelector('[data-cancel]')?.addEventListener('click', () => resolve(undefined));
    // The newest is what is wanted most often, so the keyboard starts there.
    queueMicrotask(() => picks[0]?.focus());
    return box;
  });
}

/** `LPAR1 · JES · owner=SANJ` — enough to tell two saved views apart. */
function describeLocation(location: PaneLocation): string {
  const world = { local: 'Local', ds: 'DS', uss: 'USS', jes: 'JES', mq: 'MQ' }[location.kind];
  const where = location.profile || (location.kind === 'local' ? 'this PC' : 'default profile');
  return `${where} · ${world} · ${location.path || '(top)'}`;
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

/**
 * F5 and F6: the same choices, since a move is a copy that deletes what it
 * copied once it has landed.
 */
export function transferDialog(
  defaults: TransferOptions, codepages: string[], entries: EntryDto[],
  target: PaneLocation | undefined, move = false,
): Promise<TransferOptions | undefined> {
  const verb = move ? 'Move' : 'Copy';
  const what = describeSelection(entries);
  const targetLabel = !target ? 'other pane' : target.kind === 'local' ? 'local disk'
    : `${target.kind === 'ds' ? 'MVS' : target.kind.toUpperCase()} · ${target.profile || 'default profile'}`;
  const targetPath = target?.kind === 'ds' ? target.path : '';
  const canAllocate = target?.kind === 'ds' && isDatasetFilter(target.path)
    && entries.some((entry) => entry.kind === 'file' || entry.kind === 'link');
  return modal<TransferOptions>((resolve) => {
    const box = document.createElement('form');
    box.innerHTML = `
      <div class="mh">${verb} ${escapeHtml(what)} to ${escapeHtml(targetLabel)}<span>${move ? 'F6' : 'F5'}</span></div>
      <div class="mb">
        <label class="row"><span>Destination</span>
          <input class="field" name="destination" spellcheck="false"></label>
        <div class="row"><span>Transfer</span>${radios('mode', [
          ['text', 'Text'], ['binary', 'Binary'], ['auto', 'Auto (by file type)'],
        ], defaults.mode)}</div>
        <p class="hint">Text converts line endings and character set; binary sends byte for byte.</p>
        <label class="row"><span>Codepage</span>
          <select class="field" name="codepage">${codepageOptions(codepages, defaults.codepage)}</select></label>
        <p class="hint">Kept as the default for next time. The list itself is the <code>mc.transfer.codepages</code> setting.</p>
        <div class="row"><span>Long lines</span>${radios('longLines', [
          ['wrap', 'Wrap'], ['truncate', 'Truncate'], ['abort', 'Abort'],
        ], defaults.longLines)}</div>
        <div class="row"><span>On conflict</span>${radios('onConflict', [
          ['ask', 'Ask'], ['overwrite', 'Overwrite'], ['skip', 'Skip'],
        ], defaults.onConflict)}</div>
        ${canAllocate ? `
          <div class="row"><span>New data sets</span>${radios('allocation', [
            ['auto', 'Automatic'], ['custom', 'Custom (sequential)'],
          ], 'auto')}</div>
          <p class="hint">Only new sequential data sets use these settings.</p>
          <fieldset class="allocation" hidden disabled>${allocationFields(true)}</fieldset>` : ''}
        ${move ? '<p class="hint">Each file is deleted once it has landed. Empty local and USS directories are removed. PDS libraries and any skipped or failed files stay in place.</p>' : ''}
      </div>
      <div class="mf">
        <button type="button" class="btn" data-cancel>Cancel</button>
        <button type="submit" class="btn pri">${verb}</button>
      </div>`;

    const form = box as HTMLFormElement;
    if (canAllocate) {
      form.classList.add('alloc');
      const fields = form.querySelector('fieldset')!;
      setupAllocation(form);
      form.addEventListener('change', (event) => {
        const input = event.target as HTMLInputElement;
        if (input.name === 'allocation') {
          fields.hidden = fields.disabled = input.value !== 'custom';
        }
      });
    }
    (form.elements.namedItem('destination') as HTMLInputElement).value =
      targetPath ? `${targetPath}(*)` : defaults.destination;

    box.querySelector('[data-cancel]')?.addEventListener('click', () => resolve(undefined));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const data = new FormData(form);
      resolve({
        // The destination field is for the operator's eyes; the pane location is
        // what actually decides where bytes land, so only the name pattern is used.
        destination: String(data.get('destination') ?? '*').replace(/^.*\(([^)]*)\)\s*$/, '$1') || '*',
        mode: data.get('mode') as TransferOptions['mode'],
        codepage: String(data.get('codepage') ?? defaults.codepage),
        longLines: data.get('longLines') as TransferOptions['longLines'],
        onConflict: data.get('onConflict') as TransferOptions['onConflict'],
        allocate: data.get('allocation') === 'custom' ? readAllocation(data) : undefined,
      });
    });
    return box;
  });
}

/**
 * The F7 dialog on an MVS pane.
 *
 * The templates are the point: nearly every allocation is one of four shapes,
 * and the ones that are not are a `LIKE` of something that already exists. The
 * individual attributes stay on screen anyway, because a dataset's record format
 * cannot be changed afterwards — the mistake is only visible once something has
 * been written into it.
 */
export function datasetDialog(
  suggestedName: string,
  /**
   * For a copy that is about to allocate a data set for a file: the shape it
   * worked out, and why it is asking. The name is then the copy's, and fixed.
   */
  forCopy?: { spec: DatasetSpec; note: string; move: boolean },
): Promise<{ name: string; spec: DatasetSpec } | undefined> {
  return modal<{ name: string; spec: DatasetSpec }>((resolve) => {
    const box = document.createElement('form');
    const verb = forCopy?.move ? 'move' : 'copy';
    box.className = 'alloc';
    box.innerHTML = `
      <div class="mh">${forCopy ? `Allocate for the ${verb}` : 'Allocate dataset'}<span>${forCopy ? (forCopy.move ? 'F6' : 'F5') : 'F7'}</span></div>
      <div class="mb">
        ${forCopy ? `<p class="hint">${escapeHtml(forCopy.note)}</p>` : ''}
        <label class="row"><span>Name</span>
          <input class="field" name="name" spellcheck="false" autocapitalize="off"${forCopy ? ' readonly' : ''}></label>
        ${forCopy
          ? '<p class="hint">Cancel skips this file and continues with the rest.</p>'
          : '<p class="hint">As in TSO: without a leading apostrophe your user id goes in front as the first qualifier.</p>'}
        ${allocationFields(!!forCopy)}
      </div>
      <div class="mf">
        <button type="button" class="btn" data-cancel>Cancel</button>
        <button type="submit" class="btn pri">${forCopy ? `Allocate and ${verb}` : 'Allocate'}</button>
      </div>`;

    const form = box as HTMLFormElement;
    const nameField = form.elements.namedItem('name') as HTMLInputElement;
    nameField.value = suggestedName;
    setupAllocation(form, forCopy?.spec);

    box.querySelector('[data-cancel]')?.addEventListener('click', () => resolve(undefined));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const data = new FormData(form);
      const name = String(data.get('name') ?? '').trim();
      if (!name) return nameField.focus();
      resolve({ name, spec: readAllocation(data) });
    });
    return box;
  });
}

/** A single file becomes a sequential data set. F7 can also create libraries. */
function allocationFields(sequential: boolean): string {
  return `
    <label class="row"><span>Like existing</span>
      <input class="field" name="like" spellcheck="false" placeholder="${sequential ? "e.g. 'USER.MODEL' (sequential)" : "LIKE — empty: use the fields below"}"></label>
    <div class="attrs">
      ${sequential ? '<input type="hidden" name="type" value="seq">' : `
      <div class="row"><span>Type</span>${radios('type', [
        ['pdse', 'Library (PDS/E)'], ['pds', 'PDS'], ['seq', 'Sequential'],
      ], 'pdse')}</div>`}
      <label class="row"><span>Template</span>
        <select class="field" name="template">
          <option value="fb80">JCL and source — FB 80</option>
          <option value="fba133">Listing — FBA 133</option>
          <option value="vb255">Variable text — VB 255</option>
          ${sequential ? '' : '<option value="load">Load module — U, PDS/E</option>'}
          <option value="custom">Custom values</option>
        </select></label>
      <div class="row"><span>RECFM</span>
        <input class="field num" name="recfm" spellcheck="false" title="RECFM" aria-label="RECFM">
        <span class="unit">LRECL</span><input class="field num" name="lrecl" inputmode="numeric" aria-label="LRECL">
        <span class="unit">BLKSIZE</span><input class="field num" name="blksize" inputmode="numeric" aria-label="BLKSIZE" placeholder="auto">
      </div>
      ${sequential ? '<p class="hint" data-room></p>' : ''}
      <div class="row"><span>Space</span>
        <input class="field num" name="primary" inputmode="numeric" title="Primary">
        <span class="unit">+</span><input class="field num" name="secondary" inputmode="numeric" title="Secondary">
        ${radios('alcunit', [['TRK', 'Tracks'], ['CYL', 'Cylinders']], 'TRK')}
      </div>
      ${sequential ? '' : `
      <label class="row dirblk"><span>Directory blocks</span>
        <input class="field num" name="dirblk" inputmode="numeric"></label>`}
    </div>
    <div class="row"><span>Volume / SMS</span>
      <input class="field mid" name="volser" spellcheck="false" placeholder="VOLSER">
      <input class="field mid" name="dataclass" spellcheck="false" placeholder="Data class">
      <input class="field mid" name="storclass" spellcheck="false" placeholder="Storage class">
    </div>
    <p class="hint">Empty fields are left to SMS and the system defaults — with a model as well.</p>`;
}

function setupAllocation(form: HTMLFormElement, spec?: DatasetSpec): void {
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const template = form.elements.namedItem('template') as HTMLSelectElement;
  const attrs = form.querySelector('.attrs') as HTMLElement;
  const dirblkRow = form.querySelector('.dirblk');

  field('primary').value = '10';
  field('secondary').value = '5';
  if (dirblkRow) field('dirblk').value = '20';
  applyTemplate('fb80');
  if (spec) {
    (form.querySelector(`input[name="alcunit"][value="${spec.alcunit}"]`) as HTMLInputElement).checked = true;
    field('recfm').value = spec.recfm;
    field('lrecl').value = String(spec.lrecl);
    field('blksize').value = spec.blksize ? String(spec.blksize) : '';
    field('primary').value = String(spec.primary);
    field('secondary').value = String(spec.secondary);
    template.value = 'custom';
  }
  syncType();
  template.addEventListener('change', () => applyTemplate(template.value));

  // A mistyped LRECL must never silently become 80 on a transfer.
  const room = form.querySelector('[data-room]');
  if (room) {
    const length = field('lrecl');
    length.required = true;
    for (const name of ['lrecl', 'blksize', 'primary', 'secondary']) field(name).pattern = '[0-9]+';
    field('recfm').required = true;
    field('recfm').pattern = '[A-Za-z]+';
    const validateLength = () => {
      const recfm = field('recfm').value.trim();
      const lrecl = Number(length.value);
      const error = transferLengthError(recfm, lrecl);
      length.setCustomValidity(error);
      room.textContent = error || (/^V/i.test(recfm)
        ? `${lrecl - 4} data bytes per record. The record descriptor word uses 4 bytes.`
        : `${lrecl} data bytes per record.`);
    };
    field('recfm').addEventListener('input', validateLength);
    length.addEventListener('input', validateLength);
    template.addEventListener('change', validateLength);
    validateLength();
  }

  function applyTemplate(id: string): void {
    const shape = TEMPLATES[id];
    if (!shape) return;
    field('recfm').value = shape.recfm;
    field('lrecl').value = String(shape.lrecl);
    field('blksize').value = shape.blksize ? String(shape.blksize) : '';
    if (shape.type) {
      (form.querySelector(`input[name="type"][value="${shape.type}"]`) as HTMLInputElement).checked = true;
      syncType();
    }
  }

  /** Directory blocks only exist on an old-style PDS; a PDS/E grows its own. */
  function syncType(): void {
    dirblkRow?.classList.toggle('hidden', new FormData(form).get('type') !== 'pds');
  }

  form.addEventListener('change', (event) => {
    const target = event.target as HTMLInputElement;
    if (target.name === 'type') syncType();
  });
  // Touching a shape field by hand means the template no longer describes it.
  for (const name of ['recfm', 'lrecl', 'blksize']) {
    field(name).addEventListener('input', () => { template.value = 'custom'; });
  }
  // With a model dataset every attribute is inherited, so leaving the fields
  // editable would only suggest they still matter.
  field('like').addEventListener('input', () => {
    const modelled = field('like').value.trim().length > 0;
    attrs.classList.toggle('disabled', modelled);
    for (const element of attrs.querySelectorAll('input, select')) {
      (element as HTMLInputElement).disabled = modelled;
    }
  });
}

function readAllocation(data: FormData): DatasetSpec {
  const type = (data.get('type') as DatasetSpec['type']) ?? 'seq';
  return {
    type,
    recfm: String(data.get('recfm') ?? 'FB').trim() || 'FB',
    lrecl: number(data.get('lrecl'), 80),
    blksize: number(data.get('blksize'), 0),
    primary: Math.max(1, number(data.get('primary'), 10)),
    secondary: number(data.get('secondary'), 0),
    alcunit: (data.get('alcunit') as DatasetSpec['alcunit']) ?? 'TRK',
    dirblk: type === 'pds' ? Math.max(1, number(data.get('dirblk'), 20)) : undefined,
    volser: text(data.get('volser')),
    dataclass: text(data.get('dataclass')),
    storclass: text(data.get('storclass')),
    like: text(data.get('like')),
  };
}

/** The four shapes nearly every allocation actually is. */
const TEMPLATES: Record<string, { recfm: string; lrecl: number; blksize?: number; type?: DatasetSpec['type'] }> = {
  fb80: { recfm: 'FB', lrecl: 80 },
  fba133: { recfm: 'FBA', lrecl: 133 },
  vb255: { recfm: 'VB', lrecl: 255 },
  load: { recfm: 'U', lrecl: 0, blksize: 32760, type: 'pdse' },
  // 'custom' is deliberately absent: picking it leaves the fields alone.
};

function number(value: FormDataEntryValue | null, fallback: number): number {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function text(value: FormDataEntryValue | null): string | undefined {
  return String(value ?? '').trim() || undefined;
}

/**
 * The codepage picker.
 *
 * The countries are the whole point: `IBM-278` says nothing, "Finland, Sweden"
 * says everything. A codepage the list below does not know still shows up — the
 * offered set is a setting, and an installation may well have its own.
 */
function codepageOptions(codepages: string[], selected: string): string {
  return codepages.map((code) => {
    const country = COUNTRIES[code];
    const label = country ? `${code} — ${country}` : code;
    return `<option value="${escapeHtml(code)}"${code === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
  }).join('');
}

/** The EBCDIC pages by the country that uses them; euro variants marked. */
const COUNTRIES: Record<string, string> = {
  'IBM-037': 'US, Canada, Netherlands, Brazil',
  'IBM-273': 'Germany, Austria',
  'IBM-277': 'Denmark, Norway',
  'IBM-278': 'Finland, Sweden',
  'IBM-280': 'Italy',
  'IBM-284': 'Spain, Latin America',
  'IBM-285': 'United Kingdom',
  'IBM-297': 'France',
  'IBM-500': 'International (Latin-1)',
  'IBM-870': 'Central Europe (Latin-2)',
  'IBM-871': 'Iceland',
  'IBM-1025': 'Cyrillic',
  'IBM-1026': 'Turkey',
  'IBM-1047': 'Latin-1 Open Systems (USS)',
  'IBM-1140': 'US, Canada, Netherlands, Brazil · euro',
  'IBM-1141': 'Germany, Austria · euro',
  'IBM-1142': 'Denmark, Norway · euro',
  'IBM-1143': 'Finland, Sweden · euro',
  'IBM-1144': 'Italy · euro',
  'IBM-1145': 'Spain, Latin America · euro',
  'IBM-1146': 'United Kingdom · euro',
  'IBM-1147': 'France · euro',
  'IBM-1148': 'International · euro',
  'IBM-1149': 'Iceland · euro',
  'ISO8859-1': 'ASCII, Latin-1',
  'UTF-8': 'Unicode',
};

function radios(name: string, options: [string, string][], selected: string): string {
  return `<span class="radio">${options.map(([value, label]) => `
    <label><input type="radio" name="${name}" value="${value}"${value === selected ? ' checked' : ''}>
    ${escapeHtml(label)}</label>`).join('')}</span>`;
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] ?? c
  ));
}
