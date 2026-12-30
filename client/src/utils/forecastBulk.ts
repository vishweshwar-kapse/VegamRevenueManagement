import { Entity, Customer, CustomerPlant, Forecast, ForecastStatus } from '@/types';
import { CreateForecastPayload } from '@/api/forecasts';
import {
  loadExcelJS, workbookToBlob, styleHeaderRow, setupSheet, addHeaderHints, refRange,
  parseAmount, parseDate, writeFailedRows, FailedRow, saveBlob,
} from './excelBulk';
import {
  idOf, headersMatch, OLD_TEMPLATE_MESSAGE, readDataRows, groupBy, checkSameAcrossRows, groupFailures,
  recognitionDateOf, defaultRealizationDate, creditDaysOf, realizationRuleOf, BulkParseResult, CheckedRow,
} from './bulkRules';
import { AMOUNT_FORMAT } from '@/utils/format';

export type { FailedRow };
export { saveBlob };

/**
 * Bulk upload for Forecasts. One spreadsheet row is one dated revenue milestone;
 * rows with the same Entity, Customer, Site, Forecast Title and Forecast Date
 * make up one forecast — the same entry the Forecast form takes. Entities,
 * customers and sites are referenced by code and resolved to IDs.
 */

export const TEMPLATE_HEADERS = [
  'Entity Code',
  'Customer Code',
  'Site Code',
  'Forecast Title',
  'Description',
  'Forecast Date',
  'Status',
  'Recognition Month',
  'Realization Month',
  'Milestone Amount',
  'Notes',
] as const;

const COL = {
  entityCode: 1,
  customerCode: 2,
  siteCode: 3,
  title: 4,
  description: 5,
  forecastDate: 6,
  status: 7,
  recognitionMonth: 8,
  realizationMonth: 9,
  amount: 10,
  notes: 11,
} as const;

const WIDTHS = [14, 16, 16, 32, 40, 14, 26, 18, 18, 16, 30];
const SHEET_NAME = 'Forecasts';

export interface ForecastRefData {
  entities: Entity[];
  customers: Customer[];
  plants: CustomerPlant[];
}

const STATUS_LABELS: Record<ForecastStatus, string> = {
  forecast_projected: 'Forecast Projected',
  fc_partial_projected_signed: 'FC Projected / Signed',
  forecast_signed: 'Forecast Signed',
  forecast_cancelled: 'Forecast Cancelled',
};

// Accept both the friendly labels and the raw status codes (case-insensitive).
const STATUS_BY_INPUT: Record<string, ForecastStatus> = (() => {
  const m: Record<string, ForecastStatus> = {};
  (Object.keys(STATUS_LABELS) as ForecastStatus[]).forEach((code) => {
    m[code.toLowerCase()] = code;
    m[STATUS_LABELS[code].toLowerCase()] = code;
  });
  m['partial_sow_partial_projected'] = 'fc_partial_projected_signed';
  m['partial sow/partial projected'] = 'fc_partial_projected_signed';
  m['fc partial projected / signed'] = 'fc_partial_projected_signed'; // earlier label
  m['partial_sow_partial_closed'] = 'forecast_signed';
  m['partial sow/partial closed'] = 'forecast_signed';
  return m;
})();

export function getFYOptions(): string[] {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const fyStart = month >= 4 ? year : year - 1;
  return [-1, 0, 1, 2].map((offset) => {
    const s = fyStart + offset;
    return `FY${String(s).slice(-2)}-${String(s + 1).slice(-2)}`;
  });
}

// ── 1. Template / error workbook (shared shell) ─────────────────────────────────

