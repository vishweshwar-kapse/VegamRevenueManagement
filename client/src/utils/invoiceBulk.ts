import dayjs from 'dayjs';
import { Customer, CustomerPlant, PO, SOW, Invoice } from '@/types';
import { CreateInvoicePayload } from '@/api/invoices';
import {
  loadExcelJS, workbookToBlob, styleHeaderRow, setupSheet, addHeaderHints, refRange,
  parseAmount, parseDate, writeFailedRows, FailedRow,
} from './excelBulk';
import { idOf, headersMatch, OLD_TEMPLATE_MESSAGE, readDataRows, BulkParseResult } from './bulkRules';
import { defaultPayByDate } from './creditPeriod';
import { AMOUNT_FORMAT } from '@/utils/format';

/**
 * Bulk upload for Invoices. One spreadsheet row = one draft invoice billing one
 * PO — as the Invoice form allows. The amount is spread over the PO's milestones
 * (earliest recognition first), never beyond what is still to be invoiced on
 * each, so uploaded invoices can take receipts like any other. Currency comes
 * from the PO. Invoices are created as drafts; issue them from the list.
 */

export const TEMPLATE_HEADERS = [
  'Customer Code',
  'Site Code',
  'Invoice Date',
  'Pay By Date',
  'PO Number',
  'Amount',
  'Line Description',
  'Tax Amount',
  'Tax Description',
  'Description',
  'Notes',
] as const;

const COL = {
  customerCode: 1, siteCode: 2, invoiceDate: 3, payByDate: 4, poNumber: 5,
  amount: 6, lineDescription: 7, taxAmount: 8, taxDescription: 9, description: 10, notes: 11,
} as const;

const WIDTHS = [16, 16, 14, 14, 16, 14, 30, 12, 18, 30, 28];
const SHEET_NAME = 'Invoices';

export interface InvoiceRefData {
  customers: Customer[];
  plants: CustomerPlant[];
  pos: PO[];
  /** SOWs, for milestone descriptions and recognition order. */
  sows: SOW[];
  /** Existing invoices, for the amounts already invoiced on each milestone. */
  invoices: Invoice[];
}

const name = (v: unknown, key: string) => (v && typeof v === 'object' ? String((v as any)[key] ?? '') : '');
const poKey = (customerId: string, poNumber: string) => `${customerId}|${poNumber.toLowerCase()}`;
const round2 = (value: number) => Math.round(value * 100) / 100;
const STATUS_EXPORT: Record<string, string> = {
  draft: 'Draft', issued: 'Issued', partial: 'Partially Paid', paid: 'Paid', overdue: 'Overdue', cancelled: 'Cancelled',
};

/** What is left to invoice on a PO, as the Invoice form works it out. */
const remainingOf = (po: PO): number =>
  Math.max(po.remainingValue ?? ((po.effectivePOValue ?? po.poValue) - (po.invoicedValue || 0)), 0);

// ── 1. Template / error workbook (shared shell) ─────────────────────────────────

