import { Router, Response, NextFunction } from 'express';
import { body, query, validationResult } from 'express-validator';
import mongoose from 'mongoose';
import fs from 'fs';
import Invoice from '../models/Invoice';
import Customer from '../models/Customer';
import CustomerPlant from '../models/CustomerPlant';
import User, { FORECAST_ROLES } from '../models/User';
import { protect, authorize, AuthRequest } from '../middleware/auth';
import { generateInvoiceNumber } from '../utils/idGenerator';
import { generateInvoicePdf } from '../services/invoicePdf';
import { applyInvoiceDrawdown, reverseInvoiceDrawdown } from '../services/invoiceCascade';
import { buildInvoiceLineItems, statusForReceipts, RawLineItem } from '../services/invoiceService';
import { recordStatusChange } from '../services/statusActivity';
import { applyReceipts, assertReceiptsAfterRecognition, overdueState, parseReceipts } from '../services/receipts';

const router = Router();
router.use(protect);

function isForecastUser(role?: string) {
  return FORECAST_ROLES.includes(role as any);
}

/**
 * An invoice as sent to the client, with its overdue state worked out from today's
 * date (a stored status only changes when the invoice is saved). An issued invoice
 * past its pay-by date reads as Overdue; a partly paid one keeps Partially Paid
 * and carries isOverdue.
 */
function withOverdue(invoice: any) {
  const plain = typeof invoice?.toObject === 'function' ? invoice.toObject() : invoice;
  const { isOverdue, overdueDays } = overdueState(plain);
  let status = plain.status;
  if (status === 'issued' && isOverdue) status = 'overdue';
  else if (status === 'overdue' && !isOverdue) status = 'issued';
  return { ...plain, status, isOverdue, overdueDays };
}

const startOfTodayUTC = () => {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return today;
};

const POPULATE_OPTIONS = [
  { path: 'customerId', select: 'name code displayName defaultCurrency' },
  { path: 'plantId',    select: 'plantName plantCode billingAddress' },
  { path: 'lineItems.poId', select: 'poNumber poValue effectivePOValue invoicedValue remainingValue status' },
  {
    path: 'lineItems.milestoneAllocations.sowId',
    select: 'sowId title forecastId milestones',
    populate: { path: 'forecastId', select: 'forecastId title' },
  },
  { path: 'request.requestedBy', select: 'name email' },
  { path: 'issuedBy',   select: 'name email' },
];

// ─── List ─────────────────────────────────────────────────────────────────────

