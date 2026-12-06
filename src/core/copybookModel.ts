import type {
  CellDto, CopybookClientMessage, CopybookColumnDto, CopybookHostMessage, FieldDto,
} from '../shared/copybookProtocol';
import { columns, typeCode, type Column, type Item, type Layout } from './copybook';
import { UserFacingError } from './errors';
import { decodeRecord, tableCells, type FieldRow } from './recordDecode';
import { parseSelection, type Selection } from './recordSelection';
import { commonestLength, type Records } from './records';

/** Most rows the view may ask for at once: a screenful several times over. */
const MAX_ROWS = 500;

/** Widest a column is laid out, in characters; a longer value is cut and in the tooltip. */
const MAX_WIDTH = 40;

/** What Alt+F3 has read: the records, and the copybook to lay them out with. */
export interface CopybookView {
  /** What the tab and the bar call the data: `PROD.CUSTOMER.MASTER`. */
  dataName: string;
  copybookName: string;
  records: Records;
  /** `FB 80`, `VB 204`: the data set's own shape, for the bar. Empty for a file. */
  shape: string;
  /** About the data rather than a layout: how the records were split, what the bytes look like. */
  notes: string[];
  layouts: Layout[];
  codepage: string;
}

/**
 * What a template keeps, File Manager's way: the layout, the fields left out
 * of it, and which records to show. Fields are kept by what they are left
 * out of, so one added to the copybook later is shown rather than lost.
 */
export interface TemplateSettings {
  layout: string;
  hidden: string[];
  filter: string;
}

/**
 * The host's half of the Alt+F3 view, without VS Code: the answers to what
 * the view asks. Kept apart from the panel so it can be tested, and driven
 * from a plain page while the view is being worked on.
 *
 * Rows and records are counted among the records the filter lets through;
 * each comes with its number in the data set, which is what the view shows.
 */
export class CopybookModel {
  private layout = 0;
  private columns: Column[] = [];
  /** Labels of the columns not shown. */
  private hidden = new Set<string>();
  private filter = '';
  /** The records the filter lets through, by number; undefined when there is no filter. */
  private selected?: number[];
  private generation = 0;
  /** Said once, in the bar: a template or filter that no longer fits the copybook. */
  private warnings: string[] = [];
  /** The template in use, and what it held when it was applied or saved. */
  private template?: { name: string; settings: TemplateSettings };
  /** The templates saved for this copybook, by name. The panel keeps them; the view lists them. */
  templates: string[] = [];

  constructor(private view: CopybookView) {
    this.choose(fitting(view));
  }

  /**
   * New bytes for the same data and copybook: Alt+F3 pressed on it again. The
   * fields and the filter stay, as they would on a refresh.
   */
  replace(view: CopybookView): void {
    this.view = view;
    const layout = this.view.layouts.findIndex((l) => l.name === this.layoutName());
    const { hidden, filter } = this;
    this.choose(layout >= 0 ? layout : fitting(view));
    this.hidden = hidden;
    this.setFilter(filter);
  }

  /** The reply to a message from the view, if it needs one. */
  answer(msg: CopybookClientMessage): CopybookHostMessage | undefined {
    switch (msg.type) {
      case 'ready':
        return this.init();
      case 'layout':
        if (msg.index < 0 || msg.index >= this.view.layouts.length) return undefined;
        this.choose(msg.index);
        return this.init();
      case 'fields':
        this.hidden = new Set(msg.hidden.filter((label) => typeof label === 'string'));
        this.generation++;
        return this.init();
      case 'filter':
        try {
          parseSelection(msg.filter, this.columns);
        } catch (err) {
          if (err instanceof UserFacingError) return { type: 'filterError', filter: msg.filter, message: err.message };
          throw err;
        }
        this.warnings = [];
        this.setFilter(msg.filter);
        return this.init();
      case 'rows': {
        const from = Math.max(0, Math.floor(msg.from));
        const to = Math.min(this.count(), from + Math.min(MAX_ROWS, Math.max(0, msg.count)));
        const layout = this.view.layouts[this.layout]!;
        const shown = this.shownColumns();
        const rows: (CellDto | null)[][] = [];
        const numbers: number[] = [];
        const lengths: number[] = [];
        for (let index = from; index < to; index++) {
          const number = this.numberOf(index);
          const cells = tableCells(decodeRecord(layout, this.view.records.at(number), this.view.codepage));
          rows.push(shown.map((column) => cells[column] ?? null));
          numbers.push(number);
          lengths.push(this.view.records.length(number));
        }
        return { type: 'rows', generation: this.generation, from, rows, numbers, lengths };
      }
      case 'record': {
        if (msg.index < 0 || msg.index >= this.count()) return undefined;
        const number = this.numberOf(msg.index);
        const layout = this.view.layouts[this.layout]!;
        const rows = this.withoutHidden(decodeRecord(layout, this.view.records.at(number), this.view.codepage));
        const fields: FieldDto[] = rows.map((row) => ({
          depth: row.depth,
          label: row.label,
          picture: describePicture(row.item),
          type: typeCode(row.item),
          start: row.start === undefined ? undefined : row.start + 1,
          length: row.length,
          group: row.item.children.length > 0,
          cell: row.cell,
          absent: row.absent,
        }));
        return {
          type: 'record', generation: this.generation, index: msg.index, number,
          length: this.view.records.length(number), fields,
        };
      }
      default:
        // Templates are the panel's: they are kept in VS Code's storage.
        return undefined;
    }
  }

