import { Router, Response, NextFunction } from 'express';
import { body, query, validationResult } from 'express-validator';
import mongoose from 'mongoose';
import Forecast from '../models/Forecast';
import SOW from '../models/SOW';
import CustomerPlant from '../models/CustomerPlant';
import Customer from '../models/Customer';
import User, { FORECAST_ROLES } from '../models/User';
import { protect, authorize, AuthRequest } from '../middleware/auth';
import { generateForecastId } from '../utils/idGenerator';
import { FY_PATTERN, fiscalQuarterOf, fiscalYearOf, fyDateRangeUTC, lastFridayOfMonth, realizationOnOrAfterRecognition } from '../utils/fiscalYear';
import { createError } from '../middleware/errorHandler';
import { buildForecastFyView, forecastFyFilter, belongsToFy } from '../services/forecastCarryOver';
import { buildForecastMilestoneBreakdown, buildMilestoneStatusSummaries } from '../services/forecastMilestoneBreakdown';
import { recordStatusChange } from '../services/statusActivity';
import { syncForecastStatuses } from '../services/forecastStatus';
import { CURRENCIES, alignForecastCurrency, currencyOfSOW, livePONumbersFor } from '../services/currencyRules';
import {
  formatMilestoneId,
  generateMilestoneSeries,
  MilestoneOrigin,
  parseMilestoneSequence,
} from '../utils/milestoneId';

const router = Router();
router.use(protect);

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isForecastUser(role?: string) {
  return FORECAST_ROLES.includes(role as any);
}

function parseDateOnly(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}

function normalizeRevenueEntries(entries: {
  milestoneId?: string;
  recognitionDate: string;
  realizationDate: string;
  amount: number;
}[]) {
  return entries.map((entry) => {
    const recognitionDate = lastFridayOfMonth(parseDateOnly(entry.recognitionDate)!);
    const checked = realizationOnOrAfterRecognition(
      recognitionDate, parseDateOnly(entry.realizationDate)!, entry.milestoneId ? `milestone ${entry.milestoneId}` : 'a revenue entry');
    if ('error' in checked) throw createError(checked.error, 400);
    const realizationDate = checked.date;
    return {
      ...(entry.milestoneId ? { milestoneId: entry.milestoneId } : {}),
      recognitionDate,
      realizationDate,
      fy: fiscalYearOf(recognitionDate),
      quarter: fiscalQuarterOf(recognitionDate),
      amount: Number(entry.amount),
    };
  }).sort((a, b) => a.recognitionDate.getTime() - b.recognitionDate.getTime());
}

function assignMilestoneIds(
  entries: ReturnType<typeof normalizeRevenueEntries>,
  series: string,
  firstSequence: number,
  existingIds: Set<string> = new Set(),
  origin: MilestoneOrigin = 'F'
) {
  const usedSequences = new Set<number>();
  const usedIds = new Set<string>();
  for (const id of existingIds) {
    const sequence = parseMilestoneSequence(id, origin, series);
    if (sequence) usedSequences.add(sequence);
  }
  for (const entry of entries) {
    if (!entry.milestoneId) continue;
    if (!existingIds.has(entry.milestoneId) || usedIds.has(entry.milestoneId)) {
      throw new Error('Forecast milestone IDs must be unique and belong to this forecast');
    }
    usedIds.add(entry.milestoneId);
    const sequence = parseMilestoneSequence(entry.milestoneId, origin, series);
    if (sequence) usedSequences.add(sequence);
  }

  let nextSequence = firstSequence;
  for (const entry of entries) {
    if (entry.milestoneId) continue;
    while (usedSequences.has(nextSequence)) nextSequence += 1;
    entry.milestoneId = formatMilestoneId(origin, series, nextSequence);
    usedIds.add(entry.milestoneId);
    usedSequences.add(nextSequence);
    nextSequence += 1;
  }

  return {
    entries,
    nextSequence: Math.max(nextSequence, ...Array.from(usedSequences, (sequence) => sequence + 1)),
  };
}

function distributionsFromRevenueEntries(entries: ReturnType<typeof normalizeRevenueEntries>) {
  const byFY = new Map<string, { fy: string; q1: number; q2: number; q3: number; q4: number; total: number }>();
  for (const entry of entries) {
    const distribution = byFY.get(entry.fy) || { fy: entry.fy, q1: 0, q2: 0, q3: 0, q4: 0, total: 0 };
    distribution[entry.quarter] += entry.amount;
    distribution.total += entry.amount;
    byFY.set(entry.fy, distribution);
  }
  return Array.from(byFY.values()).sort((a, b) => a.fy.localeCompare(b.fy));
}

