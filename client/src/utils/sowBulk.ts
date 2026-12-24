import { Entity, Customer, CustomerPlant, Forecast, SOW, SOWStatus } from '@/types';
import { CreateSOWPayload } from '@/api/sows';
import { SOW_STATUS_LABELS, SOW_STATUS_OPTIONS } from '@/constants/theme';
import { currentSowStatus } from './sowStatus';
import {
  loadExcelJS, workbookToBlob, styleHeaderRow, setupSheet, addHeaderHints, refRange,
  cellToString, parseAmount, parseDate, writeFailedRows, FailedRow,
} from './excelBulk';

/**
 * Bulk upload for SOWs. One spreadsheet row represents one SOW milestone.
 * Entities/customers/sites are referenced by code and resolved to IDs.
 */

export const TEMPLATE_HEADERS = [
  'Entity Code',
  'Customer Code',
  'Site Code',
  'Title',
  'Description',
  'Status',
  'SOW Date',
  'Milestone Description',
  'Milestone Amount',
  'Recognition Month',
  'Realization Date',
  'Link Forecast ID',
  'Link Forecast Milestone ID',
  'Notes',
] as const;

const COL = {
  entityCode: 1, customerCode: 2, siteCode: 3, title: 4, description: 5, status: 6,
  sowDate: 7, msDescription: 8, msAmount: 9, recognitionDate: 10,
  realizationDate: 11, forecastId: 12, forecastMilestoneId: 13, notes: 14,
} as const;

const WIDTHS = [14, 16, 16, 34, 30, 20, 16, 30, 14, 18, 18, 18, 28, 28];
const SHEET_NAME = 'SOWs';

export interface SowRefData {
  entities: Entity[];
  customers: Customer[];
  plants: CustomerPlant[];
  forecasts: Forecast[];
}

const STATUS_BY_INPUT: Record<string, SOWStatus> = Object.fromEntries(
  SOW_STATUS_OPTIONS.map(({ value, label }) => [label.toLowerCase(), value]),
);

const custId = (v: unknown) => (typeof v === 'string' ? v : (v as { _id: string })?._id);
const name = (v: unknown, key: string) => (v && typeof v === 'object' ? String((v as any)[key] ?? '') : '');

// ── 1. Template / error workbook (shared shell) ─────────────────────────────────