  init(): CopybookHostMessage {
    const layout = this.view.layouts[this.layout]!;
    const shown = this.shownColumns();
    return {
      type: 'init',
      generation: this.generation,
      data: this.view.dataName,
      copybook: this.view.copybookName,
      layouts: this.view.layouts.map((l) => l.name),
      layout: this.layout,
      columns: shown.map((index) => columnDto(this.columns[index]!)),
      fields: this.columns.map((column) => ({
        label: column.label, type: typeCode(column.item), shown: !this.hidden.has(column.label),
      })),
      records: this.count(),
      total: this.view.records.count,
      filter: this.filter,
      template: this.template?.name ?? '',
      modified: this.template !== undefined && !sameSettings(this.template.settings, this.settings()),
      templates: [...this.templates].sort((a, b) => a.localeCompare(b)),
      varying: this.view.records.varying,
      shape: this.view.shape,
      codepage: this.view.codepage,
      notes: [...this.view.notes, ...layoutNotes(layout, this.view.records), ...this.warnings],
    };
  }

  /** What a template saved now would keep. */
  settings(): TemplateSettings {
    const labels = new Set(this.columns.map((column) => column.label));
    return {
      layout: this.layoutName(),
      hidden: [...this.hidden].filter((label) => labels.has(label)),
      filter: this.filter,
    };
  }

  /**
   * Puts a template's fields and filter in force, or with none every field
   * and every record. A template made when the copybook was different is
   * applied as far as it still fits, and the bar says what did not.
   */
  apply(name: string, settings: TemplateSettings | undefined): void {
    if (!settings) {
      this.template = undefined;
      this.choose(this.layout);
      return;
    }
    const layout = this.view.layouts.findIndex((l) => l.name === settings.layout);
    this.choose(layout >= 0 ? layout : this.layout);
    if (layout < 0) {
      this.warnings.push(`Template ${name} is for ${settings.layout}, which ${this.view.copybookName} no longer has; it is applied to ${this.layoutName()}.`);
    }
    this.hidden = new Set(settings.hidden);
    this.template = { name, settings };
    this.setFilter(settings.filter, name);
  }

  /** The template now in use has been saved under this name. */
  saved(name: string): void {
    this.template = { name, settings: this.settings() };
  }

  /** The template in use; empty for none. */
  templateName(): string {
    return this.template?.name ?? '';
  }

  copybookName(): string {
    return this.view.copybookName;
  }

  /** A template deleted: if it was in use, what it did stays, without its name. */
  forget(name: string): void {
    if (this.template?.name === name) this.template = undefined;
  }

  private choose(layout: number): void {
    this.layout = layout;
    this.columns = columns(this.view.layouts[layout]!);
    this.hidden = new Set();
    this.filter = '';
    this.selected = undefined;
    this.warnings = [];
    this.generation++;
  }

