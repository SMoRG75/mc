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

export type CopybookHostMessage =
  | {
    type: 'init';
    data: string;
    copybook: string;
    layouts: string[];
    layout: number;
    columns: CopybookColumnDto[];
    records: number;
    /** Whether records differ in length, so each one's is shown. */
    varying: boolean;
    /** `FB 80`, `VB 204`; empty for a file with no record format of its own. */
    shape: string;
    codepage: string;
    /** Things the user should know before trusting what is shown. */
    notes: string[];
  }
  /** `lengths` is each record's length in bytes, its length field not counted. */
  | { type: 'rows'; layout: number; from: number; rows: (CellDto | null)[][]; lengths: number[] }
  | { type: 'record'; layout: number; index: number; length: number; fields: FieldDto[] };

export type CopybookClientMessage =
  | { type: 'ready' }
  | { type: 'rows'; from: number; count: number }
  | { type: 'record'; index: number }
  | { type: 'layout'; index: number };