// Shared shell (dropdowns, hints, Reference sheet). With dataRows it becomes the
// error file: failed rows written under the header with the bad cells flagged.
async function buildForecastWorkbook(ref: ForecastRefData, dataRows: FailedRow[] = []): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = 'Vegam Revenue Management';
  const ws = wb.addWorksheet(SHEET_NAME);
  setupSheet(ws, TEMPLATE_HEADERS as unknown as string[], WIDTHS);

  const statusList = Object.values(STATUS_LABELS);
  for (let r = 2; r <= 500; r += 1) {
    if (ref.entities.length) {
      ws.getCell(r, COL.entityCode).dataValidation = {
        type: 'list', allowBlank: false, formulae: [refRange('A', ref.entities.length)],
        showErrorMessage: true, errorTitle: 'Invalid entity', error: 'Pick an Entity Code from the dropdown (see the Reference sheet).',
      };
    }
    if (ref.customers.length) {
      ws.getCell(r, COL.customerCode).dataValidation = {
        type: 'list', allowBlank: false, formulae: [refRange('C', ref.customers.length)],
        showErrorMessage: true, errorTitle: 'Invalid customer', error: 'Pick a Customer Code from the dropdown (see the Reference sheet).',
      };
    }
    if (ref.plants.length) {
      ws.getCell(r, COL.siteCode).dataValidation = {
        type: 'list', allowBlank: false, formulae: [refRange('E', ref.plants.length)],
        showErrorMessage: true, errorTitle: 'Invalid site', error: 'Pick a Site Code belonging to the chosen customer (see the Reference sheet).',
      };
    }
    ws.getCell(r, COL.status).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${statusList.join(',')}"`] };
  }

  addHeaderHints(ws, {
    [COL.entityCode]: 'Required. Must match an Entity Code on the Reference sheet.',
    [COL.customerCode]: 'Required. Must match a Customer Code on the Reference sheet.',
    [COL.siteCode]: 'Required. A Site Code belonging to that customer (see Reference sheet).',
    [COL.title]: 'Required. Rows with the same Entity, Customer, Site, Forecast Title and Forecast Date form one forecast — one row per milestone.',
    [COL.description]: 'Required. Same on every row of the forecast.',
    [COL.forecastDate]: "Required. Date of the forecast, e.g. 2026-04-15. Sets the forecast's FY.",
    [COL.status]: 'Optional. Only "Forecast Cancelled" is taken from here; otherwise the status is set from the milestones (a new forecast starts as "Forecast Projected"). Same on every row of the forecast.',
    [COL.recognitionMonth]: 'Required. Invoice submission (recognition) month; any date in the month, e.g. 2026-06-01.',
    [COL.realizationMonth]: 'Optional. Month the cash is expected. Leave blank to take the recognition date plus the site\'s credit period, as the form does.',
    [COL.amount]: 'Required. Milestone amount (number > 0). The forecast\'s Projection Value is the total of its milestones.',
  });

  writeFailedRows(ws, dataRows);

  // Reference sheet: Entity = A, Customer = C, Site = E (dropdown sources).
  const refWs = wb.addWorksheet('Reference');
  refWs.columns = [
    { width: 18 }, { width: 30 }, { width: 18 }, { width: 30 },
    { width: 18 }, { width: 30 }, { width: 28 }, { width: 18 },
  ];
  styleHeaderRow(refWs.addRow([
    'Entity Code', 'Entity Name', 'Customer Code', 'Customer Name',
    'Site Code', 'Site Name', 'Belongs to Customer', 'Credit Period (days)',
  ]));
  const rows = Math.max(ref.entities.length, ref.customers.length, ref.plants.length);
  for (let i = 0; i < rows; i += 1) {
    const e = ref.entities[i];
    const c = ref.customers[i];
    const p = ref.plants[i];
    const owner = p ? ref.customers.find((customer) => customer._id === idOf(p.customerId)) : undefined;
    refWs.addRow([
      e?.entityCode ?? '', e?.name ?? '',
      c?.code ?? '', c?.name ?? '',
      p?.plantCode ?? '', p?.plantName ?? '',
      p ? (typeof p.customerId === 'string' ? owner?.name ?? '' : (p.customerId as Customer)?.name ?? '') : '',
      p ? (creditDaysOf(owner, p) ?? '') : '',
    ]);
  }

  return workbookToBlob(wb);
}

export const generateTemplate = (ref: ForecastRefData): Promise<Blob> => buildForecastWorkbook(ref);

// ── 2. Parse & validate an uploaded file ────────────────────────────────────────

