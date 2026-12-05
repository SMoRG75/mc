import type {
  CellDto, CopybookClientMessage, CopybookColumnDto, CopybookHostMessage, FieldDto,
} from '../src/shared/copybookProtocol';

/**
 * Records through a copybook: File Manager's TABL and SNGL views, in a tab.
 *
 * The table shows one record a row and a field a column, and asks the host
 * for rows as they scroll into view. Enter on a row shows that record alone,
 * a field a line with its groups around it, which is where a long record or a
 * table inside one is readable at all.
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

interface Block { rows: (CellDto | null)[][]; lengths: number[] }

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
    root.append(this.bar, this.notes, this.table, this.single, this.keys);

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
        this.blocks.clear();
        this.asked.clear();
        this.cursor = Math.min(this.cursor, Math.max(0, msg.records - 1));
        this.render();
        if (this.mode === 'record') this.showRecord(this.cursor);
        return;
      case 'rows':
        if (msg.layout !== this.init?.layout) return;
        for (let at = 0; at < msg.rows.length; at += BLOCK) {
          this.blocks.set((msg.from + at) / BLOCK, {
            rows: msg.rows.slice(at, at + BLOCK), lengths: msg.lengths.slice(at, at + BLOCK),
          });
        }
        while (this.blocks.size > KEPT_BLOCKS) this.blocks.delete(this.blocks.keys().next().value!);
        this.painted = '';
        this.paint();
        return;
      case 'record':
        if (msg.layout === this.init?.layout && msg.index === this.shown) this.renderRecord(msg.index, msg.length, msg.fields);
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
        const option = el('option', '', name);
        option.value = String(index);
        option.selected = index === init.layout;
        select.append(option);
      });
      select.addEventListener('change', () => send({ type: 'layout', index: Number(select.value) }));
      this.bar.append(el('span', 'cb-dim', ' as '), select);
    } else {
      this.bar.append(el('span', 'cb-dim', ' as '), el('span', '', init.layouts[0] ?? ''));
    }
    this.bar.append(el('span', 'cb-spacer'));
    const shape = init.shape ? ` · ${init.shape}` : '';
    this.bar.append(el('span', 'cb-dim', `${count(init.records)} record${init.records === 1 ? '' : 's'}${shape} · ${init.codepage}`));
    const toggle = el('button', 'cb-button', this.mode === 'table' ? 'One record' : 'Table');
    toggle.addEventListener('click', () => (this.mode === 'table' ? this.showRecord(this.cursor) : this.showTable()));
    this.bar.append(toggle);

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
    const button = this.bar.querySelector('button');
    if (button) button.textContent = this.mode === 'table' ? 'One record' : 'Table';
    this.keys.textContent = this.mode === 'table'
      ? '↑ ↓ PgUp PgDn Home End move · Enter shows the record alone · red fields do not hold what their picture says: their bytes are shown in hex'
      : '← → previous and next record · Home End first and last · Esc or Enter back to the table';
    (this.mode === 'table' ? this.table : this.single).focus({ preventScroll: true });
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
      row.append(cell(String(index + 1), RECORD_NUMBER_WIDTH, 'cb-recno'));
      const block = this.block(index);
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

  private renderRecord(index: number, length: number, fields: FieldDto[]): void {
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
      el('span', '', `Record ${count(index + 1)} of ${count(init.records)}`),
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
    if (!init || (event.target as HTMLElement).tagName === 'SELECT') return;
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
      default: return false;
    }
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
