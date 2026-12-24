/**
 * FY reports by customer. Amounts follow the dashboard's definitions and are
 * converted into the requested currency at the rate of the month they fall in.
 *
 *   GET /reports/revenue-by-customer?fy=FY26-27&currency=USD
 *     Revenue Recognized (PO): PO amounts allocated to SoW milestones whose
 *     recognition date falls in the FY, by fiscal quarter of that date.
 *     Alongside it, the Forecast outlook: forecast amounts recognized in the FY
 *     (cancelled forecasts, and amounts on cancelled SoWs, left out).
 *
 *   GET /reports/receipts-by-customer?fy=FY26-27&currency=USD
 *     Cash received against invoices, by fiscal quarter of the received date.
 *     Receipts recorded without a date cannot be placed in an FY: they are
 *     counted in `undated` and left out of the figures.
 */

import { Router, Response, NextFunction } from 'express';
import { query, validationResult } from 'express-validator';
import Forecast from '../models/Forecast';
import Invoice from '../models/Invoice';
import SOW from '../models/SOW';
import PO from '../models/PO';
import Customer from '../models/Customer';
import User, { FORECAST_ROLES } from '../models/User';
import { protect, AuthRequest } from '../middleware/auth';
import { FISCAL_QUARTERS, FY_PATTERN, fiscalQuarterOf, fiscalYearOf } from '../utils/fiscalYear';
import { createCurrencyConverter, monthKeyOf } from '../services/currencyConversion';

const router = Router();
router.use(protect);

type Quarter = typeof FISCAL_QUARTERS[number];

interface CustomerRow {
  customerId: string;
  customerName: string;
  customerCode?: string;
  q1: number; q2: number; q3: number; q4: number;
  total: number;
  outlook?: number;   // revenue report only
  count: number;      // POs (revenue) or invoices (receipts) contributing
}

const toCents = (value: number) => Math.round(value * 100) / 100;

function currentFY(): string {
  const now = new Date();
  const start = now.getMonth() + 1 >= 4 ? now.getFullYear() : now.getFullYear() - 1;
  return `FY${String(start).slice(-2)}-${String(start + 1).slice(-2)}`;
}

/** Forecast users see their assigned sites only; finance admins see all. */
async function siteScope(req: AuthRequest): Promise<Record<string, unknown>> {
  const isForecastUser = req.user && FORECAST_ROLES.includes(req.user.role as any) && req.user.role !== 'finance_admin';
  if (!isForecastUser) return {};
  const user = await User.findById(req.user!._id).lean();
  return { plantId: { $in: user?.assignedSites || [] } };
}

/** Rows keyed by customer, with names filled in and sorted by total, largest first. */
async function finishRows(rows: Map<string, CustomerRow>, withOutlook: boolean) {
  const customers = await Customer.find({ _id: { $in: [...rows.keys()] } })
    .select('name displayName code').lean();
  const byId = new Map(customers.map((c) => [String(c._id), c]));
  const list = [...rows.values()].map((row) => {
    const customer = byId.get(row.customerId);
    return {
      ...row,
      customerName: customer?.displayName || customer?.name || 'Unknown customer',
      customerCode: customer?.code,
      q1: toCents(row.q1), q2: toCents(row.q2), q3: toCents(row.q3), q4: toCents(row.q4),
      total: toCents(row.total),
      ...(withOutlook ? { outlook: toCents(row.outlook || 0) } : {}),
    };
  }).sort((a, b) => b.total - a.total || (b.outlook || 0) - (a.outlook || 0) || a.customerName.localeCompare(b.customerName));

  const totals = { q1: 0, q2: 0, q3: 0, q4: 0, total: 0, outlook: 0, count: 0 };
  for (const row of list) {
    for (const q of FISCAL_QUARTERS) totals[q] += row[q];
    totals.total += row.total;
    totals.outlook += row.outlook || 0;
    totals.count += row.count;
  }
  return {
    rows: list,
    totals: {
      q1: toCents(totals.q1), q2: toCents(totals.q2), q3: toCents(totals.q3), q4: toCents(totals.q4),
      total: toCents(totals.total), count: totals.count,
      ...(withOutlook ? { outlook: toCents(totals.outlook) } : {}),
    },
  };
}

const rowFor = (rows: Map<string, CustomerRow>, customerId: string): CustomerRow => {
  let row = rows.get(customerId);
  if (!row) {
    row = { customerId, customerName: '', q1: 0, q2: 0, q3: 0, q4: 0, total: 0, outlook: 0, count: 0 };
    rows.set(customerId, row);
  }
  return row;
};

const validators = [
  query('fy').optional().matches(FY_PATTERN).withMessage('FY must look like FY26-27'),
  query('currency').optional().isString(),
];

// ─── Revenue by customer ──────────────────────────────────────────────────────

