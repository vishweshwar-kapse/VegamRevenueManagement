import { Router, Response, NextFunction } from 'express';
import { body, query, validationResult } from 'express-validator';
import mongoose from 'mongoose';
import PO from '../models/PO';
import Invoice from '../models/Invoice';
import SOW from '../models/SOW';
import CustomerPlant from '../models/CustomerPlant';
import Customer from '../models/Customer';
import User, { FORECAST_ROLES } from '../models/User';
import { protect, authorize, AuthRequest } from '../middleware/auth';
import { uploadPO } from '../middleware/upload';
import { recomputeSignedState } from '../services/poCascade';
import { recordStatusChange } from '../services/statusActivity';
import { derivePOStatus } from '../services/invoiceCascade';
import { currencyOfSOWs } from '../services/currencyRules';
import { FY_PATTERN, fyDateRangeUTC } from '../utils/fiscalYear';

const router = Router();
router.use(protect);

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isForecastUser(role?: string) {
  return FORECAST_ROLES.includes(role as any);
}

interface ParsedMilestoneAllocation {
  sowMilestoneId: mongoose.Types.ObjectId;
  amount: number;
}

interface ParsedAllocation {
  sowId: mongoose.Types.ObjectId;
  amount: number;
  milestoneAllocations?: ParsedMilestoneAllocation[];
}

/** Parse incoming allocations into clean rows (drops zero/blank rows). */
function parseAllocations(raw: unknown): ParsedAllocation[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((a: any) => a && a.sowId && Number(a.amount) > 0)
    .map((a: any) => ({
      sowId: new mongoose.Types.ObjectId(String(a.sowId)),
      amount: Number(a.amount),
      ...(Array.isArray(a.milestoneAllocations) ? {
        milestoneAllocations: a.milestoneAllocations
          .filter((m: any) => m && m.sowMilestoneId && Number(m.amount) > 0)
          .map((m: any) => ({
            sowMilestoneId: new mongoose.Types.ObjectId(String(m.sowMilestoneId)),
            amount: Number(m.amount),
          })),
      } : {}),
    }));
}

/**
 * A PO can only be allocated to a SoW that is not cancelled and is linked to a
 * forecast. SoWs in `alreadyAllocated` are let through so a PO allocated before
 * these rules (or before its SoW was cancelled) can still be edited or cancelled.
 */
async function cancelledSOWError(
  sowIds: mongoose.Types.ObjectId[],
  alreadyAllocated: Set<string> = new Set()
): Promise<string | null> {
  const ids = sowIds.filter((id) => !alreadyAllocated.has(String(id)));
  if (ids.length === 0) return null;
  const sows = await SOW.find({ _id: { $in: ids } }).select('sowId status forecastId').lean();
  const cancelled = sows.filter((s) => s.status === 'cancelled');
  if (cancelled.length > 0) {
    return `A PO cannot be allocated to a cancelled SoW (${cancelled.map((s) => s.sowId).join(', ')})`;
  }
  const withoutForecast = sows.filter((s) => !s.forecastId);
  if (withoutForecast.length > 0) {
    return `A PO cannot be allocated to a SoW without a forecast (${withoutForecast.map((s) => s.sowId).join(', ')}). Link the SoW to a forecast first.`;
  }
  return null;
}

