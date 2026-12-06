import type {
  CellDto, CopybookClientMessage, CopybookColumnDto, CopybookHostMessage, FieldDto,
} from '../shared/copybookProtocol';
import { columns, typeCode, type Column, type Item, type Layout } from './copybook';
import { UserFacingError } from './errors';
import { decodeRecord, tableCells, type FieldRow } from './recordDecode';
import { parseSelection, type Selection } from './recordSelection';
import { commonestLength, type Records } from './records';
import type { TemplateFile } from './templateFile';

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
  /** The copybook's text, for Export… to write the template in front of. */
  source: string;
  /** The template the copybook file carries, when it is a template file. */
  shared?: TemplateFile;
}

/** What a template keeps for one layout. */
export interface LayoutSettings {
  /**
   * The fields left out, by label. Kept by what is left out rather than what
   * is shown, so a field added to the copybook later is shown, not lost.
   */
  hidden: string[];
  /** Which of the layout's records to show. */
  filter: string;
  /** Which records are this layout's: File Manager's record identification criteria. */
  identify: string;
}

/**
 * What a template keeps, File Manager's way: for each layout the fields left
 * out, which records to show, and how its records are told from the others';
 * and the layout to open on.
 */
export interface TemplateSettings {
  layout: string;
  /** By layout name; a layout with nothing set is left out. */
  layouts: Record<string, LayoutSettings>;
}

/** One layout's columns, and what has been set for it. */
interface LayoutState {
  columns: Column[];
  hidden: Set<string>;
  filter: string;
  selection?: Selection;
  identify: string;
  identification?: Selection;
}

const fresh = (layout: Layout): LayoutState => ({ columns: columns(layout), hidden: new Set(), filter: '', identify: '' });

/**
 * The host's half of the Alt+F3 view, without VS Code: the answers to what
 * the view asks. Kept apart from the panel so it can be tested, and driven
 * from a plain page while the view is being worked on.
 *
 * Once any layout says which records are its, each record is the first
 * layout it matches, or failing that one that says nothing — the one its
 * length fits, if any does. The table shows the records of the layout chosen
 * that its filter lets through; rows and records are counted among those,
 * and each comes with its number in the data set, which is what the view shows.
 */
export class CopybookModel {
  private layout = 0;
  private states: LayoutState[];
  /** Each record's layout, by number; -1 for none. Undefined while no layout says which records are its. */
  private owners?: Int32Array;
  /** The records the table shows, by number; undefined when that is every one. */
  private selected?: number[];
  private generation = 0;
  /** Said in the bar until the next change: what of a template or filter no longer fits the copybook. */
  private warnings: string[] = [];
  /** The template in use, and what it held when it was applied or saved. */
  private template?: { name: string; settings: TemplateSettings };
  /** The templates saved for this copybook, by name. The panel keeps them; the view lists them. */
  templates: string[] = [];

  constructor(private view: CopybookView) {
    this.states = view.layouts.map(fresh);
    this.layout = fitting(view);
    this.refresh();
  }

  /**
   * New bytes for the same data and copybook: Alt+F3 pressed on it again.
   * What was set for each layout stays, as it would on a refresh.
   */
  replace(view: CopybookView): void {
    const before = this.settings();
    this.view = view;
    this.states = view.layouts.map(fresh);
    this.warnings = [];
    const layout = view.layouts.findIndex((l) => l.name === before.layout);
    this.layout = layout >= 0 ? layout : fitting(view);
    this.load(before);
    this.refresh();
  }

  /** The reply to a message from the view, if it needs one. */
  answer(msg: CopybookClientMessage): CopybookHostMessage | undefined {
    const state = this.states[this.layout]!;
    switch (msg.type) {
      case 'ready':
        return this.init();
      case 'layout':
        if (msg.index < 0 || msg.index >= this.view.layouts.length) return undefined;
        this.layout = msg.index;
        this.warnings = [];
        this.selected = this.select();
        this.generation++;
        return this.init();
      case 'fields':
        state.hidden = new Set(msg.hidden.filter((label) => typeof label === 'string'));
        this.generation++;
        return this.init();
      case 'filter': {
        let selection: Selection | undefined;
        try {
          selection = parseSelection(msg.filter, state.columns);
        } catch (err) {
          if (err instanceof UserFacingError) return { type: 'filterError', filter: msg.filter, message: err.message };
          throw err;
        }
        state.filter = selection ? msg.filter.trim() : '';
        state.selection = selection;
        this.warnings = [];
        this.selected = this.select();
        this.generation++;
        return this.init();
      }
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
        // Templates and identification are the panel's: one is kept in VS Code's
        // storage, the other asked for in its input box.
        return undefined;
    }
  }

