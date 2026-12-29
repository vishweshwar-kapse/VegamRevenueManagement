/**
 * Receipts against an invoice milestone.
 *
 * Each milestone on an invoice holds a list of dated receipts (amount, date, note),
 * so instalments that arrive on different dates are each counted in their own month.
 * receivedAmount and receivedDate stay on the milestone as the total and the latest
 * date, for the reports and screens that only need the total.
 *
 * Invoices saved before receipts were dated individually hold only receivedAmount and
 * receivedDate: receiptsOf() reads them as a single receipt.
 */

import { createError } from '../middleware/errorHandler';
import SOW from '../models/SOW';
import { receiptBeforeRecognition } from '../utils/fiscalYear';

export interface Receipt {
  amount: number;
  date: Date;
  note?: string;
}

/** A receipt as read from an invoice; older ones can lack a date. */
export interface StoredReceipt {
  amount: number;
  date?: Date;
  note?: string;
}

interface ReceiptHolder {
  receipts?: { amount?: number; date?: Date | string | null; note?: string }[] | null;
  receivedAmount?: number | null;
  receivedDate?: Date | string | null;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/** The receipts recorded on an invoice milestone. */
export function receiptsOf(allocation: ReceiptHolder): StoredReceipt[] {
  if (allocation.receipts?.length) {
    return allocation.receipts
      .map((receipt) => ({
        amount: Number(receipt.amount) || 0,
        date: receipt.date ? new Date(receipt.date) : undefined,
        note: receipt.note || undefined,
      }))
      .filter((receipt) => receipt.amount > 0);
  }
  const amount = Number(allocation.receivedAmount) || 0;
  if (amount <= 0) return [];
  return [{ amount, date: allocation.receivedDate ? new Date(allocation.receivedDate) : undefined }];
}

/**
 * Check receipts sent by the client: each needs an amount above zero and a date
 * that is not in the future, and together they cannot exceed the invoiced amount.
 * Returned sorted by date.
 */
export function parseReceipts(input: unknown, invoicedAmount: number): Receipt[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw createError('Receipts must be a list', 400);
  const endOfToday = new Date();
  endOfToday.setUTCHours(23, 59, 59, 999);

  const receipts = input.map((raw: { amount?: unknown; date?: unknown; note?: unknown }) => {
    const amount = round2(Number(raw?.amount));
    if (!(amount > 0)) throw createError('Each receipt needs an amount greater than 0', 400);
    if (!raw?.date) throw createError('Each receipt needs a received date', 400);
    const date = new Date(String(raw.date));
    if (Number.isNaN(date.getTime())) throw createError('Received date must be a valid date', 400);
    if (date > endOfToday) throw createError('Received date cannot be in the future', 400);
    const note = typeof raw.note === 'string' && raw.note.trim() ? raw.note.trim().slice(0, 200) : undefined;
    return { amount, date, ...(note ? { note } : {}) };
  });

  const total = receipts.reduce((sum, receipt) => sum + receipt.amount, 0);
  if (total > invoicedAmount + 0.01) {
    throw createError('Received amounts cannot add up to more than the invoiced amount for a milestone', 400);
  }
  return receipts.sort((a, b) => a.date.getTime() - b.date.getTime());
}

/** Store receipts on a milestone, with its received total and latest received date. */
export function applyReceipts(
  allocation: { receipts?: Receipt[]; receivedAmount?: number; receivedDate?: Date },
  receipts: Receipt[],
): void {
  allocation.receipts = receipts;
  allocation.receivedAmount = round2(receipts.reduce((sum, receipt) => sum + receipt.amount, 0));
  allocation.receivedDate = receipts.length ? receipts[receipts.length - 1].date : undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether an invoice is overdue today: issued (wholly or partly unpaid), something
 * still to be received, and its pay-by date passed. Worked out from today's date,
 * so it does not wait for the invoice to be saved again.
 */
export function overdueState(invoice: {
  status: string;
  payByDate?: Date | string | null;
  invoiceValue?: number;
  realizedAmount?: number;
}): { isOverdue: boolean; overdueDays: number } {
  if (!['issued', 'partial', 'overdue'].includes(invoice.status) || !invoice.payByDate) {
    return { isOverdue: false, overdueDays: 0 };
  }
  const startOfToday = new Date();
  startOfToday.setUTCHours(0, 0, 0, 0);
  const due = new Date(invoice.payByDate);
  due.setUTCHours(0, 0, 0, 0);
  const days = Math.floor((startOfToday.getTime() - due.getTime()) / DAY_MS);
  const outstanding = (Number(invoice.invoiceValue) || 0) - (Number(invoice.realizedAmount) || 0);
  const isOverdue = days > 0 && outstanding > 0.005;
  return { isOverdue, overdueDays: isOverdue ? days : 0 };
}

/**
 * Receipts cannot be dated before the recognition date of their SoW milestone.
 * Throws a 400 naming the first receipt that is.
 */
export async function assertReceiptsAfterRecognition(allocations: {
  sowId: unknown;
  sowMilestoneId: unknown;
  receipts?: { date?: Date | string | null }[] | null;
}[]): Promise<void> {
  const withReceipts = allocations.filter((allocation) => allocation.receipts?.some((receipt) => receipt.date));
  if (!withReceipts.length) return;
  const sows = await SOW.find({ _id: { $in: [...new Set(withReceipts.map((a) => String(a.sowId)))] } })
    .select('sowId milestones._id milestones.milestoneNo milestones.description milestones.recognitionDate')
    .lean();
  const milestoneOf = new Map(sows.flatMap((sow) => (sow.milestones || []).map((m) => [
    `${sow._id}:${m._id}`,
    { recognition: m.recognitionDate, name: `SoW ${sow.sowId} milestone ${m.milestoneNo || m.description || ''}`.trim() },
  ] as const)));
  for (const allocation of withReceipts) {
    const milestone = milestoneOf.get(`${String(allocation.sowId)}:${String(allocation.sowMilestoneId)}`);
    if (!milestone?.recognition) continue;
    for (const receipt of allocation.receipts || []) {
      if (!receipt.date) continue;
      const problem = receiptBeforeRecognition(new Date(milestone.recognition), new Date(receipt.date), milestone.name);
      if (problem) throw createError(problem, 400);
    }
  }
}