function revenueTotal(entries: ReturnType<typeof normalizeRevenueEntries>) {
  return entries.reduce((sum, entry) => sum + entry.amount, 0);
}

/**
 * Forecasts with anything to show in a FY's cashflow, whatever their primary FY:
 * planned value in the FY, or a Forecast/SoW milestone realized (cash in bank) in it.
 */
async function cashflowFyFilter(fy: string): Promise<Record<string, unknown>> {
  const { start, end } = fyDateRangeUTC(fy);
  const realizedInFy = { $elemMatch: { realizationDate: { $gte: start, $lt: end } } };
  const sowForecastIds = await SOW.distinct('forecastId', {
    isActive: true,
    forecastId: { $ne: null },
    milestones: realizedInFy,
  });
  return {
    $or: [
      forecastFyFilter(fy),
      { 'distributions.fy': fy },
      { revenueEntries: realizedInFy },
      { _id: { $in: sowForecastIds } },
    ],
  };
}

// ─── Summary (dashboard) ──────────────────────────────────────────────────────

router.get(
  '/summary',
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const fy = (req.query.fy as string) || currentFY();
      const filter: Record<string, unknown> = { isActive: true, fy };

      // Forecast users see only their assigned sites
      if (req.user && isForecastUser(req.user.role) && req.user.role !== 'finance_admin') {
        const user = await User.findById(req.user._id).lean();
        filter.plantId = { $in: user?.assignedSites || [] };
      }

      const forecasts = await Forecast.find(filter).lean();

      const totalForecastValue = forecasts.reduce((s, f) => s + f.totalValue, 0);
      // Signed/projected are the numeric PO-driven rollups (status is now a manual
      // lifecycle field and no longer buckets these figures).
      const signedValue = forecasts.reduce((s, f) => s + (f.signedValue || 0), 0);
      const projectedValue = forecasts.reduce((s, f) => s + (f.projectedValue || 0), 0);
      const conversionRate = totalForecastValue > 0 ? Math.round((signedValue / totalForecastValue) * 1000) / 10 : 0;

      // Quarterly roll-up for the FY
      const qTotals = { q1: 0, q2: 0, q3: 0, q4: 0 };
      for (const f of forecasts) {
        const dist = f.distributions.find((d) => d.fy === fy);
        if (dist) {
          qTotals.q1 += dist.q1;
          qTotals.q2 += dist.q2;
          qTotals.q3 += dist.q3;
          qTotals.q4 += dist.q4;
        }
      }

      res.json({
        success: true,
        data: {
          fy,
          totalForecastValue,
          signedValue,
          projectedValue,
          conversionRate,
          forecastCount: forecasts.length,
          quarterly: qTotals,
          // Invoice/payment KPIs will be populated once those modules are built
          revenueInvoiced: 0,
          revenueRealized: 0,
          outstandingReceivables: 0,
          overdueReceivables: 0,
        },
      });
    } catch (error) {
      next(error);
    }
  }
);

// ─── List ─────────────────────────────────────────────────────────────────────

router.get(
  '/',
  [
    query('fy').optional().isString(),
    query('status').optional().isIn(['forecast_projected', 'fc_partial_projected_signed', 'forecast_signed', 'forecast_cancelled']),
    query('customerId').optional().isMongoId(),
    query('plantId').optional().isMongoId(),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 200 }),
    query('cashflow').optional().isBoolean(),
  ],
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { fy, status, customerId, plantId, page = 1, limit = 50 } = req.query;

      const fyKey = fy && FY_PATTERN.test(String(fy)) ? String(fy) : undefined;
      const filter: Record<string, unknown> = { isActive: true };
      // For the current FY this also picks up forecasts whose unsigned amounts
      // carry over from earlier, ended FYs.
      const isCashflow = req.query.cashflow === 'true';
      if (fyKey) Object.assign(filter, isCashflow ? await cashflowFyFilter(fyKey) : forecastFyFilter(fyKey));
      if (status) filter.status = status;
      if (customerId) filter.customerId = customerId;
      if (plantId) filter.plantId = plantId;

      // Restrict forecast users to their assigned sites
      if (req.user && isForecastUser(req.user.role) && req.user.role !== 'finance_admin') {
        const user = await User.findById(req.user._id).lean();
        const allowedSites = user?.assignedSites || [];
        filter.plantId = plantId
          ? { $in: allowedSites.map(String).includes(String(plantId)) ? [plantId] : [] }
          : { $in: allowedSites };
      }

      const populated = (q: ReturnType<typeof Forecast.find>) => q
        .sort({ createdAt: -1 })
        .populate('entityId', 'name entityCode')
        .populate('customerId', 'name code displayName')
        .populate('plantId', 'plantName plantCode currency')
        .populate('ownerId', 'name email')
        .lean();

      if (!fyKey) {
        const total = await Forecast.countDocuments(filter);
        const forecasts = await populated(Forecast.find(filter))
          .limit(Number(limit))
          .skip((Number(page) - 1) * Number(limit));
        res.json({ success: true, data: forecasts, pagination: { total, page: Number(page), limit: Number(limit) } });
        return;
      }

      // FY view: attach each forecast's figures for the FY (incl. carry-over) and
      // drop carry-over candidates that turn out to have nothing carried in.
      const all = await populated(Forecast.find(filter));
      const inFy = all
        .map((f: any) => ({ ...f, fyView: buildForecastFyView(f, fyKey) }))
        .filter((f) => isCashflow || belongsToFy(f, f.fyView));
      const start = (Number(page) - 1) * Number(limit);

      res.json({
        success: true,
        data: inFy.slice(start, start + Number(limit)),
        pagination: { total: inFy.length, page: Number(page), limit: Number(limit) },
      });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Get single ───────────────────────────────────────────────────────────────