export type ParsedResult = BulkParseResult<CreateForecastPayload>;

export async function parseAndValidate(file: File, ref: ForecastRefData): Promise<ParsedResult> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const ws = wb.getWorksheet(SHEET_NAME) ?? wb.worksheets[0];
  if (!ws) throw new Error('The uploaded file has no worksheets.');
  // Columns are read by position, so an older template would be misread.
  if (!headersMatch(ws, TEMPLATE_HEADERS)) throw new Error(OLD_TEMPLATE_MESSAGE);

  const entityByCode = new Map(ref.entities.map((e) => [e.entityCode.toLowerCase(), e]));
  const customerByCode = new Map(ref.customers.map((c) => [c.code.toLowerCase(), c]));
  const plantByCode = new Map(ref.plants.map((p) => [p.plantCode.toLowerCase(), p]));

  const rows = readDataRows(ws, TEMPLATE_HEADERS.length);
  const result: ParsedResult = { valid: [], failed: [], totalDataRows: rows.length, totalRecords: 0 };

  const groups = groupBy(rows, (row) => [COL.entityCode, COL.customerCode, COL.siteCode, COL.title, COL.forecastDate]
    .map((col) => row.get(col).toLowerCase()).join('|'));
  result.totalRecords = groups.length;

  groups.forEach((group) => {
    const first = group[0];
    checkSameAcrossRows(group, [
      { col: COL.description, label: 'Description' },
      { col: COL.status, label: 'Status' },
      { col: COL.notes, label: 'Notes' },
    ]);

    // Record-level fields, checked on the first row.
    const entity = entityByCode.get(first.get(COL.entityCode).toLowerCase());
    if (!first.get(COL.entityCode)) first.error(COL.entityCode, 'Entity Code is required');
    else if (!entity) first.error(COL.entityCode, `No entity with code "${first.get(COL.entityCode)}"`);

    const customer = customerByCode.get(first.get(COL.customerCode).toLowerCase());
    if (!first.get(COL.customerCode)) first.error(COL.customerCode, 'Customer Code is required');
    else if (!customer) first.error(COL.customerCode, `No customer with code "${first.get(COL.customerCode)}" that you can use`);

    const plant = plantByCode.get(first.get(COL.siteCode).toLowerCase());
    if (!first.get(COL.siteCode)) first.error(COL.siteCode, 'Site Code is required');
    else if (!plant) first.error(COL.siteCode, `No site with code "${first.get(COL.siteCode)}" that you can use`);
    else if (customer && idOf(plant.customerId) !== customer._id) {
      first.error(COL.siteCode, `Site "${first.get(COL.siteCode)}" does not belong to customer "${first.get(COL.customerCode)}"`);
    }

    const title = first.get(COL.title);
    if (!title) first.error(COL.title, 'Forecast Title is required');
    const description = first.get(COL.description);
    if (!description) first.error(COL.description, 'Description is required');

    const forecastDateResult = parseDate(first.value(COL.forecastDate));
    const forecastDate = 'iso' in forecastDateResult ? forecastDateResult.iso : '';
    if ('error' in forecastDateResult) first.error(COL.forecastDate, forecastDateResult.error);

    let status: ForecastStatus = 'forecast_projected';
    const statusRaw = first.get(COL.status);
    if (statusRaw) {
      const resolved = STATUS_BY_INPUT[statusRaw.toLowerCase()];
      if (!resolved) first.error(COL.status, `Unknown status "${statusRaw}"`);
      else status = resolved;
    }

    // Milestones, one per row — the form needs a recognition month, a
    // realization month and a positive amount on each.
    const realizationRule = realizationRuleOf(customer, plant);
    const entries = group.map((row: CheckedRow) => {
      const recognition = parseDate(row.value(COL.recognitionMonth));
      if ('error' in recognition) {
        row.error(COL.recognitionMonth, recognition.error === 'Date is required' ? 'Recognition Month is required' : recognition.error);
      }
      let realizationDate = '';
      if (row.get(COL.realizationMonth)) {
        const realization = parseDate(row.value(COL.realizationMonth));
        if ('error' in realization) row.error(COL.realizationMonth, realization.error);
        else if ('iso' in recognition && realization.iso.slice(0, 7) < recognition.iso.slice(0, 7)) {
          row.error(COL.realizationMonth, 'Realization Month cannot be before the Recognition Month');
        } else realizationDate = realization.iso.slice(0, 8) + '01';
      } else if ('iso' in recognition) {
        if (realizationRule === undefined) {
          row.error(COL.realizationMonth, 'Realization Month is required: no credit period is set for this site or customer');
        } else {
          realizationDate = defaultRealizationDate(recognition.iso, realizationRule).slice(0, 8) + '01';
        }
      }
      const amountResult = parseAmount(row.value(COL.amount));
      let amount = 0;
      if ('error' in amountResult) row.error(COL.amount, amountResult.error);
      else if (amountResult.num <= 0) row.error(COL.amount, 'Milestone Amount must be greater than 0');
      else amount = amountResult.num;
      return {
        recognitionDate: 'iso' in recognition ? recognitionDateOf(recognition.iso) : '',
        realizationDate,
        amount,
      };
    });

    const failures = groupFailures(group, COL.title);
    if (failures.length) {
      result.failed.push(...failures);
      return;
    }

    const total = Math.round(entries.reduce((sum, entry) => sum + entry.amount, 0) * 100) / 100;
    result.valid.push({
      rows: group,
      payload: {
        entityId: entity!._id,
        customerId: customer!._id,
        plantId: plant!._id,
        title,
        description,
        forecastDate,
        status,
        revenueEntries: entries,
        notes: first.get(COL.notes) || undefined,
        projection: total,
      },
    });
  });

  return result;
}