router.get(
  '/',
  [
    query('status').optional().isIn(['draft', 'issued', 'partial', 'paid', 'cancelled', 'overdue']),
    query('customerId').optional().isMongoId(),
    query('poId').optional().isMongoId(),
    query('dueWithinDays').optional().isInt({ min: 1, max: 90 }),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 200 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { status, customerId, poId, dueWithinDays, page = 1, limit = 50 } = req.query;
      const filter: Record<string, unknown> = { isActive: true };
      if (status === 'overdue') {
        // Past the pay-by date with something still to receive, partly paid included.
        filter.status = { $in: ['issued', 'partial', 'overdue'] };
        filter.payByDate = { $lt: startOfTodayUTC() };
      } else if (status === 'issued') {
        filter.status = { $in: ['issued', 'overdue'] };
        filter.payByDate = { $gte: startOfTodayUTC() };
      } else if (status) {
        filter.status = status;
      }
      if (dueWithinDays) {
        // Issued invoices, not fully paid, due for payment from today to N days ahead.
        const from = startOfTodayUTC();
        filter.status = { $in: ['issued', 'partial'] };
        filter.payByDate = { $gte: from, $lt: new Date(from.getTime() + (Number(dueWithinDays) + 1) * 86400000) };
      }
      if (customerId) filter.customerId = customerId;
      if (poId) filter.poIds = poId;

      if (req.user && isForecastUser(req.user.role) && req.user.role !== 'finance_admin') {
        const user = await User.findById(req.user._id).lean();
        const allowedSites = user?.assignedSites || [];
        filter.plantId = { $in: allowedSites };
      }

      const total = await Invoice.countDocuments(filter);
      const invoices = await Invoice.find(filter)
        .sort({ createdAt: -1 })
        .limit(Number(limit))
        .skip((Number(page) - 1) * Number(limit))
        .populate(POPULATE_OPTIONS);

      res.json({ success: true, data: invoices.map(withOverdue), pagination: { total, page: Number(page), limit: Number(limit) } });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Receipts needing attention ─────────────────────────────────────────────────
// Issued invoices only (not draft, paid or cancelled). Amounts exclude tax, as
// receipts are recorded per milestone without tax, and stay in invoice currency.

const DAY_MS = 24 * 60 * 60 * 1000;
const round2 = (value: number) => Math.round(value * 100) / 100;
const AGING_BUCKETS = ['notDue', 'd1to30', 'd31to60', 'd61to90', 'd90plus'] as const;
type AgingBucket = (typeof AGING_BUCKETS)[number];

const agingBucketOf = (daysPastDue: number): AgingBucket => {
  if (daysPastDue <= 0) return 'notDue';
  if (daysPastDue <= 30) return 'd1to30';
  if (daysPastDue <= 60) return 'd31to60';
  if (daysPastDue <= 90) return 'd61to90';
  return 'd90plus';
};

router.get('/receipts-attention', async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const filter: Record<string, unknown> = {
      isActive: true,
      status: { $in: ['issued', 'partial', 'overdue', 'paid'] },
    };
    if (req.user && isForecastUser(req.user.role) && req.user.role !== 'finance_admin') {
      const user = await User.findById(req.user._id).lean();
      filter.plantId = { $in: user?.assignedSites || [] };
    }

    const invoices = await Invoice.find(filter)
      .sort({ payByDate: 1 })
      .populate([
        { path: 'customerId', select: 'name code' },
        { path: 'plantId', select: 'plantName plantCode' },
        { path: 'request.requestedBy', select: 'name' },
        { path: 'lineItems.milestoneAllocations.sowId', select: 'sowId title milestones._id milestones.milestoneNo milestones.description' },
      ])
      .lean();

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const overdue: unknown[] = [];
    const partial: unknown[] = [];
    const differences: unknown[] = [];
    const aging = new Map<string, Record<string, unknown> & Record<AgingBucket | 'total' | 'count', number>>();

    for (const invoice of invoices) {
      const customer = invoice.customerId as unknown as { _id: unknown; name?: string; code?: string } | null;
      const plant = invoice.plantId as unknown as { plantName?: string; plantCode?: string } | null;
      const requestedBy = (invoice.request?.requestedBy as unknown as { name?: string } | null)?.name;
      const expected = Number(invoice.invoiceValue) || 0;
      const received = (invoice.lineItems || []).reduce((sum, line) => sum + (Number(line.receivedAmount) || 0), 0);
      const outstanding = Math.max(round2(expected - received), 0);
      const dueDate = invoice.payByDate ? new Date(invoice.payByDate) : undefined;
      const daysPastDue = dueDate ? Math.floor((today.getTime() - dueDate.getTime()) / DAY_MS) : 0;

      const row = {
        _id: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        customerName: customer?.name || '—',
        siteName: plant ? `${plant.plantName} · ${plant.plantCode}` : undefined,
        currency: invoice.currency,
        invoiceDate: invoice.invoiceDate,
        payByDate: invoice.payByDate,
        daysPastDue: Math.max(daysPastDue, 0),
        expected: round2(expected),
        received: round2(received),
        outstanding,
        requestedBy,
      };

      if (outstanding > 0.005 && invoice.status !== 'paid') {
        // Overdue: past the due date with something still to receive, partly paid included.
        if (daysPastDue > 0) overdue.push(row);
        if (received > 0.005) partial.push(row);

        const key = `${String(customer?._id)}:${invoice.currency}`;
        const entry = aging.get(key) || {
          customerName: customer?.name || '—',
          customerCode: customer?.code,
          currency: invoice.currency,
          notDue: 0, d1to30: 0, d31to60: 0, d61to90: 0, d90plus: 0, total: 0, count: 0,
        };
        entry[agingBucketOf(daysPastDue)] += outstanding;
        entry.total += outstanding;
        entry.count += 1;
        aging.set(key, entry);
      }

      // Milestones where something was received, but not the billed amount.
      for (const line of invoice.lineItems || []) {
        for (const allocation of line.milestoneAllocations || []) {
          const billed = Number(allocation.amount) || 0;
          const got = Number(allocation.receivedAmount) || 0;
          if (got <= 0.005 || Math.abs(billed - got) <= 0.005) continue;
          const sow = allocation.sowId as unknown as {
            sowId?: string; title?: string;
            milestones?: { _id: unknown; milestoneNo?: string; description?: string }[];
          } | null;
          const milestone = sow?.milestones?.find((m) => String(m._id) === String(allocation.sowMilestoneId));
          differences.push({
            key: `${invoice._id}:${line.poId}:${allocation.sowMilestoneId}`,
            invoiceId: invoice._id,
            invoiceNumber: invoice.invoiceNumber,
            customerName: customer?.name || '—',
            siteName: row.siteName,
            currency: invoice.currency,
            sowId: sow?.sowId,
            sowTitle: sow?.title,
            milestoneNo: milestone?.milestoneNo,
            milestoneDescription: milestone?.description,
            expected: round2(billed),
            received: round2(got),
            difference: round2(got - billed),
            receivedDate: allocation.receivedDate,
          });
        }
      }
    }

    const agingRows = [...aging.values()]
      .map((entry) => {
        for (const bucket of [...AGING_BUCKETS, 'total'] as const) entry[bucket] = round2(entry[bucket]);
        return entry;
      })
      .sort((a, b) => String(a.customerName).localeCompare(String(b.customerName)) || String(a.currency).localeCompare(String(b.currency)));

    res.json({ success: true, data: { asOf: today, overdue, partial, aging: agingRows, differences } });
  } catch (error) {
    next(error);
  }
});

