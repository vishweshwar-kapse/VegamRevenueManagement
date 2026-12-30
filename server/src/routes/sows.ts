import { Router, Response, NextFunction } from 'express';
import { body, query, validationResult } from 'express-validator';
import mongoose from 'mongoose';
import SOW from '../models/SOW';
import Forecast from '../models/Forecast';
import PO from '../models/PO';
import Invoice from '../models/Invoice';
import CustomerPlant from '../models/CustomerPlant';
import Customer from '../models/Customer';
import User, { FORECAST_ROLES } from '../models/User';
import { protect, authorize, AuthRequest } from '../middleware/auth';
import { uploadSOW } from '../middleware/upload';
import { generateForecastId, generateSOWId } from '../utils/idGenerator';
import { recomputeSignedState } from '../services/poCascade';
import { recordStatusChange } from '../services/statusActivity';
import { buildSOWMilestoneStatuses } from '../services/sowMilestoneStatus';
import { CURRENCIES, alignForecastCurrency, currencyOfSOW, defaultCurrencyFor, livePONumbersFor } from '../services/currencyRules';
import {
  FY_PATTERN,
  fiscalQuarterOf,
  fiscalYearOf,
  fyDateRangeUTC,
  lastFridayOfMonth,
  realizationOnOrAfterRecognition,
} from '../utils/fiscalYear';
import { createError } from '../middleware/errorHandler';
import {
  formatMilestoneId,
  generateMilestoneSeries,
  parseMilestoneSequence,
} from '../utils/milestoneId';
import { IForecast } from '../models/Forecast';

const router = Router();
router.use(protect);

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isForecastUser(role?: string) {
  return FORECAST_ROLES.includes(role as any);
}

interface SOWMilestoneInput {
  _id?: string;
  milestoneNo?: string;
  forecastMilestoneId?: string;
  description: string;
  amount: number;
  recognitionDate: string;
  realizationDate: string;
}

function normalizeSOWMilestones(
  milestones: SOWMilestoneInput[],
  series: string,
  firstSequence: number,
  existingNumbers: Map<string, string | undefined> = new Map()
) {
  const usedSequences = new Set<number>();
  const normalized = milestones.map((milestone) => {
    const existingNumber = milestone._id ? existingNumbers.get(milestone._id) : undefined;
    const milestoneNo = existingNumber || undefined;
    const sequence = parseMilestoneSequence(milestoneNo, 'S', series);
    if (sequence) usedSequences.add(sequence);
    const recognitionDate = lastFridayOfMonth(new Date(milestone.recognitionDate));
    const checked = realizationOnOrAfterRecognition(
      recognitionDate, new Date(milestone.realizationDate), milestone.description ? `milestone "${milestone.description}"` : 'a milestone');
    if ('error' in checked) throw createError(checked.error, 400);
    const realizationDate = checked.date;
    return {
      ...(milestone._id ? { _id: new mongoose.Types.ObjectId(milestone._id) } : {}),
      ...(milestoneNo ? { milestoneNo } : {}),
      ...(milestone.forecastMilestoneId ? { forecastMilestoneId: milestone.forecastMilestoneId } : {}),
      description: String(milestone.description),
      amount: Number(milestone.amount),
      recognitionDate,
      realizationDate,
      fy: fiscalYearOf(recognitionDate),
      quarter: fiscalQuarterOf(recognitionDate),
    };
  });

  let nextSequence = firstSequence;
  for (const milestone of normalized) {
    if (milestone.milestoneNo) continue;
    while (usedSequences.has(nextSequence)) nextSequence += 1;
    milestone.milestoneNo = formatMilestoneId('S', series, nextSequence);
    usedSequences.add(nextSequence);
    nextSequence += 1;
  }

  // Saved in date order (recognition, then realization); forms keep the order the
  // user works in until they save.
  normalized.sort((x, y) => x.recognitionDate.getTime() - y.recognitionDate.getTime()
    || x.realizationDate.getTime() - y.realizationDate.getTime());

  return {
    milestones: normalized,
    nextSequence: Math.max(nextSequence, ...Array.from(usedSequences, (sequence) => sequence + 1)),
  };
}

function buildDistributionsFromMilestones(milestones: { amount: number; fy: string; quarter: 'q1' | 'q2' | 'q3' | 'q4' }[]) {
  const fyMap: Record<string, { q1: number; q2: number; q3: number; q4: number }> = {};
  for (const m of milestones) {
    if (!fyMap[m.fy]) fyMap[m.fy] = { q1: 0, q2: 0, q3: 0, q4: 0 };
    fyMap[m.fy][m.quarter] += m.amount;
  }
  return Object.entries(fyMap).sort(([a], [b]) => a.localeCompare(b)).map(([fy, q]) => ({
    fy,
    q1: q.q1, q2: q.q2, q3: q.q3, q4: q.q4,
    total: q.q1 + q.q2 + q.q3 + q.q4,
  }));
}

/**
 * Copy linked SoW milestone amounts and dates onto their Forecast milestones.
 *
 * `newlyMappedIds` lists Forecast milestones this SoW is linking for the first
 * time. When such a SoW milestone takes less than the Forecast milestone holds,
 * the Forecast milestone is split: the linked part takes the SoW amount and the
 * rest stays on the Forecast as a new, unlinked milestone, so the Forecast total
 * is not reduced. Edits to an already-linked milestone still flow through as-is.
 */
