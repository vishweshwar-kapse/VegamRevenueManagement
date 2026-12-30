import { Customer, CustomerPlant, SOW, PO } from '@/types';
import { CreatePOPayload } from '@/api/pos';
import {
  loadExcelJS, workbookToBlob, styleHeaderRow, setupSheet, addHeaderHints, refRange,
  parseAmount, parseDate, writeFailedRows, FailedRow,
} from './excelBulk';
import {
  idOf, headersMatch, OLD_TEMPLATE_MESSAGE, readDataRows, groupBy, checkSameAcrossRows, groupFailures,
  BulkParseResult,
} from './bulkRules';
import { allocatePOValue } from './poAllocation';
import { PO_STATUS_LABELS } from '@/constants/theme';

/**
 * Bulk upload for POs. One spreadsheet row links one SOW; rows with the same
 * Customer and PO Number make up one PO — the same entry the PO form takes.
 * The PO value is spread over the SOWs' milestones exactly as the form does it,
 * so uploaded POs recognize revenue like any other.
 */

export const TEMPLATE_HEADERS = [
  'PO Number',
  'Customer Code',
  'Site Code',
  'PO Date',
  'PO Value',
  'SoW ID',
  'Notes',
] as const;

const COL = {
  poNumber: 1, customerCode: 2, siteCode: 3, poDate: 4, poValue: 5, sowId: 6, notes: 7,
} as const;

const WIDTHS = [16, 16, 16, 14, 14, 18, 28];
const SHEET_NAME = 'POs';

export interface PoRefData {
  customers: Customer[];
  plants: CustomerPlant[];
  sows: SOW[];
  /** Existing POs, to see which SOWs are already covered. */
  pos: PO[];
}

const name = (v: unknown, key: string) => (v && typeof v === 'object' ? String((v as any)[key] ?? '') : '');
const STATUS_EXPORT: Record<string, string> = PO_STATUS_LABELS;

/** The live PO (not cancelled) each SOW is already on. */
function poBySOW(pos: PO[]): Map<string, PO> {
  const bySOW = new Map<string, PO>();
  pos.filter((po) => po.status !== 'cancelled')
    .forEach((po) => (po.allocations || []).forEach((allocation) => bySOW.set(idOf(allocation.sowId), po)));
  return bySOW;
}

// ── 1. Template / error workbook (shared shell) ─────────────────────────────────

async function buildWorkbook(ref: PoRefData, dataRows: FailedRow[] = []): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = 'Vegam Revenue Management';
  const ws = wb.addWorksheet(SHEET_NAME);
  setupSheet(ws, TEMPLATE_HEADERS as unknown as string[], WIDTHS);

  for (let r = 2; r <= 500; r += 1) {
    if (ref.customers.length) ws.getCell(r, COL.customerCode).dataValidation = { type: 'list', allowBlank: false, formulae: [refRange('A', ref.customers.length)] };
    if (ref.plants.length) ws.getCell(r, COL.siteCode).dataValidation = { type: 'list', allowBlank: true, formulae: [refRange('C', ref.plants.length)] };
    if (ref.sows.length) ws.getCell(r, COL.sowId).dataValidation = { type: 'list', allowBlank: false, formulae: [refRange('F', ref.sows.length)] };
  }

  addHeaderHints(ws, {
    [COL.poNumber]: 'Required. Customer-issued PO number. Rows with the same Customer and PO Number form one PO — one row per linked SoW.',
    [COL.customerCode]: 'Required. Pick a Customer Code (see Reference sheet).',
    [COL.siteCode]: 'Optional. Site issuing the PO; must belong to the customer, and every SoW must be for this site. Same on every row of the PO.',
    [COL.poDate]: 'Required. PO date, e.g. 2026-04-15. Same on every row of the PO.',
    [COL.poValue]: "Required. Approved PO value (number > 0). It is spread over the SOWs' milestones, earliest recognition first. Same on every row of the PO.",
    [COL.sowId]: 'Required. A SoW of this customer that is linked to a forecast, not cancelled and not on another PO (see Reference sheet). All SoWs of a PO must share one currency.',
  });

  writeFailedRows(ws, dataRows);

  // Reference sheet: Customer=A, Site=C, SOW=F (dropdown sources).
  const refWs = wb.addWorksheet('Reference');
  refWs.columns = [
    { width: 16 }, { width: 28 }, { width: 16 }, { width: 26 }, { width: 24 },
    { width: 16 }, { width: 34 }, { width: 24 }, { width: 16 }, { width: 10 }, { width: 12 }, { width: 16 },
  ];
  styleHeaderRow(refWs.addRow([
    'Customer Code', 'Customer Name',
    'Site Code', 'Site Name', 'Belongs to Customer',
    'SoW ID', 'SoW Title', 'SoW Customer', 'SoW Site', 'Currency', 'Status', 'Already on PO',
  ]));
  const onPO = poBySOW(ref.pos);
  const rows = Math.max(ref.customers.length, ref.plants.length, ref.sows.length);
  for (let i = 0; i < rows; i += 1) {
    const c = ref.customers[i]; const p = ref.plants[i]; const s = ref.sows[i];
    refWs.addRow([
      c?.code ?? '', c?.name ?? '',
      p?.plantCode ?? '', p?.plantName ?? '', name(p?.customerId, 'name'),
      s?.sowId ?? '', s?.title ?? '', name(s?.customerId, 'name'), name(s?.plantId, 'plantCode'),
      s?.currency ?? '', s?.status ?? '', s ? (onPO.get(s._id)?.poNumber ?? '') : '',
    ]);
  }

  return workbookToBlob(wb);
}

