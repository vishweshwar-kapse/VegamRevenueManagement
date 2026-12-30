import type ExcelJS from 'exceljs';
import dayjs from 'dayjs';
import { Customer, CustomerPlant, Currency, Entity, Forecast, Invoice, PO, SOW, SOWStatus } from '@/types';
import { forecastsApi, CreateForecastPayload } from '@/api/forecasts';
import { sowsApi, CreateSOWPayload } from '@/api/sows';
import { posApi } from '@/api/pos';
import { invoicesApi, CreateInvoicePayload } from '@/api/invoices';
import { SOW_STATUS_OPTIONS } from '@/constants/theme';
import {
  loadExcelJS, workbookToBlob, styleHeaderRow, setupSheet, addHeaderHints, refRange,
  parseAmount, parseDate, cellToString, ERROR_ARGB,
} from './excelBulk';
import {
  idOf, readDataRows, groupBy, checkSameAcrossRows, CheckedRow,
  recognitionDateOf, defaultRealizationDate, realizationRuleOf, siteCurrencyOf,
} from './bulkRules';
import { allocatePOValue } from './poAllocation';
import { defaultPayByDate } from './creditPeriod';

/**
 * Bulk upload of past records: one workbook whose sheets hold Forecasts, SoWs,
 * POs, Invoices and Receipts, linked to each other by the user's own references.
 *
 * The whole file is checked first, by the same rules as the entry forms. Only a
 * file without problems is imported, in order (forecasts, SoWs, POs, invoices),
 * through the same server calls the forms use. Invoices keep their original
 * numbers and are issued with their receipts, so they read Issued, Partially Paid
 * or Paid (or Overdue) straight away.
 */

// ── Sheets and columns ──────────────────────────────────────────────────────────

export const SHEETS = {
  forecasts: 'Forecasts',
  sows: 'SoWs',
  pos: 'POs',
  invoices: 'Invoices',
  receipts: 'Receipts',
} as const;

const FC_HEADERS = [
  'Forecast Ref', 'Entity Code', 'Customer Code', 'Site Code', 'Forecast Title', 'Description',
  'Forecast Date', 'Currency', 'Milestone No', 'Recognition Month', 'Realization Month', 'Milestone Amount', 'Notes',
] as const;
const FC = {
  ref: 1, entity: 2, customer: 3, site: 4, title: 5, description: 6, date: 7, currency: 8,
  msNo: 9, recognition: 10, realization: 11, amount: 12, notes: 13,
} as const;

const SOW_HEADERS = [
  'SoW Ref', 'Forecast Ref', 'SoW Title', 'Description', 'SoW Date', 'Status', 'Forecast Milestone No',
  'Milestone Description', 'Milestone Amount', 'Recognition Month', 'Realization Date', 'Notes',
] as const;
const SW = {
  ref: 1, forecastRef: 2, title: 3, description: 4, date: 5, status: 6, msNo: 7,
  msDescription: 8, amount: 9, recognition: 10, realization: 11, notes: 12,
} as const;

const PO_HEADERS = ['PO Number', 'SoW Ref', 'PO Date', 'PO Value', 'Notes'] as const;
const PC = { number: 1, sowRef: 2, date: 3, value: 4, notes: 5 } as const;

const INV_HEADERS = [
  'Invoice Number', 'PO Number', 'Invoice Date', 'Pay By Date', 'Invoice Amount',
  'Line Description', 'Tax Amount', 'Tax Description', 'Description', 'Notes',
] as const;
const IC = {
  number: 1, poNumber: 2, date: 3, payBy: 4, amount: 5, lineDescription: 6,
  taxAmount: 7, taxDescription: 8, description: 9, notes: 10,
} as const;

const RCPT_HEADERS = ['Invoice Number', 'Received Date', 'Received Amount', 'Note'] as const;
const RC = { number: 1, date: 2, amount: 3, note: 4 } as const;

const CURRENCIES: Currency[] = ['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED'];
const SOW_STATUS_BY_INPUT: Record<string, SOWStatus> = Object.fromEntries(
  SOW_STATUS_OPTIONS.flatMap(({ value, label }) => [[label.toLowerCase(), value], [value, value]]),
);
const INVOICE_NUMBER = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,49}$/;
const round2 = (n: number) => Math.round(n * 100) / 100;
const lower = (s: string) => s.trim().toLowerCase();

export interface ImportRefData {
  entities: Entity[];
  customers: Customer[];
  plants: CustomerPlant[];
  /** Existing POs and invoices, so their numbers are not used twice. */
  pos: PO[];
  invoices: Invoice[];
}

// ── 1. Template ─────────────────────────────────────────────────────────────────