async function syncForecastMilestones(
  forecast: IForecast,
  milestones: Pick<
    ReturnType<typeof normalizeSOWMilestones>['milestones'][number],
    'forecastMilestoneId' | 'amount' | 'recognitionDate' | 'realizationDate' | 'fy' | 'quarter'
  >[],
  changedBy: mongoose.Types.ObjectId,
  newlyMappedIds: Set<string> = new Set()
) {
  const milestonesByForecastId = new Map(
    milestones
      .filter((milestone) => !!milestone.forecastMilestoneId)
      .map((milestone) => [milestone.forecastMilestoneId!, milestone])
  );
  let changed = false;
  const remainders: { afterId: string; recognitionDate: Date; realizationDate: Date; fy: string; quarter: 'q1' | 'q2' | 'q3' | 'q4'; amount: number }[] = [];

  for (const entry of forecast.revenueEntries || []) {
    const milestone = entry.milestoneId
      ? milestonesByForecastId.get(entry.milestoneId)
      : undefined;
    if (!milestone) continue;
    const remainder = Math.round((Number(entry.amount) - milestone.amount) * 100) / 100;
    if (newlyMappedIds.has(entry.milestoneId!) && remainder > 0) {
      remainders.push({
        afterId: entry.milestoneId!,
        recognitionDate: entry.recognitionDate,
        realizationDate: entry.realizationDate,
        fy: entry.fy,
        quarter: entry.quarter,
        amount: remainder,
      });
    }
    const hasChanged = Number(entry.amount) !== milestone.amount
      || entry.recognitionDate.getTime() !== milestone.recognitionDate.getTime()
      || entry.realizationDate.getTime() !== milestone.realizationDate.getTime()
      || entry.fy !== milestone.fy
      || entry.quarter !== milestone.quarter;
    if (!hasChanged) continue;
    entry.amount = milestone.amount;
    entry.recognitionDate = milestone.recognitionDate;
    entry.realizationDate = milestone.realizationDate;
    entry.fy = milestone.fy;
    entry.quarter = milestone.quarter;
    changed = true;
  }

  if (remainders.length > 0) {
    const series = forecast.milestoneSeries
      || await generateMilestoneSeries(forecast.createdAt.getFullYear());
    const existingIds = (forecast.revenueEntries || [])
      .map((entry) => entry.milestoneId)
      .filter((id): id is string => !!id);
    // Same origin rule as the Forecast update route.
    const origin = existingIds.some((id) => id.startsWith('MS-')) ? 'S' : 'F';
    const used = new Set(
      existingIds
        .map((id) => parseMilestoneSequence(id, origin, series))
        .filter((sequence): sequence is number => !!sequence)
    );
    let nextSequence = forecast.nextMilestoneSequence || 1;
    for (const { afterId, ...remainder } of remainders) {
      while (used.has(nextSequence)) nextSequence += 1;
      used.add(nextSequence);
      const entries = forecast.revenueEntries!;
      const index = entries.findIndex((entry) => entry.milestoneId === afterId);
      entries.splice(index + 1, 0, {
        ...remainder,
        milestoneId: formatMilestoneId(origin, series, nextSequence),
      } as any);
      nextSequence += 1;
    }
    forecast.milestoneSeries = series;
    forecast.nextMilestoneSequence = nextSequence;
  }

  if (!changed) return;

  const previousValue = Number(forecast.totalValue || 0);
  const total = (forecast.revenueEntries || []).reduce((sum, entry) => sum + Number(entry.amount), 0);
  forecast.totalValue = total;
  forecast.projection = total;
  forecast.projectedValue = Math.max(total - Number(forecast.signedValue || 0), 0);
  forecast.distributions = buildDistributionsFromMilestones(
    (forecast.revenueEntries || []).map((entry) => ({
      amount: Number(entry.amount),
      fy: entry.fy,
      quarter: entry.quarter,
    }))
  );
  // A dated forecast's FY comes from its Forecast Date. Older undated ones follow
  // their milestones if none are left in their FY.
  if (!forecast.forecastDate && !forecast.distributions.some((distribution) => distribution.fy === forecast.fy)) {
    forecast.fy = forecast.distributions[0].fy;
  }
  forecast.history.push({
    action: 'sow_milestone_sync',
    changedBy,
    changedAt: new Date(),
    previousValue,
    newValue: total,
    remarks: 'Forecast milestones synchronized from linked SoW milestones',
  });
}

const POPULATE_OPTIONS = [
  { path: 'entityId',   select: 'name entityCode' },
  { path: 'customerId', select: 'name code displayName' },
  { path: 'plantId',    select: 'plantName plantCode currency' },
  { path: 'ownerId',    select: 'name email' },
  { path: 'forecastId', select: 'forecastId fy totalValue projection status' },
];

// ─── List ─────────────────────────────────────────────────────────────────────