  init(): CopybookHostMessage {
    const layout = this.view.layouts[this.layout]!;
    const state = this.states[this.layout]!;
    const owners = this.owners;
    const tally = owners ? countOwners(owners, this.view.layouts.length) : undefined;
    const notes = [...this.view.notes, ...layoutNotes(layout, this.view.records, this.members())];
    if (tally && tally.none > 0) {
      notes.push(`${tally.none.toLocaleString('en-US')} record${tally.none === 1 ? ' matches' : 's match'} no layout's identification and `
        + `${tally.none === 1 ? 'is' : 'are'} not shown. A layout with none takes the records no other layout claims.`);
    }
    return {
      type: 'init',
      generation: this.generation,
      data: this.view.dataName,
      copybook: this.view.copybookName,
      layouts: this.view.layouts.map((l) => l.name),
      layout: this.layout,
      layoutCounts: tally?.counts ?? null,
      identify: state.identify,
      columns: this.shownColumns().map((index) => columnDto(state.columns[index]!)),
      fields: state.columns.map((column) => ({
        label: column.label, type: typeCode(column.item), shown: !state.hidden.has(column.label),
      })),
      records: this.count(),
      total: this.view.records.count,
      filter: state.filter,
      template: this.template?.name ?? '',
      modified: this.template !== undefined && !sameSettings(this.template.settings, this.settings()),
      templates: [...this.templates].sort((a, b) => a.localeCompare(b)),
      shared: this.view.shared?.name ?? '',
      varying: this.view.records.varying,
      shape: this.view.shape,
      codepage: this.view.codepage,
      notes: [...notes, ...this.warnings],
    };
  }

  /** What a template saved now would keep. */
  settings(): TemplateSettings {
    const layouts: Record<string, LayoutSettings> = {};
    this.states.forEach((state, index) => {
      const labels = new Set(state.columns.map((column) => column.label));
      const hidden = [...state.hidden].filter((label) => labels.has(label)).sort();
      if (hidden.length > 0 || state.filter || state.identify) {
        layouts[this.view.layouts[index]!.name] = { hidden, filter: state.filter, identify: state.identify };
      }
    });
    return { layout: this.layoutName(), layouts };
  }

  /**
   * Puts a template in force, or with none every field and every record of
   * every layout. A template made when the copybook was different is applied
   * as far as it still fits, and the bar says what did not.
   */
  apply(name: string, settings: TemplateSettings | undefined): void {
    this.states = this.view.layouts.map(fresh);
    this.warnings = [];
    if (!settings) {
      this.template = undefined;
      this.refresh();
      return;
    }
    const layout = this.view.layouts.findIndex((l) => l.name === settings.layout);
    if (layout >= 0) this.layout = layout;
    this.load(settings, name);
    this.template = { name, settings };
    this.refresh();
  }

  /** The template now in use has been saved under this name. */
  saved(name: string): void {
    this.template = { name, settings: this.settings() };
  }

  /** The template in use; empty for none. */
  templateName(): string {
    return this.template?.name ?? '';
  }

  /** A template deleted: if it was in use, what it did stays, without its name. */
  forget(name: string): void {
    if (this.template?.name === name) this.template = undefined;
  }

  copybookName(): string {
    return this.view.copybookName;
  }

  /** The copybook's text, without any template a file put in front of it. */
  copybookSource(): string {
    return this.view.source;
  }

  /** The template the copybook file carries, if it is a template file. */
  sharedTemplate(): TemplateFile | undefined {
    return this.view.shared;
  }

  /** What the template in use held when it was applied or saved. */
  appliedSettings(): TemplateSettings | undefined {
    return this.template?.settings;
  }

  layoutName(): string {
    return this.view.layouts[this.layout]?.name ?? '';
  }

  /** Which records are the layout on screen, as typed; empty when it does not say. */
  identifyText(): string {
    return this.states[this.layout]!.identify;
  }

  /** Why this would not do as the layout's identification; undefined when it would. */
  checkIdentify(text: string): string | undefined {
    try {
      parseSelection(text, this.states[this.layout]!.columns);
      return undefined;
    } catch (err) {
      if (err instanceof UserFacingError) return err.message;
      throw err;
    }
  }

  /** Says which records are the layout on screen; empty takes that back. */
  setIdentify(text: string): void {
    const state = this.states[this.layout]!;
    state.identification = parseSelection(text, state.columns);
    state.identify = state.identification ? text.trim() : '';
    this.warnings = [];
    this.refresh();
  }

  /** Settings by layout name, as far as they still fit; what does not is a warning. */
  private load(settings: TemplateSettings, template?: string): void {
    const who = template ? `Template ${template}` : 'What was set';
    for (const [name, wanted] of Object.entries(settings.layouts)) {
      const index = this.view.layouts.findIndex((l) => l.name === name);
      if (index < 0) {
        this.warnings.push(`${who} is for ${name} too, which ${this.view.copybookName} no longer has.`);
        continue;
      }
      const state = this.states[index]!;
      state.hidden = new Set(wanted.hidden);
      const parse = (text: string, what: string): Selection | undefined => {
        try {
          return parseSelection(text, state.columns);
        } catch (err) {
          if (!(err instanceof UserFacingError)) throw err;
          this.warnings.push(`${who}: the ${what} on ${name}, ${text.trim()}, is not used. ${err.message}`);
          return undefined;
        }
      };
      state.selection = parse(wanted.filter, 'filter');
      state.filter = state.selection ? wanted.filter.trim() : '';
      state.identification = parse(wanted.identify, 'identification');
      state.identify = state.identification ? wanted.identify.trim() : '';
    }
    if (template && !this.view.layouts.some((l) => l.name === settings.layout)) {
      this.warnings.push(`${who} opens on ${settings.layout}, which ${this.view.copybookName} no longer has.`);
    }
  }