export async function generateTemplate(ref: ImportRefData): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = 'Vegam Revenue Management';

  const intro = wb.addWorksheet('Read Me');
  intro.columns = [{ width: 120 }];
  [
    'Past records upload: Forecasts, SoWs, POs, Invoices and Receipts in one file.',
    '',
    'How the sheets link:',
    '  • Forecasts: one row per milestone. Rows with the same Forecast Ref make one forecast. Number its milestones 1, 2, 3 … in Milestone No.',
    '  • SoWs: one row per milestone. Rows with the same SoW Ref make one SoW. Forecast Ref says which forecast it belongs to, and',
    '    Forecast Milestone No which of that forecast\'s milestones each row is. Customer, site and currency come from the forecast.',
    '    Amount, Recognition Month and Realization Date may be left blank to take the forecast milestone\'s.',
    '  • POs: one row per SoW the PO covers. Rows with the same PO Number make one PO. Customer, site and currency come from its SoWs.',
    '    The PO value is spread over the SoWs\' milestones, earliest first, as the PO form does. Leave PO Value blank to cover them in full.',
    '  • Invoices: one row per invoice, against one PO. The invoice keeps its own Invoice Number. Its amount is spread over the PO\'s',
    '    milestones, earliest first. It is issued on upload.',
    '  • Receipts: one row per payment received. Each is applied to the invoice\'s milestones, earliest first.',
    '',
    'Dates: any Excel date, or text like 2026-04-15. Months: any date in the month.',
    'Use the codes on the Reference sheet for entities, customers and sites.',
    'Nothing is imported unless the whole file passes the checks. If it does not, download the file with the problems marked and fix them.',
  ].forEach((line, index) => {
    const row = intro.addRow([line]);
    if (index === 0) row.font = { bold: true, size: 12 };
  });

  // Reference sheet: Entity=A, Customer=C, Site=E (dropdown sources).
  const refWs = wb.addWorksheet('Reference');
  refWs.columns = [
    { width: 16 }, { width: 28 }, { width: 16 }, { width: 28 }, { width: 16 }, { width: 26 }, { width: 24 }, { width: 12 },
  ];
  styleHeaderRow(refWs.addRow([
    'Entity Code', 'Entity Name', 'Customer Code', 'Customer Name', 'Site Code', 'Site Name', 'Belongs to Customer', 'Site Currency',
  ]));
  const count = Math.max(ref.entities.length, ref.customers.length, ref.plants.length);
  for (let i = 0; i < count; i += 1) {
    const e = ref.entities[i]; const c = ref.customers[i]; const p = ref.plants[i];
    const owner = p ? ref.customers.find((customer) => customer._id === idOf(p.customerId)) : undefined;
    refWs.addRow([
      e?.entityCode ?? '', e?.name ?? '', c?.code ?? '', c?.name ?? '',
      p?.plantCode ?? '', p?.plantName ?? '', owner?.name ?? '', p ? siteCurrencyOf(p, owner) : '',
    ]);
  }

  const fc = wb.addWorksheet(SHEETS.forecasts);
  setupSheet(fc, [...FC_HEADERS], [14, 14, 16, 16, 32, 32, 14, 10, 13, 17, 17, 16, 26]);
  const sw = wb.addWorksheet(SHEETS.sows);
  setupSheet(sw, [...SOW_HEADERS], [12, 14, 32, 28, 14, 12, 20, 30, 16, 17, 17, 26]);
  const po = wb.addWorksheet(SHEETS.pos);
  setupSheet(po, [...PO_HEADERS], [18, 12, 14, 16, 28]);
  const inv = wb.addWorksheet(SHEETS.invoices);
  setupSheet(inv, [...INV_HEADERS], [22, 18, 14, 14, 16, 30, 12, 18, 28, 26]);
  const rc = wb.addWorksheet(SHEETS.receipts);
  setupSheet(rc, [...RCPT_HEADERS], [22, 14, 16, 30]);

  const statusList = SOW_STATUS_OPTIONS.map((s) => s.label).join(',');
  for (let r = 2; r <= 1000; r += 1) {
    if (ref.entities.length) fc.getCell(r, FC.entity).dataValidation = { type: 'list', allowBlank: true, formulae: [refRange('A', ref.entities.length)] };
    if (ref.customers.length) fc.getCell(r, FC.customer).dataValidation = { type: 'list', allowBlank: true, formulae: [refRange('C', ref.customers.length)] };
    if (ref.plants.length) fc.getCell(r, FC.site).dataValidation = { type: 'list', allowBlank: true, formulae: [refRange('E', ref.plants.length)] };
    fc.getCell(r, FC.currency).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${CURRENCIES.join(',')}"`] };
    sw.getCell(r, SW.status).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${statusList}"`] };
  }

  addHeaderHints(fc, {
    [FC.ref]: 'Required. Your own name for the forecast, e.g. F1. Rows with the same Forecast Ref make one forecast; the SoWs sheet refers to it.',
    [FC.entity]: 'Required. Entity Code (see Reference sheet). Same on every row of the forecast.',
    [FC.customer]: 'Required. Customer Code (see Reference sheet).',
    [FC.site]: 'Required. Site Code belonging to that customer.',
    [FC.title]: 'Required. Forecast title.',
    [FC.description]: 'Optional. Defaults to the title.',
    [FC.date]: 'Required. Forecast date; it sets the forecast\'s FY.',
    [FC.currency]: 'Optional. Defaults to the site\'s currency. SoWs, POs and invoices of this forecast use it too.',
    [FC.msNo]: 'Required. 1, 2, 3 … unique within the forecast. The SoWs sheet refers to it.',
    [FC.recognition]: 'Required. Invoice submission (recognition) month: any date in the month.',
    [FC.realization]: 'Optional. Expected cash month. Blank: the site\'s credit period, as the form does.',
    [FC.amount]: 'Required. Amount greater than 0. The forecast\'s projection is the total of its milestones.',
  });
  addHeaderHints(sw, {
    [SW.ref]: 'Required. Your own name for the SoW, e.g. S1. Rows with the same SoW Ref make one SoW; the POs sheet refers to it.',
    [SW.forecastRef]: 'Required. Forecast Ref from the Forecasts sheet. Same on every row of the SoW.',
    [SW.title]: 'Required. SoW title.',
    [SW.date]: 'Required. SoW date.',
    [SW.status]: 'Optional. Draft, Submitted, Signed or Cancelled. Defaults to Signed. A SoW on a PO becomes Signed anyway.',
    [SW.msNo]: 'Required. Milestone No of the forecast this SoW milestone is. Each forecast milestone can be on one SoW only.',
    [SW.msDescription]: 'Optional. Defaults to "Milestone <no>".',
    [SW.amount]: 'Optional. Blank: the forecast milestone\'s amount.',
    [SW.recognition]: 'Optional. Blank: the forecast milestone\'s month.',
    [SW.realization]: 'Optional. Blank: the forecast milestone\'s realization month.',
  });
  addHeaderHints(po, {
    [PC.number]: 'Required. The customer\'s PO number. One row per SoW the PO covers.',
    [PC.sowRef]: 'Required. SoW Ref from the SoWs sheet. All SoWs of a PO must have the same customer and currency.',
    [PC.date]: 'Required. PO date. Same on every row of the PO.',
    [PC.value]: 'Optional. Approved PO value. Blank: the total of its SoWs\' milestones not covered by an earlier PO in this file.',
  });
  addHeaderHints(inv, {
    [IC.number]: 'Required. The original invoice number, kept as is. Must not already exist.',
    [IC.poNumber]: 'Required. PO Number from the POs sheet.',
    [IC.date]: 'Required. Invoice date.',
    [IC.payBy]: 'Optional. Blank: worked out from the customer\'s payment terms, as the form does.',
    [IC.amount]: 'Required. Amount billed (before tax), at most what is still to be invoiced on the PO.',
    [IC.taxAmount]: 'Optional. Tax shown on the invoice.',
  });
  addHeaderHints(rc, {
    [RC.number]: 'Required. Invoice Number from the Invoices sheet.',
    [RC.date]: 'Required. Date the money was received. Cannot be before the recognition date of the milestone it pays.',
    [RC.amount]: 'Required. Amount received, greater than 0. All receipts of an invoice cannot add up to more than its amount.',
  });

  // The workbook opens on the Read Me sheet.
  wb.views = [{ x: 0, y: 0, width: 20000, height: 12000, firstSheet: 0, activeTab: 0, visibility: 'visible' }];
  return workbookToBlob(wb);
}