// Shared shell (dropdowns, hints, Reference sheet). With dataRows it becomes the
// error file: failed rows written under the header with the bad cells flagged,
// keeping the same dropdowns/Reference data as the template.
async function buildWorkbook(ref: SowRefData, dataRows: FailedRow[] = []): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = 'Vegam Revenue Management';
  const ws = wb.addWorksheet(SHEET_NAME);
  setupSheet(ws, TEMPLATE_HEADERS as unknown as string[], WIDTHS);

  const statusList = SOW_STATUS_OPTIONS.map((s) => s.label);
  for (let r = 2; r <= 500; r += 1) {
    if (ref.entities.length) ws.getCell(r, COL.entityCode).dataValidation = { type: 'list', allowBlank: false, formulae: [refRange('A', ref.entities.length)] };
    if (ref.customers.length) ws.getCell(r, COL.customerCode).dataValidation = { type: 'list', allowBlank: false, formulae: [refRange('C', ref.customers.length)] };
    if (ref.plants.length) ws.getCell(r, COL.siteCode).dataValidation = { type: 'list', allowBlank: false, formulae: [refRange('E', ref.plants.length)] };
    ws.getCell(r, COL.status).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${statusList.join(',')}"`] };
    if (ref.forecasts.length) ws.getCell(r, COL.forecastId).dataValidation = { type: 'list', allowBlank: true, formulae: [refRange('H', ref.forecasts.length)] };
  }

  addHeaderHints(ws, {
    [COL.entityCode]: 'Required. Pick an Entity Code (see Reference sheet).',
    [COL.customerCode]: 'Required. Pick a Customer Code (see Reference sheet).',
    [COL.siteCode]: 'Required. Pick a Site Code belonging to that customer.',
    [COL.title]: 'Required. SOW title.',
    [COL.status]: 'Optional. Draft, Submitted, Signed or Cancelled. Defaults to Draft.',
    [COL.sowDate]: 'Required. Date of the overall SOW, e.g. 2026-04-15.',
    [COL.msAmount]: 'Milestone amount (number > 0).',
    [COL.recognitionDate]: 'Required. Recognition month; enter any date in the month, e.g. 2026-04-01.',
    [COL.realizationDate]: 'Required. Expected cash realization date, e.g. 2026-05-15.',
    [COL.forecastId]: 'Optional. Link an existing Forecast ID; leave blank to auto-create one.',
    [COL.forecastMilestoneId]: 'Optional. Must be a milestone ID on the selected forecast.',
  });

  // Error file: write the failed rows and flag the offending cells.
  writeFailedRows(ws, dataRows);

  // Reference sheet: Entity=A, Customer=C, Site=E, Forecast=H (dropdown sources).
  const refWs = wb.addWorksheet('Reference');
  refWs.columns = [
    { width: 16 }, { width: 28 }, { width: 16 }, { width: 28 },
    { width: 16 }, { width: 26 }, { width: 24 }, { width: 18 }, { width: 34 },
    { width: 24 }, { width: 30 },
  ];
  styleHeaderRow(refWs.addRow([
    'Entity Code', 'Entity Name', 'Customer Code', 'Customer Name',
    'Site Code', 'Site Name', 'Belongs to Customer',
    'Forecast ID', 'Forecast Description', 'Forecast Customer', 'Forecast Milestone IDs',
  ]));
  const rows = Math.max(ref.entities.length, ref.customers.length, ref.plants.length, ref.forecasts.length);
  for (let i = 0; i < rows; i += 1) {
    const e = ref.entities[i]; const c = ref.customers[i]; const p = ref.plants[i]; const f = ref.forecasts[i];
    refWs.addRow([
      e?.entityCode ?? '', e?.name ?? '',
      c?.code ?? '', c?.name ?? '',
      p?.plantCode ?? '', p?.plantName ?? '', name(p?.customerId, 'name'),
      f?.forecastId ?? '', f?.description ?? '', name(f?.customerId, 'name'),
      (f?.revenueEntries || []).map((entry) => entry.milestoneId).filter(Boolean).join(', '),
    ]);
  }

  return workbookToBlob(wb);
}

export const generateTemplate = (ref: SowRefData): Promise<Blob> => buildWorkbook(ref);

// ── 2. Parse & validate ────────────────────────────────────────────────────────

export interface ParsedResult {
  valid: { rowNumber: number; payload: CreateSOWPayload }[];
  failed: FailedRow[];
  totalDataRows: number;
}

