import type ExcelJS from 'exceljs';
import dayjs from 'dayjs';
import { Customer, CustomerPlant } from '@/types';
import { autoRealizationDate, creditPeriodDaysFor, realizationRuleFor, RealizationRule } from './creditPeriod';
import { cellToString, FailedRow } from './excelBulk';

/**
 * Rules shared by the bulk uploads, kept identical to the entry forms so a
 * spreadsheet row is accepted or refused exactly as the same entry on screen.
 */

export const idOf = (value: unknown): string =>
  (typeof value === 'string' ? value : String((value as { _id?: string } | null)?._id ?? ''));

/**
 * Every record of a paged list endpoint (the server returns at most 200 a page).
 * `fetch` receives the page number and returns the axios response.
 */
export async function fetchAllPages<T>(fetch: (page: number, limit: number) => Promise<{ data: unknown }>): Promise<T[]> {
  const limit = 200;
  const first = (await fetch(1, limit)).data as { data?: T[]; pagination?: { total?: number } };
  const items = [...(first.data || [])];
  const pages = Math.ceil((first.pagination?.total || items.length) / limit);
  const rest = await Promise.all(
    Array.from({ length: Math.max(pages - 1, 0) }, (_, index) => fetch(index + 2, limit)),
  );
  rest.forEach((response) => items.push(...(((response.data as { data?: T[] }).data) || [])));
  return items;
}

/** Recognition dates are kept as the last Friday of the recognition month (as the forms do). */
export function recognitionDateOf(iso: string): string {
  const lastDay = dayjs(iso).endOf('month').startOf('day');
  return lastDay.subtract((lastDay.day() + 2) % 7, 'day').format('YYYY-MM-DD');
}

/** Credit period of a site (its own, else its customer's), or undefined when neither is set. */
export const creditDaysOf = (customer?: Customer, plant?: CustomerPlant) => creditPeriodDaysFor(customer, plant);

/** How realization defaults for a site: its customer's fixed rule, else the credit period. */
export const realizationRuleOf = (customer?: Customer, plant?: CustomerPlant) => realizationRuleFor(customer, plant);

/** Expected cash-in date from the recognition month and the realization rule, as the forms default it. */
export function defaultRealizationDate(recognitionIso: string, rule: RealizationRule): string {
  return autoRealizationDate(dayjs(recognitionIso), rule)!.format('YYYY-MM-DD');
}

/** A site's currency, else its customer's default, as the forms choose it. */
export function siteCurrencyOf(plant?: CustomerPlant, customer?: Customer): string {
  return plant?.currency || customer?.defaultCurrency || 'USD';
}

/** True when the sheet's first row is exactly the template's header row. */
export function headersMatch(ws: ExcelJS.Worksheet, headers: readonly string[]): boolean {
  const row = ws.getRow(1);
  return headers.every((header, index) => cellToString(row.getCell(index + 1).value) === header);
}

export const OLD_TEMPLATE_MESSAGE =
  'The columns in this file do not match the current template. Download the latest template and try again.';

/** A parsed spreadsheet row: its values (for the error file) and the problems found in it. */
export interface SheetRow {
  rowNumber: number;
  values: (string | number | null)[];
  errors: FailedRow['errors'];
}

/** A data row being checked: read helpers plus the errors found so far. */
export interface CheckedRow extends SheetRow {
  get: (col: number) => string;
  value: (col: number) => ExcelJS.CellValue;
  error: (col: number, message: string) => void;
}

/** The sheet's data rows (blank rows skipped), ready to be checked. */
export function readDataRows(ws: ExcelJS.Worksheet, columnCount: number): CheckedRow[] {
  const rows: CheckedRow[] = [];
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const values: (string | number | null)[] = [];
    for (let c = 1; c <= columnCount; c += 1) values.push(cellToString(row.getCell(c).value) || null);
    if (values.every((v) => v === null || v === '')) return;
    const errors: FailedRow['errors'] = [];
    rows.push({
      rowNumber,
      values,
      errors,
      get: (col) => cellToString(row.getCell(col).value),
      value: (col) => row.getCell(col).value,
      error: (col, message) => { errors.push({ col, message }); },
    });
  });
  return rows;
}

/** Groups rows by key, keeping the order in which each key first appears. */
export function groupBy<T>(items: T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  items.forEach((item) => {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) || []), item]);
  });
  return [...groups.values()];
}

/**
 * Columns that describe the whole record must read the same on each of its rows;
 * a differing cell is flagged rather than silently ignored.
 */
export function checkSameAcrossRows(rows: CheckedRow[], cols: { col: number; label: string }[]): void {
  const [first, ...rest] = rows;
  rest.forEach((row) => cols.forEach(({ col, label }) => {
    if (row.get(col) !== first.get(col)) {
      row.error(col, `${label} differs from row ${first.rowNumber}, the first row of this record — make them the same`);
    }
  }));
}

/**
 * One record built from several rows. If any row has a problem, none of the
 * record's rows is uploaded and the others are flagged so the file explains why.
 */
export function groupFailures(rows: SheetRow[], firstCol: number): FailedRow[] {
  if (!rows.some((row) => row.errors.length)) return [];
  return rows.map((row) => ({
    values: row.values,
    errors: row.errors.length
      ? row.errors
      : [{ col: firstCol, message: 'Not uploaded: another row of the same record has a problem' }],
  }));
}

/** A record ready to send, with the spreadsheet rows it was built from. */
export interface BulkRecord<P> {
  payload: P;
  rows: SheetRow[];
}

export interface BulkParseResult<P> {
  valid: BulkRecord<P>[];
  failed: FailedRow[];
  totalDataRows: number;
  /** Records in the file (a record may span several rows). */
  totalRecords: number;
}

/** Rows rejected by the server: every row of the record, with the server's reason on the first column. */
export function rejectedRows(rows: SheetRow[], message: string, col = 1): FailedRow[] {
  return rows.map((row) => ({ values: row.values, errors: [{ col, message }] }));
}
