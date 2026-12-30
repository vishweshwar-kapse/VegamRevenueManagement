/**
 * Invoice line-item construction & billing rules.
 *
 * Both "create draft" and "update draft" need the same guarantees before an
 * invoice can bill one PO:
 *   1. every referenced PO exists and is active,
 *   2. the PO belongs to the invoice's customer.
 *
 * This module owns those rules so the route handlers stay thin. Rule
 * violations are thrown as HTTP-aware errors (via createError) and surface
 * through the shared errorHandler — routes only need their usual
 * try/catch → next(error).
 */

import mongoose from 'mongoose';
import PO from '../models/PO';
import Invoice from '../models/Invoice';
import { Currency } from '../models/Invoice';
import { createError } from '../middleware/errorHandler';
import { applyReceipts, assertReceiptsAfterRecognition, parseReceipts, Receipt } from './receipts';

/**
 * Payment status of an issued invoice, from what has been received against it.
 * ('issued' becomes 'overdue' in the model's save hook once past its pay-by date.)
 */
export function statusForReceipts(invoiceValue: number, received: number): 'issued' | 'partial' | 'paid' {
  if (received <= 0) return 'issued';
  return received >= invoiceValue - 0.01 ? 'paid' : 'partial';
}

/** A line item as supplied by the client (before enrichment). */
export interface RawLineItem {
  poId: string;
  amount: number | string;
  receivedAmount?: number | string;
  description?: string;
  milestoneAllocations?: {
    sowId: string;
    sowMilestoneId: string;
    amount: number | string;
    receivedAmount?: number | string;
    receivedDate?: string | null;
    receipts?: { amount: number | string; date: string; note?: string }[];
  }[];
}

/** A fully-built, persisted-shape line item. */
export interface BuiltLineItem {
  poId: mongoose.Types.ObjectId;
  poNumber: string;
  description: string;
  amount: number;
  receivedAmount: number;
  milestoneAllocations?: {
    sowId: mongoose.Types.ObjectId;
    sowMilestoneId: mongoose.Types.ObjectId;
    amount: number;
    receivedAmount?: number;
    receivedDate?: Date;
    receipts?: Receipt[];
  }[];
}

export interface BuiltInvoiceLines {
  lineItems: BuiltLineItem[];
  poIds: mongoose.Types.ObjectId[];
  invoiceValue: number;
  currency: Currency;
  /** First billed PO's plant — used as the invoice's default plant when none is given. */
  defaultPlantId?: mongoose.Types.ObjectId;
}

/**
 * Validate the single referenced PO against the billing rules and build the
 * enriched invoice line item.
 *
 * @param customerId  The invoice's customer; every PO must belong to it.
 * @param rawLineItems  Client-supplied { poId, amount, description? } entries.
 * @throws AppError(400) if any billing rule is violated.
 */