export async function parseAndValidate(file: File, ref: SowRefData): Promise<ParsedResult> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const ws = wb.getWorksheet(SHEET_NAME) ?? wb.worksheets[0];
  if (!ws) throw new Error('The uploaded file has no worksheets.');

  const entityByCode = new Map(ref.entities.map((e) => [e.entityCode.toLowerCase(), e]));
  const customerByCode = new Map(ref.customers.map((c) => [c.code.toLowerCase(), c]));
  const plantByCode = new Map(ref.plants.map((p) => [p.plantCode.toLowerCase(), p]));
  const forecastById = new Map(ref.forecasts.map((f) => [f.forecastId.toLowerCase(), f]));

  const valid: ParsedResult['valid'] = [];
  const failed: FailedRow[] = [];
  let totalDataRows = 0;

  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const values: (string | number | null)[] = [];
    for (let c = 1; c <= TEMPLATE_HEADERS.length; c += 1) values.push(cellToString(row.getCell(c).value) || null);
    if (values.every((v) => v === null || v === '')) return;
    totalDataRows += 1;

    const errors: FailedRow['errors'] = [];
    const get = (col: number) => cellToString(row.getCell(col).value);

    const entity = entityByCode.get(get(COL.entityCode).toLowerCase());
    if (!get(COL.entityCode)) errors.push({ col: COL.entityCode, message: 'Entity Code is required' });
    else if (!entity) errors.push({ col: COL.entityCode, message: `No entity with code "${get(COL.entityCode)}"` });

    const customer = customerByCode.get(get(COL.customerCode).toLowerCase());
    if (!get(COL.customerCode)) errors.push({ col: COL.customerCode, message: 'Customer Code is required' });
    else if (!customer) errors.push({ col: COL.customerCode, message: `No customer with code "${get(COL.customerCode)}"` });

    const plant = plantByCode.get(get(COL.siteCode).toLowerCase());
    if (!get(COL.siteCode)) errors.push({ col: COL.siteCode, message: 'Site Code is required' });
    else if (!plant) errors.push({ col: COL.siteCode, message: `No site with code "${get(COL.siteCode)}"` });
    else if (customer && String(custId(plant.customerId)) !== customer._id) {
      errors.push({ col: COL.siteCode, message: `Site does not belong to customer "${get(COL.customerCode)}"` });
    }

    if (!get(COL.title)) errors.push({ col: COL.title, message: 'Title is required' });
    const sowDateResult = parseDate(row.getCell(COL.sowDate).value);
    let sowDate = '';
    if ('error' in sowDateResult) errors.push({ col: COL.sowDate, message: sowDateResult.error });
    else sowDate = sowDateResult.iso;

    let status: SOWStatus = 'draft';
    const statusRaw = get(COL.status);
    if (statusRaw) {
      const resolved = STATUS_BY_INPUT[statusRaw.toLowerCase()];
      if (!resolved) errors.push({ col: COL.status, message: `Unknown status "${statusRaw}" — use Draft, Submitted, Signed or Cancelled` });
      else status = resolved;
    }

    if (!get(COL.msDescription)) errors.push({ col: COL.msDescription, message: 'Milestone Description is required' });
    const amtRes = parseAmount(row.getCell(COL.msAmount).value);
    let amount = 0;
    if ('error' in amtRes) errors.push({ col: COL.msAmount, message: amtRes.error });
    else if (amtRes.num <= 0) errors.push({ col: COL.msAmount, message: 'Milestone Amount must be greater than 0' });
    else amount = amtRes.num;

    const recognitionDateResult = parseDate(row.getCell(COL.recognitionDate).value);
    let recognitionDate = '';
    if ('error' in recognitionDateResult) {
      errors.push({ col: COL.recognitionDate, message: recognitionDateResult.error });
    } else recognitionDate = recognitionDateResult.iso;

    const realizationDateResult = parseDate(row.getCell(COL.realizationDate).value);
    let realizationDate = '';
    if ('error' in realizationDateResult) {
      errors.push({ col: COL.realizationDate, message: realizationDateResult.error });
    } else realizationDate = realizationDateResult.iso;

    // Optional forecast link
    let forecastId: string | undefined;
    const fRaw = get(COL.forecastId);
    if (fRaw) {
      const f = forecastById.get(fRaw.toLowerCase());
      if (!f) errors.push({ col: COL.forecastId, message: `No forecast with ID "${fRaw}"` });
      else if (customer && String(custId(f.customerId)) !== customer._id) {
        errors.push({ col: COL.forecastId, message: 'Forecast belongs to a different customer' });
      } else if (plant && String(custId(f.plantId)) !== plant._id) {
        errors.push({ col: COL.forecastId, message: 'Forecast belongs to a different site' });
      } else forecastId = f._id;
    }
    const forecastMilestoneId = get(COL.forecastMilestoneId) || undefined;
    if (forecastMilestoneId && !forecastId) {
      errors.push({ col: COL.forecastMilestoneId, message: 'Select the forecast containing this milestone' });
    } else if (forecastMilestoneId) {
      const forecast = ref.forecasts.find((item) => item._id === forecastId);
      if (!forecast?.revenueEntries?.some((entry) => entry.milestoneId === forecastMilestoneId)) {
        errors.push({ col: COL.forecastMilestoneId, message: 'Milestone ID is not on the selected forecast' });
      }
    }

    if (errors.length > 0) { failed.push({ values, errors }); return; }

    valid.push({
      rowNumber,
      payload: {
        entityId: entity!._id,
        customerId: customer!._id,
        plantId: plant!._id,
        title: get(COL.title),
        description: get(COL.description) || undefined,
        sowDate,
        status,
        milestones: [{
          description: get(COL.msDescription),
          amount,
          recognitionDate,
          realizationDate,
          forecastMilestoneId,
        }],
        forecastId,
        autoCreateForecast: !forecastId, // no explicit link → auto-create one
        notes: get(COL.notes) || undefined,
      },
    });
  });

  return { valid, failed, totalDataRows };
}

