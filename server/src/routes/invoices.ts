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

const router = Router();
router.use(protect);

function isForecastUser(role?: string) {
  return FORECAST_ROLES.includes(role as any);
}

const POPULATE_OPTIONS = [
  { path: 'customerId', select: 'name code displayName defaultCurrency' },
  { path: 'plantId',    select: 'plantName plantCode billingAddress' },
  { path: 'lineItems.poId', select: 'poNumber poValue effectivePOValue invoicedValue remainingValue status' },
  {
    path: 'lineItems.milestoneAllocations.sowId',
    select: 'sowId title forecastId milestones',
    populate: { path: 'forecastId', select: 'forecastId' },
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
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 200 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { status, customerId, poId, page = 1, limit = 50 } = req.query;
      const filter: Record<string, unknown> = { isActive: true };
      if (status) filter.status = status;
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

      res.json({ success: true, data: invoices, pagination: { total, page: Number(page), limit: Number(limit) } });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Get single ───────────────────────────────────────────────────────────────

router.get('/:id', async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const invoice = await Invoice.findById(req.params.id).populate(POPULATE_OPTIONS);
    if (!invoice || !invoice.isActive) {
      res.status(404).json({ success: false, message: 'Invoice not found' });
      return;
    }
    res.json({ success: true, data: invoice });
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

      const { customerId, plantId, invoiceDate, payByDate, lineItems, taxAmount, taxDescription, description, notes } = req.body;

      // Validate the POs and build enriched line items (see invoiceService).
      const built = await buildInvoiceLineItems(customerId, lineItems as RawLineItem[]);
      const { lineItems: builtLineItems, poIds: builtPoIds, invoiceValue, currency, defaultPlantId } = built;

      const invoiceNumber = await generateInvoiceNumber();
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
      res.status(201).json({ success: true, data: populated });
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
        invoice.lineItems = built.lineItems;
        invoice.poIds = built.poIds;
        invoice.invoiceValue = built.invoiceValue;
        invoice.request.requestedAmount = built.invoiceValue;
      }

      await invoice.save();
      const populated = await Invoice.findById(invoice._id).populate(POPULATE_OPTIONS);
      res.json({ success: true, data: populated });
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
        const receivedByMilestone = new Map((line.milestoneAllocations || []).map((item) => [
          `${String(item.sowId)}:${String(item.sowMilestoneId)}`,
          item.receivedAmount,
        ]));
        const receivedDateByMilestone = new Map((line.milestoneAllocations || []).map((item) => [
          `${String(item.sowId)}:${String(item.sowMilestoneId)}`,
          item.receivedDate,
        ]));
        const next = (built.lineItems[index].milestoneAllocations || []).map((item) => ({
          sowId: item.sowId,
          sowMilestoneId: item.sowMilestoneId,
          amount: item.amount,
          receivedAmount: receivedByMilestone.get(`${String(item.sowId)}:${String(item.sowMilestoneId)}`) || 0,
          receivedDate: receivedDateByMilestone.get(`${String(item.sowId)}:${String(item.sowMilestoneId)}`),
        }));
        const receiptsFit = next.every((item) => item.receivedAmount <= item.amount + 0.01)
          && Math.abs(next.reduce((sum, item) => sum + item.receivedAmount, 0) - (line.receivedAmount || 0)) <= 0.01;
        line.milestoneAllocations = receiptsFit
          ? next
          : next.map(({ sowId, sowMilestoneId, amount }) => ({ sowId, sowMilestoneId, amount }));
      });
      await invoice.save();
      const populated = await Invoice.findById(invoice._id).populate(POPULATE_OPTIONS);
      res.json({ success: true, data: populated });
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
    body('receipts').isArray({ min: 1 }).withMessage('Received amounts are required'),
    body('receipts.*.poId').isMongoId(),
    body('receipts.*.sowId').isMongoId(),
    body('receipts.*.sowMilestoneId').isMongoId(),
    body('receipts.*.receivedAmount').isFloat({ min: 0 }).withMessage('Received amount must be ≥ 0'),
    body('receipts.*.receivedDate').optional({ values: 'null' }).isISO8601().withMessage('Received date must be a valid date'),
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

      const receipts = req.body.receipts as {
        poId: string; sowId: string; sowMilestoneId: string; receivedAmount: number | string; receivedDate?: string | null;
      }[];
      const receivedByMilestone = new Map(receipts.map((item) => [
        `${item.poId}:${item.sowId}:${item.sowMilestoneId}`,
        Number(item.receivedAmount),
      ]));
      const receivedDateByMilestone = new Map(receipts.map((item) => [
        `${item.poId}:${item.sowId}:${item.sowMilestoneId}`,
        item.receivedDate ? new Date(item.receivedDate) : undefined,
      ]));
      const endOfToday = new Date();
      endOfToday.setUTCHours(23, 59, 59, 999);
      const allocationCount = invoice.lineItems.reduce((sum, line) => sum + line.milestoneAllocations!.length, 0);
      if (receipts.length !== allocationCount || receivedByMilestone.size !== allocationCount) {
        res.status(400).json({ success: false, message: 'Provide one received amount for each milestone on the invoice' });
        return;
      }

      for (const line of invoice.lineItems) {
        let lineReceived = 0;
        for (const allocation of line.milestoneAllocations!) {
          const received = receivedByMilestone.get(
            `${String(line.poId)}:${String(allocation.sowId)}:${String(allocation.sowMilestoneId)}`
          );
          if (received === undefined) {
            res.status(400).json({ success: false, message: 'Received amounts must match the milestones on the invoice' });
            return;
          }
          if (received > allocation.amount + 0.01) {
            res.status(400).json({ success: false, message: 'Received amount cannot exceed the invoice amount for a milestone' });
            return;
          }
          const receivedDate = receivedDateByMilestone.get(
            `${String(line.poId)}:${String(allocation.sowId)}:${String(allocation.sowMilestoneId)}`
          );
          if (received > 0 && !receivedDate) {
            res.status(400).json({ success: false, message: 'Enter the received date for every milestone with a received amount' });
            return;
          }
          if (receivedDate && receivedDate > endOfToday) {
            res.status(400).json({ success: false, message: 'Received date cannot be in the future' });
            return;
          }
          allocation.receivedAmount = received;
          allocation.receivedDate = received > 0 ? receivedDate : undefined;
          lineReceived += received;
        }
        line.receivedAmount = Math.round(lineReceived * 100) / 100;
      }

      const previousStatus = invoice.status;
      invoice.status = statusForReceipts(
        invoice.invoiceValue,
        invoice.lineItems.reduce((sum, line) => sum + line.receivedAmount, 0)
      );
      await invoice.save();
      await recordStatusChange({
        entityType: 'invoice',
        entity: invoice,
        previousStatus,
        changedBy: req.user?._id,
        remarks: 'Status updated from received amounts',
      });

      const populated = await Invoice.findById(invoice._id).populate(POPULATE_OPTIONS);
      res.json({ success: true, data: populated });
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
      res.json({ success: true, data: populated, message: 'Invoice issued' });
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
      if (['issued', 'partial', 'overdue'].includes(invoice.status)) {
        await reverseInvoiceDrawdown(invoice.lineItems, req.user?._id);
      }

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