// ── 2. Checking the file ────────────────────────────────────────────────────────

export interface ImportProblem {
  sheet: string;
  row: number;
  col: number;
  message: string;
}

interface FcPlan {
  ref: string;
  payload: CreateForecastPayload;
  /** Milestone No of each revenue entry, in payload order. */
  milestoneNos: string[];
}

interface SowMilestonePlan {
  key: string;        // stand-in milestone ID until the SoW is created
  forecastMsNo: string;
  description: string;
  amount: number;
  recognitionDate: string;
  realizationDate: string;
}
interface SowPlan {
  ref: string;
  forecastRef: string;
  payload: Omit<CreateSOWPayload, 'milestones' | 'forecastId'>;
  currency: string;
  milestones: SowMilestonePlan[];
}

interface PoPlan {
  poNumber: string;
  customerId: string;
  plantId?: string;
  poDate: string;
  poValue: number;
  notes?: string;
  /** Per SoW Ref, the amount for each stand-in milestone key. */
  allocations: { sowRef: string; amount: number; milestoneAllocations: { key: string; amount: number }[] }[];
}

interface InvPlan {
  invoiceNumber: string;
  poNumber: string;
  payload: Omit<CreateInvoicePayload, 'lineItems'>;
  lineDescription?: string;
  amount: number;
  /** Amount and receipts for each stand-in milestone key, earliest first. */
  milestones: { sowRef: string; key: string; amount: number; receipts: { amount: number; date: string; note?: string }[] }[];
}

export interface ImportPlan {
  forecasts: FcPlan[];
  sows: SowPlan[];
  pos: PoPlan[];
  invoices: InvPlan[];
  receiptCount: number;
}

export interface CheckResult {
  plan: ImportPlan;
  problems: ImportProblem[];
}

function sheetRows(wb: ExcelJS.Workbook, sheet: string, headers: readonly string[], problems: ImportProblem[]): CheckedRow[] {
  const ws = wb.getWorksheet(sheet);
  if (!ws) {
    problems.push({ sheet, row: 1, col: 1, message: `The sheet "${sheet}" is missing. Download the latest template.` });
    return [];
  }
  const header = ws.getRow(1);
  const matches = headers.every((h, i) => cellToString(header.getCell(i + 1).value) === h);
  if (!matches) {
    problems.push({ sheet, row: 1, col: 1, message: `The columns of "${sheet}" do not match the template. Download the latest template.` });
    return [];
  }
  return readDataRows(ws, headers.length);
}

