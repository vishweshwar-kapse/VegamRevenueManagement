/**
 * Invoice → PO drawdown.
 *
 * Issuing an invoice draws down the invoiced/remaining value of each PO it
 * bills and moves the PO's status along Received (open) → Partially Invoiced (partial)
 * → Fully Invoiced (closed). Cancelling a previously-issued invoice reverses that drawdown.
 * Call these after the invoice's own status is saved: the PO status is read from issued invoices.
 *
 * The PO pre('save') hook recomputes remainingValue = effectivePOValue −
 * invoicedValue, so this service only adjusts invoicedValue and status.
 */

import PO, { IPO, POStatus } from '../models/PO';
import Invoice from '../models/Invoice';
import { IInvoiceLineItem } from '../models/Invoice';
import mongoose from 'mongoose';
import { recordStatusChange } from './statusActivity';

type Direction = 'apply' | 'reverse';

const BILLED_INVOICE_STATUSES = ['issued', 'partial', 'paid', 'overdue'];

/**
 * A live PO's status from what has been invoiced against it:
 * Received (open) until any milestone is invoiced, Partially Invoiced (partial) while some
 * milestones are still to invoice, Fully Invoiced (closed) once every milestone is.
 * Only issued invoices count. A cancelled PO is left alone.
 */
export async function derivePOStatus(po: IPO): Promise<POStatus> {
  if (po.status === 'cancelled') return 'cancelled';

  const invoices = await Invoice.find({
    isActive: true,
    status: { $in: BILLED_INVOICE_STATUSES },
    'lineItems.poId': po._id,
  }).select('lineItems').lean();

  const invoicedByMilestone = new Map<string, number>();
  let invoicedTotal = 0;
  for (const invoice of invoices) {
    for (const line of invoice.lineItems || []) {
      if (String(line.poId) !== String(po._id)) continue;
      invoicedTotal += line.amount || 0;
      for (const item of line.milestoneAllocations || []) {
        const key = `${item.sowId}:${item.sowMilestoneId}`;
        invoicedByMilestone.set(key, (invoicedByMilestone.get(key) || 0) + (item.amount || 0));
      }
    }
  }

  const milestones = (po.allocations || []).flatMap((allocation) =>
    (allocation.milestoneAllocations || [])
      .filter((item) => (item.amount || 0) > 0)
      .map((item) => ({ key: `${allocation.sowId}:${item.sowMilestoneId}`, amount: item.amount })));

  if (milestones.length === 0) {
    // Older POs without milestone links: go by amount.
    const effective = po.effectivePOValue || po.poValue || 0;
    if (effective > 0 && invoicedTotal >= effective - 0.01) return 'closed';
    return invoicedTotal > 0 ? 'partial' : 'open';
  }

  const invoicedCount = milestones.filter((m) => (invoicedByMilestone.get(m.key) || 0) > 0).length;
  const fullyInvoiced = milestones.every((m) => (invoicedByMilestone.get(m.key) || 0) >= m.amount - 0.01);
  if (fullyInvoiced) return 'closed';
  return invoicedCount > 0 ? 'partial' : 'open';
}

async function adjust(
  lineItems: IInvoiceLineItem[],
  direction: Direction,
  changedBy?: mongoose.Types.ObjectId
): Promise<void> {
  const sign = direction === 'apply' ? 1 : -1;

  for (const item of lineItems) {
    const po = await PO.findById(item.poId);
    if (!po || !po.isActive) continue;

    // Clamp at zero so a double-reverse can never push invoicedValue negative.
    const nextInvoiced = Math.max((po.invoicedValue || 0) + sign * item.amount, 0);
    po.invoicedValue = nextInvoiced;

    const previousStatus = po.status;
    // Never override a manually cancelled PO.
    po.status = await derivePOStatus(po);

    await po.save();
    await recordStatusChange({
      entityType: 'po',
      entity: po,
      previousStatus,
      changedBy,
      source: 'system',
      remarks: `Status recalculated after invoice ${direction}`,
    });
  }
}

/** Increase each billed PO's invoicedValue and advance its status. */
export function applyInvoiceDrawdown(
  lineItems: IInvoiceLineItem[],
  changedBy?: mongoose.Types.ObjectId
): Promise<void> {
  return adjust(lineItems, 'apply', changedBy);
}

/** Reverse a previously-applied drawdown (invoice cancelled). */
export function reverseInvoiceDrawdown(
  lineItems: IInvoiceLineItem[],
  changedBy?: mongoose.Types.ObjectId
): Promise<void> {
  return adjust(lineItems, 'reverse', changedBy);
}