  /** Works out again which layout each record is, and which records the table shows. */
  private refresh(): void {
    this.owners = this.identify();
    this.selected = this.select();
    this.generation++;
  }

  /**
   * Each record's layout: the first whose identification it matches, else
   * one with none — the one its length fits, if any does. Every record is
   * decoded once for each layout with an identification, as far as the
   * first that matches.
   */
  private identify(): Int32Array | undefined {
    if (!this.states.some((state) => state.identification)) return undefined;
    const { records, codepage, layouts } = this.view;
    const open = this.states.flatMap((state, index) => (state.identification ? [] : [index]));
    const owners = new Int32Array(records.count);
    for (let number = 0; number < records.count; number++) {
      const bytes = records.at(number);
      let owner = this.states.findIndex((state, index) =>
        state.identification?.matches(tableCells(decodeRecord(layouts[index]!, bytes, codepage))) ?? false);
      if (owner < 0 && open.length > 0) owner = open.find((index) => layouts[index]!.size === bytes.length) ?? open[0]!;
      owners[number] = owner;
    }
    return owners;
  }

  /** The records of the layout on screen, every one when no layout says which are its. */
  private members(): number[] | undefined {
    const owners = this.owners;
    if (!owners) return undefined;
    const out: number[] = [];
    for (let number = 0; number < owners.length; number++) if (owners[number] === this.layout) out.push(number);
    return out;
  }

  /** Those of them the filter lets through. */
  private select(): number[] | undefined {
    const { selection } = this.states[this.layout]!;
    const members = this.members();
    if (!selection) return members;
    const layout = this.view.layouts[this.layout]!;
    const { records, codepage } = this.view;
    const numbers = members ?? Array.from({ length: records.count }, (_, number) => number);
    return numbers.filter((number) => selection.matches(tableCells(decodeRecord(layout, records.at(number), codepage))));
  }

  private count(): number {
    return this.selected ? this.selected.length : this.view.records.count;
  }

  private numberOf(index: number): number {
    return this.selected ? this.selected[index]! : index;
  }

  private shownColumns(): number[] {
    const { columns: all, hidden } = this.states[this.layout]!;
    return all.flatMap((column, index) => (hidden.has(column.label) ? [] : [index]));
  }

  /**
   * The one-record view without the fields left out, and without a group
   * that then has nothing left in it to show.
   */
  private withoutHidden(rows: FieldRow[]): FieldRow[] {
    const { hidden } = this.states[this.layout]!;
    if (hidden.size === 0) return rows;
    const kept: FieldRow[] = [];
    /** Groups opened above the row at hand and not written yet, outermost first. */
    const waiting: FieldRow[] = [];
    for (const row of rows) {
      while (waiting.length > 0 && waiting[waiting.length - 1]!.depth >= row.depth) waiting.pop();
      if (row.item.children.length > 0) {
        waiting.push(row);
      } else if (!hidden.has(row.label)) {
        kept.push(...waiting.splice(0), row);
      }
    }
    return kept;
  }
}

function countOwners(owners: Int32Array, layouts: number): { counts: number[]; none: number } {
  const counts = new Array<number>(layouts).fill(0);
  let none = 0;
  for (const owner of owners) {
    if (owner < 0) none++;
    else counts[owner]!++;
  }
  return { counts, none };
}

/**
 * Whether a template still holds what the view shows. Which layout is on
 * screen does not count: looking at the header records changes nothing.
 */
function sameSettings(a: TemplateSettings, b: TemplateSettings): boolean {
  const key = (t: TemplateSettings) => JSON.stringify(Object.keys(t.layouts).sort().map((name) => {
    const l = t.layouts[name]!;
    return [name, [...l.hidden].sort(), l.filter.trim(), l.identify.trim()];
  }).filter(([, hidden, filter, identify]) => (hidden as string[]).length > 0 || filter || identify));
  return key(a) === key(b);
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
 * ones are usually the header and trailer another layout is for. Once the
 * records are identified, only the layout's own are counted.
 */
function layoutNotes(layout: Layout, records: Records, members?: number[]): string[] {
  const count = members ? members.length : records.count;
  if (count === 0) return [];
  if (!records.varying) return fixedNotes(layout, records.length(members ? members[0]! : 0));
  let shorter = 0;
  let longer = 0;
  for (let at = 0; at < count; at++) {
    const length = records.length(members ? members[at]! : at);
    if (length < layout.size) shorter++;
    else if (length > layout.size) longer++;
  }
  const of = (n: number) => `${n.toLocaleString('en-US')} of ${count.toLocaleString('en-US')} record${count === 1 ? '' : 's'}`;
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