async function validateMilestoneAllocations(
  allocations: ParsedAllocation[],
  excludePOId?: mongoose.Types.ObjectId
): Promise<string | null> {
  const amountsByMilestone = new Map<string, number>();
  const allMilestoneIds: mongoose.Types.ObjectId[] = [];
  const seenMilestoneIds = new Set<string>();

  for (const allocation of allocations) {
    if (!allocation.milestoneAllocations) continue;
    const assignedAmount = allocation.milestoneAllocations.reduce((sum, item) => sum + item.amount, 0);
    if (Math.abs(assignedAmount - allocation.amount) > 0.01) {
      return 'Milestone allocations must add up to the amount allocated to each SoW';
    }

    const sow = await SOW.findById(allocation.sowId).select('milestones').lean();
    if (!sow) return 'An allocated SoW was not found';
    const validMilestones = new Map((sow.milestones || []).map((milestone: any) => [
      String(milestone._id),
      Number(milestone.amount),
    ]));
    for (const item of allocation.milestoneAllocations) {
      const id = String(item.sowMilestoneId);
      if (!validMilestones.has(id)) return 'A milestone allocation does not belong to its selected SoW';
      if (seenMilestoneIds.has(id)) return 'A PO milestone can only be allocated once';
      seenMilestoneIds.add(id);
      amountsByMilestone.set(id, (amountsByMilestone.get(id) || 0) + item.amount);
      allMilestoneIds.push(item.sowMilestoneId);
    }
  }

  if (allMilestoneIds.length === 0) return null;

  const existingFilter: Record<string, unknown> = {
    isActive: true,
    status: { $ne: 'cancelled' },
    'allocations.milestoneAllocations.sowMilestoneId': { $in: allMilestoneIds },
  };
  if (excludePOId) existingFilter._id = { $ne: excludePOId };
  const existingPOs = await PO.find(existingFilter).select('allocations').lean();
  for (const existingPO of existingPOs) {
    for (const allocation of existingPO.allocations || []) {
      for (const item of allocation.milestoneAllocations || []) {
        const id = String(item.sowMilestoneId);
        if (amountsByMilestone.has(id)) {
          amountsByMilestone.set(id, amountsByMilestone.get(id)! + Number(item.amount));
        }
      }
    }
  }

  const sowIds = Array.from(new Set(allocations.map((allocation) => String(allocation.sowId))));
  const sows = await SOW.find({ _id: { $in: sowIds } }).select('milestones').lean();
  const amountLimitByMilestone = new Map<string, number>();
  for (const sow of sows) {
    for (const milestone of sow.milestones || []) {
      amountLimitByMilestone.set(String((milestone as any)._id), Number((milestone as any).amount));
    }
  }
  for (const [milestoneId, amount] of amountsByMilestone) {
    if (amount > (amountLimitByMilestone.get(milestoneId) || 0) + 0.01) {
      return 'PO allocations cannot exceed the SoW milestone amount';
    }
  }
  if (excludePOId) {
    const invoices = await Invoice.find({
      isActive: true,
      status: { $in: ['issued', 'partial', 'paid', 'overdue'] },
      'lineItems.poId': excludePOId,
    }).select('lineItems').lean();
    const invoicedByMilestone = new Map<string, number>();
    for (const invoice of invoices) {
      for (const line of invoice.lineItems || []) {
        if (String(line.poId) !== String(excludePOId)) continue;
        for (const item of line.milestoneAllocations || []) {
          const key = `${String(item.sowId)}:${String(item.sowMilestoneId)}`;
          invoicedByMilestone.set(key, (invoicedByMilestone.get(key) || 0) + Number(item.amount));
        }
      }
    }
    for (const [key, invoicedAmount] of invoicedByMilestone) {
      const [sowId, milestoneId] = key.split(':');
      const newAllocation = allocations
        .filter((allocation) => String(allocation.sowId) === sowId)
        .flatMap((allocation) => allocation.milestoneAllocations || [])
        .filter((item) => String(item.sowMilestoneId) === milestoneId)
        .reduce((sum, item) => sum + item.amount, 0);
      if (invoicedAmount > newAllocation + 0.01) {
        return 'PO milestone allocations cannot be reduced below already issued invoice allocations';
      }
    }
  }
  return null;
}

const POPULATE_OPTIONS = [
  { path: 'customerId', select: 'name code displayName' },
  { path: 'plantId',    select: 'plantName plantCode currency' },
  { path: 'ownerId',    select: 'name email' },
  {
    path: 'linkedSOWIds',
    select: 'sowId title totalValue signedValue status forecastId',
    populate: { path: 'forecastId', select: 'forecastId title' },
  },
];

// ─── List ─────────────────────────────────────────────────────────────────────

