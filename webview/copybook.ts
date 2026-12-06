import type {
  CellDto, CopybookClientMessage, CopybookColumnDto, CopybookHostMessage, FieldChoiceDto, FieldDto,
} from '../src/shared/copybookProtocol';

/**
 * Records through a copybook: File Manager's TABL and SNGL views, in a tab.
 *
 * The table shows one record a row and a field a column, and asks the host
 * for rows as they scroll into view. Enter on a row shows that record alone,
 * a field a line with its groups around it, which is where a long record or a
 * table inside one is readable at all.
 *
 * Above the table, File Manager's template: which fields to show, which
 * records to show, and a name to keep the two under.
 */

interface VsCodeApi { postMessage(message: CopybookClientMessage): void }
declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const send = (message: CopybookClientMessage) => vscode.postMessage(message);

const ROW_HEIGHT = 20;
/** Rows asked for at a time, and how many such blocks are kept. */
const BLOCK = 100;
const KEPT_BLOCKS = 40;
const RECORD_NUMBER_WIDTH = 9;
/** Bytes in a record, shown when they differ: 32760 at most. */
const LENGTH_WIDTH = 5;

interface Block { rows: (CellDto | null)[][]; numbers: number[]; lengths: number[] }

type Init = Extract<CopybookHostMessage, { type: 'init' }>;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

const count = (n: number) => n.toLocaleString('en-US');

class CopybookView {
  private init?: Init;
  private cursor = 0;
  private mode: 'table' | 'record' = 'table';
  private readonly blocks = new Map<number, Block>();
  private readonly asked = new Set<number>();
  /** The record the one-record view shows, or is waiting for. */
  private shown = -1;

  private readonly bar = el('div', 'cb-bar');
  private readonly tools = el('div', 'cb-tools');
  private readonly templateSelect = el('select', 'cb-layout cb-template');
  private readonly saveButton = el('button', 'cb-button', 'Save…');
  private readonly deleteButton = el('button', 'cb-button', 'Delete');
  private readonly exportButton = el('button', 'cb-button', 'Export…');
  private readonly fieldsButton = el('button', 'cb-button');
  private readonly filterInput = el('input', 'cb-filter');
  private readonly filterError = el('div', 'cb-filter-error');
  private readonly chooser = el('div', 'cb-chooser');
  private readonly notes = el('div', 'cb-notes');
  private readonly table = el('div', 'cb-table');
  private readonly canvas = el('div', 'cb-canvas');
  private readonly head = el('div', 'cb-head');
  private readonly body = el('div', 'cb-body');
  private readonly single = el('div', 'cb-single');
  private readonly keys = el('div', 'cb-keys');
  private painted = '';

  constructor(root: HTMLElement) {
    this.table.tabIndex = 0;
    this.single.tabIndex = 0;
    this.canvas.append(this.head, this.body);
    this.table.append(this.canvas);
    this.buildTools();
    root.append(this.bar, this.tools, this.filterError, this.chooser, this.notes, this.table, this.single, this.keys);

    this.table.addEventListener('scroll', () => this.paint());
    new ResizeObserver(() => this.paint()).observe(this.table);
    this.body.addEventListener('mousedown', (event) => {
      const index = this.rowFromEvent(event);
      if (index !== undefined) this.moveTo(index, false);
    });
    this.body.addEventListener('dblclick', (event) => {
      const index = this.rowFromEvent(event);
      if (index !== undefined) this.showRecord(index);
    });
    document.addEventListener('keydown', (event) => this.key(event));
    window.addEventListener('message', (event: MessageEvent<CopybookHostMessage>) => this.receive(event.data));
    send({ type: 'ready' });
  }