async function buildWorkbook(ref: InvoiceRefData, dataRows: FailedRow[] = []): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = 'Vegam Revenue Management';
  const ws = wb.addWorksheet(SHEET_NAME);
  setupSheet(ws, TEMPLATE_HEADERS as unknown as string[], WIDTHS);

  const invoiceable = ref.pos.filter((po) => po.status !== 'cancelled' && remainingOf(po) > 0);
  for (let r = 2; r <= 500; r += 1) {
    if (ref.customers.length) ws.getCell(r, COL.customerCode).dataValidation = { type: 'list', allowBlank: false, formulae: [refRange('A', ref.customers.length)] };
    if (ref.plants.length) ws.getCell(r, COL.siteCode).dataValidation = { type: 'list', allowBlank: true, formulae: [refRange('C', ref.plants.length)] };
    if (invoiceable.length) ws.getCell(r, COL.poNumber).dataValidation = { type: 'list', allowBlank: false, formulae: [refRange('F', invoiceable.length)] };
  }

  addHeaderHints(ws, {
    [COL.customerCode]: 'Required. Pick a Customer Code (see Reference sheet).',
    [COL.siteCode]: "Optional. Billing site; must belong to the customer. Blank takes the PO's site, else the customer's default site.",
    [COL.invoiceDate]: 'Required. Invoice date, e.g. 2026-04-15.',
    [COL.payByDate]: "Optional. Payment due date. Blank takes the customer's fixed rule if it has one (e.g. 5th of the 3rd month), else the invoice date plus the site's credit period, as the form does.",
    [COL.poNumber]: 'Required. PO being billed: one of the customer\'s POs that is not cancelled and has value left to invoice.',
    [COL.amount]: "Required. Amount to invoice (number > 0, before tax). It is spread over the PO's milestones, earliest first, and cannot exceed what is still to be invoiced on the PO.",
    [COL.lineDescription]: "Optional. Blank takes the billed milestones' descriptions.",
    [COL.taxAmount]: 'Optional. Tax amount (number ≥ 0).',
    [COL.taxDescription]: 'Optional. e.g. GST 18%. Defaults to NA.',
  });

  writeFailedRows(ws, dataRows);

  // Reference sheet: Customer=A, Site=C, PO=F (dropdown sources).
  const refWs = wb.addWorksheet('Reference');
  refWs.columns = [
    { width: 16 }, { width: 28 }, { width: 16 }, { width: 26 }, { width: 24 },
    { width: 18 }, { width: 24 }, { width: 10 }, { width: 16 },
  ];
  styleHeaderRow(refWs.addRow([
    'Customer Code', 'Customer Name',
    'Site Code', 'Site Name', 'Belongs to Customer',
    'PO Number', 'PO Customer', 'Currency', 'Left to Invoice',
  ]));
  const rows = Math.max(ref.customers.length, ref.plants.length, invoiceable.length);
  for (let i = 0; i < rows; i += 1) {
    const c = ref.customers[i]; const p = ref.plants[i]; const po = invoiceable[i];
    refWs.addRow([
      c?.code ?? '', c?.name ?? '',
      p?.plantCode ?? '', p?.plantName ?? '', name(p?.customerId, 'name'),
      po?.poNumber ?? '', name(po?.customerId, 'name'), po?.currency ?? '', po ? remainingOf(po) : '',
    ]);
  }

  return workbookToBlob(wb);
}

export const generateTemplate = (ref: InvoiceRefData): Promise<Blob> => buildWorkbook(ref);

// ── 2. Parse & validate ────────────────────────────────────────────────────────

export type ParsedResult = BulkParseResult<CreateInvoicePayload>;