// Milestone Status column of the Forecast list: where each forecast's value sits now.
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
        const visible = await Forecast.find({
          _id: { $in: ids },
          plantId: { $in: user?.assignedSites || [] },
        }).select('_id').lean();
        ids = visible.map((forecast) => String(forecast._id));
      }
      res.json({ success: true, data: await buildMilestoneStatusSummaries(ids) });
    } catch (error) {
      next(error);
    }
  }
);

router.get('/:id/milestone-breakdown', async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      res.status(400).json({ success: false, message: 'Invalid forecast ID' });
      return;
    }
    const forecast = await Forecast.findById(req.params.id).select('plantId isActive');
    if (!forecast || !forecast.isActive) {
      res.status(404).json({ success: false, message: 'Forecast not found' });
      return;
    }

    if (req.user && isForecastUser(req.user.role) && req.user.role !== 'finance_admin') {
      const user = await User.findById(req.user._id).lean();
      const allowed = (user?.assignedSites || []).map(String);
      if (!allowed.includes(String(forecast.plantId))) {
        res.status(403).json({ success: false, message: 'Access denied' });
        return;
      }
    }

    const breakdown = await buildForecastMilestoneBreakdown(req.params.id);
    if (!breakdown) {
      res.status(404).json({ success: false, message: 'Forecast not found' });
      return;
    }
    res.json({ success: true, data: breakdown });
  } catch (error) {
    next(error);
  }
});

router.get('/:id', async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const forecast = await Forecast.findById(req.params.id)
      .populate('entityId', 'name entityCode defaultCurrency')
      .populate('customerId', 'name code displayName defaultCurrency')
      .populate('plantId', 'plantName plantCode currency')
      .populate('ownerId', 'name email');

    if (!forecast || !forecast.isActive) {
      res.status(404).json({ success: false, message: 'Forecast not found' });
      return;
    }

    // Forecast users can only see forecasts for their assigned sites
    if (req.user && isForecastUser(req.user.role) && req.user.role !== 'finance_admin') {
      const user = await User.findById(req.user._id).lean();
      const allowed = (user?.assignedSites || []).map(String);
      if (!allowed.includes(String(forecast.plantId._id ?? forecast.plantId))) {
        res.status(403).json({ success: false, message: 'Access denied' });
        return;
      }
    }

    res.json({ success: true, data: forecast });
  } catch (error) {
    next(error);
  }
});

// ─── Create ───────────────────────────────────────────────────────────────────