  private receive(msg: CopybookHostMessage): void {
    switch (msg.type) {
      case 'init':
        this.init = msg;
        this.filterError.hidden = true;
        this.blocks.clear();
        this.asked.clear();
        this.cursor = Math.min(this.cursor, Math.max(0, msg.records - 1));
        this.render();
        if (this.mode === 'record') this.showRecord(this.cursor);
        return;
      case 'rows':
        if (msg.generation !== this.init?.generation) return;
        for (let at = 0; at < msg.rows.length; at += BLOCK) {
          this.blocks.set((msg.from + at) / BLOCK, {
            rows: msg.rows.slice(at, at + BLOCK),
            numbers: msg.numbers.slice(at, at + BLOCK),
            lengths: msg.lengths.slice(at, at + BLOCK),
          });
        }
        while (this.blocks.size > KEPT_BLOCKS) this.blocks.delete(this.blocks.keys().next().value!);
        this.painted = '';
        this.paint();
        return;
      case 'record':
        if (msg.generation === this.init?.generation && msg.index === this.shown) {
          this.renderRecord(msg.index, msg.number, msg.length, msg.fields);
        }
        return;
      case 'filterError':
        this.filterError.textContent = msg.message;
        this.filterError.hidden = false;
        this.filterInput.focus();
        return;
    }
  }

  /* ---------------------------------------------------------------- */
  /* the whole view                                                    */
  /* ---------------------------------------------------------------- */

  private render(): void {
    const init = this.init!;
    this.bar.replaceChildren();
    const title = el('span', 'cb-title', init.data);
    const through = el('span', 'cb-dim', ' through ');
    const copybook = el('span', 'cb-copybook', init.copybook);
    this.bar.append(title, through, copybook);

    if (init.layouts.length > 1) {
      const select = el('select', 'cb-layout');
      init.layouts.forEach((name, index) => {
        const records = init.layoutCounts?.[index];
        const option = el('option', '', records === undefined ? name : `${name} · ${count(records)}`);
        option.value = String(index);
        option.selected = index === init.layout;
        select.append(option);
      });
      select.title = init.layoutCounts
        ? 'Each layout shows its own records, told apart by what Identify says'
        : 'Every record is shown through the layout chosen. Identify tells each layout its own records';
      select.addEventListener('change', () => send({ type: 'layout', index: Number(select.value) }));
      const identify = el('button', 'cb-button cb-identify', init.identify ? `Records: ${init.identify}` : 'Identify…');
      identify.title = init.identify
        ? `${init.layouts[init.layout]} is the records where ${init.identify}. Click to change`
        : `Say which records are ${init.layouts[init.layout]}, such as REC-TYPE = 'H' — as File Manager's record identification`;
      identify.addEventListener('click', () => send({ type: 'identify' }));
      this.bar.append(el('span', 'cb-dim', ' as '), select, identify);
    } else {
      this.bar.append(el('span', 'cb-dim', ' as '), el('span', '', init.layouts[0] ?? ''));
    }
    this.bar.append(el('span', 'cb-spacer'));
    const shape = init.shape ? ` · ${init.shape}` : '';
    const records = init.records !== init.total
      ? `${count(init.records)} of ${count(init.total)} record${init.total === 1 ? '' : 's'}`
      : `${count(init.total)} record${init.total === 1 ? '' : 's'}`;
    this.bar.append(el('span', 'cb-dim', `${records}${shape} · ${init.codepage}`));
    const toggle = el('button', 'cb-button cb-toggle', this.mode === 'table' ? 'One record' : 'Table');
    toggle.addEventListener('click', () => (this.mode === 'table' ? this.showRecord(this.cursor) : this.showTable()));
    this.bar.append(toggle);

    this.renderTools();
    this.notes.replaceChildren(...init.notes.map((note) => el('div', 'cb-note', note)));
    this.notes.hidden = init.notes.length === 0;

    this.renderHead();
    this.canvas.style.height = `${init.records * ROW_HEIGHT + 2 * ROW_HEIGHT}px`;
    this.body.style.height = `${init.records * ROW_HEIGHT}px`;
    this.painted = '';
    this.applyMode();
    this.paint();
  }

