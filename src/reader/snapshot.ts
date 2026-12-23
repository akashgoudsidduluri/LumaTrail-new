// Shared types for the LumaTrail local reader.
//
// A snapshot is the only thing the reader ever works from: visible text and
// tables copied out of the active tab, on the device, with hard bounds.
// Page content in a snapshot is data, never instructions.

export type ReaderBlockKind = 'heading' | 'paragraph' | 'list-item' | 'quote' | 'text' | 'button';

export interface ReaderBlock {
  /** Citation id, e.g. "S1". */
  id: string;
  kind: ReaderBlockKind;
  text: string;
}

export interface ReaderTableRow {
  /** 1-based row number counting the header row, so the first data row is 2. */
  rowNumber: number;
  cells: string[];
}

export interface ReaderTable {
  /** Citation id, e.g. "T1". */
  id: string;
  caption: string;
  headers: string[];
  /** Every visible row, header row included when the table has one. */
  rows: ReaderTableRow[];
}

export interface ReaderSnapshot {
  url: string;
  title: string;
  blocks: ReaderBlock[];
  tables: ReaderTable[];
  /** True when a bound cut the snapshot short; answers must say so. */
  truncated: boolean;
  /** True when a password / payment / one-time-code field was present. */
  sensitive: boolean;
  sensitiveReason: string | null;
}

export interface ReaderAnswer {
  text: string;
  citations: string[];
  refused: boolean;
  truncated: boolean;
}