router.post(
  '/',
  authorize(...FORECAST_ROLES),
  [
    body('customerId').isMongoId().withMessage('Valid customer ID required'),
    body('plantId').isMongoId().withMessage('Valid plant/site ID required'),
    body('title').trim().notEmpty().withMessage('Forecast Title is required'),
    body('description').trim().notEmpty().withMessage('Description is required'),
    body('forecastDate').isISO8601().withMessage('Forecast Date must be a valid date'),
    body('status').optional().isIn(['forecast_projected', 'fc_partial_projected_signed', 'forecast_signed', 'forecast_cancelled']),
    body('distributions').optional().isArray({ min: 1 }),
    body('distributions.*.fy').optional().trim().notEmpty().withMessage('Distribution FY is required'),
    body('distributions.*.q1').optional().isFloat({ min: 0 }).withMessage('Q1 must be ≥ 0'),
    body('distributions.*.q2').optional().isFloat({ min: 0 }).withMessage('Q2 must be ≥ 0'),
    body('distributions.*.q3').optional().isFloat({ min: 0 }).withMessage('Q3 must be ≥ 0'),
    body('distributions.*.q4').optional().isFloat({ min: 0 }).withMessage('Q4 must be ≥ 0'),
    body('revenueEntries').optional().isArray({ min: 1 }),
    body('revenueEntries.*.recognitionDate').notEmpty().withMessage('Revenue recognition date is required').bail()
      .custom((value) => typeof value === 'string' && parseDateOnly(value) !== null)
      .withMessage('Revenue recognition date must be a valid YYYY-MM-DD date'),
    body('revenueEntries.*.realizationDate').notEmpty().withMessage('Revenue realization date is required').bail()
      .custom((value) => typeof value === 'string' && parseDateOnly(value) !== null)
      .withMessage('Revenue realization date must be a valid YYYY-MM-DD date'),
    body('revenueEntries.*.amount').isFloat({ min: 0 }).withMessage('Amount must be ≥ 0'),
    body('projection').optional().isFloat({ min: 0 }).withMessage('Projection must be ≥ 0'),
    body('signedValue').optional().isFloat({ min: 0 }).withMessage('Signed value must be ≥ 0'),
    body('notes').optional().isString(),
    body('linkedSOWId').optional().custom((value) => mongoose.isValidObjectId(value)),
    body('linkedSOWMilestoneDescription').optional().isString(),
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

      const { entityId, customerId, plantId, title, description, forecastDate, status, distributions, revenueEntries, notes, projection, signedValue } = req.body;
      if (!Array.isArray(revenueEntries) && !Array.isArray(distributions)) {
        res.status(400).json({ success: false, message: 'At least one revenue entry is required' });
        return;
      }
      if (Array.isArray(revenueEntries) && revenueEntries.some((entry: { amount: number }) => Number(entry.amount) <= 0)) {
        res.status(400).json({ success: false, message: 'Revenue entry amounts must be greater than zero' });
        return;
      }

      // Verify site access for non-admins
      if (req.user && req.user.role !== 'finance_admin') {
        const user = await User.findById(req.user._id).lean();
        const allowed = (user?.assignedSites || []).map(String);
        if (!allowed.includes(String(plantId))) {
          res.status(403).json({ success: false, message: 'You do not have access to this site' });
          return;
        }
      }

      // Currency: the one chosen in the form, else site override → customer default
      const plant = await CustomerPlant.findById(plantId).lean();
      if (!plant) {
        res.status(404).json({ success: false, message: 'Site not found' });
        return;
      }
      let currency = req.body.currency || plant.currency;
      if (!currency) {
        const customer = await Customer.findById(customerId).lean();
        currency = customer?.defaultCurrency;
      }
      if (!currency) {
        res.status(400).json({ success: false, message: 'Could not determine currency for this site' });
        return;
      }

      const forecastId = await generateForecastId();
      const milestoneSeries = await generateMilestoneSeries();
      let normalizedEntries: ReturnType<typeof assignMilestoneIds> | undefined;
      if (Array.isArray(revenueEntries)) {
        try {
          const entries = normalizeRevenueEntries(revenueEntries).map((entry) => ({
            ...entry,
            milestoneId: undefined,
          }));
          normalizedEntries = assignMilestoneIds(entries, milestoneSeries, 1);
        } catch (error) {
          res.status(400).json({ success: false, message: (error as Error).message });
          return;
        }
      }
      const revenueEntryItems = normalizedEntries?.entries;
      const enrichedDistributions = revenueEntryItems
        ? distributionsFromRevenueEntries(revenueEntryItems)
        : (distributions as any[]).map((d: any) => ({
          fy: d.fy,
          q1: Number(d.q1) || 0,
          q2: Number(d.q2) || 0,
          q3: Number(d.q3) || 0,
          q4: Number(d.q4) || 0,
          total: (Number(d.q1) || 0) + (Number(d.q2) || 0) + (Number(d.q3) || 0) + (Number(d.q4) || 0),
        }));
      const totalValue = revenueEntryItems
        ? revenueTotal(revenueEntryItems)
        : enrichedDistributions.reduce((s: number, d: any) => s + d.total, 0);
      if (revenueEntryItems && Number(projection ?? totalValue) !== totalValue) {
        res.status(400).json({ success: false, message: 'Revenue entry total must equal the Projection Value' });
        return;
      }

      const forecast = await Forecast.create({
        forecastId,
        entityId: entityId || undefined,
        customerId,
        plantId,
        title,
        description,
        forecastDate: new Date(forecastDate),
        fy: fiscalYearOf(new Date(forecastDate)),
        totalValue,
        currency,
        // Only Cancelled is chosen by the user; otherwise the status follows the milestones.
        status: status === 'forecast_cancelled' ? status : 'forecast_projected',
        ownerId: req.user?._id,
        distributions: enrichedDistributions,
        revenueEntries: revenueEntryItems,
        milestoneSeries,
        nextMilestoneSequence: normalizedEntries?.nextSequence ?? 1,
        projection: projection !== undefined ? Number(projection) : totalValue,
        // signed/projected are numeric PO-driven rollups, independent of the
        // (now manual) lifecycle status.
        signedValue: signedValue !== undefined ? Number(signedValue) : 0,
        projectedValue: Math.max(totalValue - (signedValue !== undefined ? Number(signedValue) : 0), 0),
        notes,
        history: [{
          action: 'created',
          changedBy: req.user?._id,
          changedAt: new Date(),
          newValue: totalValue,
        }],
      });

      await recordStatusChange({
        entityType: 'forecast',
        entity: forecast,
        changedBy: req.user?._id,
      });
      res.status(201).json({ success: true, data: forecast });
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
    body('title').optional().trim().notEmpty().withMessage('Forecast Title is required'),
    body('description').optional().trim().notEmpty(),
    body('forecastDate').optional().isISO8601().withMessage('Forecast Date must be a valid date'),
    body('status').optional().isIn(['forecast_projected', 'fc_partial_projected_signed', 'forecast_signed', 'forecast_cancelled']),
    body('distributions').optional().isArray({ min: 1 }),
    body('distributions.*.fy').optional().trim().notEmpty(),
    body('distributions.*.q1').optional().isFloat({ min: 0 }),
    body('distributions.*.q2').optional().isFloat({ min: 0 }),
    body('distributions.*.q3').optional().isFloat({ min: 0 }),
    body('distributions.*.q4').optional().isFloat({ min: 0 }),
    body('revenueEntries').optional().isArray({ min: 1 }),
    body('revenueEntries.*.recognitionDate').notEmpty().withMessage('Revenue recognition date is required').bail()
      .custom((value) => typeof value === 'string' && parseDateOnly(value) !== null)
      .withMessage('Revenue recognition date must be a valid YYYY-MM-DD date'),
    body('revenueEntries.*.realizationDate').notEmpty().withMessage('Revenue realization date is required').bail()
      .custom((value) => typeof value === 'string' && parseDateOnly(value) !== null)
      .withMessage('Revenue realization date must be a valid YYYY-MM-DD date'),
    body('revenueEntries.*.amount').isFloat({ min: 0 }).withMessage('Amount must be ≥ 0'),
    body('projection').optional().isFloat({ min: 0 }).withMessage('Projection must be ≥ 0'),
    body('signedValue').optional().isFloat({ min: 0 }).withMessage('Signed value must be ≥ 0'),
    body('notes').optional().isString(),
    body('milestoneOrigin').optional().isIn(['F', 'S']).withMessage('Milestone origin must be F or S'),
    body('fromUnassignedBalance').optional().isBoolean(),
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

      const forecast = await Forecast.findById(req.params.id);
      if (!forecast || !forecast.isActive) {
        res.status(404).json({ success: false, message: 'Forecast not found' });
        return;
      }

      // Non-admin can only edit their own forecasts
      if (req.user && req.user.role !== 'finance_admin') {
        if (String(forecast.ownerId) !== String(req.user._id)) {
          res.status(403).json({ success: false, message: 'You can only edit your own forecasts' });
          return;
        }
      }

      const previousValue = forecast.totalValue;
      const previousStatus = forecast.status;
      const {
        title,
        description,
        forecastDate,
        status,
        distributions,
        revenueEntries,
        notes,
        projection,
        signedValue,
        linkedSOWId,
        linkedSOWMilestoneDescription,
        milestoneOrigin,
        fromUnassignedBalance,
      } = req.body;

      if (title !== undefined) forecast.title = title;
      if (description !== undefined) forecast.description = description;
      if (forecastDate !== undefined) {
        forecast.forecastDate = new Date(forecastDate);
        forecast.fy = fiscalYearOf(forecast.forecastDate);
      }
      if (notes !== undefined) forecast.notes = notes;
      if (projection !== undefined) forecast.projection = Number(projection);
      // Only Cancelled is chosen by the user. Any other choice leaves the status to follow
      // the milestones (worked out after saving), which also reopens a cancelled Forecast.
      if (status === 'forecast_cancelled') forecast.status = status;
      else if (status !== undefined && previousStatus === 'forecast_cancelled') forecast.status = 'forecast_projected';

      // The currency can change only while none of the forecast's SoWs is on a PO.
      // Its SoWs take the new currency with it (amounts are not converted).
      let currencyChangedTo: string | undefined;
      const newCurrency = req.body.currency;
      if (newCurrency && newCurrency !== forecast.currency) {
        const linkedSOWIds = (await SOW.find({ forecastId: forecast._id, isActive: true }).select('_id').lean())
          .map((linked) => linked._id);
        const poNumbers = await livePONumbersFor(linkedSOWIds);
        if (poNumbers.length > 0) {
          res.status(400).json({
            success: false,
            message: `The currency cannot be changed: this forecast's SoWs are on PO ${poNumbers.join(', ')}.`,
          });
          return;
        }
        forecast.history.push({
          action: 'currency_changed',
          changedBy: req.user?._id as mongoose.Types.ObjectId,
          changedAt: new Date(),
          previousValue: forecast.totalValue,
          newValue: forecast.totalValue,
          remarks: `Currency changed from ${forecast.currency} to ${newCurrency} (amounts not converted)`,
        });
        forecast.currency = newCurrency;
        currencyChangedTo = newCurrency;
      }

      if (revenueEntries !== undefined) {
        if (revenueEntries.some((entry: { amount: number }) => Number(entry.amount) <= 0)) {
          res.status(400).json({ success: false, message: 'Revenue entry amounts must be greater than zero' });
          return;
        }
        const normalizedEntries = normalizeRevenueEntries(revenueEntries);
        const milestoneSeries = forecast.milestoneSeries
          || await generateMilestoneSeries(forecast.createdAt.getFullYear());
        const existingIds = new Set(
          (forecast.revenueEntries || [])
            .map((entry) => entry.milestoneId)
            .filter((milestoneId): milestoneId is string => !!milestoneId)
        );
        const origin: MilestoneOrigin = milestoneOrigin
          || (Array.from(existingIds).some((id) => id.startsWith('MS-')) ? 'S' : 'F');
        let assigned: ReturnType<typeof assignMilestoneIds>;
        try {
          assigned = assignMilestoneIds(
            normalizedEntries,
            milestoneSeries,
            forecast.nextMilestoneSequence || 1,
            existingIds,
            origin
          );
        } catch (error) {
          res.status(400).json({ success: false, message: (error as Error).message });
          return;
        }
        // A milestone added from a SoW takes its amount from the Forecast milestones
        // no SoW has linked yet, so the Forecast total only grows by any shortfall.
        let newMilestoneId: string | undefined;
        if (fromUnassignedBalance && linkedSOWId) {
          const newEntry = assigned.entries.find((entry) => !!entry.milestoneId && !existingIds.has(entry.milestoneId));
          if (newEntry) {
            // Same SoWs the milestone breakdown counts: what they link is assigned,
            // anything left on a Forecast milestone is unassigned balance.
            const forecastSOWs = await SOW.find({ forecastId: forecast._id, isActive: true })
              .select('milestones.forecastMilestoneId milestones.amount').lean();
            const linkedAmount = new Map<string, number>();
            for (const sow of forecastSOWs) {
              for (const milestone of sow.milestones || []) {
                if (!milestone.forecastMilestoneId) continue;
                linkedAmount.set(
                  milestone.forecastMilestoneId,
                  (linkedAmount.get(milestone.forecastMilestoneId) || 0) + Number(milestone.amount)
                );
              }
            }
            const available = (entry: { milestoneId?: string; amount: number }) =>
              Math.max(Number(entry.amount) - (linkedAmount.get(entry.milestoneId || '') || 0), 0);
            const monthOf = (date: Date) => date.toISOString().slice(0, 7);
            const newMonth = monthOf(newEntry.recognitionDate);
            // Same recognition month first, then the earliest.
            const sources = assigned.entries
              .filter((entry) => entry !== newEntry && available(entry) > 0)
              .sort((a, b) =>
                Number(monthOf(b.recognitionDate) === newMonth) - Number(monthOf(a.recognitionDate) === newMonth)
                || a.recognitionDate.getTime() - b.recognitionDate.getTime()
              );
            let toTake = Number(newEntry.amount);
            for (const entry of sources) {
              if (toTake <= 0) break;
              const take = Math.min(available(entry), toTake);
              entry.amount = Math.round((Number(entry.amount) - take) * 100) / 100;
              toTake = Math.round((toTake - take) * 100) / 100;
            }
            newMilestoneId = newEntry.milestoneId;
            // An unlinked milestone used up completely hands its number and place to
            // the new milestone, so the Forecast's numbering keeps no gap.
            const usedUp = sources.find((entry) =>
              Number(entry.amount) <= 0 && !linkedAmount.has(entry.milestoneId || '')
            );
            if (usedUp?.milestoneId && newEntry.milestoneId) {
              const provisionalSequence = parseMilestoneSequence(newEntry.milestoneId, origin, milestoneSeries);
              if (provisionalSequence && provisionalSequence === assigned.nextSequence - 1) {
                assigned.nextSequence = provisionalSequence;
              }
              newEntry.milestoneId = usedUp.milestoneId;
              newMilestoneId = usedUp.milestoneId;
              assigned.entries = assigned.entries
                .filter((entry) => entry !== newEntry)
                .map((entry) => (entry === usedUp ? newEntry : entry));
            }
            assigned.entries = assigned.entries.filter((entry) => Number(entry.amount) > 0);
          }
        }
        const enriched = distributionsFromRevenueEntries(assigned.entries);
        const total = revenueTotal(assigned.entries);
        const nextProjection = fromUnassignedBalance && linkedSOWId
          ? total
          : projection !== undefined ? Number(projection) : Number(forecast.projection ?? total);
        if (nextProjection !== total) {
          res.status(400).json({ success: false, message: 'Revenue entry total must equal the Projection Value' });
          return;
        }
        const nextMilestoneIds = new Set(assigned.entries.map((entry) => entry.milestoneId).filter(Boolean));
        const removedMappedMilestoneIds = (forecast.revenueEntries || [])
          .map((entry) => entry.milestoneId)
          .filter((milestoneId): milestoneId is string => !!milestoneId && !nextMilestoneIds.has(milestoneId));
        if (removedMappedMilestoneIds.length > 0) {
          const mappedSOW = await SOW.exists({
            isActive: true,
            forecastId: forecast._id,
            'milestones.forecastMilestoneId': { $in: removedMappedMilestoneIds },
          });
          if (mappedSOW) {
            res.status(400).json({
              success: false,
              message: 'Unmap SoW milestones before removing their forecast milestones',
            });
            return;
          }
        }
        const linkedSOWs = await SOW.find({
          isActive: true,
          forecastId: forecast._id,
          'milestones.forecastMilestoneId': { $in: Array.from(nextMilestoneIds) },
        }).select('milestones').lean();
        const linkedAmountByMilestone = new Map<string, number>();
        for (const sow of linkedSOWs) {
          for (const milestone of sow.milestones || []) {
            if (!milestone.forecastMilestoneId) continue;
            linkedAmountByMilestone.set(
              milestone.forecastMilestoneId,
              (linkedAmountByMilestone.get(milestone.forecastMilestoneId) || 0) + Number(milestone.amount)
            );
          }
        }
        const newAmountByMilestone = new Map(
          assigned.entries
            .filter((entry) => !!entry.milestoneId)
            .map((entry) => [entry.milestoneId!, Number(entry.amount)] as [string, number])
        );
        for (const [milestoneId, linkedAmount] of linkedAmountByMilestone) {
          if (linkedAmount > (newAmountByMilestone.get(milestoneId) || 0) + 0.01) {
            res.status(400).json({
              success: false,
              message: 'A Forecast milestone cannot be reduced below its linked SoW milestone amount',
            });
            return;
          }
        }

        if (linkedSOWId) {
          const targetSOW = await SOW.findOne({
            _id: linkedSOWId,
            isActive: true,
          });
          if (!targetSOW) {
            res.status(400).json({
              success: false,
              message: 'The selected SoW was not found',
            });
            return;
          }
          if (
            String(targetSOW.customerId) !== String(forecast.customerId)
            || String(targetSOW.plantId) !== String(forecast.plantId)
          ) {
            res.status(400).json({
              success: false,
              message: 'The selected SoW must belong to the forecast customer and site',
            });
            return;
          }
          if (targetSOW.forecastId && String(targetSOW.forecastId) !== String(forecast._id)) {
            res.status(400).json({
              success: false,
              message: 'The selected SoW is already linked to another forecast',
            });
            return;
          }
          // One currency per forecast: the SoW's currency must match (or be taken on).
          const targetCurrency = await currencyOfSOW(targetSOW);
          const currencyError = targetCurrency
            ? await alignForecastCurrency(forecast, targetCurrency, targetSOW._id, req.user?._id as mongoose.Types.ObjectId)
            : null;
          if (currencyError) {
            res.status(400).json({ success: false, message: currencyError });
            return;
          }

          if (!targetSOW.forecastId) {
            targetSOW.forecastId = forecast._id;
            forecast.linkedSOWIds = Array.from(new Set([
              ...(forecast.linkedSOWIds || []).map((id) => String(id)),
              String(targetSOW._id),
            ])).map((id) => new mongoose.Types.ObjectId(id));
          }

          const newEntry = assigned.entries.find((entry) =>
            newMilestoneId
              ? entry.milestoneId === newMilestoneId
              : !!entry.milestoneId && !existingIds.has(entry.milestoneId)
          );
          if (!newEntry?.milestoneId) {
            res.status(400).json({
              success: false,
              message: 'Unable to identify the new forecast milestone',
            });
            return;
          }

          const existingMilestones = targetSOW.milestones || [];
          const milestoneSeries = targetSOW.milestoneSeries
            || await generateMilestoneSeries(targetSOW.createdAt.getFullYear());
          const usedSequences = new Set<number>();
          for (const milestone of existingMilestones) {
            const sequence = parseMilestoneSequence(milestone.milestoneNo, 'S', milestoneSeries);
            if (sequence) usedSequences.add(sequence);
          }

          let nextSequence = targetSOW.nextMilestoneSequence || 1;
          while (usedSequences.has(nextSequence)) nextSequence += 1;

          existingMilestones.push({
            milestoneNo: formatMilestoneId('S', milestoneSeries, nextSequence),
            forecastMilestoneId: newEntry.milestoneId,
            description: String(linkedSOWMilestoneDescription || forecast.description).trim(),
            amount: Number(newEntry.amount),
            recognitionDate: newEntry.recognitionDate,
            realizationDate: newEntry.realizationDate,
            fy: newEntry.fy,
            quarter: newEntry.quarter,
          } as any);

          targetSOW.milestones = existingMilestones as any;
          targetSOW.totalValue = existingMilestones.reduce(
            (sum: number, milestone: any) => sum + Number(milestone.amount),
            0
          );
          targetSOW.milestoneSeries = milestoneSeries;
          targetSOW.nextMilestoneSequence = nextSequence + 1;
          await targetSOW.save();
        }

        forecast.revenueEntries = assigned.entries;
        forecast.milestoneSeries = milestoneSeries;
        forecast.nextMilestoneSequence = assigned.nextSequence;
        forecast.distributions = enriched;
        forecast.totalValue = total;
        if (fromUnassignedBalance && linkedSOWId) forecast.projection = total;
      } else if (distributions !== undefined) {
        const enriched = (distributions as any[]).map((d: any) => ({
          fy: d.fy,
          q1: Number(d.q1) || 0,
          q2: Number(d.q2) || 0,
          q3: Number(d.q3) || 0,
          q4: Number(d.q4) || 0,
          total: (Number(d.q1) || 0) + (Number(d.q2) || 0) + (Number(d.q3) || 0) + (Number(d.q4) || 0),
        }));
        forecast.distributions = enriched;
        forecast.totalValue = enriched.reduce((s: number, d: any) => s + d.total, 0);
      }

      // signedValue is owned by the PO → SOW → Forecast cascade (see services/poCascade.ts).
      // Only overwrite it when the request explicitly provides one (manual override / signed
      // forecast created via the form); otherwise leave the cascade-computed value intact so a
      // routine edit (description, status, distributions) does not wipe PO-confirmed amounts.
      if (signedValue !== undefined) {
        forecast.signedValue = Number(signedValue);
      }
      // projectedValue is always the remaining unconfirmed portion of the current total.
      forecast.projectedValue = Math.max(forecast.totalValue - forecast.signedValue, 0);

      forecast.history.push({
        action: 'updated',
        changedBy: req.user?._id as mongoose.Types.ObjectId,
        changedAt: new Date(),
        previousValue,
        newValue: forecast.totalValue,
      });

      await forecast.save();
      if (currencyChangedTo) {
        await SOW.updateMany({ forecastId: forecast._id, isActive: true }, { $set: { currency: currencyChangedTo } });
      }
      if (forecast.status !== 'forecast_cancelled') {
        const synced = await syncForecastStatuses({ forecastIds: [String(forecast._id)], record: false });
        const followed = synced.get(String(forecast._id));
        if (followed) forecast.status = followed;
      }
      await recordStatusChange({
        entityType: 'forecast',
        entity: forecast,
        previousStatus,
        changedBy: req.user?._id,
      });
      res.json({ success: true, data: forecast });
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
      const forecast = await Forecast.findById(req.params.id);
      if (!forecast || !forecast.isActive) {
        res.status(404).json({ success: false, message: 'Forecast not found' });
        return;
      }

      if (req.user && req.user.role !== 'finance_admin') {
        if (String(forecast.ownerId) !== String(req.user._id)) {
          res.status(403).json({ success: false, message: 'You can only delete your own forecasts' });
          return;
        }
      }

      forecast.isActive = false;
      await forecast.save();
      res.json({ success: true, message: 'Forecast removed' });
    } catch (error) {
      next(error);
    }
  }
);

// ─── Helpers ──────────────────────────────────────────────────────────────────

function currentFY(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1; // 1-indexed
  // Indian fiscal year: April–March
  const fyStart = month >= 4 ? year : year - 1;
  const fyEnd = fyStart + 1;
  return `FY${String(fyStart).slice(-2)}-${String(fyEnd).slice(-2)}`;
}

export default router;
