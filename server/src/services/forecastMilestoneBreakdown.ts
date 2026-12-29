import mongoose from 'mongoose';
import Forecast from '../models/Forecast';
import SOW from '../models/SOW';
import PO from '../models/PO';
import Invoice from '../models/Invoice';
import { receiptsOf, StoredReceipt } from './receipts';

export type ForecastMilestoneStage = 'forecast_only' | 'sow_only' | 'po_only' | 'invoiced';

export interface ForecastMilestoneBreakdownItem {
  key: string;
  stage: ForecastMilestoneStage;
  forecastMilestoneId: string;
  sowId?: string;
  sowNumber?: string;
  sowStatus?: string;      // the SoW's current status (e.g. cancelled)
  sowMilestoneId?: string;
  sowMilestoneNo?: string;
  poId?: string;
  poNumber?: string;
  invoiceId?: string;
  invoiceNumber?: string;
  description: string;
  recognitionDate?: Date;
  realizationDate?: Date;
  amount: number;
  receivedAmount?: number;
  receivedDate?: Date;     // latest receipt's date (invoice stage)
  receipts?: StoredReceipt[]; // each amount received, with its date (invoice stage)
}

export interface UnallocatedMilestoneValue {
  key: string;
  reference: string;
  amount: number;
  reason: string;
}

type BreakdownForecast = NonNullable<Awaited<ReturnType<typeof loadForecast>>>;
type BreakdownSOW = Awaited<ReturnType<typeof loadSOWs>>[number];
type BreakdownPO = Awaited<ReturnType<typeof loadPOs>>[number];
type BreakdownInvoice = Awaited<ReturnType<typeof loadInvoices>>[number];

const loadForecast = (forecastId: string) => Forecast.findById(forecastId).lean();
const loadSOWs = (forecastIds: mongoose.Types.ObjectId[]) =>
  SOW.find({ forecastId: { $in: forecastIds }, isActive: true }).sort({ createdAt: 1, _id: 1 }).lean();
const loadPOs = (sowIds: mongoose.Types.ObjectId[]) => PO.find({
  isActive: true,
  status: { $ne: 'cancelled' },
  'allocations.sowId': { $in: sowIds },
}).sort({ createdAt: 1, _id: 1 }).lean();
const loadInvoices = (poIds: mongoose.Types.ObjectId[]) => Invoice.find({
  isActive: true,
  status: { $in: ['issued', 'partial', 'paid', 'overdue'] },
  'lineItems.poId': { $in: poIds },
}).sort({ invoiceDate: 1, _id: 1 }).lean();

export async function buildForecastMilestoneBreakdown(forecastId: string) {
  const forecast = await loadForecast(forecastId);
  if (!forecast || !forecast.isActive) return null;

  const sows = await loadSOWs([forecast._id]);
  const sowIds = sows.map((sow) => sow._id);
  const pos = sowIds.length ? await loadPOs(sowIds) : [];
  const poIds = pos.map((po) => po._id);
  const invoices = poIds.length ? await loadInvoices(poIds) : [];
  return computeBreakdown(forecast, sows, pos, invoices);
}