export const generateTemplate = (ref: PoRefData): Promise<Blob> => buildWorkbook(ref);

// ── 2. Parse & validate ────────────────────────────────────────────────────────

export type ParsedResult = BulkParseResult<CreatePOPayload>;

export async function parseAndValidate(file: File, ref: PoRefData): Promise<ParsedResult> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const ws = wb.getWorksheet(SHEET_NAME) ?? wb.worksheets[0];
  if (!ws) throw new Error('The uploaded file has no worksheets.');
  if (!headersMatch(ws, TEMPLATE_HEADERS)) throw new Error(OLD_TEMPLATE_MESSAGE);

  const customerByCode = new Map(ref.customers.map((c) => [c.code.toLowerCase(), c]));
  const plantByCode = new Map(ref.plants.map((p) => [p.plantCode.toLowerCase(), p]));
  const sowById = new Map(ref.sows.map((s) => [s.sowId.toLowerCase(), s]));
  const onPO = poBySOW(ref.pos);
  // Milestone amounts other POs already cover.
  const covered = new Map<string, number>();
  ref.pos.filter((po) => po.status !== 'cancelled')
    .flatMap((po) => po.allocations || [])
    .flatMap((allocation) => allocation.milestoneAllocations || [])
    .forEach((item) => covered.set(item.sowMilestoneId, (covered.get(item.sowMilestoneId) || 0) + item.amount));
  // SOWs taken by a PO accepted earlier in this file.
  const takenInFile = new Map<string, string>();

  const rows = readDataRows(ws, TEMPLATE_HEADERS.length);
  const result: ParsedResult = { valid: [], failed: [], totalDataRows: rows.length, totalRecords: 0 };
  const groups = groupBy(rows, (row) => `${row.get(COL.customerCode).toLowerCase()}|${row.get(COL.poNumber).toLowerCase()}`);
  result.totalRecords = groups.length;

  groups.forEach((group) => {
    const first = group[0];
    checkSameAcrossRows(group, [
      { col: COL.siteCode, label: 'Site Code' },
      { col: COL.poDate, label: 'PO Date' },
      { col: COL.poValue, label: 'PO Value' },
      { col: COL.notes, label: 'Notes' },
    ]);

    const poNumber = first.get(COL.poNumber);
    if (!poNumber) first.error(COL.poNumber, 'PO Number is required');

    const customer = customerByCode.get(first.get(COL.customerCode).toLowerCase());
    if (!first.get(COL.customerCode)) first.error(COL.customerCode, 'Customer Code is required');
    else if (!customer) first.error(COL.customerCode, `No customer with code "${first.get(COL.customerCode)}" that you can use`);

    let plant: CustomerPlant | undefined;
    const siteCode = first.get(COL.siteCode);
    if (siteCode) {
      plant = plantByCode.get(siteCode.toLowerCase());
      if (!plant) first.error(COL.siteCode, `No site with code "${siteCode}" that you can use`);
      else if (customer && idOf(plant.customerId) !== customer._id) {
        first.error(COL.siteCode, `Site does not belong to customer "${first.get(COL.customerCode)}"`);
      }
    }

    const dateResult = parseDate(first.value(COL.poDate));
    const poDate = 'iso' in dateResult ? dateResult.iso : '';
    if ('error' in dateResult) first.error(COL.poDate, dateResult.error === 'Date is required' ? 'PO Date is required' : dateResult.error);

    const valueResult = parseAmount(first.value(COL.poValue));
    let poValue = 0;
    if ('error' in valueResult) first.error(COL.poValue, valueResult.error);
    else if (valueResult.num <= 0) first.error(COL.poValue, 'PO Value must be greater than 0');
    else poValue = valueResult.num;

    // SOWs — the ones the PO form would offer: the customer's (and site's),
    // not cancelled, not on another PO, with milestones, in one currency.
    const seen = new Set<string>();
    const sows: (SOW | undefined)[] = group.map((row) => {
      const raw = row.get(COL.sowId);
      if (!raw) { row.error(COL.sowId, 'SoW ID is required'); return undefined; }
      const sow = sowById.get(raw.toLowerCase());
      if (!sow) { row.error(COL.sowId, `No SoW with ID "${raw}" that you can use`); return undefined; }
      if (customer && idOf(sow.customerId) !== customer._id) row.error(COL.sowId, `SoW does not belong to customer "${first.get(COL.customerCode)}"`);
      else if (plant && idOf(sow.plantId) !== plant._id) row.error(COL.sowId, `SoW ${sow.sowId} is for a different site than this PO`);
      else if (sow.status === 'cancelled') row.error(COL.sowId, `SoW ${sow.sowId} is cancelled, so it cannot have a PO`);
      else if (!sow.forecastId) row.error(COL.sowId, `SoW ${sow.sowId} is not linked to a forecast, so it cannot have a PO`);
      else if (onPO.has(sow._id)) row.error(COL.sowId, `SoW ${sow.sowId} is already on PO ${onPO.get(sow._id)!.poNumber}`);
      else if (takenInFile.has(sow._id)) row.error(COL.sowId, `SoW ${sow.sowId} is already on PO ${takenInFile.get(sow._id)} earlier in this file`);
      else if (seen.has(sow._id)) row.error(COL.sowId, `SoW ${sow.sowId} is listed twice for this PO`);
      else if (!sow.milestones?.length) row.error(COL.sowId, `SoW ${sow.sowId} has no milestones for this PO to cover`);
      seen.add(sow._id);
      return sow;
    });
    const firstSOW = sows.find((sow): sow is SOW => !!sow);
    group.forEach((row, index) => {
      const sow = sows[index];
      if (sow && firstSOW && sow !== firstSOW && (sow.currency || '') !== (firstSOW.currency || '')) {
        row.error(COL.sowId, `A PO holds one currency: SoW ${sow.sowId} is in ${sow.currency}, SoW ${firstSOW.sowId} in ${firstSOW.currency}`);
      }
    });

    // Spread the PO value over the milestones, as the form does.
    let allocations: ReturnType<typeof allocatePOValue> = [];
    if (!group.some((row) => row.errors.length) && poValue > 0) {
      allocations = allocatePOValue(poValue, sows as SOW[], [], covered);
      allocations.forEach((allocation, index) => {
        if (allocation.amount <= 0) {
          group[index].error(COL.sowId, 'The PO value is used up by the SoWs listed before this one, so this SoW would get nothing');
        }
      });
    }

    const failures = groupFailures(group, COL.poNumber);
    if (failures.length) {
      result.failed.push(...failures);
      return;
    }

    (sows as SOW[]).forEach((sow) => takenInFile.set(sow._id, poNumber));
    result.valid.push({
      rows: group,
      payload: {
        poNumber,
        customerId: customer!._id,
        plantId: plant?._id,
        poDate,
        poValue,
        allocations: allocations.map((allocation) => ({
          ...allocation,
          milestoneAllocations: allocation.milestoneAllocations.filter((item) => item.amount > 0),
        })),
        notes: first.get(COL.notes) || undefined,
      },
    });
  });

  return result;
}

