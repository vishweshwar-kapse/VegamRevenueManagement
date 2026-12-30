/**
 * Milestone Status column of the SoW list: where each SoW's own milestones sit
 * today. Only this SoW's milestones are counted, linked to a Forecast or not.
 * Each amount is counted at one stage only, so the amounts add up to the SoW total.
 */

import SOW from '../models/SOW';
import PO from '../models/PO';
import Invoice from '../models/Invoice';
import { currentSOWStatus, MilestoneStatusLine } from './forecastMilestoneBreakdown';

export interface SOWMilestoneStatus {
  draft?: MilestoneStatusLine;      // SoW in Draft, the part without a PO
  sow?: MilestoneStatusLine;        // SoW submitted or signed, the part without a PO
  cancelled?: MilestoneStatusLine;  // SoW cancelled, the part without a PO
  po?: MilestoneStatusLine;         // PO received, the part not yet invoiced
  invoiced?: MilestoneStatusLine;   // invoiced, the part not yet received
  received?: MilestoneStatusLine;   // cash received
}

export async function buildSOWMilestoneStatuses(sowIds: string[]) {
  const sows = await SOW.find({ _id: { $in: sowIds }, isActive: true })
    .select('status signedValue milestones._id milestones.amount').lean();
  const ids = sows.map((sow) => sow._id);
  const pos = ids.length
    ? await PO.find({ isActive: true, status: { $ne: 'cancelled' }, 'allocations.sowId': { $in: ids } })
      .select('allocations').lean()
    : [];
  const invoices = pos.length
    ? await Invoice.find({
        isActive: true,
        status: { $in: ['issued', 'partial', 'paid', 'overdue'] },
        'lineItems.poId': { $in: pos.map((po) => po._id) },
      }).select('lineItems').lean()
    : [];

  // Amounts per SoW milestone, keyed by `${sowId}:${milestoneId}`.
  const onPO = new Map<string, number>();
  for (const po of pos) {
    for (const allocation of po.allocations || []) {
      for (const item of allocation.milestoneAllocations || []) {
        const key = `${allocation.sowId}:${item.sowMilestoneId}`;
        onPO.set(key, (onPO.get(key) || 0) + Number(item.amount || 0));
      }
    }
  }
  const invoiced = new Map<string, number>();
  const received = new Map<string, number>();
  for (const invoice of invoices) {
    for (const line of invoice.lineItems || []) {
      const lineAmount = Number(line.amount || 0);
      const lineReceived = Number(line.receivedAmount || 0);
      for (const item of line.milestoneAllocations || []) {
        const key = `${item.sowId}:${item.sowMilestoneId}`;
        // Older invoices only hold a line-level receipt, so share it pro rata.
        const itemReceived = item.receivedAmount ?? (lineAmount > 0
          ? Number(item.amount || 0) * Math.min(lineReceived, lineAmount) / lineAmount
          : 0);
        invoiced.set(key, (invoiced.get(key) || 0) + Number(item.amount || 0));
        received.set(key, (received.get(key) || 0) + Number(itemReceived));
      }
    }
  }

  const result: Record<string, SOWMilestoneStatus> = {};
  for (const sow of sows) {
    const status = currentSOWStatus(sow as { status: string; signedValue?: number });
    const noPOLine: keyof SOWMilestoneStatus = status === 'draft' ? 'draft'
      : status === 'cancelled' ? 'cancelled' : 'sow';
    const lines: Partial<Record<keyof SOWMilestoneStatus, { count: number; amount: number }>> = {};
    const add = (line: keyof SOWMilestoneStatus, amount: number) => {
      if (amount <= 0.005) return;
      const current = lines[line] || { count: 0, amount: 0 };
      lines[line] = { count: current.count + 1, amount: current.amount + amount };
    };

    for (const milestone of sow.milestones || []) {
      const key = `${sow._id}:${milestone._id}`;
      const amount = Number(milestone.amount || 0);
      const poAmount = Math.min(onPO.get(key) || 0, amount);
      const invoicedAmount = Math.min(invoiced.get(key) || 0, poAmount);
      const receivedAmount = Math.min(received.get(key) || 0, invoicedAmount);
      add(noPOLine, amount - poAmount);
      add('po', poAmount - invoicedAmount);
      add('invoiced', invoicedAmount - receivedAmount);
      add('received', receivedAmount);
    }

    const summary: SOWMilestoneStatus = {};
    for (const [line, value] of Object.entries(lines) as [keyof SOWMilestoneStatus, MilestoneStatusLine][]) {
      summary[line] = { count: value.count, amount: Math.round(value.amount * 100) / 100 };
    }
    result[String(sow._id)] = summary;
  }
  return result;
}