function computeBreakdown(
  forecast: BreakdownForecast,
  sows: BreakdownSOW[],
  pos: BreakdownPO[],
  invoices: BreakdownInvoice[]
) {
  const unallocated: UnallocatedMilestoneValue[] = [];
  const poById = new Map(pos.map((po) => [String(po._id), po]));
  const sowById = new Map(sows.map((sow) => [String(sow._id), sow]));
  const forecastsByMilestoneId = new Map(
    (forecast.revenueEntries || [])
      .filter((entry) => !!entry.milestoneId)
      .map((entry) => [entry.milestoneId!, entry])
  );
  const poAllocationsBySowMilestone = new Map<string, {
    po: typeof pos[number];
    amount: number;
  }[]>();

  for (const po of pos) {
    for (const allocation of po.allocations || []) {
      const sow = sowById.get(String(allocation.sowId));
      if (!sow) continue;
      if (!allocation.milestoneAllocations?.length) {
        unallocated.push({
          key: `po:${po._id}:${allocation.sowId}`,
          reference: `PO ${po.poNumber} · SoW ${sow.sowId}`,
          amount: Number(allocation.amount),
          reason: 'Assign this PO allocation to one or more SoW milestones.',
        });
        continue;
      }
      for (const item of allocation.milestoneAllocations) {
        const key = `${String(allocation.sowId)}:${String(item.sowMilestoneId)}`;
        const records = poAllocationsBySowMilestone.get(key) || [];
        records.push({ po, amount: Number(item.amount) });
        poAllocationsBySowMilestone.set(key, records);
      }
    }
  }

  const invoiceAllocationsByPoMilestone = new Map<string, {
    invoice: typeof invoices[number];
    amount: number;
    receivedAmount: number;
    receivedDate?: Date;
    receipts: StoredReceipt[];
  }[]>();
  const poIdsWithUnassignedInvoices = new Set<string>();
  for (const invoice of invoices) {
    for (const line of invoice.lineItems || []) {
      const po = poById.get(String(line.poId));
      if (!po) continue;
      if (!line.milestoneAllocations?.length) {
        poIdsWithUnassignedInvoices.add(String(po._id));
        unallocated.push({
          key: `invoice:${invoice._id}:${po._id}`,
          reference: `Invoice ${invoice.invoiceNumber} · PO ${po.poNumber}`,
          amount: Number(line.amount),
          reason: 'Assign this issued invoice line to the SoW milestones covered by its PO.',
        });
        continue;
      }
      for (const item of line.milestoneAllocations) {
        const key = `${String(line.poId)}:${String(item.sowId)}:${String(item.sowMilestoneId)}`;
        const records = invoiceAllocationsByPoMilestone.get(key) || [];
        const lineAmount = Number(line.amount || 0);
        const lineReceived = Number(line.receivedAmount || 0);
        // Older invoices only hold a line-level receipt, so share it pro rata.
        const proRataReceived = lineAmount > 0
          ? Number(item.amount || 0) * Math.min(lineReceived, lineAmount) / lineAmount
          : 0;
        const receivedAmount = item.receivedAmount ?? proRataReceived;
        records.push({
          invoice,
          amount: Number(item.amount),
          receivedAmount,
          receivedDate: item.receivedDate,
          receipts: receiptsOf(item),
        });
        invoiceAllocationsByPoMilestone.set(key, records);
      }
    }
  }

  const mappedMilestonesByForecastMilestone = new Map<string, {
    sow: typeof sows[number];
    milestone: typeof sows[number]['milestones'][number];
  }[]>();
  for (const sow of sows) {
    for (const milestone of sow.milestones || []) {
      if (!milestone.forecastMilestoneId) {
        unallocated.push({
          key: `sow:${sow._id}:${milestone._id}`,
          reference: `SoW ${sow.sowId} · ${milestone.milestoneNo || 'Milestone'}`,
          amount: Number(milestone.amount),
          reason: 'Map this SoW milestone to a Forecast milestone before including it in the breakdown.',
        });
        continue;
      }
      if (!forecastsByMilestoneId.has(milestone.forecastMilestoneId)) {
        unallocated.push({
          key: `sow:${sow._id}:${milestone._id}`,
          reference: `SoW ${sow.sowId} · ${milestone.milestoneNo || 'Milestone'}`,
          amount: Number(milestone.amount),
          reason: 'The linked Forecast milestone is not present on this Forecast.',
        });
        continue;
      }
      const mapped = mappedMilestonesByForecastMilestone.get(milestone.forecastMilestoneId) || [];
      mapped.push({ sow, milestone });
      mappedMilestonesByForecastMilestone.set(milestone.forecastMilestoneId, mapped);
    }
  }

  const items: ForecastMilestoneBreakdownItem[] = [];
  for (const forecastEntry of forecast.revenueEntries || []) {
    if (!forecastEntry.milestoneId) continue;
    const linkedMilestones = mappedMilestonesByForecastMilestone.get(forecastEntry.milestoneId) || [];
    if (linkedMilestones.length > 1) {
      unallocated.push({
        key: `duplicate:${forecastEntry.milestoneId}`,
        reference: `Forecast milestone ${forecastEntry.milestoneId}`,
        amount: 0,
        reason: 'A Forecast milestone is mapped to more than one SoW milestone. Resolve the duplicate mapping.',
      });
      continue;
    }
    const sowTotal = linkedMilestones.reduce((sum, item) => sum + Number(item.milestone.amount), 0);
    const forecastRemaining = Math.max(Number(forecastEntry.amount) - sowTotal, 0);
    if (sowTotal > Number(forecastEntry.amount) + 0.01) {
      unallocated.push({
        key: `forecast-over:${forecast._id}:${forecastEntry.milestoneId}`,
        reference: `Forecast ${forecast.forecastId} · ${forecastEntry.milestoneId}`,
        amount: sowTotal - Number(forecastEntry.amount),
        reason: 'Linked SoW milestone amounts exceed this Forecast milestone.',
      });
    }
    if (forecastRemaining > 0) {
      items.push({
        key: `forecast:${forecastEntry.milestoneId}`,
        stage: 'forecast_only',
        forecastMilestoneId: forecastEntry.milestoneId,
        description: forecast.description,
        recognitionDate: forecastEntry.recognitionDate,
        realizationDate: forecastEntry.realizationDate,
        amount: forecastRemaining,
      });
    }
  }

  for (const sow of sows) {
    const sowStageItems: ForecastMilestoneBreakdownItem[] = [];
    const poStageItems: ForecastMilestoneBreakdownItem[] = [];
    const invoiceStageItems: ForecastMilestoneBreakdownItem[] = [];
    for (const milestone of sow.milestones || []) {
      const forecastMilestoneId = milestone.forecastMilestoneId;
      if (!forecastMilestoneId) continue;
      const forecastEntry = forecastsByMilestoneId.get(forecastMilestoneId);
      if (!forecastEntry) continue;
      const linkedMilestones = mappedMilestonesByForecastMilestone.get(forecastMilestoneId) || [];
      if (linkedMilestones.length !== 1) continue;
      if (Number(milestone.amount) > Number(forecastEntry.amount) + 0.01) continue;

      const sowMilestoneId = String(milestone._id);
      const sowMilestoneKey = `${String(sow._id)}:${sowMilestoneId}`;
      const poAllocations = poAllocationsBySowMilestone.get(sowMilestoneKey) || [];
      const hasUnassignedPO = pos.some((po) => po.allocations.some((allocation) =>
        String(allocation.sowId) === String(sow._id) && !allocation.milestoneAllocations?.length
      ));
      const hasUnassignedInvoice = poAllocations.some((allocation) =>
        poIdsWithUnassignedInvoices.has(String(allocation.po._id))
      );
      const poTotal = poAllocations.reduce((sum, allocation) => sum + allocation.amount, 0);
      if (poTotal > Number(milestone.amount) + 0.01) {
        unallocated.push({
          key: `po-over:${sow._id}:${sowMilestoneId}`,
          reference: `SoW ${sow.sowId} · ${milestone.milestoneNo || 'Milestone'}`,
          amount: poTotal - Number(milestone.amount),
          reason: 'PO allocations exceed this SoW milestone amount.',
        });
        continue;
      }
      if (hasUnassignedPO || hasUnassignedInvoice) continue;

      const sowRemaining = Math.max(Number(milestone.amount) - poTotal, 0);
      if (sowRemaining > 0) {
        sowStageItems.push({
          key: `sow:${sow._id}:${sowMilestoneId}`,
          stage: 'sow_only',
          forecastMilestoneId,
          sowId: String(sow._id),
          sowNumber: sow.sowId,
          sowStatus: currentSOWStatus(sow),
          sowMilestoneId,
          sowMilestoneNo: milestone.milestoneNo,
          description: milestone.description,
          recognitionDate: milestone.recognitionDate,
          realizationDate: milestone.realizationDate,
          amount: sowRemaining,
        });
      }

      const validPOBreakdown: {
        poAllocation: typeof poAllocations[number];
        invoiceAllocations: { invoice: typeof invoices[number]; amount: number; receivedAmount: number; receivedDate?: Date; receipts: StoredReceipt[] }[];
        invoicedTotal: number;
      }[] = [];
      for (const poAllocation of poAllocations) {
        const invoiceKey = `${String(poAllocation.po._id)}:${String(sow._id)}:${sowMilestoneId}`;
        const invoiceAllocations = invoiceAllocationsByPoMilestone.get(invoiceKey) || [];
        const invoicedTotal = invoiceAllocations.reduce((sum, allocation) => sum + allocation.amount, 0);
        if (invoicedTotal > poAllocation.amount + 0.01) {
          unallocated.push({
            key: `invoice-over:${poAllocation.po._id}:${sowMilestoneId}`,
            reference: `PO ${poAllocation.po.poNumber} · SoW ${sow.sowId} · ${milestone.milestoneNo || 'Milestone'}`,
            amount: invoicedTotal - poAllocation.amount,
            reason: 'Issued invoice amounts exceed the PO allocation for this milestone.',
          });
          continue;
        }
        validPOBreakdown.push({ poAllocation, invoiceAllocations, invoicedTotal });
      }

      for (const { poAllocation, invoicedTotal } of validPOBreakdown) {
        const poRemaining = Math.max(poAllocation.amount - invoicedTotal, 0);
        if (poRemaining > 0) {
          poStageItems.push({
            key: `po:${poAllocation.po._id}:${sowMilestoneId}`,
            stage: 'po_only',
            forecastMilestoneId,
            sowId: String(sow._id),
            sowNumber: sow.sowId,
            sowStatus: currentSOWStatus(sow),
            sowMilestoneId,
            sowMilestoneNo: milestone.milestoneNo,
            poId: String(poAllocation.po._id),
            poNumber: poAllocation.po.poNumber,
            description: milestone.description,
            recognitionDate: milestone.recognitionDate,
            realizationDate: milestone.realizationDate,
            amount: poRemaining,
          });
        }
      }

      for (const { poAllocation, invoiceAllocations } of validPOBreakdown) {
        for (const invoiceAllocation of invoiceAllocations) {
          invoiceStageItems.push({
            key: `invoice:${invoiceAllocation.invoice._id}:${poAllocation.po._id}:${sowMilestoneId}`,
            stage: 'invoiced',
            forecastMilestoneId,
            sowId: String(sow._id),
            sowNumber: sow.sowId,
            sowStatus: currentSOWStatus(sow),
            sowMilestoneId,
            sowMilestoneNo: milestone.milestoneNo,
            poId: String(poAllocation.po._id),
            poNumber: poAllocation.po.poNumber,
            invoiceId: String(invoiceAllocation.invoice._id),
            invoiceNumber: invoiceAllocation.invoice.invoiceNumber,
            description: milestone.description,
            recognitionDate: milestone.recognitionDate,
            realizationDate: milestone.realizationDate,
            amount: invoiceAllocation.amount,
            receivedAmount: invoiceAllocation.receivedAmount,
            receivedDate: invoiceAllocation.receivedDate,
            receipts: invoiceAllocation.receipts,
          });
        }
      }
    }
    items.push(...sowStageItems, ...poStageItems, ...invoiceStageItems);
  }

  return {
    items,
    unallocated,
    currency: forecast.currency,
  };
}

