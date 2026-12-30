import { Entity, Customer, CustomerPlant, Forecast, SOW, SOWStatus, Currency } from '@/types';
import { CreateSOWPayload } from '@/api/sows';
import { SOW_STATUS_LABELS, SOW_STATUS_OPTIONS } from '@/constants/theme';
import { currentSowStatus } from './sowStatus';
import {
  loadExcelJS, workbookToBlob, styleHeaderRow, setupSheet, addHeaderHints, refRange,
  parseAmount, parseDate, writeFailedRows, FailedRow,
} from './excelBulk';
import {
  idOf, headersMatch, OLD_TEMPLATE_MESSAGE, readDataRows, groupBy, checkSameAcrossRows, groupFailures,
  recognitionDateOf, defaultRealizationDate, realizationRuleOf, siteCurrencyOf, BulkParseResult,
} from './bulkRules';

/**
 * Bulk upload for SOWs. One spreadsheet row is one SOW milestone; rows with the
 * same Entity, Customer, Site, Title and SOW Date make up one SOW — the same
 * entry the SOW form takes, checked against the same rules.
 */

export const TEMPLATE_HEADERS = [
  'Entity Code',
  'Customer Code',
  'Site Code',
  'Title',
  'Description',
  'Status',
  'Currency',
  'SoW Date',
  'Milestone Description',
  'Milestone Amount',
  'Recognition Month',
  'Realization Date',
  'Link Forecast ID',
  'Link Forecast Milestone ID',
  'Notes',
] as const;

const COL = {
  entityCode: 1, customerCode: 2, siteCode: 3, title: 4, description: 5, status: 6, currency: 7,
  sowDate: 8, msDescription: 9, msAmount: 10, recognitionDate: 11,
  realizationDate: 12, forecastId: 13, forecastMilestoneId: 14, notes: 15,
} as const;

const WIDTHS = [14, 16, 16, 34, 30, 16, 10, 14, 30, 16, 18, 18, 18, 28, 28];
const SHEET_NAME = 'SoWs';
const CURRENCIES: Currency[] = ['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED'];

export interface SowRefData {
  entities: Entity[];
  customers: Customer[];
  plants: CustomerPlant[];
  forecasts: Forecast[];
  /** Existing SOWs, to see which forecast milestones are already taken. */
  sows: SOW[];
}

const STATUS_BY_INPUT: Record<string, SOWStatus> = Object.fromEntries(
  SOW_STATUS_OPTIONS.map(({ value, label }) => [label.toLowerCase(), value]),
);

const name = (v: unknown, key: string) => (v && typeof v === 'object' ? String((v as any)[key] ?? '') : '');

/** SoWs already linked to a forecast, as the SOW form counts them. */
function sowsOfForecast(forecast: Forecast, sows: SOW[]): SOW[] {
  const linked = new Set((forecast.linkedSOWIds || []).map((id) => idOf(id)));
  return sows.filter((sow) => idOf(sow.forecastId) === forecast._id || linked.has(sow._id));
}