// ─── Get single ───────────────────────────────────────────────────────────────

router.get('/:id',async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const invoice = await Invoice.findById(req.params.id).populate(POPULATE_OPTIONS);
    if (!invoice || !invoice.isActive) {
      res.status(404).json({ success: false, message: 'Invoice not found' });
      return;
    }
    res.json({ success: true, data: withOverdue(invoice) });
  } catch (error) {
    next(error);
  }
});

// ─── Create (draft) ─────────────────────────────────────────────────────────────

router.post(
  '/',
  authorize(...FORECAST_ROLES),
  [
    body('customerId').isMongoId().withMessage('Valid customer ID required'),
    body('plantId').optional().isMongoId(),
    body('invoiceDate').isISO8601().withMessage('Valid invoice date required'),
    body('payByDate').isISO8601().withMessage('Valid pay-by date required'),
    body('lineItems').isArray({ min: 1 }).withMessage('Bill at least one PO'),
    body('lineItems.*.poId').isMongoId().withMessage('Valid PO ID required'),
    body('lineItems.*.amount').isFloat({ min: 0 }).withMessage('Line amount must be ≥ 0'),
    body('lineItems.*.receivedAmount').optional().isFloat({ min: 0 }).withMessage('Received amount must be ≥ 0'),
    body('lineItems.*.description').optional().isString(),
    body('lineItems.*.milestoneAllocations').optional().isArray(),
    body('lineItems.*.milestoneAllocations.*.sowId').optional().isMongoId(),
    body('lineItems.*.milestoneAllocations.*.sowMilestoneId').optional().isMongoId(),
    body('lineItems.*.milestoneAllocations.*.amount').optional().isFloat({ min: 0 }),
    body('lineItems.*.milestoneAllocations.*.receivedAmount').optional().isFloat({ min: 0 }),
    body('lineItems.*.milestoneAllocations.*.receivedDate').optional({ values: 'null' }).isISO8601().withMessage('Received date must be a valid date'),
    body('lineItems.*.milestoneAllocations.*.receipts').optional().isArray(),
    body('taxAmount').optional().isFloat({ min: 0 }),
    body('taxDescription').optional().isString(),
    body('description').optional().isString(),
    body('notes').optional().isString(),
    // A past invoice keeps its original number (Bulk Upload of past records, finance admins only).
    body('invoiceNumber').optional({ values: 'falsy' }).isString().trim()
      .matches(/^[A-Za-z0-9][A-Za-z0-9/_.-]{0,49}$/)
      .withMessage('Invoice number: up to 50 letters, digits, / _ . or -'),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const { customerId, plantId, invoiceDate, payByDate, lineItems, taxAmount, taxDescription, description, notes } = req.body;
      const suppliedNumber: string | undefined = req.body.invoiceNumber || undefined;
      if (suppliedNumber) {
        if (req.user?.role !== 'finance_admin') {
          res.status(403).json({ success: false, message: 'Only a finance admin can give an invoice its own number' });
          return;
        }
        const escaped = suppliedNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (await Invoice.exists({ invoiceNumber: new RegExp(`^${escaped}$`, 'i') })) {
          res.status(409).json({ success: false, message: `Invoice number ${suppliedNumber} is already used` });
          return;
        }
      }

      // Validate the POs and build enriched line items (see invoiceService).
      const built = await buildInvoiceLineItems(customerId, lineItems as RawLineItem[]);
      const { lineItems: builtLineItems, poIds: builtPoIds, invoiceValue, currency, defaultPlantId } = built;

      const invoiceNumber = suppliedNumber || await generateInvoiceNumber();
      const invoice = await Invoice.create({
        invoiceNumber,
        customerId,
        plantId: plantId || defaultPlantId || undefined,
        lineItems: builtLineItems,
        poIds: builtPoIds,
        invoiceDate: new Date(invoiceDate),
        payByDate: new Date(payByDate),
        invoiceValue,
        currency,
        status: 'draft',
        description,
        taxAmount: taxAmount ? Number(taxAmount) : 0,
        taxDescription: taxDescription || 'NA',
        request: {
          requestedBy: req.user?._id,
          requestedAt: new Date(),
          requestedAmount: invoiceValue,
          description: description || `Invoice for ${builtLineItems.length} PO(s)`,
        },
        notes,
        isActive: true,
      });

      await recordStatusChange({
        entityType: 'invoice',
        entity: invoice,
        changedBy: req.user?._id,
      });
      const populated = await Invoice.findById(invoice._id).populate(POPULATE_OPTIONS);
      res.status(201).json({ success: true, data: withOverdue(populated) });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Update (draft only) ─────────────────────────────────────────────────────────

router.put(
  '/:id',
  authorize(...FORECAST_ROLES),
  [
    body('plantId').optional().isMongoId(),
    body('invoiceDate').optional().isISO8601(),
    body('payByDate').optional().isISO8601(),
    body('lineItems').optional().isArray({ min: 1 }),
    body('lineItems.*.poId').optional().isMongoId(),
    body('lineItems.*.amount').optional().isFloat({ min: 0 }),
    body('lineItems.*.receivedAmount').optional().isFloat({ min: 0 }),
    body('lineItems.*.milestoneAllocations').optional().isArray(),
    body('lineItems.*.milestoneAllocations.*.sowId').optional().isMongoId(),
    body('lineItems.*.milestoneAllocations.*.sowMilestoneId').optional().isMongoId(),
    body('lineItems.*.milestoneAllocations.*.amount').optional().isFloat({ min: 0 }),
    body('lineItems.*.milestoneAllocations.*.receivedAmount').optional().isFloat({ min: 0 }),
    body('lineItems.*.milestoneAllocations.*.receivedDate').optional({ values: 'null' }).isISO8601().withMessage('Received date must be a valid date'),
    body('lineItems.*.milestoneAllocations.*.receipts').optional().isArray(),
    body('taxAmount').optional().isFloat({ min: 0 }),
    body('taxDescription').optional().isString(),
    body('description').optional().isString(),
    body('notes').optional().isString(),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const invoice = await Invoice.findById(req.params.id);
      if (!invoice || !invoice.isActive) {
        res.status(404).json({ success: false, message: 'Invoice not found' });
        return;
      }
      if (invoice.status !== 'draft') {
        res.status(409).json({ success: false, message: 'Only draft invoices can be edited' });
        return;
      }
      if (req.user && req.user.role !== 'finance_admin' && String(invoice.request.requestedBy) !== String(req.user._id)) {
        res.status(403).json({ success: false, message: 'You can only edit your own invoices' });
        return;
      }

      const { plantId, invoiceDate, payByDate, lineItems, taxAmount, taxDescription, description, notes } = req.body;

      if (plantId !== undefined) invoice.plantId = plantId || undefined;
      if (invoiceDate !== undefined) invoice.invoiceDate = new Date(invoiceDate);
      if (payByDate !== undefined) invoice.payByDate = new Date(payByDate);
      if (taxAmount !== undefined) invoice.taxAmount = Number(taxAmount);
      if (taxDescription !== undefined) invoice.taxDescription = taxDescription;
      if (description !== undefined) invoice.description = description;
      if (notes !== undefined) invoice.notes = notes;

      if (lineItems !== undefined) {
        const built = await buildInvoiceLineItems(invoice.customerId, lineItems as RawLineItem[], invoice._id);
        // The invoice takes its PO's currency. Once issued it cannot move to a PO in another one.
        if (built.currency !== invoice.currency) {
          if (invoice.status !== 'draft') {
            res.status(400).json({
              success: false,
              message: `This invoice is in ${invoice.currency}; it cannot be moved to a PO in ${built.currency}.`,
            });
            return;
          }
          invoice.currency = built.currency;
        }
        invoice.lineItems = built.lineItems;
        invoice.poIds = built.poIds;
        invoice.invoiceValue = built.invoiceValue;
        invoice.request.requestedAmount = built.invoiceValue;
      }

      await invoice.save();
      const populated = await Invoice.findById(invoice._id).populate(POPULATE_OPTIONS);
      res.json({ success: true, data: withOverdue(populated) });
    } catch (error) {
      next(error);
    }
  }
);

router.put(
  '/:id/milestone-allocations',
  authorize(...FORECAST_ROLES),
  [
    body('lineItems').isArray({ min: 1 }),
    body('lineItems.*.poId').isMongoId(),
    body('lineItems.*.amount').isFloat({ min: 0 }),
    body('lineItems.*.milestoneAllocations').isArray({ min: 1 }),
    body('lineItems.*.milestoneAllocations.*.sowId').isMongoId(),
    body('lineItems.*.milestoneAllocations.*.sowMilestoneId').isMongoId(),
    body('lineItems.*.milestoneAllocations.*.amount').isFloat({ min: 0 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const invoice = await Invoice.findById(req.params.id);
      if (!invoice || !invoice.isActive) {
        res.status(404).json({ success: false, message: 'Invoice not found' });
        return;
      }
      if (!['issued', 'partial', 'paid', 'overdue'].includes(invoice.status)) {
        res.status(409).json({ success: false, message: 'Milestone allocation is available only for issued invoices' });
        return;
      }
      if (req.user && req.user.role !== 'finance_admin' && String(invoice.request.requestedBy) !== String(req.user._id)) {
        res.status(403).json({ success: false, message: 'You can only allocate your own invoices' });
        return;
      }

      const suppliedLines = req.body.lineItems as RawLineItem[];
      if (suppliedLines.length !== invoice.lineItems.length || suppliedLines.some((line, index) =>
        String(line.poId) !== String(invoice.lineItems[index].poId)
        || Number(line.amount) !== Number(invoice.lineItems[index].amount)
      )) {
        res.status(400).json({ success: false, message: 'Only milestone allocations can be changed on an issued invoice' });
        return;
      }

      const built = await buildInvoiceLineItems(invoice.customerId, suppliedLines, invoice._id);
      invoice.lineItems.forEach((line, index) => {
        // Keep the recorded milestone receipts if they still fit the new split;
        // otherwise drop them so reporting falls back to the line's received total.
        const savedByMilestone = new Map((line.milestoneAllocations || []).map((item) => [
          `${String(item.sowId)}:${String(item.sowMilestoneId)}`,
          item,
        ]));
        const next = (built.lineItems[index].milestoneAllocations || []).map((item) => {
          const saved = savedByMilestone.get(`${String(item.sowId)}:${String(item.sowMilestoneId)}`);
          return {
            sowId: item.sowId,
            sowMilestoneId: item.sowMilestoneId,
            amount: item.amount,
            receivedAmount: saved?.receivedAmount || 0,
            receivedDate: saved?.receivedDate,
            ...(saved?.receipts?.length ? { receipts: saved.receipts } : {}),
          };
        });
        const receiptsFit = next.every((item) => item.receivedAmount <= item.amount + 0.01)
          && Math.abs(next.reduce((sum, item) => sum + item.receivedAmount, 0) - (line.receivedAmount || 0)) <= 0.01;
        line.milestoneAllocations = receiptsFit
          ? next
          : next.map(({ sowId, sowMilestoneId, amount }) => ({ sowId, sowMilestoneId, amount }));
      });
      await invoice.save();
      const populated = await Invoice.findById(invoice._id).populate(POPULATE_OPTIONS);
      res.json({ success: true, data: withOverdue(populated) });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Record received amounts (issued invoices) ───────────────────────────────────

router.put(
  '/:id/received-amounts',
  authorize(...FORECAST_ROLES),
  [
    body('milestones').isArray({ min: 1 }).withMessage('Receipts are required'),
    body('milestones.*.poId').isMongoId(),
    body('milestones.*.sowId').isMongoId(),
    body('milestones.*.sowMilestoneId').isMongoId(),
    body('milestones.*.receipts').isArray().withMessage('Receipts must be a list'),
    body('milestones.*.receipts.*.amount').isFloat({ gt: 0 }).withMessage('Each receipt needs an amount greater than 0'),
    body('milestones.*.receipts.*.date').isISO8601().withMessage('Each receipt needs a valid received date'),
    body('milestones.*.receipts.*.note').optional({ values: 'null' }).isString().isLength({ max: 200 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const invoice = await Invoice.findById(req.params.id);
      if (!invoice || !invoice.isActive) {
        res.status(404).json({ success: false, message: 'Invoice not found' });
        return;
      }
      if (!['issued', 'partial', 'paid', 'overdue'].includes(invoice.status)) {
        res.status(409).json({ success: false, message: 'Received amounts can be recorded only on issued invoices' });
        return;
      }
      if (req.user && req.user.role !== 'finance_admin' && String(invoice.request.requestedBy) !== String(req.user._id)) {
        res.status(403).json({ success: false, message: 'You can only record receipts on your own invoices' });
        return;
      }
      if (invoice.lineItems.some((line) => !line.milestoneAllocations?.length)) {
        res.status(409).json({ success: false, message: 'Allocate this invoice to SoW milestones before recording received amounts' });
        return;
      }

      // One entry per milestone on the invoice, each with its full list of receipts.
      const supplied = req.body.milestones as {
        poId: string; sowId: string; sowMilestoneId: string;
        receipts: { amount: number | string; date: string; note?: string | null }[];
      }[];
      const receiptsByMilestone = new Map(supplied.map((item) => [
        `${item.poId}:${item.sowId}:${item.sowMilestoneId}`,
        item.receipts,
      ]));
      const allocationCount = invoice.lineItems.reduce((sum, line) => sum + line.milestoneAllocations!.length, 0);
      if (supplied.length !== allocationCount || receiptsByMilestone.size !== allocationCount) {
        res.status(400).json({ success: false, message: 'Provide the receipts for each milestone on the invoice' });
        return;
      }

      for (const line of invoice.lineItems) {
        let lineReceived = 0;
        for (const allocation of line.milestoneAllocations!) {
          const raw = receiptsByMilestone.get(
            `${String(line.poId)}:${String(allocation.sowId)}:${String(allocation.sowMilestoneId)}`
          );
          if (raw === undefined) {
            res.status(400).json({ success: false, message: 'Receipts must match the milestones on the invoice' });
            return;
          }
          // Throws a 400 with the reason when a receipt is not valid.
          applyReceipts(allocation, parseReceipts(raw, allocation.amount));
          lineReceived += allocation.receivedAmount || 0;
        }
        line.receivedAmount = Math.round(lineReceived * 100) / 100;
      }
      await assertReceiptsAfterRecognition(invoice.lineItems.flatMap((line) => line.milestoneAllocations || []));

      const previousStatus = invoice.status;
      invoice.status = statusForReceipts(
        invoice.invoiceValue,
        invoice.lineItems.reduce((sum, line) => sum + line.receivedAmount, 0)
      );
      await invoice.save();
      if (invoice.status !== previousStatus) {
        await recordStatusChange({
          entityType: 'invoice',
          entity: invoice,
          previousStatus,
          changedBy: req.user?._id,
          remarks: 'Status updated from received amounts',
        });
      }

      const populated = await Invoice.findById(invoice._id).populate(POPULATE_OPTIONS);
      res.json({ success: true, data: withOverdue(populated) });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Issue: generate PDF + draw down POs ─────────────────────────────────────────

router.post(
  '/:id/issue',
  authorize(...FORECAST_ROLES),
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice || !invoice.isActive) {
        res.status(404).json({ success: false, message: 'Invoice not found' });
        return;
      }
      if (invoice.status !== 'draft') {
        res.status(409).json({ success: false, message: 'Only draft invoices can be issued' });
        return;
      }

      const previousStatus = invoice.status;
      await buildInvoiceLineItems(
        invoice.customerId,
        invoice.lineItems.map((line) => ({
          poId: String(line.poId),
          description: line.description,
          amount: line.amount,
          milestoneAllocations: line.milestoneAllocations?.map((allocation) => ({
            sowId: String(allocation.sowId),
            sowMilestoneId: String(allocation.sowMilestoneId),
            amount: allocation.amount,
          })),
        })),
        invoice._id
      );

      const customer = await Customer.findById(invoice.customerId).lean();
      let customerAddress: string | undefined;
      if (invoice.plantId) {
        const plant = await CustomerPlant.findById(invoice.plantId).lean();
        customerAddress = plant?.billingAddress;
      }

      const pdfPath = await generateInvoicePdf({
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.invoiceDate,
        payByDate: invoice.payByDate,
        currency: invoice.currency,
        customerName: customer?.name || 'Customer',
        customerAddress,
        lineItems: invoice.lineItems.map((l) => ({
          poNumber: l.poNumber,
          description: l.description,
          amount: l.amount,
        })),
        taxAmount: invoice.taxAmount,
        taxDescription: invoice.taxDescription,
      });

      invoice.pdfPath = pdfPath;
      // A draft may already carry receipts (e.g. an advance payment).
      invoice.status = statusForReceipts(
        invoice.invoiceValue,
        invoice.lineItems.reduce((sum, line) => sum + (line.receivedAmount || 0), 0)
      );
      invoice.issuedBy = req.user?._id as mongoose.Types.ObjectId;
      invoice.issuedAt = new Date();
      await invoice.save();
      await recordStatusChange({
        entityType: 'invoice',
        entity: invoice,
        previousStatus,
        changedBy: req.user?._id,
      });

      // Draw down the billed POs (invoiced/remaining + status).
      await applyInvoiceDrawdown(invoice.lineItems, req.user?._id);

      const populated = await Invoice.findById(invoice._id).populate(POPULATE_OPTIONS);
      res.json({ success: true, data: withOverdue(populated), message: 'Invoice issued' });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Cancel ───────────────────────────────────────────────────────────────────

router.post(
  '/:id/cancel',
  authorize(...FORECAST_ROLES),
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice || !invoice.isActive) {
        res.status(404).json({ success: false, message: 'Invoice not found' });
        return;
      }
      if (invoice.status === 'cancelled') {
        res.status(409).json({ success: false, message: 'Invoice is already cancelled' });
        return;
      }
      if (invoice.status === 'paid') {
        res.status(409).json({ success: false, message: 'A paid invoice cannot be cancelled' });
        return;
      }

      const previousStatus = invoice.status;
      // Reverse the PO drawdown only if it was actually applied (i.e. issued).
      const wasDrawnDown = ['issued', 'partial', 'overdue'].includes(invoice.status);

      invoice.status = 'cancelled';
      invoice.cancelledBy = req.user?._id as mongoose.Types.ObjectId;
      invoice.cancelledAt = new Date();
      invoice.cancellationRemarks = req.body.remarks || undefined;
      await invoice.save();
      await recordStatusChange({
        entityType: 'invoice',
        entity: invoice,
        previousStatus,
        changedBy: req.user?._id,
        remarks: invoice.cancellationRemarks,
      });
      // After the save, so the PO status no longer counts this invoice.
      if (wasDrawnDown) await reverseInvoiceDrawdown(invoice.lineItems, req.user?._id);

      res.json({ success: true, message: 'Invoice cancelled' });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Download PDF ────────────────────────────────────────────────────────────────

router.get('/:id/pdf', async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice || !invoice.isActive) {
      res.status(404).json({ success: false, message: 'Invoice not found' });
      return;
    }
    if (!invoice.pdfPath || !fs.existsSync(invoice.pdfPath)) {
      res.status(404).json({ success: false, message: 'Invoice PDF not generated yet — issue the invoice first' });
      return;
    }
    res.download(invoice.pdfPath, `${invoice.invoiceNumber}.pdf`);
  } catch (error) {
    next(error);
  }
});

// ─── Deactivate (draft only) ─────────────────────────────────────────────────────

router.delete(
  '/:id',
  authorize(...FORECAST_ROLES),
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice || !invoice.isActive) {
        res.status(404).json({ success: false, message: 'Invoice not found' });
        return;
      }
      if (invoice.status !== 'draft' && invoice.status !== 'cancelled') {
        res.status(409).json({ success: false, message: 'Only draft or cancelled invoices can be removed' });
        return;
      }
      invoice.isActive = false;
      await invoice.save();
      res.json({ success: true, message: 'Invoice removed' });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