export interface MilestoneStatusLine {
  count: number;
  amount: number;
}

/**
 * Where a Forecast's value sits today. Each amount is counted at one stage only;
 * counts are Forecast milestones, so one SoW covering six milestones counts as six.
 */
export interface ForecastMilestoneStatus {
  forecast?: MilestoneStatusLine;   // Forecast milestones not on a SoW, or on a Draft SoW
  sow?: MilestoneStatusLine;        // SoWs past Draft, the part without a PO
  po?: MilestoneStatusLine;         // SoWs with a PO, the part not yet invoiced
  invoiced?: MilestoneStatusLine;   // SoWs invoiced, the part not yet received
  received?: MilestoneStatusLine;   // SoWs with cash received, the amount received
}

/** A SoW's status, reading older stored values the way the client does (utils/sowStatus.ts). */
export function currentSOWStatus(sow: { status: string; signedValue?: number }): string {
  switch (sow.status as string) {
    case 'linked': return 'draft';
    case 'partially_accepted':
    case 'accepted': return 'signed';
    case 'closed':
    case 'archived': return Number(sow.signedValue || 0) > 0 ? 'signed' : 'cancelled';
    default: return sow.status;
  }
}

export async function buildMilestoneStatusSummaries(forecastIds: string[]) {
  const forecasts = await Forecast.find({ _id: { $in: forecastIds }, isActive: true }).lean();
  const sows = forecasts.length ? await loadSOWs(forecasts.map((forecast) => forecast._id)) : [];
  const pos = sows.length ? await loadPOs(sows.map((sow) => sow._id)) : [];
  const invoices = pos.length ? await loadInvoices(pos.map((po) => po._id)) : [];

  const result: Record<string, ForecastMilestoneStatus> = {};
  for (const forecast of forecasts) {
    const forecastSOWs = sows.filter((sow) => String(sow.forecastId) === String(forecast._id));
    const sowIds = new Set(forecastSOWs.map((sow) => String(sow._id)));
    const forecastPOs = pos.filter((po) => po.allocations.some((allocation) => sowIds.has(String(allocation.sowId))));
    const poIds = new Set(forecastPOs.map((po) => String(po._id)));
    const forecastInvoices = invoices.filter((invoice) =>
      (invoice.lineItems || []).some((line) => poIds.has(String(line.poId)))
    );
    const { items } = computeBreakdown(forecast, forecastSOWs, forecastPOs, forecastInvoices);
    const statusBySOW = new Map(forecastSOWs.map((sow) => [String(sow._id), currentSOWStatus(sow)]));

    const lines: Record<keyof ForecastMilestoneStatus, { keys: Set<string>; amount: number }> = {
      forecast: { keys: new Set(), amount: 0 },
      sow: { keys: new Set(), amount: 0 },
      po: { keys: new Set(), amount: 0 },
      invoiced: { keys: new Set(), amount: 0 },
      received: { keys: new Set(), amount: 0 },
    };
    const add = (line: keyof ForecastMilestoneStatus, key: string, amount: number) => {
      if (amount <= 0.005) return;
      lines[line].keys.add(key);
      lines[line].amount += amount;
    };

    for (const item of items) {
      const sowStatus = item.sowId ? statusBySOW.get(item.sowId) : undefined;
      if (item.stage === 'forecast_only') {
        add('forecast', item.forecastMilestoneId, item.amount);
      } else if (item.stage === 'sow_only') {
        // A cancelled SoW's milestones are no longer expected.
        if (sowStatus === 'cancelled') continue;
        if (sowStatus === 'draft') add('forecast', item.forecastMilestoneId, item.amount);
        else add('sow', item.forecastMilestoneId, item.amount);
      } else if (item.stage === 'po_only') {
        add('po', item.forecastMilestoneId, item.amount);
      } else {
        const received = Math.min(Number(item.receivedAmount || 0), item.amount);
        add('invoiced', item.forecastMilestoneId, item.amount - received);
        add('received', item.forecastMilestoneId, received);
      }
    }

    const summary: ForecastMilestoneStatus = {};
    for (const [line, { keys, amount }] of Object.entries(lines) as [keyof ForecastMilestoneStatus, { keys: Set<string>; amount: number }][]) {
      if (keys.size > 0) summary[line] = { count: keys.size, amount: Math.round(amount * 100) / 100 };
    }
    result[String(forecast._id)] = summary;
  }
  return result;
}