  /** A filter that does not parse is dropped, and the bar says why. */
  private setFilter(filter: string, template?: string): void {
    let selection: Selection | undefined;
    try {
      selection = parseSelection(filter, this.columns);
      this.filter = selection ? filter.trim() : '';
    } catch (err) {
      if (!(err instanceof UserFacingError)) throw err;
      this.warnings.push(`${template ? `Template ${template}'s filter` : 'The filter'} ${filter.trim()} is not used. ${err.message}`);
      this.filter = '';
    }
    this.selected = selection ? this.select(selection) : undefined;
    this.generation++;
  }

  /** Every record, decoded once: the filter can name any field, and where a field is depends on the record. */
  private select(selection: Selection): number[] {
    const layout = this.view.layouts[this.layout]!;
    const { records, codepage } = this.view;
    const out: number[] = [];
    for (let number = 0; number < records.count; number++) {
      if (selection.matches(tableCells(decodeRecord(layout, records.at(number), codepage)))) out.push(number);
    }
    return out;
  }

  private count(): number {
    return this.selected ? this.selected.length : this.view.records.count;
  }

  private numberOf(index: number): number {
    return this.selected ? this.selected[index]! : index;
  }

  private layoutName(): string {
    return this.view.layouts[this.layout]?.name ?? '';
  }

  private shownColumns(): number[] {
    return this.columns.flatMap((column, index) => (this.hidden.has(column.label) ? [] : [index]));
  }

  /**
   * The one-record view without the fields left out, and without a group
   * that then has nothing left in it to show.
   */
  private withoutHidden(rows: FieldRow[]): FieldRow[] {
    if (this.hidden.size === 0) return rows;
    const kept: FieldRow[] = [];
    /** Groups opened above the row at hand and not written yet, outermost first. */
    const waiting: FieldRow[] = [];
    for (const row of rows) {
      while (waiting.length > 0 && waiting[waiting.length - 1]!.depth >= row.depth) waiting.pop();
      if (row.item.children.length > 0) {
        waiting.push(row);
      } else if (!this.hidden.has(row.label)) {
        kept.push(...waiting.splice(0), row);
      }
    }
    return kept;
  }
}

function sameSettings(a: TemplateSettings, b: TemplateSettings): boolean {
  return a.layout === b.layout && a.filter.trim() === b.filter.trim()
    && a.hidden.length === b.hidden.length && a.hidden.every((label) => b.hidden.includes(label));
}

/**
 * The layout to open on: the first as long as most of the records are — the
 * detail record, in a copybook with a header and a trailer around it — and
 * failing that simply the first.
 */
function fitting(view: CopybookView): number {
  const length = commonestLength(view.records);
  const index = view.layouts.findIndex((l) => l.size === length);
  return index < 0 ? 0 : index;
}

/**
 * What does not fit. Fixed-length records are all one length, so that is a
 * sentence about the data set; variable ones are counted, because a few short
 * ones are usually the header and trailer another layout is for.
 */
function layoutNotes(layout: Layout, records: Records): string[] {
  if (records.count === 0) return [];
  if (!records.varying) return fixedNotes(layout, records.length(0));
  let shorter = 0;
  let longer = 0;
  for (let index = 0; index < records.count; index++) {
    const length = records.length(index);
    if (length < layout.size) shorter++;
    else if (length > layout.size) longer++;
  }
  const of = (n: number) => `${n.toLocaleString('en-US')} of ${records.count.toLocaleString('en-US')} record${records.count === 1 ? '' : 's'}`;
  const notes: string[] = [];
  // A table that depends on a count makes short records the normal case.
  if (shorter > 0 && !layout.variable) {
    notes.push(`${of(shorter)} are shorter than ${layout.name}'s ${layout.size} bytes: the fields past their end are left empty.`);
  }
  if (longer > 0) {
    notes.push(`${of(longer)} are longer than ${layout.name}'s ${layout.size} bytes: what is past its last field is not shown.`);
  }
  return notes;
}

function fixedNotes(layout: Layout, recordLength: number): string[] {
  if (layout.variable) {
    return layout.size > recordLength ? [`${layout.name} is up to ${layout.size} bytes; the records are ${recordLength}.`] : [];
  }
  if (layout.size === recordLength) return [];
  return [
    `${layout.name} is ${layout.size} bytes; the records are ${recordLength}. `
    + (layout.size > recordLength
      ? 'The fields past the end of a record are left empty.'
      : 'The bytes after the last field are not shown.'),
  ];
}

function columnDto(column: Column): CopybookColumnDto {
  const item = column.item;
  const numeric = item.type === 'zoned' || item.type === 'packed' || item.type === 'binary' || item.type === 'float';
  const type = typeCode(item);
  const start = column.offset + 1;
  return {
    label: column.label,
    qualified: column.qualified,
    type,
    start,
    length: item.size,
    width: Math.min(MAX_WIDTH, Math.max(column.label.length, `${type} ${start}:${item.size}`.length, valueWidth(item))),
    numeric,
    picture: describePicture(item),
  };
}

/** How many characters a value of this field can take on screen. */
function valueWidth(item: Item): number {
  const point = item.scale > 0 ? 1 : 0;
  const sign = item.signed ? 1 : 0;
  switch (item.type) {
    case 'zoned':
    case 'packed':
      return Math.max(item.digits, item.scale + 1) + point + sign + Math.max(0, -item.scale);
    case 'binary':
      // COMP-5 holds the whole binary range, not just the picture's digits.
      return (item.usage === 'comp-5' ? ({ 2: 5, 4: 10 } as Record<number, number>)[item.size] ?? 19 : item.digits) + point + sign;
    case 'float': return item.size === 4 ? 14 : 23;
    case 'national': return item.size / 2;
    case 'hex': return item.size * 2;
    default: return item.size;
  }
}

const USAGE_WORDS: Partial<Record<Item['usage'], string>> = {
  binary: 'COMP', packed: 'COMP-3', 'comp-5': 'COMP-5', 'comp-1': 'COMP-1', 'comp-2': 'COMP-2',
  pointer: 'POINTER', index: 'INDEX', national: 'NATIONAL',
};

function describePicture(item: Item): string {
  if (item.children.length > 0) {
    if (!item.occurs) return '';
    return `OCCURS ${item.occurs.max}${item.occurs.dependingOn ? ` DEPENDING ON ${item.occurs.dependingOn}` : ''}`;
  }
  return [item.picture, USAGE_WORDS[item.usage]].filter(Boolean).join(' ');
}