router.get(
  '/',
  [
    query('status').optional().isIn(['open', 'partial', 'closed', 'cancelled']),
    query('customerId').optional().isMongoId(),
    query('sowId').optional().isMongoId(),
    query('fy').optional().matches(FY_PATTERN).withMessage('FY must look like FY26-27'),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 200 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { status, customerId, sowId, fy, page = 1, limit = 50 } = req.query;
      const filter: Record<string, unknown> = { isActive: true };
      if (status) filter.status = status;
      if (customerId) filter.customerId = customerId;
      if (sowId) filter['allocations.sowId'] = sowId;
      if (fy && FY_PATTERN.test(String(fy))) {
        // A PO belongs to the FY its PO date falls in
        const { start, end } = fyDateRangeUTC(String(fy));
        filter.poDate = { $gte: start, $lt: end };
      }

      // Non-admin forecast users only see POs for their assigned sites.
      if (req.user && isForecastUser(req.user.role) && req.user.role !== 'finance_admin') {
        const user = await User.findById(req.user._id).lean();
        const allowedSites = user?.assignedSites || [];
        filter.plantId = { $in: allowedSites };
      }

      const total = await PO.countDocuments(filter);
      const pos = await PO.find(filter)
        .sort({ createdAt: -1 })
        .limit(Number(limit))
        .skip((Number(page) - 1) * Number(limit))
        .populate(POPULATE_OPTIONS);

      res.json({ success: true, data: pos, pagination: { total, page: Number(page), limit: Number(limit) } });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Get single ───────────────────────────────────────────────────────────────

router.get(
  '/:id',
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const po = await PO.findById(req.params.id).populate(POPULATE_OPTIONS);
      if (!po || !po.isActive) {
        res.status(404).json({ success: false, message: 'PO not found' });
        return;
      }
      res.json({ success: true, data: po });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Create ───────────────────────────────────────────────────────────────────

router.post(
  '/',
  authorize(...FORECAST_ROLES),
  [
    body('poNumber').trim().notEmpty().withMessage('PO number is required'),
    body('customerId').isMongoId().withMessage('Valid customer ID required'),
    body('plantId').optional().isMongoId(),
    body('poDate').isISO8601().withMessage('Valid PO date is required'),
    body('poValue').isFloat({ min: 0 }).withMessage('PO value must be ≥ 0'),
    body('allocations').isArray({ min: 1 }).withMessage('Link the PO to at least one SoW'),
    body('allocations.*.sowId').isMongoId().withMessage('Valid SoW ID required'),
    body('allocations.*.amount').isFloat({ min: 0 }).withMessage('Allocation amount must be ≥ 0'),
    body('allocations.*.milestoneAllocations').optional().isArray(),
    body('allocations.*.milestoneAllocations.*.sowMilestoneId').optional().isMongoId(),
    body('allocations.*.milestoneAllocations.*.amount').optional().isFloat({ min: 0 }),
    body('notes').optional().isString(),
    body('milestones').optional().isString(),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const { poNumber, customerId, plantId, poDate, poValue, allocations, notes, milestones } = req.body;

      const parsedAllocations = parseAllocations(allocations);
      if (parsedAllocations.length === 0) {
        res.status(400).json({ success: false, message: 'At least one SoW allocation with a positive amount is required' });
        return;
      }
      if (new Set(parsedAllocations.map((allocation) => String(allocation.sowId))).size !== parsedAllocations.length) {
        res.status(400).json({ success: false, message: 'A PO can only have one allocation row per SoW' });
        return;
      }
      const cancelledError = await cancelledSOWError(parsedAllocations.map((a) => a.sowId));
      if (cancelledError) {
        res.status(400).json({ success: false, message: cancelledError });
        return;
      }
      const milestoneAllocationError = await validateMilestoneAllocations(parsedAllocations);
      if (milestoneAllocationError) {
        res.status(400).json({ success: false, message: milestoneAllocationError });
        return;
      }

      // A PO takes the currency of its SoWs, which must all share one.
      const { currency, error: currencyError } = await currencyOfSOWs(parsedAllocations.map((a) => a.sowId));
      if (currencyError || !currency) {
        res.status(400).json({ success: false, message: currencyError || 'Could not determine currency for this PO' });
        return;
      }

      const linkedSOWIds = parsedAllocations.map((a) => a.sowId);

      const po = await PO.create({
        poNumber,
        customerId,
        plantId: plantId || undefined,
        linkedSOWIds,
        allocations: parsedAllocations,
        poDate: new Date(poDate),
        poValue: Number(poValue),
        currency,
        status: 'open',
        ownerId: req.user?._id,
        documents: [],
        amendments: [],
        milestones,
        notes,
        isActive: true,
      });

      // Cascade signed amounts into the linked SOWs and their forecasts.
      await recomputeSignedState(linkedSOWIds, req.user?._id);
      await recordStatusChange({
        entityType: 'po',
        entity: po,
        changedBy: req.user?._id,
      });

      const populated = await PO.findById(po._id).populate(POPULATE_OPTIONS);
      res.status(201).json({ success: true, data: populated });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Update ───────────────────────────────────────────────────────────────────

router.put(
  '/:id',
  authorize(...FORECAST_ROLES),
  [
    body('poNumber').optional().trim().notEmpty(),
    body('poDate').optional().isISO8601(),
    body('poValue').optional().isFloat({ min: 0 }),
    body('status').optional().isIn(['open', 'partial', 'closed', 'cancelled']),
    body('allocations').optional().isArray({ min: 1 }),
    body('allocations.*.sowId').optional().isMongoId(),
    body('allocations.*.amount').optional().isFloat({ min: 0 }),
    body('allocations.*.milestoneAllocations').optional().isArray(),
    body('allocations.*.milestoneAllocations.*.sowMilestoneId').optional().isMongoId(),
    body('allocations.*.milestoneAllocations.*.amount').optional().isFloat({ min: 0 }),
    body('notes').optional().isString(),
    body('milestones').optional().isString(),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const po = await PO.findById(req.params.id);
      if (!po || !po.isActive) {
        res.status(404).json({ success: false, message: 'PO not found' });
        return;
      }

      if (req.user && req.user.role !== 'finance_admin' && String(po.ownerId) !== String(req.user._id)) {
        res.status(403).json({ success: false, message: 'You can only edit your own POs' });
        return;
      }

      const { poNumber, poDate, poValue, status, allocations, notes, milestones } = req.body;
      const previousStatus = po.status;

      // SOWs touched before the edit must also be recomputed (they may lose coverage).
      const previousSOWIds = po.allocations.map((a) => a.sowId);

      if (status === 'cancelled' && po.status !== 'cancelled') {
        const hasIssuedInvoices = await Invoice.exists({
          isActive: true,
          status: { $in: ['issued', 'partial', 'paid', 'overdue'] },
          'lineItems.poId': po._id,
        });
        if (hasIssuedInvoices) {
          res.status(409).json({ success: false, message: 'A PO with issued invoices cannot be cancelled' });
          return;
        }
      }

      if (poNumber !== undefined) po.poNumber = poNumber;
      if (poDate !== undefined) po.poDate = new Date(poDate);
      if (poValue !== undefined) po.poValue = Number(poValue);
      if (status !== undefined) po.status = status;
      if (notes !== undefined) po.notes = notes;
      if (milestones !== undefined) po.milestones = milestones;

      let allSOWIds = previousSOWIds;
      if (allocations !== undefined) {
        const parsedAllocations = parseAllocations(allocations);
        if (new Set(parsedAllocations.map((allocation) => String(allocation.sowId))).size !== parsedAllocations.length) {
          res.status(400).json({ success: false, message: 'A PO can only have one allocation row per SoW' });
          return;
        }
        const milestoneAllocationError = await validateMilestoneAllocations(parsedAllocations, po._id);
        if (milestoneAllocationError) {
          res.status(400).json({ success: false, message: milestoneAllocationError });
          return;
        }
        // The PO follows its SoWs' currency; it cannot change once invoiced.
        const { currency, error: currencyError } = await currencyOfSOWs(parsedAllocations.map((a) => a.sowId));
        if (currencyError || !currency) {
          res.status(400).json({ success: false, message: currencyError || 'Could not determine currency for this PO' });
          return;
        }
        if (currency !== po.currency) {
          const invoiced = await Invoice.exists({
            isActive: true,
            status: { $ne: 'cancelled' },
            'lineItems.poId': po._id,
          });
          if (invoiced) {
            res.status(400).json({
              success: false,
              message: `This PO is invoiced in ${po.currency}; it cannot be moved to SoWs in ${currency}`,
            });
            return;
          }
          po.currency = currency as any;
        }
        po.allocations = parsedAllocations as any;
        po.linkedSOWIds = parsedAllocations.map((a) => a.sowId);
        allSOWIds = [...previousSOWIds, ...parsedAllocations.map((a) => a.sowId)];
      }

      // Only Cancelled is chosen by hand; otherwise the status follows the invoiced milestones.
      if (po.status !== 'cancelled') po.status = await derivePOStatus(po);

      // A live PO may not cover a cancelled SOW: new allocations, or reopening a cancelled PO.
      if (po.status !== 'cancelled') {
        const alreadyAllocated = previousStatus === 'cancelled'
          ? new Set<string>()
          : new Set(previousSOWIds.map(String));
        const cancelledError = await cancelledSOWError(po.allocations.map((a) => a.sowId), alreadyAllocated);
        if (cancelledError) {
          res.status(400).json({ success: false, message: cancelledError });
          return;
        }
      }

      await po.save();
      await recordStatusChange({
        entityType: 'po',
        entity: po,
        previousStatus,
        changedBy: req.user?._id,
      });
      await recomputeSignedState(allSOWIds, req.user?._id);

      const populated = await PO.findById(po._id).populate(POPULATE_OPTIONS);
      res.json({ success: true, data: populated });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Upload documents (one or more) ─────────────────────────────────────────────

router.post(
  '/:id/documents',
  authorize(...FORECAST_ROLES),
  (req, res, next) => {
    uploadPO(req, res, (err) => {
      if (err) {
        res.status(400).json({ success: false, message: err.message });
        return;
      }
      next();
    });
  },
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const files = (req.files as Express.Multer.File[]) || [];
      if (files.length === 0) {
        res.status(400).json({ success: false, message: 'No files uploaded' });
        return;
      }

      const po = await PO.findById(req.params.id);
      if (!po || !po.isActive) {
        res.status(404).json({ success: false, message: 'PO not found' });
        return;
      }

      for (const file of files) {
        po.documents.push({
          originalName: file.originalname,
          storedName: file.filename,
          filePath: file.path,
          fileSize: file.size,
          mimeType: file.mimetype,
          uploadedBy: req.user?._id as mongoose.Types.ObjectId,
          uploadedAt: new Date(),
          remarks: req.body.remarks || undefined,
        } as any);
      }

      await po.save();
      res.status(201).json({
        success: true,
        data: po.documents,
        message: `${files.length} document(s) uploaded`,
      });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Deactivate ─────────────────────────────────────────────────────────────────

router.delete(
  '/:id',
  authorize(...FORECAST_ROLES),
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const po = await PO.findById(req.params.id);
      if (!po || !po.isActive) {
        res.status(404).json({ success: false, message: 'PO not found' });
        return;
      }

      if (req.user && req.user.role !== 'finance_admin' && String(po.ownerId) !== String(req.user._id)) {
        res.status(403).json({ success: false, message: 'You can only delete your own POs' });
        return;
      }

      const hasIssuedInvoices = await Invoice.exists({
        isActive: true,
        status: { $in: ['issued', 'partial', 'paid', 'overdue'] },
        'lineItems.poId': po._id,
      });
      if (hasIssuedInvoices) {
        res.status(409).json({ success: false, message: 'A PO with issued invoices cannot be removed' });
        return;
      }

      const affectedSOWIds = po.allocations.map((a) => a.sowId);
      po.isActive = false;
      await po.save();

      // Recompute the SOWs/forecasts that just lost this PO's coverage.
      await recomputeSignedState(affectedSOWIds, req.user?._id);

      res.json({ success: true, message: 'PO removed' });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