// ── 1. Template / error workbook (shared shell) ─────────────────────────────────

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
    ws.getCell(r, COL.currency).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${CURRENCIES.join(',')}"`] };
    if (ref.forecasts.length) ws.getCell(r, COL.forecastId).dataValidation = { type: 'list', allowBlank: true, formulae: [refRange('I', ref.forecasts.length)] };
  }

  addHeaderHints(ws, {
    [COL.entityCode]: 'Required. Pick an Entity Code (see Reference sheet).',
    [COL.customerCode]: 'Required. Pick a Customer Code (see Reference sheet).',
    [COL.siteCode]: 'Required. Pick a Site Code belonging to that customer.',
    [COL.title]: 'Required. Rows with the same Entity, Customer, Site, Title and SoW Date form one SoW — one row per milestone.',
    [COL.status]: 'Optional. Draft, Submitted, Signed or Cancelled. Defaults to Draft. Same on every row of the SoW.',
    [COL.currency]: "Optional. Defaults to the site's currency. Same on every row of the SoW.",
    [COL.sowDate]: 'Required. Date of the overall SoW, e.g. 2026-04-15.',
    [COL.msDescription]: 'Required. What this milestone covers.',
    [COL.msAmount]: 'Required. Milestone amount (number > 0).',
    [COL.recognitionDate]: 'Required. Recognition month; enter any date in the month, e.g. 2026-04-01.',
    [COL.realizationDate]: "Optional. Expected cash date. Leave blank to take the recognition date plus the site's credit period, as the form does.",
    [COL.forecastId]: 'Optional. Link an existing Forecast ID (same customer and site); leave blank to auto-create one. Same on every row of the SoW.',
    [COL.forecastMilestoneId]: 'Optional. A milestone of the linked forecast that no other SoW uses yet (see Reference sheet).',
  });

  writeFailedRows(ws, dataRows);

  // Reference sheet: Entity=A, Customer=C, Site=E, Forecast=I (dropdown sources).
  const refWs = wb.addWorksheet('Reference');
  refWs.columns = [
    { width: 16 }, { width: 28 }, { width: 16 }, { width: 28 },
    { width: 16 }, { width: 26 }, { width: 24 }, { width: 10 },
    { width: 18 }, { width: 34 }, { width: 24 }, { width: 10 }, { width: 34 },
  ];
  styleHeaderRow(refWs.addRow([
    'Entity Code', 'Entity Name', 'Customer Code', 'Customer Name',
    'Site Code', 'Site Name', 'Belongs to Customer', 'Site Currency',
    'Forecast ID', 'Forecast Title', 'Forecast Customer', 'Forecast Currency', 'Unused Forecast Milestone IDs',
  ]));
  const taken = new Set(ref.sows.flatMap((sow) => sow.milestones.map((m) => m.forecastMilestoneId).filter(Boolean)));
  const rows = Math.max(ref.entities.length, ref.customers.length, ref.plants.length, ref.forecasts.length);
  for (let i = 0; i < rows; i += 1) {
    const e = ref.entities[i]; const c = ref.customers[i]; const p = ref.plants[i]; const f = ref.forecasts[i];
    const owner = p ? ref.customers.find((customer) => customer._id === idOf(p.customerId)) : undefined;
    refWs.addRow([
      e?.entityCode ?? '', e?.name ?? '',
      c?.code ?? '', c?.name ?? '',
      p?.plantCode ?? '', p?.plantName ?? '', name(p?.customerId, 'name') || owner?.name || '',
      p ? siteCurrencyOf(p, owner) : '',
      f?.forecastId ?? '', f?.title || f?.description || '', name(f?.customerId, 'name'), f?.currency ?? '',
      (f?.revenueEntries || []).map((entry) => entry.milestoneId).filter((id) => id && !taken.has(id)).join(', '),
    ]);
  }

  return workbookToBlob(wb);
}

export const generateTemplate = (ref: SowRefData): Promise<Blob> => buildWorkbook(ref);

// ── 2. Parse & validate ────────────────────────────────────────────────────────

export type ParsedResult = BulkParseResult<CreateSOWPayload>;