export async function parseAndValidate(file: File, ref: InvoiceRefData): Promise<ParsedResult> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const ws = wb.getWorksheet(SHEET_NAME) ?? wb.worksheets[0];
  if (!ws) throw new Error('The uploaded file has no worksheets.');
  if (!headersMatch(ws, TEMPLATE_HEADERS)) throw new Error(OLD_TEMPLATE_MESSAGE);

  const customerByCode = new Map(ref.customers.map((c) => [c.code.toLowerCase(), c]));
  const plantByCode = new Map(ref.plants.map((p) => [p.plantCode.toLowerCase(), p]));
  const plantById = new Map(ref.plants.map((p) => [p._id, p]));
  // POs keyed by customer + number, since PO numbers are unique per customer.
  const poByKey = new Map(ref.pos.map((po) => [poKey(idOf(po.customerId), po.poNumber), po]));
  const sowById = new Map(ref.sows.map((sow) => [sow._id, sow]));

  // Already invoiced per PO milestone: issued invoices (not drafts or cancelled),
  // as the form counts them — plus what earlier rows of this file take.
  const invoiced = new Map<string, number>();
  ref.invoices
    .filter((invoice) => !['draft', 'cancelled'].includes(invoice.status))
    .forEach((invoice) => invoice.lineItems.forEach((line) => (line.milestoneAllocations || []).forEach((item) => {
      const key = `${idOf(line.poId)}:${idOf(item.sowId)}:${item.sowMilestoneId}`;
      invoiced.set(key, (invoiced.get(key) || 0) + (Number(item.amount) || 0));
    })));

  const rows = readDataRows(ws, TEMPLATE_HEADERS.length);
  const result: ParsedResult = { valid: [], failed: [], totalDataRows: rows.length, totalRecords: rows.length };

  rows.forEach((row) => {
    const customer = customerByCode.get(row.get(COL.customerCode).toLowerCase());
    if (!row.get(COL.customerCode)) row.error(COL.customerCode, 'Customer Code is required');
    else if (!customer) row.error(COL.customerCode, `No customer with code "${row.get(COL.customerCode)}" that you can use`);

    // PO — the customer's, not cancelled, with value left, linked to milestones.
    let po: PO | undefined;
    const poNumber = row.get(COL.poNumber);
    if (!poNumber) row.error(COL.poNumber, 'PO Number is required');
    else if (customer) {
      po = poByKey.get(poKey(customer._id, poNumber));
      if (!po) row.error(COL.poNumber, `No PO "${poNumber}" for customer "${row.get(COL.customerCode)}"`);
      else if (po.status === 'cancelled') row.error(COL.poNumber, `PO "${poNumber}" is cancelled`);
      else if (remainingOf(po) <= 0) row.error(COL.poNumber, `PO "${poNumber}" has nothing left to invoice`);
      else if (!(po.allocations || []).some((allocation) => allocation.milestoneAllocations?.length)) {
        row.error(COL.poNumber, `PO "${poNumber}" is not linked to SoW milestones yet — open it on the Purchase Orders page and save it first`);
      }
    }

    // Site — must belong to the customer; blank takes the PO's, else the customer's default.
    const customerPlants = customer ? ref.plants.filter((p) => idOf(p.customerId) === customer._id) : [];
    let plant: CustomerPlant | undefined;
    const siteCode = row.get(COL.siteCode);
    if (siteCode) {
      plant = plantByCode.get(siteCode.toLowerCase());
      if (!plant) row.error(COL.siteCode, `No site with code "${siteCode}" that you can use`);
      else if (customer && idOf(plant.customerId) !== customer._id) {
        row.error(COL.siteCode, `Site does not belong to customer "${row.get(COL.customerCode)}"`);
      }
    } else if (customer) {
      plant = (po?.plantId ? plantById.get(idOf(po.plantId)) : undefined)
        || customerPlants.find((p) => p.isDefault) || customerPlants[0];
    }

    const invoiceResult = parseDate(row.value(COL.invoiceDate));
    const invoiceDate = 'iso' in invoiceResult ? invoiceResult.iso : '';
    if ('error' in invoiceResult) {
      row.error(COL.invoiceDate, invoiceResult.error === 'Date is required' ? 'Invoice Date is required' : invoiceResult.error);
    }

    let payByDate = '';
    if (row.get(COL.payByDate)) {
      const payResult = parseDate(row.value(COL.payByDate));
      if ('error' in payResult) row.error(COL.payByDate, payResult.error);
      else payByDate = payResult.iso;
    } else if (invoiceDate) {
      payByDate = defaultPayByDate(dayjs(invoiceDate), customer, plant).format('YYYY-MM-DD');
    }

    const amountResult = parseAmount(row.value(COL.amount));
    let amount = 0;
    if ('error' in amountResult) row.error(COL.amount, amountResult.error);
    else if (amountResult.num <= 0) row.error(COL.amount, 'Amount must be greater than 0');
    else amount = round2(amountResult.num);

    let taxAmount = 0;
    if (row.get(COL.taxAmount)) {
      const taxResult = parseAmount(row.value(COL.taxAmount));
      if ('error' in taxResult) row.error(COL.taxAmount, taxResult.error);
      else taxAmount = taxResult.num;
    }

    // Spread the amount over the PO's milestones, earliest recognition first,
    // each up to what is still to be invoiced on it.
    const allocations: { sowId: string; sowMilestoneId: string; amount: number; description?: string }[] = [];
    if (po && amount > 0 && !row.errors.length) {
      const poId = po._id;
      const candidates = (po.allocations || []).flatMap((allocation) => {
        const sowId = idOf(allocation.sowId);
        const sow = sowById.get(sowId);
        return (allocation.milestoneAllocations || [])
          .filter((item) => item.amount > 0)
          .map((item) => {
            const milestone = sow?.milestones?.find((m) => m._id === item.sowMilestoneId);
            const key = `${poId}:${sowId}:${item.sowMilestoneId}`;
            return {
              key,
              sowId,
              sowMilestoneId: item.sowMilestoneId,
              available: round2(Math.max(item.amount - (invoiced.get(key) || 0), 0)),
              recognitionDate: milestone?.recognitionDate || '',
              description: milestone?.description,
            };
          });
      }).sort((a, b) => a.recognitionDate.localeCompare(b.recognitionDate));
      const available = round2(candidates.reduce((sum, item) => sum + item.available, 0));
      if (amount > available + 0.01) {
        row.error(COL.amount, `More than is still to be invoiced on PO "${poNumber}" (${po.currency} ${available.toLocaleString(undefined, AMOUNT_FORMAT)})`);
      } else {
        let left = amount;
        candidates.forEach((item) => {
          const take = round2(Math.min(item.available, left));
          if (take <= 0) return;
          left = round2(left - take);
          allocations.push({ sowId: item.sowId, sowMilestoneId: item.sowMilestoneId, amount: take, description: item.description });
        });
      }
    }

    if (row.errors.length) {
      result.failed.push({ values: row.values, errors: row.errors });
      return;
    }

    // Later rows of this file see these milestones as invoiced.
    allocations.forEach((item) => {
      const key = `${po!._id}:${item.sowId}:${item.sowMilestoneId}`;
      invoiced.set(key, (invoiced.get(key) || 0) + item.amount);
    });
    const autoDescription = Array.from(new Set(allocations.map((item) => item.description?.trim()).filter(Boolean))).join('; ');
    result.valid.push({
      rows: [row],
      payload: {
        customerId: customer!._id,
        plantId: plant?._id,
        invoiceDate,
        payByDate,
        lineItems: [{
          poId: po!._id,
          description: row.get(COL.lineDescription) || autoDescription || `PO ${po!.poNumber}`,
          amount,
          milestoneAllocations: allocations.map(({ sowId, sowMilestoneId, amount: allocated }) => ({
            sowId, sowMilestoneId, amount: allocated,
          })),
        }],
        taxAmount,
        taxDescription: row.get(COL.taxDescription) || 'NA',
        description: row.get(COL.description) || undefined,
        notes: row.get(COL.notes) || undefined,
      },
    });
  });

  return result;
}