router.get('/revenue-by-customer', validators, async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      res.status(400).json({ success: false, errors: errors.array() });
      return;
    }
    const fy = (req.query.fy as string) || currentFY();
    const fx = await createCurrencyConverter(req.query.currency as string | undefined);
    const siteFilter = await siteScope(req);
    const inFy = (date?: Date | string | null) => !!date && fiscalYearOf(new Date(date)) === fy;
    const rows = new Map<string, CustomerRow>();

    // Revenue Recognized (PO), at the recognition date of the SoW milestone.
    const pos = await PO.find({ isActive: true, status: { $ne: 'cancelled' }, ...siteFilter }).lean();
    const sowIds = [...new Set(pos.flatMap((po) => (po.allocations || []).map((a) => String(a.sowId))))];
    const sows = sowIds.length
      ? await SOW.find({ _id: { $in: sowIds }, isActive: true }).select('milestones._id milestones.recognitionDate').lean()
      : [];
    const recognitionDateOf = new Map<string, Date>();
    for (const sow of sows) {
      for (const m of sow.milestones || []) {
        if (m._id && m.recognitionDate) recognitionDateOf.set(`${sow._id}:${m._id}`, new Date(m.recognitionDate));
      }
    }
    for (const po of pos) {
      let counted = false;
      for (const allocation of po.allocations || []) {
        for (const m of allocation.milestoneAllocations || []) {
          const date = recognitionDateOf.get(`${allocation.sowId}:${m.sowMilestoneId}`);
          const amount = Number(m.amount) || 0;
          if (!date || !inFy(date) || amount <= 0) continue;
          const converted = fx.convert(amount, po.currency, monthKeyOf(date));
          const row = rowFor(rows, String(po.customerId));
          row[fiscalQuarterOf(date) as Quarter] += converted;
          row.total += converted;
          counted = true;
        }
      }
      if (counted) rowFor(rows, String(po.customerId)).count += 1;
    }

    // Forecast outlook, for comparison.
    const forecasts = await Forecast.find({
      isActive: true,
      status: { $ne: 'forecast_cancelled' },
      ...siteFilter,
    }).lean();
    const cancelledSows = await SOW.find({
      isActive: true,
      status: 'cancelled',
      forecastId: { $in: forecasts.map((f) => f._id) },
    }).select('forecastId milestones.forecastMilestoneId').lean();
    const cancelledMilestones = new Set(cancelledSows.flatMap((sow) =>
      (sow.milestones || []).filter((m) => m.forecastMilestoneId).map((m) => `${sow.forecastId}:${m.forecastMilestoneId}`)));
    for (const forecast of forecasts) {
      let outlook = 0;
      if (forecast.revenueEntries?.length) {
        for (const entry of forecast.revenueEntries) {
          if (!inFy(entry.recognitionDate)) continue;
          if (entry.milestoneId && cancelledMilestones.has(`${forecast._id}:${entry.milestoneId}`)) continue;
          outlook += fx.convert(Number(entry.amount) || 0, forecast.currency, monthKeyOf(new Date(entry.recognitionDate)));
        }
      } else {
        const plan = (forecast.distributions || []).find((d) => d.fy === fy);
        for (const q of FISCAL_QUARTERS) outlook += fx.convertQuarter(Number(plan?.[q]) || 0, forecast.currency, fy, q);
      }
      if (outlook > 0) rowFor(rows, String(forecast.customerId)).outlook! += outlook;
    }

    res.json({
      success: true,
      data: {
        fy,
        currency: fx.target,
        currencies: fx.currencies,
        conversion: fx.report(),
        ...(await finishRows(rows, true)),
      },
    });
  } catch (error) {
    next(error);
  }
});

// ─── Cash receipts by customer ────────────────────────────────────────────────

router.get('/receipts-by-customer', validators, async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      res.status(400).json({ success: false, errors: errors.array() });
      return;
    }
    const fy = (req.query.fy as string) || currentFY();
    const fx = await createCurrencyConverter(req.query.currency as string | undefined);
    const siteFilter = await siteScope(req);
    const rows = new Map<string, CustomerRow>();
    let undatedCount = 0;

    const invoices = await Invoice.find({
      isActive: true,
      status: { $nin: ['draft', 'cancelled'] },
      ...siteFilter,
    }).lean();
    for (const invoice of invoices) {
      let counted = false;
      for (const line of invoice.lineItems || []) {
        // Older invoices hold a line-level receipt without a date.
        if (!line.milestoneAllocations?.length) {
          if ((Number(line.receivedAmount) || 0) > 0) undatedCount += 1;
          continue;
        }
        for (const m of line.milestoneAllocations) {
          const received = Number(m.receivedAmount) || 0;
          if (received <= 0) continue;
          if (!m.receivedDate) { undatedCount += 1; continue; }
          const date = new Date(m.receivedDate);
          if (fiscalYearOf(date) !== fy) continue;
          const converted = fx.convert(received, invoice.currency, monthKeyOf(date));
          const row = rowFor(rows, String(invoice.customerId));
          row[fiscalQuarterOf(date) as Quarter] += converted;
          row.total += converted;
          counted = true;
        }
      }
      if (counted) rowFor(rows, String(invoice.customerId)).count += 1;
    }

    res.json({
      success: true,
      data: {
        fy,
        currency: fx.target,
        currencies: fx.currencies,
        conversion: fx.report(),
        undatedCount,
        ...(await finishRows(rows, false)),
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