/** Read and check the whole workbook. Nothing is sent to the server. */
export async function checkWorkbook(file: File, ref: ImportRefData): Promise<CheckResult> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());

  const problems: ImportProblem[] = [];
  const plan: ImportPlan = { forecasts: [], sows: [], pos: [], invoices: [], receiptCount: 0 };
  const flag = (sheet: string, rows: CheckedRow[]) => rows.forEach((row) =>
    row.errors.forEach((e) => problems.push({ sheet, row: row.rowNumber, col: e.col, message: e.message })));

  const entityByCode = new Map(ref.entities.map((e) => [lower(e.entityCode), e]));
  const customerByCode = new Map(ref.customers.map((c) => [lower(c.code), c]));
  const plantByCode = new Map(ref.plants.map((p) => [lower(p.plantCode), p]));

  // ── Forecasts ──
  const fcRows = sheetRows(wb, SHEETS.forecasts, FC_HEADERS, problems);
  const fcByRef = new Map<string, {
    plan: FcPlan; customer: Customer; plant: CustomerPlant; currency: string;
    milestones: Map<string, { recognitionDate: string; realizationDate: string; amount: number }>;
  }>();
  groupBy(fcRows.filter((r) => r.get(FC.ref)), (r) => lower(r.get(FC.ref))).forEach((group) => {
    const first = group[0];
    checkSameAcrossRows(group, [
      { col: FC.entity, label: 'Entity Code' }, { col: FC.customer, label: 'Customer Code' },
      { col: FC.site, label: 'Site Code' }, { col: FC.title, label: 'Forecast Title' },
      { col: FC.description, label: 'Description' }, { col: FC.date, label: 'Forecast Date' },
      { col: FC.currency, label: 'Currency' }, { col: FC.notes, label: 'Notes' },
    ]);
    const entity = entityByCode.get(lower(first.get(FC.entity)));
    if (!first.get(FC.entity)) first.error(FC.entity, 'Entity Code is required');
    else if (!entity) first.error(FC.entity, `No entity with code "${first.get(FC.entity)}"`);
    const customer = customerByCode.get(lower(first.get(FC.customer)));
    if (!first.get(FC.customer)) first.error(FC.customer, 'Customer Code is required');
    else if (!customer) first.error(FC.customer, `No customer with code "${first.get(FC.customer)}"`);
    const plant = plantByCode.get(lower(first.get(FC.site)));
    if (!first.get(FC.site)) first.error(FC.site, 'Site Code is required');
    else if (!plant) first.error(FC.site, `No site with code "${first.get(FC.site)}"`);
    else if (customer && idOf(plant.customerId) !== customer._id) first.error(FC.site, `Site does not belong to customer "${first.get(FC.customer)}"`);
    const title = first.get(FC.title);
    if (!title) first.error(FC.title, 'Forecast Title is required');
    const date = parseDate(first.value(FC.date));
    if ('error' in date) first.error(FC.date, date.error === 'Date is required' ? 'Forecast Date is required' : date.error);
    const currencyRaw = first.get(FC.currency).toUpperCase();
    if (currencyRaw && !CURRENCIES.includes(currencyRaw as Currency)) first.error(FC.currency, `Unknown currency "${currencyRaw}": use ${CURRENCIES.join(', ')}`);
    const currency = currencyRaw || siteCurrencyOf(plant, customer);

    const rule = realizationRuleOf(customer, plant);
    const seen = new Set<string>();
    const milestones = new Map<string, { recognitionDate: string; realizationDate: string; amount: number }>();
    const entries = group.map((row) => {
      const no = row.get(FC.msNo);
      if (!no) row.error(FC.msNo, 'Milestone No is required');
      else if (seen.has(lower(no))) row.error(FC.msNo, `Milestone No ${no} is used twice in this forecast`);
      seen.add(lower(no));
      const recognition = parseDate(row.value(FC.recognition));
      if ('error' in recognition) row.error(FC.recognition, recognition.error === 'Date is required' ? 'Recognition Month is required' : recognition.error);
      let realizationDate = '';
      if (row.get(FC.realization)) {
        const realization = parseDate(row.value(FC.realization));
        if ('error' in realization) row.error(FC.realization, realization.error);
        else if ('iso' in recognition && realization.iso.slice(0, 7) < recognition.iso.slice(0, 7)) row.error(FC.realization, 'Realization Month cannot be before the Recognition Month');
        else realizationDate = `${realization.iso.slice(0, 8)}01`;
      } else if ('iso' in recognition) {
        if (rule === undefined) row.error(FC.realization, 'Realization Month is required: no credit period is set for this site or customer');
        else realizationDate = `${defaultRealizationDate(recognition.iso, rule).slice(0, 8)}01`;
      }
      const amount = parseAmount(row.value(FC.amount));
      let value = 0;
      if ('error' in amount) row.error(FC.amount, amount.error);
      else if (amount.num <= 0) row.error(FC.amount, 'Milestone Amount must be greater than 0');
      else value = round2(amount.num);
      const entry = { recognitionDate: 'iso' in recognition ? recognitionDateOf(recognition.iso) : '', realizationDate, amount: value };
      if (no) milestones.set(lower(no), entry);
      return { no, entry };
    });
    flag(SHEETS.forecasts, group);
    if (group.some((r) => r.errors.length) || !entity || !customer || !plant || !('iso' in date)) return;
    fcByRef.set(lower(first.get(FC.ref)), {
      customer, plant, currency, milestones,
      plan: {
        ref: first.get(FC.ref),
        milestoneNos: entries.map((e) => e.no),
        payload: {
          entityId: entity._id,
          customerId: customer._id,
          plantId: plant._id,
          title,
          description: first.get(FC.description) || title,
          forecastDate: date.iso,
          revenueEntries: entries.map((e) => e.entry),
          projection: round2(entries.reduce((s, e) => s + e.entry.amount, 0)),
          currency: currency as Currency,
          notes: first.get(FC.notes) || undefined,
        },
      },
    });
  });
  fcRows.filter((r) => !r.get(FC.ref)).forEach((r) => problems.push({ sheet: SHEETS.forecasts, row: r.rowNumber, col: FC.ref, message: 'Forecast Ref is required' }));
  plan.forecasts = [...fcByRef.values()].map((f) => f.plan);

  // ── SoWs ──
  const swRows = sheetRows(wb, SHEETS.sows, SOW_HEADERS, problems);
  const usedForecastMs = new Set<string>();
  const sowByRef = new Map<string, { plan: SowPlan; customerId: string; plantId: string }>();
  groupBy(swRows.filter((r) => r.get(SW.ref)), (r) => lower(r.get(SW.ref))).forEach((group) => {
    const first = group[0];
    checkSameAcrossRows(group, [
      { col: SW.forecastRef, label: 'Forecast Ref' }, { col: SW.title, label: 'SoW Title' },
      { col: SW.description, label: 'Description' }, { col: SW.date, label: 'SoW Date' },
      { col: SW.status, label: 'Status' }, { col: SW.notes, label: 'Notes' },
    ]);
    const fcRef = first.get(SW.forecastRef);
    const forecast = fcByRef.get(lower(fcRef));
    if (!fcRef) first.error(SW.forecastRef, 'Forecast Ref is required');
    else if (!forecast) first.error(SW.forecastRef, `No forecast "${fcRef}" on the Forecasts sheet (or it has a problem)`);
    const title = first.get(SW.title);
    if (!title) first.error(SW.title, 'SoW Title is required');
    const date = parseDate(first.value(SW.date));
    if ('error' in date) first.error(SW.date, date.error === 'Date is required' ? 'SoW Date is required' : date.error);
    let status: SOWStatus = 'signed';
    if (first.get(SW.status)) {
      const resolved = SOW_STATUS_BY_INPUT[lower(first.get(SW.status))];
      if (!resolved) first.error(SW.status, `Unknown status "${first.get(SW.status)}": use Draft, Submitted, Signed or Cancelled`);
      else status = resolved;
    }

    const inSow = new Set<string>();
    const milestones: SowMilestonePlan[] = group.map((row, index) => {
      const no = row.get(SW.msNo);
      const fm = forecast && no ? forecast.milestones.get(lower(no)) : undefined;
      if (!no) row.error(SW.msNo, 'Forecast Milestone No is required');
      else if (forecast && !fm) row.error(SW.msNo, `Forecast "${fcRef}" has no Milestone No ${no}`);
      else if (inSow.has(lower(no)) || usedForecastMs.has(`${lower(fcRef)}#${lower(no)}`)) {
        row.error(SW.msNo, `Forecast "${fcRef}" milestone ${no} is already on a SoW in this file`);
      }
      inSow.add(lower(no));

      let amount = fm?.amount ?? 0;
      if (row.get(SW.amount)) {
        const parsed = parseAmount(row.value(SW.amount));
        if ('error' in parsed) row.error(SW.amount, parsed.error);
        else if (parsed.num <= 0) row.error(SW.amount, 'Milestone Amount must be greater than 0');
        else amount = round2(parsed.num);
      }
      let recognitionDate = fm?.recognitionDate ?? '';
      if (row.get(SW.recognition)) {
        const parsed = parseDate(row.value(SW.recognition));
        if ('error' in parsed) row.error(SW.recognition, parsed.error);
        else recognitionDate = recognitionDateOf(parsed.iso);
      }
      let realizationDate = fm?.realizationDate ?? '';
      if (row.get(SW.realization)) {
        const parsed = parseDate(row.value(SW.realization));
        if ('error' in parsed) row.error(SW.realization, parsed.error);
        else realizationDate = parsed.iso;
      }
      if (recognitionDate && realizationDate && realizationDate.slice(0, 7) < recognitionDate.slice(0, 7)) {
        row.error(SW.realization, 'Realization Date cannot be before the recognition month');
      }
      return {
        key: `${lower(first.get(SW.ref))}#${index}`,
        forecastMsNo: no,
        description: row.get(SW.msDescription) || `Milestone ${no}`,
        amount,
        recognitionDate,
        realizationDate,
      };
    });
    flag(SHEETS.sows, group);
    if (group.some((r) => r.errors.length) || !forecast || !('iso' in date)) return;
    inSow.forEach((no) => usedForecastMs.add(`${lower(fcRef)}#${no}`));
    sowByRef.set(lower(first.get(SW.ref)), {
      customerId: forecast.customer._id,
      plantId: forecast.plant._id,
      plan: {
        ref: first.get(SW.ref),
        forecastRef: forecast.plan.ref,
        currency: forecast.currency,
        milestones,
        payload: {
          entityId: forecast.plan.payload.entityId,
          customerId: forecast.customer._id,
          plantId: forecast.plant._id,
          title,
          description: first.get(SW.description) || undefined,
          sowDate: date.iso,
          status,
          currency: forecast.currency as Currency,
          notes: first.get(SW.notes) || undefined,
        },
      },
    });
  });
  swRows.filter((r) => !r.get(SW.ref)).forEach((r) => problems.push({ sheet: SHEETS.sows, row: r.rowNumber, col: SW.ref, message: 'SoW Ref is required' }));
  plan.sows = [...sowByRef.values()].map((s) => s.plan);

  // Stand-in SoWs (milestone IDs are the keys) so the PO form's allocation can be used as is.
  const standIn = (s: SowPlan): SOW => ({
    _id: lower(s.ref),
    milestones: s.milestones.map((m) => ({ _id: m.key, amount: m.amount, recognitionDate: m.recognitionDate })),
  } as unknown as SOW);
  const milestoneByKey = new Map(plan.sows.flatMap((s) => s.milestones.map((m) => [m.key, { ...m, sowRef: s.ref }] as const)));

  // ── POs ──
  const poRows = sheetRows(wb, SHEETS.pos, PO_HEADERS, problems);
  const existingPOs = new Set(ref.pos.filter((p) => p.isActive !== false).map((p) => `${idOf(p.customerId)}|${lower(p.poNumber)}`));
  const covered = new Map<string, number>();
  const poByNumber = new Map<string, { plan: PoPlan; currency: string }>();
  groupBy(poRows.filter((r) => r.get(PC.number)), (r) => lower(r.get(PC.number))).forEach((group) => {
    const first = group[0];
    checkSameAcrossRows(group, [
      { col: PC.date, label: 'PO Date' }, { col: PC.value, label: 'PO Value' }, { col: PC.notes, label: 'Notes' },
    ]);
    const poNumber = first.get(PC.number);
    const date = parseDate(first.value(PC.date));
    if ('error' in date) first.error(PC.date, date.error === 'Date is required' ? 'PO Date is required' : date.error);

    const seen = new Set<string>();
    const sows = group.map((row) => {
      const sowRef = row.get(PC.sowRef);
      const sow = sowByRef.get(lower(sowRef));
      if (!sowRef) row.error(PC.sowRef, 'SoW Ref is required');
      else if (!sow) row.error(PC.sowRef, `No SoW "${sowRef}" on the SoWs sheet (or it has a problem)`);
      else if (seen.has(lower(sowRef))) row.error(PC.sowRef, `SoW "${sowRef}" is listed twice on this PO`);
      else if (sow.plan.payload.status === 'cancelled') row.error(PC.sowRef, `SoW "${sowRef}" is Cancelled, so it cannot be on a PO`);
      seen.add(lower(sowRef));
      return sow;
    });
    const firstSow = sows.find(Boolean);
    sows.forEach((sow, index) => {
      if (!sow || !firstSow || sow === firstSow) return;
      if (sow.customerId !== firstSow.customerId) group[index].error(PC.sowRef, 'All SoWs on a PO must be for the same customer');
      else if (sow.plan.currency !== firstSow.plan.currency) {
        group[index].error(PC.sowRef, `A PO holds one currency: SoW "${sow.plan.ref}" is in ${sow.plan.currency}, SoW "${firstSow.plan.ref}" in ${firstSow.plan.currency}`);
      }
    });
    if (firstSow && existingPOs.has(`${firstSow.customerId}|${lower(poNumber)}`)) {
      first.error(PC.number, `PO ${poNumber} already exists for this customer`);
    }
    if (poByNumber.has(lower(poNumber))) first.error(PC.number, `PO Number ${poNumber} is used for two POs`);

    const plans = sows.filter((s): s is NonNullable<typeof s> => !!s).map((s) => s.plan);
    const open = round2(plans.reduce((sum, s) => sum + s.milestones.reduce((t, m) => t + Math.max(m.amount - (covered.get(m.key) || 0), 0), 0), 0));
    let poValue = open;
    if (first.get(PC.value)) {
      const parsed = parseAmount(first.value(PC.value));
      if ('error' in parsed) first.error(PC.value, parsed.error);
      else if (parsed.num <= 0) first.error(PC.value, 'PO Value must be greater than 0');
      else poValue = round2(parsed.num);
    } else if (open <= 0 && plans.length) {
      first.error(PC.value, 'Its SoWs are already fully covered by earlier POs in this file');
    }

    let allocations: ReturnType<typeof allocatePOValue> = [];
    if (!group.some((r) => r.errors.length) && poValue > 0) {
      allocations = allocatePOValue(poValue, plans.map(standIn), [], covered);
      allocations.forEach((allocation, index) => {
        if (allocation.amount <= 0) group[index].error(PC.sowRef, 'The PO value is used up by the SoWs listed before this one, so this SoW would get nothing');
      });
    }
    flag(SHEETS.pos, group);
    if (group.some((r) => r.errors.length) || !firstSow || !('iso' in date)) return;
    allocations.forEach((a) => a.milestoneAllocations.forEach((m) => covered.set(m.sowMilestoneId, round2((covered.get(m.sowMilestoneId) || 0) + m.amount))));
    const samePlant = sows.every((s) => s?.plantId === firstSow.plantId);
    poByNumber.set(lower(poNumber), {
      currency: firstSow.plan.currency,
      plan: {
        poNumber,
        customerId: firstSow.customerId,
        plantId: samePlant ? firstSow.plantId : undefined,
        poDate: date.iso,
        poValue,
        notes: first.get(PC.notes) || undefined,
        allocations: allocations.map((a, index) => ({
          sowRef: plans[index].ref,
          amount: round2(a.amount),
          milestoneAllocations: a.milestoneAllocations.filter((m) => m.amount > 0).map((m) => ({ key: m.sowMilestoneId, amount: m.amount })),
        })),
      },
    });
  });
  poRows.filter((r) => !r.get(PC.number)).forEach((r) => problems.push({ sheet: SHEETS.pos, row: r.rowNumber, col: PC.number, message: 'PO Number is required' }));
  plan.pos = [...poByNumber.values()].map((p) => p.plan);

  // ── Invoices ──
  const invRows = sheetRows(wb, SHEETS.invoices, INV_HEADERS, problems);
  const existingNumbers = new Set(ref.invoices.map((i) => lower(i.invoiceNumber)));
  const invoicedOn = new Map<string, number>(); // per PO milestone key, invoiced so far in this file
  const invByNumber = new Map<string, InvPlan>();
  invRows.forEach((row) => {
    const number = row.get(IC.number);
    if (!number) row.error(IC.number, 'Invoice Number is required');
    else if (!INVOICE_NUMBER.test(number)) row.error(IC.number, 'Invoice Number: up to 50 letters, digits, / _ . or -');
    else if (existingNumbers.has(lower(number))) row.error(IC.number, `Invoice ${number} already exists`);
    else if (invByNumber.has(lower(number))) row.error(IC.number, `Invoice Number ${number} is used twice in this file`);

    const poNumber = row.get(IC.poNumber);
    const po = poByNumber.get(lower(poNumber));
    if (!poNumber) row.error(IC.poNumber, 'PO Number is required');
    else if (!po) row.error(IC.poNumber, `No PO "${poNumber}" on the POs sheet (or it has a problem)`);

    const date = parseDate(row.value(IC.date));
    if ('error' in date) row.error(IC.date, date.error === 'Date is required' ? 'Invoice Date is required' : date.error);
    let payBy = '';
    if (row.get(IC.payBy)) {
      const parsed = parseDate(row.value(IC.payBy));
      if ('error' in parsed) row.error(IC.payBy, parsed.error);
      else if ('iso' in date && parsed.iso < date.iso) row.error(IC.payBy, 'Pay By Date cannot be before the Invoice Date');
      else payBy = parsed.iso;
    } else if ('iso' in date && po) {
      const customer = ref.customers.find((c) => c._id === po.plan.customerId);
      const plant = ref.plants.find((p) => p._id === po.plan.plantId);
      payBy = defaultPayByDate(dayjs(date.iso), customer, plant).format('YYYY-MM-DD');
    }

    let amount = 0;
    const parsedAmount = parseAmount(row.value(IC.amount));
    if ('error' in parsedAmount) row.error(IC.amount, parsedAmount.error);
    else if (parsedAmount.num <= 0) row.error(IC.amount, 'Invoice Amount must be greater than 0');
    else amount = round2(parsedAmount.num);
    let taxAmount = 0;
    if (row.get(IC.taxAmount)) {
      const parsed = parseAmount(row.value(IC.taxAmount));
      if ('error' in parsed) row.error(IC.taxAmount, parsed.error);
      else taxAmount = round2(parsed.num);
    }

    // Spread over the PO's milestones, earliest recognition first, never past what is left on each.
    const milestones: InvPlan['milestones'] = [];
    if (po && amount > 0) {
      const items = po.plan.allocations
        .flatMap((a) => a.milestoneAllocations.map((m) => ({ sowRef: a.sowRef, key: m.key, poAmount: m.amount })))
        .sort((a, b) => (milestoneByKey.get(a.key)?.recognitionDate || '').localeCompare(milestoneByKey.get(b.key)?.recognitionDate || ''));
      let left = amount;
      items.forEach((item) => {
        const room = round2(item.poAmount - (invoicedOn.get(`${lower(poNumber)}|${item.key}`) || 0));
        const take = round2(Math.min(room, left));
        if (take > 0) {
          milestones.push({ sowRef: item.sowRef, key: item.key, amount: take, receipts: [] });
          left = round2(left - take);
        }
      });
      if (left > 0.005) {
        const remaining = round2(amount - left);
        row.error(IC.amount, `More than is still to be invoiced on PO ${poNumber} (${po.currency} ${remaining.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} left)`);
      }
    }
    flag(SHEETS.invoices, [row]);
    if (row.errors.length || !po || !('iso' in date)) return;
    milestones.forEach((m) => {
      const k = `${lower(poNumber)}|${m.key}`;
      invoicedOn.set(k, round2((invoicedOn.get(k) || 0) + m.amount));
    });
    invByNumber.set(lower(number), {
      invoiceNumber: number,
      poNumber: po.plan.poNumber,
      amount,
      lineDescription: row.get(IC.lineDescription) || undefined,
      milestones,
      payload: {
        customerId: po.plan.customerId,
        plantId: po.plan.plantId,
        invoiceDate: date.iso,
        payByDate: payBy,
        taxAmount,
        taxDescription: row.get(IC.taxDescription) || undefined,
        description: row.get(IC.description) || undefined,
        notes: row.get(IC.notes) || undefined,
        invoiceNumber: number,
      },
    });
  });

  // ── Receipts ──
  const rcRows = sheetRows(wb, SHEETS.receipts, RCPT_HEADERS, problems);
  const parsedReceipts = rcRows.map((row) => {
    const number = row.get(RC.number);
    const invoice = invByNumber.get(lower(number));
    if (!number) row.error(RC.number, 'Invoice Number is required');
    else if (!invoice) row.error(RC.number, `No invoice "${number}" on the Invoices sheet (or it has a problem)`);
    const date = parseDate(row.value(RC.date));
    if ('error' in date) row.error(RC.date, date.error === 'Date is required' ? 'Received Date is required' : date.error);
    const amount = parseAmount(row.value(RC.amount));
    let value = 0;
    if ('error' in amount) row.error(RC.amount, amount.error);
    else if (amount.num <= 0) row.error(RC.amount, 'Received Amount must be greater than 0');
    else value = round2(amount.num);
    return { row, invoice, date: 'iso' in date ? date.iso : '', amount: value, note: row.get(RC.note) || undefined };
  });
  // Apply each invoice's receipts in date order, filling its milestones earliest first.
  groupBy(parsedReceipts.filter((r) => r.invoice && !r.row.errors.length), (r) => lower(r.invoice!.invoiceNumber)).forEach((group) => {
    const invoice = group[0].invoice!;
    const filled = new Map<string, number>();
    [...group].sort((a, b) => a.date.localeCompare(b.date)).forEach((receipt) => {
      let left = receipt.amount;
      for (const m of invoice.milestones) {
        const room = round2(m.amount - (filled.get(m.key) || 0));
        if (room <= 0 || left <= 0) continue;
        const take = round2(Math.min(room, left));
        const recognition = milestoneByKey.get(m.key)?.recognitionDate || '';
        if (recognition && receipt.date < recognition) {
          receipt.row.error(RC.date, `Received ${dayjs(receipt.date).format('DD MMM YYYY')}, before the recognition date (${dayjs(recognition).format('DD MMM YYYY')}) of the milestone it would pay`);
          return;
        }
        m.receipts.push({ amount: take, date: receipt.date, note: receipt.note });
        filled.set(m.key, round2((filled.get(m.key) || 0) + take));
        left = round2(left - take);
      }
      if (left > 0.005) receipt.row.error(RC.amount, `Receipts for invoice ${invoice.invoiceNumber} add up to more than its amount`);
    });
  });
  flag(SHEETS.receipts, rcRows);
  plan.receiptCount = parsedReceipts.filter((r) => r.invoice && !r.row.errors.length).length;
  plan.invoices = [...invByNumber.values()];

  if (!fcRows.length && !swRows.length && !poRows.length && !invRows.length && !rcRows.length && !problems.length) {
    problems.push({ sheet: SHEETS.forecasts, row: 2, col: 1, message: 'The file has no records to import' });
  }
  problems.sort((a, b) => Object.values(SHEETS).indexOf(a.sheet as never) - Object.values(SHEETS).indexOf(b.sheet as never) || a.row - b.row || a.col - b.col);
  return { plan, problems };
}