// ── 3. Server-rejected row → commented error row ────────────────────────────────

export function payloadToFailedRow(payload: CreateSOWPayload, ref: SowRefData, message: string): FailedRow {
  const entity = ref.entities.find((e) => e._id === payload.entityId);
  const customer = ref.customers.find((c) => c._id === payload.customerId);
  const plant = ref.plants.find((p) => p._id === payload.plantId);
  const forecast = ref.forecasts.find((f) => f._id === payload.forecastId);
  const m = payload.milestones[0];
  return {
    values: [
      entity?.entityCode ?? '', customer?.code ?? '', plant?.plantCode ?? '',
      payload.title, payload.description ?? '',
      payload.status ? SOW_STATUS_LABELS[payload.status] : '',
      payload.sowDate ?? '',
      m?.description ?? '', m?.amount ?? 0, m?.recognitionDate ?? '',
      m?.realizationDate ?? '', forecast?.forecastId ?? '',
      m?.forecastMilestoneId ?? '', payload.notes ?? '',
    ],
    errors: [{ col: COL.title, message }],
  };
}

export const buildSowErrorWorkbook = (ref: SowRefData, failed: FailedRow[]): Promise<Blob> =>
  buildWorkbook(ref, failed);

// ── 4. Export ───────────────────────────────────────────────────────────────────

const EXPORT_HEADERS = [
  'SOW ID', 'SOW Date', 'Entity', 'Customer', 'Site', 'Title', 'Status', 'Currency',
  'Milestone No.', 'Milestone Description', 'Recognition Date', 'Realization Date', 'FY',
  'Amount', 'Forecast', 'Forecast Milestone ID', 'Total Value', 'Signed Value', 'Created',
];

export async function exportSows(sows: SOW[]): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = 'Vegam Revenue Management';
  const ws = wb.addWorksheet('SOWs');
  setupSheet(ws, EXPORT_HEADERS, [16, 14, 18, 24, 22, 36, 18, 10, 24, 30, 18, 18, 12, 14, 18, 28, 14, 14, 12]);

  sows.forEach((s) => {
    const total = s.totalValue ?? (s.milestones || []).reduce((sum, m) => sum + (m.amount || 0), 0);
    const milestones = s.milestones?.length ? s.milestones : [undefined];
    milestones.forEach((milestone) => {
      const recognitionDate = milestone?.recognitionDate || milestone?.deliveryDate;
      ws.addRow([
        s.sowId,
        s.sowDate ? new Date(s.sowDate).toISOString().slice(0, 10) : '',
        name(s.entityId, 'name'),
        name(s.customerId, 'name'),
        name(s.plantId, 'plantName'),
        s.title,
        SOW_STATUS_LABELS[currentSowStatus(s)],
        s.currency ?? '',
        milestone?.milestoneNo ?? '',
        milestone?.description ?? '',
        recognitionDate ? new Date(recognitionDate).toISOString().slice(0, 10) : '',
        milestone?.realizationDate ? new Date(milestone.realizationDate).toISOString().slice(0, 10) : '',
        milestone?.fy ?? '',
        milestone?.amount ?? '',
        name(s.forecastId, 'forecastId'),
        milestone?.forecastMilestoneId ?? '',
        total,
        s.signedValue || 0,
        s.createdAt ? new Date(s.createdAt).toISOString().slice(0, 10) : '',
      ]);
    });
  });

  return workbookToBlob(wb);
}