  private applyMode(): void {
    this.table.hidden = this.mode !== 'table';
    this.single.hidden = this.mode !== 'record';
    const button = this.bar.querySelector('.cb-toggle');
    if (button) button.textContent = this.mode === 'table' ? 'One record' : 'Table';
    this.keys.textContent = this.mode === 'table'
      ? '↑ ↓ PgUp PgDn Home End move · Enter shows the record alone · F fields · / filter · red fields do not hold what their picture says: their bytes are shown in hex'
      : '← → previous and next record · Home End first and last · Esc or Enter back to the table';
    // Ticking a field redraws everything; the chooser keeps the keyboard.
    if (!this.chooser.contains(document.activeElement)) {
      (this.mode === 'table' ? this.table : this.single).focus({ preventScroll: true });
    }
  }

  /* ---------------------------------------------------------------- */
  /* the table                                                         */
  /* ---------------------------------------------------------------- */

  private renderHead(): void {
    const init = this.init!;
    const names = el('div', 'cb-row cb-names');
    const types = el('div', 'cb-row cb-types');
    names.append(cell('Record', RECORD_NUMBER_WIDTH, 'cb-recno'));
    types.append(cell('', RECORD_NUMBER_WIDTH, 'cb-recno'));
    if (init.varying) {
      const length = cell('Len', LENGTH_WIDTH, 'cb-num');
      length.title = 'Bytes in the record, its length field not counted';
      names.append(length);
      types.append(cell('', LENGTH_WIDTH));
    }
    for (const column of init.columns) {
      const name = cell(column.label, column.width, column.numeric ? 'cb-num' : '');
      name.title = `${column.qualified}\n${column.picture}\nStart ${column.start}, length ${column.length}`;
      names.append(name);
      types.append(cell(`${column.type} ${column.start}:${column.length}`, column.width, column.numeric ? 'cb-num' : ''));
    }
    this.head.replaceChildren(names, types);
    const extra = init.varying ? LENGTH_WIDTH + 2 : 0;
    this.canvas.style.width = `calc(${totalWidth(init.columns) + extra}ch + ${init.columns.length + 2}px)`;
  }

  private paint(): void {
    const init = this.init;
    if (!init || this.mode !== 'table') return;
    const top = this.table.scrollTop;
    const height = this.table.clientHeight;
    const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - 2);
    const last = Math.min(init.records - 1, Math.ceil((top + height) / ROW_HEIGHT) + 2);
    const key = `${first}:${last}:${this.cursor}`;
    if (key === this.painted) return;
    this.painted = key;