/** The uploaded file with each problem cell shaded and its reason attached as a comment. */
export async function markProblems(file: File, problems: ImportProblem[]): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const byCell = new Map<string, string[]>();
  problems.forEach((p) => {
    const key = `${p.sheet}|${p.row}|${p.col}`;
    byCell.set(key, [...(byCell.get(key) || []), p.message]);
  });
  byCell.forEach((messages, key) => {
    const [sheet, row, col] = key.split('|');
    const ws = wb.getWorksheet(sheet);
    if (!ws) return;
    const cell = ws.getCell(Number(row), Number(col));
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ERROR_ARGB } };
    cell.note = messages.join('\n');
  });
  return workbookToBlob(wb);
}

// ── 3. Importing ────────────────────────────────────────────────────────────────

export interface ImportProgress {
  step: string;
  done: number;
  total: number;
}

export interface ImportOutcome {
  created: { forecasts: string[]; sows: string[]; pos: string[]; invoices: string[] };
  /** Set when the import stopped part way. */
  error?: string;
}

const serverMessage = (err: unknown): string => {
  const data = (err as { response?: { data?: { message?: string; errors?: { msg?: string }[] } } })?.response?.data;
  return data?.message || data?.errors?.[0]?.msg || (err as Error)?.message || 'Unknown error';
};

