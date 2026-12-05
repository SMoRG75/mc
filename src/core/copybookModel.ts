import type {
  CellDto, CopybookClientMessage, CopybookColumnDto, CopybookHostMessage, FieldDto,
} from '../shared/copybookProtocol';
import { columns, typeCode, type Column, type Item, type Layout } from './copybook';
import { decodeRecord, tableCells } from './recordDecode';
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
 * The host's half of the Alt+F3 view, without VS Code: the answers to what
 * the view asks. Kept apart from the panel so it can be tested, and driven
 * from a plain page while the view is being worked on.
 */
export class CopybookModel {
  private layout = 0;
  private columns: Column[] = [];

  constructor(private view: CopybookView) {
    this.choose(fitting(view));
  }

  /** New bytes for the same data and copybook: Alt+F3 pressed on it again. */
  replace(view: CopybookView): void {
    this.view = view;
    this.choose(this.layout < view.layouts.length ? this.layout : fitting(view));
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
      case 'rows': {
        const from = Math.max(0, Math.floor(msg.from));
        const { records } = this.view;
        const to = Math.min(records.count, from + Math.min(MAX_ROWS, Math.max(0, msg.count)));
        const layout = this.view.layouts[this.layout]!;
        const rows: (CellDto | null)[][] = [];
        const lengths: number[] = [];
        for (let index = from; index < to; index++) {
          rows.push(tableCells(decodeRecord(layout, records.at(index), this.view.codepage)).map((cell) => cell ?? null));
          lengths.push(records.length(index));
        }
        return { type: 'rows', layout: this.layout, from, rows, lengths };
      }
      case 'record': {
        const { records } = this.view;
        if (msg.index < 0 || msg.index >= records.count) return undefined;
        const layout = this.view.layouts[this.layout]!;
        const fields: FieldDto[] = decodeRecord(layout, records.at(msg.index), this.view.codepage).map((row) => ({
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
        return { type: 'record', layout: this.layout, index: msg.index, length: records.length(msg.index), fields };
      }
    }
  }

  init(): CopybookHostMessage {
    const layout = this.view.layouts[this.layout]!;
    return {
      type: 'init',
      data: this.view.dataName,
      copybook: this.view.copybookName,
      layouts: this.view.layouts.map((l) => l.name),
      layout: this.layout,
      columns: this.columns.map(columnDto),
      records: this.view.records.count,
      varying: this.view.records.varying,
      shape: this.view.shape,
      codepage: this.view.codepage,
      notes: [...this.view.notes, ...layoutNotes(layout, this.view.records)],
    };
  }

  private choose(layout: number): void {
    this.layout = layout;
    this.columns = columns(this.view.layouts[layout]!);
  }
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