    const rows: HTMLElement[] = [];
    for (let index = first; index <= last; index++) {
      const row = el('div', index === this.cursor ? 'cb-row cb-cursor' : 'cb-row');
      row.style.top = `${index * ROW_HEIGHT}px`;
      row.dataset.index = String(index);
      const block = this.block(index);
      const number = block?.numbers[index % BLOCK];
      row.append(cell(number === undefined ? '' : String(number + 1), RECORD_NUMBER_WIDTH, 'cb-recno'));
      const cells = block?.rows[index % BLOCK];
      if (init.varying) row.append(cell(block ? String(block.lengths[index % BLOCK] ?? '') : '', LENGTH_WIDTH, 'cb-num cb-dim'));
      init.columns.forEach((column, at) => {
        if (!cells) {
          row.append(cell(at === 0 ? '…' : '', column.width, 'cb-dim'));
          return;
        }
        row.append(valueCell(cells[at] ?? null, column));
      });
      rows.push(row);
    }
    this.body.replaceChildren(...rows);
  }

  /** The rows around a row, or undefined while they are on their way — asked for here. */
  private block(index: number): Block | undefined {
    const block = Math.floor(index / BLOCK);
    const rows = this.blocks.get(block);
    if (rows) return rows;
    if (!this.asked.has(block)) {
      this.asked.add(block);
      send({ type: 'rows', from: block * BLOCK, count: BLOCK });
    }
    return undefined;
  }

  private rowFromEvent(event: MouseEvent): number | undefined {
    const row = (event.target as HTMLElement).closest<HTMLElement>('.cb-row');
    return row?.dataset.index === undefined ? undefined : Number(row.dataset.index);
  }

  private moveTo(index: number, reveal = true): void {
    const init = this.init;
    if (!init || init.records === 0) return;
    this.cursor = Math.max(0, Math.min(init.records - 1, index));
    if (reveal) {
      const visible = this.table.clientHeight - 2 * ROW_HEIGHT;
      const top = this.cursor * ROW_HEIGHT;
      if (top < this.table.scrollTop) this.table.scrollTop = top;
      else if (top + ROW_HEIGHT > this.table.scrollTop + visible) this.table.scrollTop = top + ROW_HEIGHT - visible;
    }
    this.paint();
  }

  /* ---------------------------------------------------------------- */
  /* one record                                                        */
  /* ---------------------------------------------------------------- */

  private showRecord(index: number): void {
    const init = this.init;
    if (!init || init.records === 0) return;
    this.mode = 'record';
    this.shown = Math.max(0, Math.min(init.records - 1, index));
    this.cursor = this.shown;
    this.applyMode();
    send({ type: 'record', index: this.shown });
  }

  private showTable(): void {
    this.mode = 'table';
    this.applyMode();
    this.painted = '';
    this.moveTo(this.cursor);
  }

  private renderRecord(index: number, number: number, length: number, fields: FieldDto[]): void {
    const init = this.init!;
    const heading = el('div', 'cb-record-head');
    const previous = el('button', 'cb-button', '◀');
    const next = el('button', 'cb-button', '▶');
    previous.disabled = index === 0;
    next.disabled = index >= init.records - 1;
    previous.addEventListener('click', () => this.showRecord(index - 1));
    next.addEventListener('click', () => this.showRecord(index + 1));
    heading.append(
      previous,
      el('span', '', `Record ${count(number + 1)} of ${count(init.total)}`),
      ...(init.records !== init.total ? [el('span', 'cb-dim', `${count(index + 1)} of the ${count(init.records)} in the table`)] : []),
      next,
      el('span', 'cb-dim', `${count(length)} bytes`),
    );

    const table = el('table', 'cb-fields');
    const header = el('tr');
    for (const title of ['Field', 'Picture', 'Type', 'Start', 'Length', 'Value']) header.append(el('th', '', title));
    table.append(header);
    for (const field of fields) {
      const tr = el('tr', field.group ? 'cb-group' : '');
      const name = el('td', 'cb-field', field.label);
      name.style.paddingLeft = `${field.depth * 2 + 0.5}ch`;
      const value = el('td', 'cb-value');
      if (field.absent) {
        value.textContent = field.absent === 'count' ? '— not in this record (OCCURS DEPENDING ON)' : '— past the end of the record';
        value.className = 'cb-value cb-dim';
      } else if (field.cell) {
        value.textContent = field.cell.text;
        if (field.cell.invalid) {
          value.classList.add('cb-invalid');
          value.title = field.cell.invalid;
        }
      }
      tr.append(
        name,
        el('td', 'cb-dim', field.picture),
        el('td', 'cb-dim', field.type),
        el('td', 'cb-num cb-dim', field.start === undefined ? '' : String(field.start)),
        el('td', 'cb-num cb-dim', String(field.length)),
        value,
      );
      table.append(tr);
    }
    const scroll = this.single.scrollTop;
    this.single.replaceChildren(heading, table);
    this.single.scrollTop = scroll;
  }

  /* ---------------------------------------------------------------- */
  /* keys                                                              */
  /* ---------------------------------------------------------------- */

  private key(event: KeyboardEvent): void {
    const init = this.init;
    if (!init) return;
    if (!this.chooser.hidden) {
      if (event.key === 'Escape') {
        this.closeChooser();
        event.preventDefault();
      }
      return;
    }
    if (['SELECT', 'INPUT', 'BUTTON'].includes((event.target as HTMLElement).tagName)) return;
    const page = Math.max(1, Math.floor(this.table.clientHeight / ROW_HEIGHT) - 3);
    const handled = this.mode === 'table'
      ? this.tableKey(event.key, page)
      : this.recordKey(event.key);
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  private tableKey(key: string, page: number): boolean {
    switch (key) {
      case 'ArrowUp': this.moveTo(this.cursor - 1); return true;
      case 'ArrowDown': this.moveTo(this.cursor + 1); return true;
      case 'PageUp': this.moveTo(this.cursor - page); return true;
      case 'PageDown': this.moveTo(this.cursor + page); return true;
      case 'Home': this.moveTo(0); return true;
      case 'End': this.moveTo(this.init!.records - 1); return true;
      case 'Enter': this.showRecord(this.cursor); return true;
      case 'f': case 'F': this.openChooser(); return true;
      case '/': this.filterInput.focus(); this.filterInput.select(); return true;
      default: return false;
    }
  }

  /* ---------------------------------------------------------------- */
  /* the template: fields, filter, and a name for the two              */
  /* ---------------------------------------------------------------- */

  private buildTools(): void {
    this.templateSelect.title = 'The fields and filter saved under a name, for every data set viewed through this copybook';
    this.templateSelect.addEventListener('change', () => send({ type: 'useTemplate', name: this.templateSelect.value }));
    this.saveButton.title = 'Save the fields shown and the filter as a template';
    this.saveButton.addEventListener('click', () => send({ type: 'saveTemplate' }));
    this.deleteButton.addEventListener('click', () => {
      if (this.init?.template) send({ type: 'deleteTemplate', name: this.init.template });
    });
    this.exportButton.title = 'Write the copybook with this template in front of it, to share: '
      + 'copied to a library others read, Alt+F3 on it lays data out with the template applied';
    this.exportButton.addEventListener('click', () => send({ type: 'exportTemplate' }));
    this.fieldsButton.title = 'Choose the fields to show (F)';
    this.fieldsButton.addEventListener('click', () => (this.chooser.hidden ? this.openChooser() : this.closeChooser()));

    this.filterInput.type = 'text';
    this.filterInput.spellcheck = false;
    this.filterInput.placeholder = "Show records where…  CUST-STATUS = 'A' AND CUST-BALANCE > 1000";
    this.filterInput.title = 'Comparisons = <> > < >= <= CONTAINS, joined with AND, OR, NOT and ( ). '
      + 'A number compares as a number, text in quotes as text. A table field without subscripts matches any occurrence. '
      + 'Enter applies; empty shows every record; Esc goes back to the table.';
    this.filterInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        send({ type: 'filter', filter: this.filterInput.value });
        event.preventDefault();
      } else if (event.key === 'Escape') {
        this.filterInput.value = this.init?.filter ?? '';
        this.filterError.hidden = true;
        (this.mode === 'table' ? this.table : this.single).focus({ preventScroll: true });
        event.preventDefault();
      }
    });

    this.chooser.hidden = true;
    this.filterError.hidden = true;
    this.tools.append(
      el('span', 'cb-dim', 'Template'), this.templateSelect, this.saveButton, this.deleteButton, this.exportButton,
      this.fieldsButton, el('span', 'cb-dim cb-filter-label', 'Filter'), this.filterInput,
    );
  }

  private renderTools(): void {
    const init = this.init!;
    const none = el('option', '', '(none) all fields, all records');
    none.value = '';
    const options = [none, ...init.templates.map((name) => {
      const marks = [name === init.shared ? 'from the file' : '', name === init.template && init.modified ? 'changed' : '']
        .filter(Boolean);
      const option = el('option', '', marks.length > 0 ? `${name} (${marks.join(', ')})` : name);
      option.value = name;
      return option;
    })];
    this.templateSelect.replaceChildren(...options);
    this.templateSelect.value = init.template;
    this.deleteButton.disabled = init.template === '' || init.template === init.shared;
    this.deleteButton.title = !init.template ? 'No template is in use'
      : init.template === init.shared ? `${init.template} is written in the copybook file: change or delete the file to be rid of it`
        : `Delete template ${init.template}`;
    const shown = init.fields.filter((field) => field.shown).length;
    this.fieldsButton.textContent = shown === init.fields.length ? 'Fields: all' : `Fields: ${shown} of ${init.fields.length}`;
    this.filterInput.value = init.filter;
    this.filterInput.classList.toggle('cb-filter-on', init.filter !== '');
    if (!this.chooser.hidden) this.renderChooser();
  }

  private openChooser(): void {
    this.chooser.hidden = false;
    this.renderChooser();
    this.chooser.querySelector<HTMLInputElement>('input[type=checkbox]')?.focus();
  }

  private closeChooser(): void {
    this.chooser.hidden = true;
    (this.mode === 'table' ? this.table : this.single).focus({ preventScroll: true });
  }

  private renderChooser(): void {
    const init = this.init!;
    const fields = init.fields;
    const hiddenWith = (change: (field: FieldChoiceDto) => boolean) =>
      fields.filter((field) => !change(field)).map((field) => field.label);
    const head = el('div', 'cb-chooser-head');
    const all = el('button', 'cb-button', 'All');
    all.addEventListener('click', () => send({ type: 'fields', hidden: [] }));
    const nothing = el('button', 'cb-button', 'None');
    nothing.addEventListener('click', () => send({ type: 'fields', hidden: fields.map((field) => field.label) }));
    const close = el('button', 'cb-button', 'Close');
    close.addEventListener('click', () => this.closeChooser());
    head.append(el('span', 'cb-dim', 'Fields to show'), el('span', 'cb-spacer'), all, nothing, close);

    const list = el('div', 'cb-chooser-list');
    for (const field of fields) {
      const label = el('label', 'cb-choice');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = field.shown;
      box.addEventListener('change', () => send({
        type: 'fields', hidden: hiddenWith((f) => (f.label === field.label ? box.checked : f.shown)),
      }));
      label.append(box, el('span', '', field.label), el('span', 'cb-dim', field.type));
      list.append(label);
    }
    const scroll = this.chooser.querySelector('.cb-chooser-list')?.scrollTop ?? 0;
    const focused = (document.activeElement as HTMLElement | null)?.closest('.cb-choice');
    const focusAt = focused ? [...this.chooser.querySelectorAll('.cb-choice')].indexOf(focused) : -1;
    this.chooser.replaceChildren(head, list);
    list.scrollTop = scroll;
    if (focusAt >= 0) list.querySelectorAll<HTMLInputElement>('input')[focusAt]?.focus({ preventScroll: true });
  }

  private recordKey(key: string): boolean {
    switch (key) {
      case 'ArrowLeft': if (this.shown > 0) this.showRecord(this.shown - 1); return true;
      case 'ArrowRight': if (this.shown < this.init!.records - 1) this.showRecord(this.shown + 1); return true;
      case 'Home': this.showRecord(0); return true;
      case 'End': this.showRecord(this.init!.records - 1); return true;
      case 'Escape':
      case 'Enter': this.showTable(); return true;
      default: return false;
    }
  }
}

function cell(text: string, width: number, className = ''): HTMLElement {
  const node = el('span', className ? `cb-cell ${className}` : 'cb-cell', text);
  // The padding is a character each side; the border is on top of that.
  node.style.width = `calc(${width + 2}ch + 1px)`;
  return node;
}

function valueCell(value: CellDto | null, column: CopybookColumnDto): HTMLElement {
  if (!value) return cell('', column.width);
  const node = cell(value.text, column.width, column.numeric ? 'cb-num' : '');
  if (value.invalid) {
    node.classList.add('cb-invalid');
    node.title = value.invalid;
  } else if (value.text.length > column.width) {
    node.title = value.text;
  }
  return node;
}

function totalWidth(columns: CopybookColumnDto[]): number {
  return columns.reduce((sum, column) => sum + column.width + 2, RECORD_NUMBER_WIDTH + 2);
}

new CopybookView(document.getElementById('app')!);