/** Create every record of a checked plan, in order. Stops at the first refusal. */
export async function runImport(plan: ImportPlan, onProgress: (p: ImportProgress) => void): Promise<ImportOutcome> {
  const outcome: ImportOutcome = { created: { forecasts: [], sows: [], pos: [], invoices: [] } };
  const total = plan.forecasts.length + plan.sows.length + plan.pos.length + plan.invoices.length;
  let done = 0;
  const tick = (step: string) => onProgress({ step, done, total });

  const forecastIdByRef = new Map<string, string>();
  const forecastMsByRef = new Map<string, Map<string, string>>(); // ref → Milestone No → milestone ID
  const sowIdByRef = new Map<string, string>();
  const sowMsIdByKey = new Map<string, string>();
  const poIdByNumber = new Map<string, string>();
  let current = '';

  try {
    for (const f of plan.forecasts) {
      current = `forecast "${f.ref}"`;
      tick(`Forecast ${f.ref}`);
      const resp = await forecastsApi.create(f.payload);
      const saved = (resp.data as unknown as { data: Forecast }).data;
      // The server numbers the milestones; match each back to its row by month, month and amount.
      const free = [...(saved.revenueEntries || [])];
      const map = new Map<string, string>();
      (f.payload.revenueEntries || []).forEach((entry, index) => {
        const at = free.findIndex((e) =>
          String(e.recognitionDate).slice(0, 7) === entry.recognitionDate.slice(0, 7)
          && String(e.realizationDate).slice(0, 7) === entry.realizationDate.slice(0, 7)
          && Math.abs(Number(e.amount) - entry.amount) < 0.005);
        if (at >= 0 && free[at].milestoneId) {
          map.set(lower(f.milestoneNos[index]), free[at].milestoneId!);
          free.splice(at, 1);
        }
      });
      forecastIdByRef.set(lower(f.ref), saved._id);
      forecastMsByRef.set(lower(f.ref), map);
      outcome.created.forecasts.push(saved.forecastId);
      done += 1;
    }

    for (const s of plan.sows) {
      current = `SoW "${s.ref}"`;
      tick(`SoW ${s.ref}`);
      const msMap = forecastMsByRef.get(lower(s.forecastRef));
      const milestones = s.milestones.map((m) => {
        const forecastMilestoneId = msMap?.get(lower(m.forecastMsNo));
        if (!forecastMilestoneId) throw new Error(`Forecast "${s.forecastRef}" milestone ${m.forecastMsNo} was not found after it was created`);
        return {
          description: m.description,
          amount: m.amount,
          recognitionDate: m.recognitionDate,
          realizationDate: m.realizationDate,
          forecastMilestoneId,
        };
      });
      const resp = await sowsApi.create({ ...s.payload, forecastId: forecastIdByRef.get(lower(s.forecastRef)), milestones } as CreateSOWPayload);
      const saved = (resp.data as unknown as { data: SOW }).data;
      s.milestones.forEach((m, index) => {
        const match = saved.milestones.find((sm) => sm.forecastMilestoneId === milestones[index].forecastMilestoneId);
        if (match?._id) sowMsIdByKey.set(m.key, match._id);
      });
      sowIdByRef.set(lower(s.ref), saved._id);
      outcome.created.sows.push(saved.sowId);
      done += 1;
    }

    const idOfKey = (key: string) => {
      const id = sowMsIdByKey.get(key);
      if (!id) throw new Error('A SoW milestone was not found after its SoW was created');
      return id;
    };

    for (const p of plan.pos) {
      current = `PO ${p.poNumber}`;
      tick(`PO ${p.poNumber}`);
      const resp = await posApi.create({
        poNumber: p.poNumber,
        customerId: p.customerId,
        plantId: p.plantId,
        poDate: p.poDate,
        poValue: p.poValue,
        notes: p.notes,
        allocations: p.allocations.map((a) => ({
          sowId: sowIdByRef.get(lower(a.sowRef))!,
          amount: a.amount,
          milestoneAllocations: a.milestoneAllocations.map((m) => ({ sowMilestoneId: idOfKey(m.key), amount: m.amount })),
        })),
      });
      const saved = (resp.data as unknown as { data: PO }).data;
      poIdByNumber.set(lower(p.poNumber), saved._id);
      outcome.created.pos.push(saved.poNumber);
      done += 1;
    }

    for (const inv of plan.invoices) {
      current = `invoice ${inv.invoiceNumber}`;
      tick(`Invoice ${inv.invoiceNumber}`);
      const poId = poIdByNumber.get(lower(inv.poNumber))!;
      const resp = await invoicesApi.create({
        ...inv.payload,
        lineItems: [{
          poId,
          description: inv.lineDescription,
          amount: inv.amount,
          milestoneAllocations: inv.milestones.map((m) => ({
            sowId: sowIdByRef.get(lower(m.sowRef))!,
            sowMilestoneId: idOfKey(m.key),
            amount: m.amount,
            receipts: m.receipts,
          })),
        }],
      });
      const saved = (resp.data as unknown as { data: Invoice }).data;
      outcome.created.invoices.push(saved.invoiceNumber);
      current = `issuing invoice ${inv.invoiceNumber}`;
      await invoicesApi.issue(saved._id);
      done += 1;
    }
    tick('Done');
  } catch (err) {
    outcome.error = `Stopped at ${current}: ${serverMessage(err)}`;
  }
  return outcome;
}

/** The heading of a column, for listing problems on screen. */
export function columnName(sheet: string, col: number): string {
  const headers: Record<string, readonly string[]> = {
    [SHEETS.forecasts]: FC_HEADERS,
    [SHEETS.sows]: SOW_HEADERS,
    [SHEETS.pos]: PO_HEADERS,
    [SHEETS.invoices]: INV_HEADERS,
    [SHEETS.receipts]: RCPT_HEADERS,
  };
  return headers[sheet]?.[col - 1] ?? '';
}