export const buildInvoiceErrorWorkbook = (ref: InvoiceRefData, failed: FailedRow[]): Promise<Blob> =>
  buildWorkbook(ref, failed);

// ── 4. Export ───────────────────────────────────────────────────────────────────

const EXPORT_HEADERS = [
  'Invoice #', 'Customer', 'Site', 'Invoice Date', 'Pay By', 'Currency',
  'Expected Amount', 'Tax', 'Received Amount', 'Status', 'Line Items', 'Outstanding', 'Created',
];

export async function exportInvoices(invoices: Invoice[]): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = 'Vegam Revenue Management';
  const ws = wb.addWorksheet('Invoices');
  setupSheet(ws, EXPORT_HEADERS, [16, 24, 22, 12, 12, 10, 14, 12, 14, 12, 11, 14, 12]);

  const d = (s?: string) => (s ? new Date(s).toISOString().slice(0, 10) : '');
  invoices.forEach((inv) => {
    ws.addRow([
      inv.invoiceNumber,
      name(inv.customerId, 'name'),
      name(inv.plantId, 'plantName'),
      d(inv.invoiceDate),
      d(inv.payByDate),
      inv.currency ?? '',
      inv.invoiceValue ?? 0,
      inv.taxAmount ?? 0,
      inv.realizedAmount ?? 0,
      STATUS_EXPORT[inv.status] ?? inv.status,
      (inv.lineItems || []).length,
      inv.outstandingAmount ?? 0,
      d(inv.createdAt),
    ]);
  });

  return workbookToBlob(wb);
}