export async function buildInvoiceLineItems(
  customerId: mongoose.Types.ObjectId | string,
  rawLineItems: RawLineItem[],
  excludeInvoiceId?: mongoose.Types.ObjectId
): Promise<BuiltInvoiceLines> {
  if (!Array.isArray(rawLineItems) || rawLineItems.length !== 1) {
    throw createError('An invoice can only bill one PO', 400);
  }

  const poIds = rawLineItems.map((l) => l.poId);
  const pos = await PO.find({ _id: { $in: poIds }, isActive: true });

  if (pos.length !== poIds.length) {
    throw createError('One or more POs were not found', 400);
  }

  if (pos.some((p) => String(p.customerId) !== String(customerId))) {
    throw createError('The PO must belong to the selected customer', 400);
  }

  const cancelledPO = pos.find((p) => p.status === 'cancelled');
  if (cancelledPO) {
    throw createError(`PO ${cancelledPO.poNumber} is cancelled and cannot be invoiced`, 400);
  }

  const poById = new Map(pos.map((p) => [String(p._id), p]));

  const invoiceFilter: Record<string, unknown> = {
    isActive: true,
    status: { $in: ['issued', 'partial', 'paid', 'overdue'] },
    'lineItems.poId': { $in: poIds },
  };
  if (excludeInvoiceId) invoiceFilter._id = { $ne: excludeInvoiceId };
  const existingInvoices = await Invoice.find(invoiceFilter).select('lineItems').lean();
  const previouslyAllocated = new Map<string, number>();
  for (const existingInvoice of existingInvoices) {
    for (const line of existingInvoice.lineItems || []) {
      for (const allocation of line.milestoneAllocations || []) {
        const key = `${String(line.poId)}:${String(allocation.sowId)}:${String(allocation.sowMilestoneId)}`;
        previouslyAllocated.set(key, (previouslyAllocated.get(key) || 0) + Number(allocation.amount));
      }
    }
  }

  const currentAllocated = new Map<string, number>();
  const lineItems: BuiltLineItem[] = rawLineItems.map((l) => {
    const po = poById.get(String(l.poId))!;
    let milestoneAllocations: BuiltLineItem['milestoneAllocations'];
    if (l.milestoneAllocations !== undefined) {
      if (!Array.isArray(l.milestoneAllocations)) {
        throw createError('Invoice milestone allocations must be an array', 400);
      }
      milestoneAllocations = l.milestoneAllocations
        .filter((allocation) => Number(allocation.amount) > 0)
        .map((allocation) => {
          const built: NonNullable<BuiltLineItem['milestoneAllocations']>[number] = {
            sowId: new mongoose.Types.ObjectId(String(allocation.sowId)),
            sowMilestoneId: new mongoose.Types.ObjectId(String(allocation.sowMilestoneId)),
            amount: Number(allocation.amount),
          };
          if (allocation.receipts !== undefined) {
            // A list of dated receipts: the received total and latest date follow from it.
            applyReceipts(built, parseReceipts(allocation.receipts, built.amount));
          } else {
            if (allocation.receivedAmount !== undefined) built.receivedAmount = Number(allocation.receivedAmount);
            if (Number(allocation.receivedAmount) > 0 && allocation.receivedDate) {
              built.receivedDate = new Date(allocation.receivedDate);
            }
          }
          return built;
        });
      if (milestoneAllocations.some((item) => (item.receivedAmount || 0) > item.amount + 0.01)) {
        throw createError('Received amount cannot exceed the invoice amount for a milestone', 400);
      }
      const allocated = milestoneAllocations.reduce((sum, allocation) => sum + allocation.amount, 0);
      if (Math.abs(allocated - Number(l.amount)) > 0.01) {
        throw createError('Invoice milestone allocations must add up to the PO line amount', 400);
      }

      for (const allocation of milestoneAllocations) {
        const poAllocation = po.allocations.find((item) => String(item.sowId) === String(allocation.sowId));
        const poMilestoneAllocation = poAllocation?.milestoneAllocations?.find(
          (item) => String(item.sowMilestoneId) === String(allocation.sowMilestoneId)
        );
        if (!poMilestoneAllocation) {
          throw createError('An invoice milestone must be included in the selected PO allocation', 400);
        }
        const key = `${String(po._id)}:${String(allocation.sowId)}:${String(allocation.sowMilestoneId)}`;
        if (currentAllocated.has(key)) {
          throw createError('An invoice milestone can only appear once per invoice', 400);
        }
        const total = (currentAllocated.get(key) || 0) + allocation.amount;
        if (total + (previouslyAllocated.get(key) || 0) > Number(poMilestoneAllocation.amount) + 0.01) {
          throw createError('Invoice milestone allocation exceeds the uninvoiced PO milestone amount', 400);
        }
        currentAllocated.set(key, total);
      }
    }
    // Per-milestone receipts, when supplied, are the source of the line's received total.
    const hasMilestoneReceipts = milestoneAllocations?.some((item) => item.receivedAmount !== undefined);
    const lineReceived = hasMilestoneReceipts
      ? Math.round(milestoneAllocations!.reduce((sum, item) => sum + (item.receivedAmount || 0), 0) * 100) / 100
      : Number(l.receivedAmount || 0);
    return {
      poId: po._id as mongoose.Types.ObjectId,
      poNumber: po.poNumber,
      description: (l.description && String(l.description).trim()) || po.milestones || `PO ${po.poNumber}`,
      amount: Number(l.amount),
      receivedAmount: Math.min(
        lineReceived,
        Number(l.amount),
      ),
      ...(milestoneAllocations ? { milestoneAllocations } : {}),
    };
  });

  await assertReceiptsAfterRecognition(lineItems.flatMap((line) => line.milestoneAllocations || []));

  return {
    lineItems,
    poIds: lineItems.map((l) => l.poId),
    invoiceValue: lineItems.reduce((sum, l) => sum + l.amount, 0),
    currency: pos[0].currency,
    defaultPlantId: pos[0].plantId,
  };
}