export const buildPoErrorWorkbook = (ref: PoRefData, failed: FailedRow[]): Promise<Blob> =>
  buildWorkbook(ref, failed);

// ── 4. Export ───────────────────────────────────────────────────────────────────

const EXPORT_HEADERS = [
  'PO Number', 'Customer', 'Site', 'PO Date', 'PO Value', 'Effective Value',
  'Invoiced', 'Remaining', 'Currency', 'Status', 'Linked SoWs', 'Created',
];

export async function exportPos(pos: PO[]): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = 'Vegam Revenue Management';
  const ws = wb.addWorksheet('POs');
  setupSheet(ws, EXPORT_HEADERS, [16, 24, 22, 12, 14, 14, 14, 14, 10, 12, 12, 12]);

  pos.forEach((p) => {
    ws.addRow([
      p.poNumber,
      name(p.customerId, 'name'),
      name(p.plantId, 'plantName'),
      p.poDate ? new Date(p.poDate).toISOString().slice(0, 10) : '',
      p.poValue || 0,
      p.effectivePOValue ?? p.poValue ?? 0,
      p.invoicedValue || 0,
      p.remainingValue ?? 0,
      p.currency ?? '',
      STATUS_EXPORT[p.status] ?? p.status,
      (p.allocations || []).length,
      p.createdAt ? new Date(p.createdAt).toISOString().slice(0, 10) : '',
    ]);
  });

  return workbookToBlob(wb);
}