export async function parseAndValidate(file: File, ref: SowRefData): Promise<ParsedResult> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const ws = wb.getWorksheet(SHEET_NAME) ?? wb.worksheets[0];
  if (!ws) throw new Error('The uploaded file has no worksheets.');
  if (!headersMatch(ws, TEMPLATE_HEADERS)) throw new Error(OLD_TEMPLATE_MESSAGE);

  const entityByCode = new Map(ref.entities.map((e) => [e.entityCode.toLowerCase(), e]));
  const customerByCode = new Map(ref.customers.map((c) => [c.code.toLowerCase(), c]));
  const plantByCode = new Map(ref.plants.map((p) => [p.plantCode.toLowerCase(), p]));
  const forecastById = new Map(ref.forecasts.map((f) => [f.forecastId.toLowerCase(), f]));
  // Forecast milestones already used by a SOW, plus those claimed earlier in this file.
  const takenMilestones = new Set(ref.sows.flatMap((sow) =>
    sow.milestones.map((m) => m.forecastMilestoneId).filter((id): id is string => !!id)));

  const rows = readDataRows(ws, TEMPLATE_HEADERS.length);
  const result: ParsedResult = { valid: [], failed: [], totalDataRows: rows.length, totalRecords: 0 };
  const groups = groupBy(rows, (row) => [COL.entityCode, COL.customerCode, COL.siteCode, COL.title, COL.sowDate]
    .map((col) => row.get(col).toLowerCase()).join('|'));
  result.totalRecords = groups.length;

  groups.forEach((group) => {
    const first = group[0];
    checkSameAcrossRows(group, [
      { col: COL.description, label: 'Description' },
      { col: COL.status, label: 'Status' },
      { col: COL.currency, label: 'Currency' },
      { col: COL.forecastId, label: 'Link Forecast ID' },
      { col: COL.notes, label: 'Notes' },
    ]);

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
      first.error(COL.siteCode, `Site does not belong to customer "${first.get(COL.customerCode)}"`);
    }

    if (!first.get(COL.title)) first.error(COL.title, 'Title is required');
    const sowDateResult = parseDate(first.value(COL.sowDate));
    const sowDate = 'iso' in sowDateResult ? sowDateResult.iso : '';
    if ('error' in sowDateResult) first.error(COL.sowDate, sowDateResult.error);

    let status: SOWStatus = 'draft';
    const statusRaw = first.get(COL.status);
    if (statusRaw) {
      const resolved = STATUS_BY_INPUT[statusRaw.toLowerCase()];
      if (!resolved) first.error(COL.status, `Unknown status "${statusRaw}" — use Draft, Submitted, Signed or Cancelled`);
      else status = resolved;
    }

    // Currency: the site's unless overridden, as on the form.
    const currencyRaw = first.get(COL.currency).toUpperCase();
    const currency = (currencyRaw || siteCurrencyOf(plant, customer)) as Currency;
    if (currencyRaw && !CURRENCIES.includes(currencyRaw as Currency)) {
      first.error(COL.currency, `Unknown currency "${first.get(COL.currency)}" — use ${CURRENCIES.join(', ')}`);
    }

    // Forecast link: same customer and site, with a milestone left to link, and
    // in this currency unless no other SOW uses it (it then follows this SOW).
    let forecast: Forecast | undefined;
    const forecastRaw = first.get(COL.forecastId);
    if (forecastRaw) {
      forecast = forecastById.get(forecastRaw.toLowerCase());
      if (!forecast) first.error(COL.forecastId, `No forecast with ID "${forecastRaw}" that you can use`);
      else if (customer && idOf(forecast.customerId) !== customer._id) {
        first.error(COL.forecastId, 'Forecast belongs to a different customer');
      } else if (plant && idOf(forecast.plantId) !== plant._id) {
        first.error(COL.forecastId, 'Forecast belongs to a different site');
      } else {
        const unused = (forecast.revenueEntries || []).filter((entry) => entry.milestoneId && !takenMilestones.has(entry.milestoneId));
        const otherSOWs = sowsOfForecast(forecast, ref.sows).length;
        if (!unused.length) {
          first.error(COL.forecastId, `Forecast ${forecast.forecastId} has no milestones left to link to a SoW`);
        } else if (forecast.currency !== currency && otherSOWs > 0) {
          first.error(COL.forecastId,
            `Forecast ${forecast.forecastId} holds SoWs in ${forecast.currency}. Create a new forecast for this ${currency} SoW, or leave this blank to auto-create one`);
        }
      }
    }

    // Milestones, one per row.
    const realizationRule = realizationRuleOf(customer, plant);
    const usedInSow = new Set<string>();
    const milestones = group.map((row) => {
      const description = row.get(COL.msDescription);
      if (!description) row.error(COL.msDescription, 'Milestone Description is required');

      const amountResult = parseAmount(row.value(COL.msAmount));
      let amount = 0;
      if ('error' in amountResult) row.error(COL.msAmount, amountResult.error);
      else if (amountResult.num <= 0) row.error(COL.msAmount, 'Milestone Amount must be greater than 0');
      else amount = amountResult.num;

      const recognition = parseDate(row.value(COL.recognitionDate));
      if ('error' in recognition) {
        row.error(COL.recognitionDate, recognition.error === 'Date is required' ? 'Recognition Month is required' : recognition.error);
      }
      let realizationDate = '';
      if (row.get(COL.realizationDate)) {
        const realization = parseDate(row.value(COL.realizationDate));
        if ('error' in realization) row.error(COL.realizationDate, realization.error);
        else if ('iso' in recognition && realization.iso.slice(0, 7) < recognition.iso.slice(0, 7)) {
          row.error(COL.realizationDate, 'Realization Date cannot be before the recognition date');
        } else if ('iso' in recognition && realization.iso < recognitionDateOf(recognition.iso)) {
          row.error(COL.realizationDate, `Realization Date cannot be before the recognition date (${recognitionDateOf(recognition.iso)}, the last Friday of the recognition month)`);
        } else realizationDate = realization.iso;
      } else if ('iso' in recognition) {
        if (realizationRule === undefined) {
          row.error(COL.realizationDate, 'Realization Date is required: no credit period is set for this site or customer');
        } else {
          realizationDate = defaultRealizationDate(recognition.iso, realizationRule);
        }
      }

      const forecastMilestoneId = row.get(COL.forecastMilestoneId).toUpperCase() || undefined;
      if (forecastMilestoneId) {
        if (!forecastRaw) row.error(COL.forecastMilestoneId, 'Fill in Link Forecast ID for the forecast holding this milestone');
        else if (forecast && !(forecast.revenueEntries || []).some((entry) => entry.milestoneId === forecastMilestoneId)) {
          row.error(COL.forecastMilestoneId, `Milestone ${forecastMilestoneId} is not on forecast ${forecast.forecastId}`);
        } else if (usedInSow.has(forecastMilestoneId)) {
          row.error(COL.forecastMilestoneId, 'Each forecast milestone can only be linked once per SoW');
        } else if (takenMilestones.has(forecastMilestoneId)) {
          row.error(COL.forecastMilestoneId, `Milestone ${forecastMilestoneId} is already linked to a SoW`);
        }
        usedInSow.add(forecastMilestoneId);
      }

      return {
        description,
        amount,
        recognitionDate: 'iso' in recognition ? recognitionDateOf(recognition.iso) : '',
        realizationDate,
        forecastMilestoneId,
      };
    });

    const failures = groupFailures(group, COL.title);
    if (failures.length) {
      result.failed.push(...failures);
      return;
    }

    // Accepted: its forecast milestones are no longer free for later SOWs in the file.
    usedInSow.forEach((id) => takenMilestones.add(id));
    result.valid.push({
      rows: group,
      payload: {
        entityId: entity!._id,
        customerId: customer!._id,
        plantId: plant!._id,
        title: first.get(COL.title),
        description: first.get(COL.description) || undefined,
        sowDate,
        status,
        currency: currencyRaw ? currency : undefined,
        milestones,
        forecastId: forecast?._id,
        autoCreateForecast: !forecast, // no explicit link → auto-create one
        notes: first.get(COL.notes) || undefined,
      },
    });
  });

  return result;
}

export const buildSowErrorWorkbook = (ref: SowRefData, failed: FailedRow[]): Promise<Blob> =>
  buildWorkbook(ref, failed);

// ── 4. Export ───────────────────────────────────────────────────────────────────

const EXPORT_HEADERS = [
  'SoW ID', 'SoW Date', 'Entity', 'Customer', 'Site', 'Title', 'Status', 'Currency',
  'Milestone No.', 'Milestone Description', 'Recognition Date', 'Realization Date', 'FY',
  'Amount', 'Forecast', 'Forecast Milestone ID', 'Total Value', 'Signed Value', 'Created',
];

export async function exportSows(sows: SOW[]): Promise<Blob> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = 'Vegam Revenue Management';
  const ws = wb.addWorksheet('SoWs');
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
