/**
 * Between the extension host and the Alt+F3 view of records through a copybook.
 *
 * The host holds the bytes and decodes; the view asks for the rows it is about
 * to show. A data set of a million records is then a million records of bytes
 * in the host and forty decoded rows on screen, not a million rows of JSON.
 *
 * Like `protocol.ts`, plain data only: both sides import it.
 */

/** One column of the table: an elementary field at one set of subscripts. */
export interface CopybookColumnDto {
  label: string;
  /** `AMOUNT(2) OF LINE OF ORDER-REC`, for the tooltip. */
  qualified: string;
  /** File Manager's codes: AN, ZD, PD, BI, FP, NA, HX. */
  type: string;
  /** One-based, as File Manager and ISPF count. */
  start: number;
  length: number;
  /** Characters the column is laid out for. */
  width: number;
  numeric: boolean;
  /** `S9(7)V99 COMP-3`, for the tooltip. */
  picture: string;
}

export interface CellDto {
  text: string;
  /** Why the bytes are not what the field says; `text` is then their hex. */
  invalid?: string;
}

/** One line of the one-record view: a group or an elementary field. */
export interface FieldDto {
  depth: number;
  label: string;
  picture: string;
  type: string;
  /** One-based; absent when the field is not in this record. */
  start?: number;
  length: number;
  group: boolean;
  cell?: CellDto;
  absent?: 'count' | 'short';
}

/** A column in the field chooser: every column of the layout, shown or not. */
export interface FieldChoiceDto {
  label: string;
  type: string;
  shown: boolean;
}

export type CopybookHostMessage =
  | {
    type: 'init';
    /**
     * Counts every change to what the view shows — layout, fields, filter, new
     * bytes — so rows asked for before one are known for stale when they come.
     */
    generation: number;
    data: string;
    copybook: string;
    layouts: string[];
    layout: number;
    /** Records of each layout, once any layout says which are its; null before. */
    layoutCounts: number[] | null;
    /** Which records are this layout's, as typed; empty when it does not say. */
    identify: string;
    /** The columns shown, in record order. */
    columns: CopybookColumnDto[];
    fields: FieldChoiceDto[];
    /** Records the filter lets through: every one when there is no filter. */
    records: number;
    /** Records in the data set. */
    total: number;
    /** The filter in force, as typed; empty for none. */
    filter: string;
    /** The template in use, empty for none, and whether fields or filter have changed since. */
    template: string;
    modified: boolean;
    /** The templates for this copybook, by name: those saved here, and the file's. */
    templates: string[];
    /** The template the copybook file itself carries; empty when it carries none. */
    shared: string;
    /** Whether records differ in length, so each one's is shown. */
    varying: boolean;
    /** `FB 80`, `VB 204`; empty for a file with no record format of its own. */
    shape: string;
    codepage: string;
    /** Things the user should know before trusting what is shown. */
    notes: string[];
  }
  /**
   * Rows from `from` on, counted among the records the filter lets through.
   * `numbers` is each one's place in the data set, from 0; `lengths` its
   * length in bytes, its length field not counted.
   */
  | { type: 'rows'; generation: number; from: number; rows: (CellDto | null)[][]; numbers: number[]; lengths: number[] }
  /** `index` among the records let through, `number` in the data set. */
  | { type: 'record'; generation: number; index: number; number: number; length: number; fields: FieldDto[] }
  /** The filter typed did not parse; the one before it stays in force. */
  | { type: 'filterError'; filter: string; message: string };

export type CopybookClientMessage =
  | { type: 'ready' }
  | { type: 'rows'; from: number; count: number }
  | { type: 'record'; index: number }
  | { type: 'layout'; index: number }
  /** The labels of the columns not to show. */
  | { type: 'fields'; hidden: string[] }
  | { type: 'filter'; filter: string }
  /** Empty name: no template — every field and every record. */
  | { type: 'useTemplate'; name: string }
  /** The host asks for the name. */
  | { type: 'saveTemplate' }
  /** Says which records are the layout on screen; the host asks for the condition. */
  | { type: 'identify' }
  /** Writes the copybook with the template in front of it, to share. The host asks where. */
  | { type: 'exportTemplate' }
  | { type: 'deleteTemplate'; name: string };