router.get(
  '/',
  [
    query('status').optional().isIn(['draft', 'submitted', 'signed', 'cancelled']),
    query('customerId').optional().isMongoId(),
    query('plantId').optional().isMongoId(),
    query('fy').optional().matches(FY_PATTERN).withMessage('FY must look like FY26-27'),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 200 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { status, customerId, plantId, fy, page = 1, limit = 50 } = req.query;
      const filter: Record<string, unknown> = { isActive: true };
      if (status) filter.status = status;
      if (customerId) filter.customerId = customerId;
      if (plantId) filter.plantId = plantId;
      if (fy && FY_PATTERN.test(String(fy))) {
        // An SOW belongs to every FY it delivers in: any milestone delivery date in the
        // FY, or a start–end period that overlaps it.
        const { start, end } = fyDateRangeUTC(String(fy));
        filter.$or = [
          { 'milestones.recognitionDate': { $gte: start, $lt: end } },
          { 'milestones.deliveryDate': { $gte: start, $lt: end } },
          { startDate: { $lt: end }, endDate: { $gte: start } },
        ];
      }

      if (req.user && isForecastUser(req.user.role) && req.user.role !== 'finance_admin') {
        const user = await User.findById(req.user._id).lean();
        const allowedSites = user?.assignedSites || [];
        filter.plantId = plantId
          ? { $in: allowedSites.map(String).includes(String(plantId)) ? [plantId] : [] }
          : { $in: allowedSites };
      }

      const total = await SOW.countDocuments(filter);
      const sows = await SOW.find(filter)
        .sort({ createdAt: -1 })
        .limit(Number(limit))
        .skip((Number(page) - 1) * Number(limit))
        .populate(POPULATE_OPTIONS);

      res.json({ success: true, data: sows, pagination: { total, page: Number(page), limit: Number(limit) } });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Milestone status ─────────────────────────────────────────────────────────
// Milestone Status column of the SoW list: where each SoW's own milestones sit now.
router.post(
  '/milestone-status',
  [body('ids').isArray({ max: 500 }), body('ids.*').isMongoId()],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }
      let ids: string[] = req.body.ids;
      if (req.user && isForecastUser(req.user.role) && req.user.role !== 'finance_admin') {
        const user = await User.findById(req.user._id).lean();
        const visible = await SOW.find({
          _id: { $in: ids },
          plantId: { $in: user?.assignedSites || [] },
        }).select('_id').lean();
        ids = visible.map((sow) => String(sow._id));
      }
      res.json({ success: true, data: await buildSOWMilestoneStatuses(ids) });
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
      const sow = await SOW.findById(req.params.id).populate(POPULATE_OPTIONS);
      if (!sow || !sow.isActive) {
        res.status(404).json({ success: false, message: 'SoW not found' });
        return;
      }
      res.json({ success: true, data: sow });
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
    body('customerId').isMongoId().withMessage('Valid customer ID required'),
    body('plantId').isMongoId().withMessage('Valid plant/site ID required'),
    body('title').trim().notEmpty().withMessage('SoW title is required'),
    body('sowDate').isISO8601().withMessage('SoW date must be a valid date'),
    body('milestones').isArray({ min: 1 }).withMessage('At least one milestone is required'),
    body('milestones.*.description').trim().notEmpty().withMessage('Milestone description is required'),
    body('milestones.*.amount').isFloat({ min: 0.01 }).withMessage('Milestone amount must be greater than zero'),
    body('milestones.*.recognitionDate').isISO8601().withMessage('Milestone recognition date must be a valid date'),
    body('milestones.*.realizationDate').isISO8601().withMessage('Milestone realization date must be a valid date'),
    body('milestones.*._id').optional().isMongoId(),
    body('milestones.*.forecastMilestoneId').optional().isString(),
    body('status').optional().isIn(['draft', 'submitted', 'signed', 'cancelled']),
    body('forecastId').optional().custom((value) => value === null || mongoose.isValidObjectId(value)),
    body('autoCreateForecast').optional().isBoolean(),
    body('currency').optional({ values: 'null' }).isIn(CURRENCIES as unknown as string[])
      .withMessage('Choose a supported currency'),
    body('notes').optional().isString(),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const {
        entityId, customerId, plantId, title, description, sowDate, status,
        milestones, notes, forecastId, autoCreateForecast,
      } = req.body;

      const plant = await CustomerPlant.findById(plantId).lean();
      if (!plant) {
        res.status(404).json({ success: false, message: 'Site not found' });
        return;
      }
      // The site's (else the customer's) currency, unless overridden for this SoW.
      const currency = req.body.currency || await defaultCurrencyFor(customerId, plantId);
      if (!currency) {
        res.status(400).json({ success: false, message: 'Could not determine currency for this site' });
        return;
      }

      const sowId = await generateSOWId();
      const sowMilestoneSeries = await generateMilestoneSeries();
      const normalizedSOWMilestones = normalizeSOWMilestones(
        milestones as SOWMilestoneInput[],
        sowMilestoneSeries,
        1
      );
      const parsedMilestones = normalizedSOWMilestones.milestones;
      if (parsedMilestones.some((milestone: any) => milestone._id)) {
        res.status(400).json({ success: false, message: 'A new SoW cannot reuse existing milestone IDs' });
        return;
      }
      const totalValue = parsedMilestones.reduce((s: number, m: any) => s + m.amount, 0);
      const distributions = buildDistributionsFromMilestones(parsedMilestones);
      if (!forecastId && !autoCreateForecast && parsedMilestones.some((milestone: any) => milestone.forecastMilestoneId)) {
        res.status(400).json({ success: false, message: 'A forecast must be selected for mapped milestones' });
        return;
      }

      // Pre-generate the SOW ObjectId so the forecast can reference it in a single write.
      const sowObjectId = new mongoose.Types.ObjectId();
      let linkedForecastObjectId: mongoose.Types.ObjectId | undefined;
      let linkedForecast: any;

      if (forecastId) {
        linkedForecast = await Forecast.findById(forecastId);
        if (!linkedForecast || !linkedForecast.isActive) {
          res.status(404).json({ success: false, message: 'Forecast not found' });
          return;
        }
        if (
          String(linkedForecast.customerId) !== String(customerId)
          || String(linkedForecast.plantId) !== String(plantId)
        ) {
          res.status(400).json({ success: false, message: 'Forecast must belong to the selected customer and site' });
          return;
        }
        const currencyError = await alignForecastCurrency(
          linkedForecast, currency, undefined, req.user?._id as mongoose.Types.ObjectId
        );
        if (currencyError) {
          res.status(400).json({ success: false, message: currencyError });
          return;
        }
        const forecastMilestoneIds = new Set(
          (linkedForecast.revenueEntries || []).map((entry: { milestoneId?: string }) => entry.milestoneId).filter(Boolean)
        );
        const mappedIds = parsedMilestones
          .map((milestone: any) => milestone.forecastMilestoneId)
          .filter(Boolean);
        if (mappedIds.some((id: string) => !forecastMilestoneIds.has(id))) {
          res.status(400).json({ success: false, message: 'A mapped forecast milestone does not exist on the selected forecast' });
          return;
        }
        if (new Set(mappedIds).size !== mappedIds.length) {
          res.status(400).json({ success: false, message: 'Each forecast milestone can only be mapped once per SoW' });
          return;
        }
        if (mappedIds.length > 0) {
          const alreadyMapped = await SOW.findOne({
            isActive: true,
            'milestones.forecastMilestoneId': { $in: mappedIds },
          }).select('sowId').lean();
          if (alreadyMapped) {
            res.status(400).json({
              success: false,
              message: `Forecast milestone is already mapped to SoW ${alreadyMapped.sowId}`,
            });
            return;
          }
        }
        // A forecast may back many SOWs. Sync only the forecast milestones mapped
        // to this SOW, preserving the other SOWs' forecast entries.
        linkedForecastObjectId = new mongoose.Types.ObjectId(forecastId);
        if (mappedIds.length > 0) {
          await syncForecastMilestones(
            linkedForecast,
            parsedMilestones,
            req.user?._id as mongoose.Types.ObjectId,
            new Set(mappedIds)
          );
        }
        if (!linkedForecast.linkedSOWIds.some((id: mongoose.Types.ObjectId) => String(id) === String(sowObjectId))) {
          linkedForecast.linkedSOWIds.push(sowObjectId);
        }
        await linkedForecast.save();
      } else if (autoCreateForecast) {
        const newForecastId = await generateForecastId();
        parsedMilestones.forEach((milestone: any) => {
          if (!milestone.milestoneNo) {
            throw new Error('SoW milestone number was not assigned');
          }
          milestone.forecastMilestoneId = milestone.milestoneNo;
        });
        const newForecast = await Forecast.create({
          forecastId: newForecastId,
          milestoneSeries: sowMilestoneSeries,
          entityId: entityId || undefined,
          customerId,
          plantId,
          title,
          description: title,
          forecastDate: new Date(sowDate),
          fy: fiscalYearOf(new Date(sowDate)),
          totalValue,
          currency,
          status: 'forecast_projected',
          ownerId: req.user?._id,
          distributions,
          revenueEntries: parsedMilestones.map((milestone: any) => ({
            milestoneId: milestone.forecastMilestoneId,
            recognitionDate: milestone.recognitionDate,
            realizationDate: milestone.realizationDate,
            fy: milestone.fy,
            quarter: milestone.quarter,
            amount: milestone.amount,
          })),
          nextMilestoneSequence: normalizedSOWMilestones.nextSequence,
          projection: totalValue,
          signedValue: 0,
          projectedValue: totalValue,
          notes,
          // Link the pre-generated SOW id — no second write needed.
          linkedSOWIds: [sowObjectId],
          history: [{ action: 'created', changedBy: req.user?._id, changedAt: new Date(), newValue: totalValue }],
        });
        linkedForecastObjectId = newForecast._id;
      }

      const sow = await SOW.create({
        _id: sowObjectId,
        sowId,
        entityId: entityId || undefined,
        customerId,
        plantId,
        forecastId: linkedForecastObjectId,
        title,
        description,
        sowDate: new Date(sowDate),
        totalValue,
        currency,
        milestones: parsedMilestones,
        milestoneSeries: sowMilestoneSeries,
        nextMilestoneSequence: normalizedSOWMilestones.nextSequence,
        status: status || 'draft',
        ownerId: req.user?._id,
        documents: [],
        currentVersion: 1,
        versions: [],
        notes,
        isActive: true,
      });

      await recordStatusChange({
        entityType: 'sow',
        entity: sow,
        changedBy: req.user?._id,
      });
      if (autoCreateForecast && linkedForecastObjectId) {
        const createdForecast = await Forecast.findById(linkedForecastObjectId);
        if (createdForecast) {
          await recordStatusChange({
            entityType: 'forecast',
            entity: createdForecast,
            changedBy: req.user?._id,
          });
        }
      }

      const populated = await SOW.findById(sow._id).populate(POPULATE_OPTIONS);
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
    body('title').optional().trim().notEmpty(),
    body('description').optional().isString(),
    body('sowDate').optional().isISO8601().withMessage('SoW date must be a valid date'),
    body('status').optional().isIn(['draft', 'submitted', 'signed', 'cancelled']),
    body('milestones').optional().isArray({ min: 1 }),
    body('milestones.*.description').trim().notEmpty(),
    body('milestones.*.amount').isFloat({ min: 0.01 }),
    body('milestones.*.recognitionDate').isISO8601(),
    body('milestones.*.realizationDate').isISO8601(),
    body('milestones.*._id').optional().isMongoId(),
    body('milestones.*.forecastMilestoneId').optional().isString(),
    body('forecastId').optional().custom((value) => value === null || mongoose.isValidObjectId(value)),
    body('notes').optional().isString(),
    body('currency').optional({ values: 'null' }).isIn(CURRENCIES as unknown as string[])
      .withMessage('Choose a supported currency'),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const sow = await SOW.findById(req.params.id);
      if (!sow || !sow.isActive) {
        res.status(404).json({ success: false, message: 'SoW not found' });
        return;
      }

      if (req.user && req.user.role !== 'finance_admin') {
        if (String(sow.ownerId) !== String(req.user._id)) {
          res.status(403).json({ success: false, message: 'You can only edit your own SoWs' });
          return;
        }
      }

      const { title, description, sowDate, status, milestones, notes, forecastId } = req.body;
      const previousStatus = sow.status;

      // Cancelling a SoW cancels its POs too. A PO that has issued invoices, or that also
      // covers a SoW that is not cancelled, cannot go with it, so the SoW stays as it is.
      let posToCancel: mongoose.Types.ObjectId[] = [];
      if (status === 'cancelled' && previousStatus !== 'cancelled') {
        const livePOs = await PO.find({
          isActive: true,
          status: { $ne: 'cancelled' },
          'allocations.sowId': sow._id,
        }).select('poNumber allocations.sowId').lean();
        const invoicedPOIds = new Set((await Invoice.find({
          isActive: true,
          status: { $in: ['issued', 'partial', 'paid', 'overdue'] },
          'lineItems.poId': { $in: livePOs.map((po) => po._id) },
        }).select('lineItems.poId').lean())
          .flatMap((invoice) => (invoice.lineItems || []).map((line) => String(line.poId))));
        const otherSOWIds = [...new Set(livePOs.flatMap((po) => (po.allocations || [])
          .map((allocation) => String(allocation.sowId))
          .filter((id) => id !== String(sow._id))))];
        const liveOtherSOWs = new Map((await SOW.find({
          _id: { $in: otherSOWIds },
          isActive: true,
          status: { $ne: 'cancelled' },
        }).select('sowId').lean()).map((other) => [String(other._id), other.sowId]));

        const problems: string[] = [];
        for (const po of livePOs) {
          if (invoicedPOIds.has(String(po._id))) {
            problems.push(`PO ${po.poNumber} has issued invoices; cancel them first`);
            continue;
          }
          const others = (po.allocations || [])
            .map((allocation) => liveOtherSOWs.get(String(allocation.sowId)))
            .filter((sowNumber): sowNumber is string => !!sowNumber);
          if (others.length > 0) {
            problems.push(`PO ${po.poNumber} also covers ${others.join(', ')}; take this SoW off the PO first`);
          }
        }
        if (problems.length > 0) {
          res.status(409).json({
            success: false,
            message: `This SoW cannot be cancelled with its POs. ${problems.join('. ')}.`,
          });
          return;
        }
        posToCancel = livePOs.map((po) => po._id as mongoose.Types.ObjectId);
      }

      if (title !== undefined) sow.title = title;
      if (description !== undefined) sow.description = description;
      if (sowDate !== undefined) sow.sowDate = new Date(sowDate);
      if (status !== undefined) sow.status = status;
      if (notes !== undefined) sow.notes = notes;

      // The currency can change only while the SoW is on no PO. Its forecast follows
      // (refused below if that forecast has other SoWs).
      let currencyChanged = false;
      if (req.body.currency && req.body.currency !== await currencyOfSOW(sow)) {
        const poNumbers = await livePONumbersFor([sow._id as mongoose.Types.ObjectId]);
        if (poNumbers.length > 0) {
          res.status(400).json({
            success: false,
            message: `The currency cannot be changed: this SoW is on PO ${poNumbers.join(', ')}.`,
          });
          return;
        }
        sow.currency = req.body.currency;
        currencyChanged = true;
      }

      const forecastIdToUse = forecastId !== undefined ? forecastId : sow.forecastId;
      let linkedForecast: any;
      if (forecastIdToUse) {
        linkedForecast = await Forecast.findById(forecastIdToUse);
        if (!linkedForecast || !linkedForecast.isActive) {
          res.status(404).json({ success: false, message: 'Forecast not found' });
          return;
        }
        if (
          String(linkedForecast.customerId) !== String(sow.customerId)
          || String(linkedForecast.plantId) !== String(sow.plantId)
        ) {
          res.status(400).json({ success: false, message: 'Forecast must belong to the selected customer and site' });
          return;
        }
        // Linking to another forecast: it must hold (or take on) this SoW's currency.
        if (currencyChanged || (forecastId !== undefined && String(forecastId) !== String(sow.forecastId || ''))) {
          const sowCurrency = await currencyOfSOW(sow);
          const currencyError = sowCurrency
            ? await alignForecastCurrency(linkedForecast, sowCurrency, sow._id, req.user?._id as mongoose.Types.ObjectId)
            : null;
          if (currencyError) {
            res.status(400).json({ success: false, message: currencyError });
            return;
          }
        }
      }

      let parsedMilestones: ReturnType<typeof normalizeSOWMilestones>['milestones'] | undefined;
      if (milestones !== undefined) {
        const milestoneSeries = sow.milestoneSeries
          || await generateMilestoneSeries(sow.createdAt.getFullYear());
        const existingNumbers = new Map(
          sow.milestones.map((milestone) => [String(milestone._id), milestone.milestoneNo] as [string, string | undefined])
        );
        const normalized = normalizeSOWMilestones(
          milestones as SOWMilestoneInput[],
          milestoneSeries,
          sow.nextMilestoneSequence || 1,
          existingNumbers
        );
        parsedMilestones = normalized.milestones;
        sow.milestoneSeries = milestoneSeries;
        sow.nextMilestoneSequence = normalized.nextSequence;
      }

      const milestoneSet = parsedMilestones || sow.milestones;
      if (parsedMilestones) {
        const existingMilestoneIds = new Set(sow.milestones.map((milestone) => String(milestone._id)));
        const submittedMilestoneIds = new Set(
          parsedMilestones.map((milestone: any) => milestone._id ? String(milestone._id) : '')
        );
        if (parsedMilestones.some((milestone: any) =>
          milestone._id && !existingMilestoneIds.has(String(milestone._id))
        )) {
          res.status(400).json({ success: false, message: 'A SoW milestone ID does not belong to this SoW' });
          return;
        }

        const linkedPOs = await PO.find({
          isActive: true,
          status: { $ne: 'cancelled' },
          'allocations.sowId': sow._id,
        }).select('allocations').lean();
        const allocatedByMilestone = new Map<string, number>();
        for (const po of linkedPOs) {
          for (const allocation of po.allocations || []) {
            if (String(allocation.sowId) !== String(sow._id)) continue;
            for (const milestoneAllocation of allocation.milestoneAllocations || []) {
              const milestoneId = String(milestoneAllocation.sowMilestoneId);
              allocatedByMilestone.set(
                milestoneId,
                (allocatedByMilestone.get(milestoneId) || 0) + Number(milestoneAllocation.amount)
              );
            }
          }
        }
        const newAmountByMilestone = new Map(
          parsedMilestones
            .filter((milestone: any) => !!milestone._id)
            .map((milestone: any) => [String(milestone._id), Number(milestone.amount)] as [string, number])
        );
        for (const [milestoneId, allocatedAmount] of allocatedByMilestone) {
          const newAmount = newAmountByMilestone.get(milestoneId);
          if (!submittedMilestoneIds.has(milestoneId) || newAmount === undefined) {
            res.status(400).json({
              success: false,
              message: 'A SoW milestone with PO allocations cannot be removed',
            });
            return;
          }
          if (allocatedAmount > newAmount + 0.01) {
            res.status(400).json({
              success: false,
              message: 'SoW milestone amount cannot be reduced below its PO allocations',
            });
            return;
          }
        }
      }

      const forecastMilestoneIds = new Set(
        (linkedForecast?.revenueEntries || []).map((entry: { milestoneId?: string }) => entry.milestoneId).filter(Boolean)
      );
      const mappedIds = milestoneSet
        .map((milestone: any) => milestone.forecastMilestoneId)
        .filter(Boolean);
      if (mappedIds.some((id: string) => !forecastMilestoneIds.has(id))) {
        res.status(400).json({ success: false, message: 'A mapped forecast milestone does not exist on the selected forecast' });
        return;
      }
      if (new Set(mappedIds).size !== mappedIds.length) {
        res.status(400).json({ success: false, message: 'Each forecast milestone can only be mapped once per SoW' });
        return;
      }
      if (mappedIds.length > 0) {
        const alreadyMapped = await SOW.findOne({
          _id: { $ne: sow._id },
          isActive: true,
          'milestones.forecastMilestoneId': { $in: mappedIds },
        }).select('sowId').lean();
        if (alreadyMapped) {
          res.status(400).json({
            success: false,
            message: `Forecast milestone is already mapped to SoW ${alreadyMapped.sowId}`,
          });
          return;
        }
      }

      // Forecast milestones this SoW already held. Any others it maps now are new links.
      const keepsForecast = String(forecastIdToUse || '') === String(sow.forecastId || '');
      const previouslyMappedIds = new Set(
        keepsForecast
          ? sow.milestones.map((milestone) => milestone.forecastMilestoneId).filter((id): id is string => !!id)
          : []
      );
      const newlyMappedIds = new Set<string>(
        mappedIds.filter((id: string) => !previouslyMappedIds.has(id))
      );

      if (forecastId !== undefined) {
        const newForecastId = forecastId ? new mongoose.Types.ObjectId(forecastId) : undefined;
        const previousForecastId = sow.forecastId;

        // A SoW with a PO must stay linked to a forecast.
        if (!newForecastId && previousForecastId) {
          const poCount = await PO.countDocuments({
            isActive: true,
            status: { $ne: 'cancelled' },
            'allocations.sowId': sow._id,
          });
          if (poCount > 0) {
            res.status(400).json({
              success: false,
              message: 'This SoW has a PO, so it must stay linked to a forecast. Link it to another forecast instead of removing it.',
            });
            return;
          }
        }

        // A forecast may back many SOWs. Keep its reverse link in sync without
        // disturbing links to other SOWs.
        if (String(previousForecastId || '') !== String(newForecastId || '')) {
          if (previousForecastId) {
            await Forecast.findByIdAndUpdate(previousForecastId, { $pull: { linkedSOWIds: sow._id } });
          }
        }
        sow.forecastId = newForecastId;
        if (newForecastId && linkedForecast && !linkedForecast.linkedSOWIds.some(
          (id: mongoose.Types.ObjectId) => String(id) === String(sow._id)
        )) {
          linkedForecast.linkedSOWIds.push(sow._id);
        }
        if (String(previousForecastId || '') !== String(newForecastId || '') && milestones === undefined) {
          sow.milestones.forEach((milestone) => { milestone.forecastMilestoneId = undefined; });
        }
      }

      if (parsedMilestones) {
        sow.milestones = parsedMilestones as any;
        sow.totalValue = parsedMilestones.reduce((s: number, m: any) => s + m.amount, 0);
        if (linkedForecast && mappedIds.length > 0) {
          await syncForecastMilestones(
            linkedForecast,
            parsedMilestones,
            req.user?._id as mongoose.Types.ObjectId,
            newlyMappedIds
          );
        }
      }

      if (linkedForecast && (forecastId !== undefined || currencyChanged)) {
        await linkedForecast.save();
      } else if (linkedForecast && parsedMilestones && mappedIds.length > 0) {
        await linkedForecast.save();
      }

      await sow.save();
      for (const poId of posToCancel) {
        const po = await PO.findById(poId);
        if (!po || po.status === 'cancelled') continue;
        const poPreviousStatus = po.status;
        po.status = 'cancelled';
        await po.save();
        await recordStatusChange({
          entityType: 'po',
          entity: po,
          previousStatus: poPreviousStatus,
          changedBy: req.user?._id,
          source: 'system',
          remarks: `Cancelled with SoW ${sow.sowId}`,
        });
      }
      if (posToCancel.length > 0) {
        await recomputeSignedState([sow._id as mongoose.Types.ObjectId], req.user?._id);
      }
      await recordStatusChange({
        entityType: 'sow',
        entity: sow,
        previousStatus,
        changedBy: req.user?._id,
      });

      // If the milestone totals changed on a SOW that already has PO coverage, the
      // signed/pending split and accepted status may now be stale — recompute the
      // cascade. Gated on linkedPOIds so a PO-less SOW keeps its manual workflow status.
      if (parsedMilestones && sow.linkedPOIds && sow.linkedPOIds.length > 0) {
        await recomputeSignedState([sow._id as mongoose.Types.ObjectId], req.user?._id);
      }

      const populated = await SOW.findById(sow._id).populate(POPULATE_OPTIONS);
      res.json({ success: true, data: populated });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Update one milestone everywhere ──────────────────────────────────────────
// Changes a milestone's dates and amount on the SoW, its mapped Forecast entry and,
// when poAllocation is given, the PO allocation. Everything is validated before the
// first write. PO and Invoice screens read the dates from the SoW milestone.

router.put(
  '/:id/milestones/:milestoneId',
  authorize(...FORECAST_ROLES),
  [
    body('description').optional().trim().notEmpty().withMessage('Milestone description is required'),
    body('recognitionDate').isISO8601().withMessage('Milestone recognition date must be a valid date'),
    body('realizationDate').isISO8601().withMessage('Milestone realization date must be a valid date'),
    body('amount').optional().isFloat({ min: 0.01 }).withMessage('Milestone amount must be greater than zero'),
    body('poAllocation').optional().isObject(),
    body('poAllocation.poId').if(body('poAllocation').exists()).isMongoId(),
    body('poAllocation.amount').if(body('poAllocation').exists()).isFloat({ min: 0.01 }),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        res.status(400).json({ success: false, errors: errors.array() });
        return;
      }

      const sow = await SOW.findById(req.params.id);
      if (!sow || !sow.isActive) {
        res.status(404).json({ success: false, message: 'SoW not found' });
        return;
      }
      const isAdmin = req.user?.role === 'finance_admin';
      if (!isAdmin && String(sow.ownerId) !== String(req.user?._id)) {
        res.status(403).json({ success: false, message: 'You can only edit your own SoWs' });
        return;
      }
      const milestone = sow.milestones.find((item) => String(item._id) === req.params.milestoneId);
      if (!milestone) {
        res.status(404).json({ success: false, message: 'SoW milestone not found' });
        return;
      }

      const { description, recognitionDate, realizationDate, amount, poAllocation } = req.body;
      const newAmount = amount !== undefined ? Number(amount) : Number(milestone.amount);
      const isThisMilestone = (item: { sowMilestoneId: mongoose.Types.ObjectId }) =>
        String(item.sowMilestoneId) === String(milestone._id);

      const linkedPOs = await PO.find({
        isActive: true,
        status: { $ne: 'cancelled' },
        'allocations.sowId': sow._id,
      });
      let changedPO: typeof linkedPOs[number] | undefined;
      let warning: string | undefined;
      if (poAllocation) {
        changedPO = linkedPOs.find((po) => String(po._id) === String(poAllocation.poId));
        const allocation = changedPO?.allocations.find((item) => String(item.sowId) === String(sow._id));
        const milestoneAllocation = allocation?.milestoneAllocations?.find(isThisMilestone);
        if (!changedPO || !allocation || !milestoneAllocation) {
          res.status(400).json({ success: false, message: 'The PO does not cover this SoW milestone' });
          return;
        }
        if (!isAdmin && String(changedPO.ownerId) !== String(req.user?._id)) {
          res.status(403).json({ success: false, message: 'You can only change amounts on your own POs' });
          return;
        }

        const invoices = await Invoice.find({
          isActive: true,
          status: { $in: ['issued', 'partial', 'paid', 'overdue'] },
          'lineItems.poId': changedPO._id,
        }).select('lineItems').lean();
        const invoiced = invoices
          .flatMap((invoice) => invoice.lineItems || [])
          .filter((line) => String(line.poId) === String(changedPO!._id))
          .flatMap((line) => line.milestoneAllocations || [])
          .filter(isThisMilestone)
          .reduce((sum, item) => sum + Number(item.amount), 0);
        if (Number(poAllocation.amount) < invoiced - 0.01) {
          res.status(400).json({
            success: false,
            message: 'The PO amount for this milestone cannot be reduced below what has been invoiced',
          });
          return;
        }

        milestoneAllocation.amount = Number(poAllocation.amount);
        allocation.amount = allocation.milestoneAllocations!.reduce((sum, item) => sum + Number(item.amount), 0);
        const poTotal = changedPO.allocations.reduce((sum, item) => sum + Number(item.amount), 0);
        const poValue = changedPO.effectivePOValue ?? changedPO.poValue;
        if (Math.abs(poTotal - poValue) > 0.01) {
          warning = `PO ${changedPO.poNumber} is worth ${poValue.toLocaleString()}, but its allocations now total ${poTotal.toLocaleString()}. Update the PO value if it has changed.`;
        }
      }

      const poCovered = linkedPOs
        .flatMap((po) => po.allocations)
        .flatMap((item) => item.milestoneAllocations || [])
        .filter(isThisMilestone)
        .reduce((sum, item) => sum + Number(item.amount), 0);
      if (poCovered > newAmount + 0.01) {
        res.status(400).json({
          success: false,
          message: 'SoW milestone amount cannot be reduced below its PO allocations',
        });
        return;
      }

      const forecast = sow.forecastId && milestone.forecastMilestoneId
        ? await Forecast.findById(sow.forecastId)
        : null;

      const recognition = lastFridayOfMonth(new Date(recognitionDate));
      const checkedRealization = realizationOnOrAfterRecognition(recognition, new Date(realizationDate), 'this milestone');
      if ('error' in checkedRealization) {
        res.status(400).json({ success: false, message: checkedRealization.error });
        return;
      }
      if (description !== undefined) milestone.description = description;
      milestone.amount = newAmount;
      milestone.recognitionDate = recognition;
      milestone.realizationDate = checkedRealization.date;
      milestone.fy = fiscalYearOf(recognition);
      milestone.quarter = fiscalQuarterOf(recognition);
      sow.totalValue = sow.milestones.reduce((sum, item) => sum + Number(item.amount), 0);

      await sow.save();
      if (forecast && forecast.isActive) {
        await syncForecastMilestones(forecast, [{
          forecastMilestoneId: milestone.forecastMilestoneId,
          amount: milestone.amount,
          recognitionDate: milestone.recognitionDate,
          realizationDate: milestone.realizationDate,
          fy: milestone.fy,
          quarter: milestone.quarter,
        }], req.user?._id as mongoose.Types.ObjectId);
        await forecast.save();
      }
      if (changedPO) await changedPO.save();
      if (linkedPOs.length > 0) {
        await recomputeSignedState([sow._id as mongoose.Types.ObjectId], req.user?._id);
      }

      const populated = await SOW.findById(sow._id).populate(POPULATE_OPTIONS);
      res.json({ success: true, data: populated, ...(warning ? { message: warning } : {}) });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Upload document to existing SOW ─────────────────────────────────────────

router.post(
  '/:id/document',
  authorize(...FORECAST_ROLES),
  (req, res, next) => {
    uploadSOW(req, res, (err) => {
      if (err) {
        res.status(400).json({ success: false, message: err.message });
        return;
      }
      next();
    });
  },
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.file) {
        res.status(400).json({ success: false, message: 'No file uploaded' });
        return;
      }

      const sow = await SOW.findById(req.params.id);
      if (!sow || !sow.isActive) {
        res.status(404).json({ success: false, message: 'SoW not found' });
        return;
      }

      const nextVersion = (sow.currentVersion || 1) + 1;
      sow.documents.push({
        originalName: req.file.originalname,
        storedName: req.file.filename,
        filePath: req.file.path,
        fileSize: req.file.size,
        mimeType: req.file.mimetype,
        version: nextVersion,
        isActive: true,
        uploadedBy: req.user?._id as mongoose.Types.ObjectId,
        uploadedAt: new Date(),
        remarks: req.body.remarks || undefined,
      } as any);
      sow.currentVersion = nextVersion;
      sow.versions.push({
        versionNumber: nextVersion,
        description: req.body.description || `Version ${nextVersion}`,
        uploadedBy: req.user?._id as mongoose.Types.ObjectId,
        uploadedAt: new Date(),
      });

      await sow.save();
      res.status(201).json({
        success: true,
        data: sow.documents,
        message: `Document version ${nextVersion} uploaded`,
      });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Deactivate ───────────────────────────────────────────────────────────────

router.delete(
  '/:id',
  authorize(...FORECAST_ROLES),
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const sow = await SOW.findById(req.params.id);
      if (!sow || !sow.isActive) {
        res.status(404).json({ success: false, message: 'SoW not found' });
        return;
      }

      if (req.user && req.user.role !== 'finance_admin') {
        if (String(sow.ownerId) !== String(req.user._id)) {
          res.status(403).json({ success: false, message: 'You can only delete your own SoWs' });
          return;
        }
      }

      const hasPOAllocations = await PO.exists({
        isActive: true,
        'allocations.sowId': sow._id,
      });
      if (hasPOAllocations) {
        res.status(409).json({ success: false, message: 'A SoW with PO allocations cannot be removed' });
        return;
      }

      sow.isActive = false;
      await sow.save();
      res.json({ success: true, message: 'SoW removed' });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