// ── 3. Error workbook — same shell as the template, plus the failed rows ─────────

export const buildErrorWorkbook = (ref: ForecastRefData, failed: FailedRow[]): Promise<Blob> =>
  buildForecastWorkbook(ref, failed);

// ── 4. Export current records ───────────────────────────────────────────────────

const EXPORT_HEADERS = [
  'Forecast ID', 'Entity', 'Customer', 'Site', 'Forecast Title', 'Description', 'Forecast Date', 'FY',
  'Status', 'Currency', 'Total Value', 'Signed Value', 'Projected Value',
  'Distributions', 'Owner', 'Created',
];

export async function exportForecasts(forecasts: Forecast[]): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = 'Vegam Revenue Management';
  const ws = wb.addWorksheet('Forecasts');
  ws.columns = [
    { width: 16 }, { width: 18 }, { width: 24 }, { width: 22 }, { width: 32 }, { width: 40 }, { width: 14 }, { width: 12 },
    { width: 22 }, { width: 10 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 30 },
    { width: 18 }, { width: 12 },
  ];
  styleHeaderRow(ws.addRow(EXPORT_HEADERS));
  ws.views = [{ state: 'frozen', ySplit: 1 }];

  const name = (v: unknown, key: string) =>
    v && typeof v === 'object' ? String((v as any)[key] ?? '') : '';

  forecasts.forEach((f) => {
    const projected = f.projectedValue ?? Math.max(f.totalValue - (f.signedValue || 0), 0);
    const dist = (f.distributions || []).map((d) => `${d.fy}: ${d.total.toLocaleString(undefined, AMOUNT_FORMAT)}`).join(' | ');
    ws.addRow([
      f.forecastId,
      name(f.entityId, 'name'),
      name(f.customerId, 'name'),
      name(f.plantId, 'plantName'),
      f.title ?? '',
      f.description,
      f.forecastDate ? new Date(f.forecastDate).toISOString().slice(0, 10) : '',
      f.fy,
      STATUS_LABELS[f.status] ?? f.status,
      f.currency,
      f.totalValue,
      f.signedValue || 0,
      projected,
      dist,
      name(f.ownerId, 'name'),
      f.createdAt ? new Date(f.createdAt).toISOString().slice(0, 10) : '',
    ]);
  });

  return workbookToBlob(wb);
}
