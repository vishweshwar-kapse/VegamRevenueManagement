import { Router, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import Forecast from '../models/Forecast';
import Invoice from '../models/Invoice';
import SOW from '../models/SOW';
import PO from '../models/PO';
import User, { FORECAST_ROLES } from '../models/User';
import { protect, AuthRequest } from '../middleware/auth';
import { FISCAL_QUARTERS, fiscalQuarterOf, fiscalYearOf } from '../utils/fiscalYear';
import { buildForecastFyView, belongsToFy } from '../services/forecastCarryOver';
import { createCurrencyConverter, monthKeyOf } from '../services/currencyConversion';

const router = Router();
router.use(protect);

function currentFY(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const fyStart = month >= 4 ? year : year - 1;
  const fyEnd = fyStart + 1;
  return `FY${String(fyStart).slice(-2)}-${String(fyEnd).slice(-2)}`;
}

// Converted sums carry floating-point noise; amounts are reported to the cent.
const toCents = (value: number) => Math.round(value * 100) / 100;

router.get('/summary', async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const fy = (req.query.fy as string) || currentFY();
    // All amounts are converted into this currency (see currencyConversion).
    const fx = await createCurrencyConverter(req.query.currency as string | undefined);
    const forecastFilter: Record<string, unknown> = { isActive: true };
    const siteFilter: Record<string, unknown> = {};

    // Forecast users: scope to assigned sites
    const isForecastUser = req.user && FORECAST_ROLES.includes(req.user.role as any) && req.user.role !== 'finance_admin';
    if (isForecastUser) {
      const user = await User.findById(req.user!._id).lean();
      const allowedSites = user?.assignedSites || [];
      forecastFilter.plantId = { $in: allowedSites };
      siteFilter.plantId = { $in: allowedSites };
    }

    // ── Forecast KPIs ─────────────────────────────────────────────────────────
    // FY-scoped figures, including unsigned amounts carried over from ended FYs
    const allForecasts = await Forecast.find(forecastFilter).lean();
    const fyViews = allForecasts
      .map((f) => ({ forecast: f, view: buildForecastFyView(f, fy) }))
      .filter(({ forecast, view }) => belongsToFy(forecast, view));
    const fyForecasts = fyViews.map(({ forecast }) => forecast);

    // Signed / projected split (forecast panel only), converted quarter by quarter.
    let signedValue = 0;
    let projectedValue = 0;
    for (const { forecast, view } of fyViews) {
      for (const q of FISCAL_QUARTERS) {
        const convert = (amount: number) => fx.convertQuarter(amount, forecast.currency, fy, q);
        signedValue += convert(view.quarters[q].signed);
        projectedValue += convert(view.quarters[q].projected);
      }
    }

    const inFy = (date?: Date | string | null) => !!date && fiscalYearOf(new Date(date)) === fy;

    // ── Tile 1 · Revenue Outlook ──────────────────────────────────────────────
    // Forecast revenue amounts whose recognition date falls in the FY, whatever
    // the forecast's own FY. No carry-over. Each amount is converted at the rate
    // of its recognition month. Forecasts saved before revenue entries existed
    // only hold a quarterly plan, which is used as is.
    // Cancelled forecasts are left out, and so are revenue amounts mapped to
    // milestones of a cancelled SoW.
    const outlookForecasts = allForecasts.filter((f) => f.status !== 'forecast_cancelled');
    const cancelledSows = await SOW.find({
      isActive: true,
      status: 'cancelled',
      forecastId: { $in: outlookForecasts.map((f) => f._id) },
    }).select('forecastId milestones.forecastMilestoneId').lean();
    const cancelledMilestones = new Set<string>();
    for (const sow of cancelledSows) {
      for (const m of sow.milestones || []) {
        if (m.forecastMilestoneId) cancelledMilestones.add(`${sow.forecastId}:${m.forecastMilestoneId}`);
      }
    }

    const qTotals = { q1: 0, q2: 0, q3: 0, q4: 0 };
    let outlookForecastCount = 0;
    for (const forecast of outlookForecasts) {
      let counted = false;
      if (forecast.revenueEntries?.length) {
        for (const entry of forecast.revenueEntries) {
          if (!inFy(entry.recognitionDate)) continue;
          if (entry.milestoneId && cancelledMilestones.has(`${forecast._id}:${entry.milestoneId}`)) continue;
          const date = new Date(entry.recognitionDate);
          qTotals[fiscalQuarterOf(date)] += fx.convert(Number(entry.amount) || 0, forecast.currency, monthKeyOf(date));
          if (Number(entry.amount) > 0) counted = true;
        }
      } else {
        const plan = (forecast.distributions || []).find((d) => d.fy === fy);
        for (const q of FISCAL_QUARTERS) {
          qTotals[q] += fx.convertQuarter(Number(plan?.[q]) || 0, forecast.currency, fy, q);
          if (Number(plan?.[q]) > 0) counted = true;
        }
      }
      if (counted) outlookForecastCount += 1;
    }
    const totalForecastValue = FISCAL_QUARTERS.reduce((s, q) => s + qTotals[q], 0);

    const activeSiteIds     = [...new Set(fyForecasts.map((f) => String(f.plantId)))];
    const activeCustomerIds = [...new Set(fyForecasts.map((f) => String(f.customerId)))];

    // SoW milestones hold the recognition dates that POs and invoices are allocated to.
    const pos = await PO.find({
      isActive: true,
      status: { $ne: 'cancelled' },
      ...siteFilter,
    }).lean();
    const invoices = await Invoice.find({
      isActive: true,
      status: { $nin: ['draft', 'cancelled'] },
      ...siteFilter,
    }).lean();
    const sowIds = new Set<string>();
    for (const po of pos) for (const a of po.allocations || []) sowIds.add(String(a.sowId));
    for (const inv of invoices) {
      for (const line of inv.lineItems || []) for (const m of line.milestoneAllocations || []) sowIds.add(String(m.sowId));
    }
    const sows = sowIds.size
      ? await SOW.find({ _id: { $in: [...sowIds] }, isActive: true }).select('milestones').lean()
      : [];
    const recognitionDateOf = new Map<string, Date>();
    for (const sow of sows) {
      for (const m of sow.milestones || []) {
        if (m._id && m.recognitionDate) recognitionDateOf.set(`${sow._id}:${m._id}`, new Date(m.recognitionDate));
      }
    }

    // ── Tile 2 · Revenue Recognized (PO) ──────────────────────────────────────
    // PO amounts allocated to SoW milestones whose recognition date falls in the FY,
    // converted at the rate of the recognition month.
    let revenueForFY = 0;
    let recognizedPOCount = 0;
    for (const po of pos) {
      let counted = false;
      for (const allocation of po.allocations || []) {
        for (const m of allocation.milestoneAllocations || []) {
          const date = recognitionDateOf.get(`${allocation.sowId}:${m.sowMilestoneId}`);
          if (!date || !inFy(date)) continue;
          revenueForFY += fx.convert(Number(m.amount) || 0, po.currency, monthKeyOf(date));
          if (Number(m.amount) > 0) counted = true;
        }
      }
      if (counted) recognizedPOCount += 1;
    }
    const conversionRate = totalForecastValue > 0
      ? Math.round((revenueForFY / totalForecastValue) * 1000) / 10
      : 0;

    // ── Tile 4 · Overdue (Realization Delay) ──────────────────────────────────
    // Expected amount of invoices with nothing received whose expected (payment
    // due) date is in the FY and already past. Converted at the current month's rate.
    const now = new Date();
    const thisMonth = monthKeyOf(now);
    const isOverdue = (inv: (typeof invoices)[number]) =>
      inv.status !== 'paid'
      && (Number(inv.realizedAmount) || 0) === 0
      && !!inv.payByDate && new Date(inv.payByDate) < now;
    const overdueInvoices = invoices.filter((inv) => isOverdue(inv) && inFy(inv.payByDate));
    const overdueReceivables = overdueInvoices.reduce(
      (s, inv) => s + fx.convert(inv.invoiceValue || 0, inv.currency, thisMonth), 0);

    // ── Tile 3 · Outstanding (Invoiced, excl. Overdue) ────────────────────────
    // Invoiced amounts (excluding tax) not yet received, for SoW milestones whose
    // recognition date falls in the FY, converted at the rate of the recognition month.
    // Overdue invoices (nothing received, past due date) are left out: tile 4 covers
    // those due in this FY. Those due in another FY show in neither tile's total,
    // so they are reported separately (overdueOtherFy) and shown on both tiles.
    let outstandingReceivables = 0;
    let outstandingInvoiceCount = 0;
    let overdueOtherFyAmount = 0;
    let overdueOtherFyCount = 0;
    for (const inv of invoices) {
      if (inv.status === 'paid') continue;
      const overdueElsewhere = isOverdue(inv) && !inFy(inv.payByDate);
      if (isOverdue(inv) && !overdueElsewhere) continue;
      let counted = false;
      for (const line of inv.lineItems || []) {
        const lineAmount = Number(line.amount) || 0;
        const lineReceived = Number(line.receivedAmount) || 0;
        for (const m of line.milestoneAllocations || []) {
          const date = recognitionDateOf.get(`${m.sowId}:${m.sowMilestoneId}`);
          if (!date || !inFy(date)) continue;
          const amount = Number(m.amount) || 0;
          // Older invoices only hold a line-level receipt, so share it pro rata.
          const received = m.receivedAmount ?? (lineAmount > 0 ? amount * Math.min(lineReceived, lineAmount) / lineAmount : 0);
          const open = Math.max(amount - received, 0);
          const converted = fx.convert(open, inv.currency, monthKeyOf(date));
          if (overdueElsewhere) overdueOtherFyAmount += converted;
          else outstandingReceivables += converted;
          if (open > 0.005) counted = true;
        }
      }
      if (counted) {
        if (overdueElsewhere) overdueOtherFyCount += 1;
        else outstandingInvoiceCount += 1;
      }
    }

    // ── Tile 5 · Revenue Realized ─────────────────────────────────────────────
    // Received amounts of invoices dated in the FY (receipts carry no date of
    // their own), converted at the rate of the invoice month.
    const realizedInvoices = invoices.filter((inv) => inFy(inv.invoiceDate) && (Number(inv.realizedAmount) || 0) > 0);
    const revenueRealized = realizedInvoices.reduce(
      (s, inv) => s + fx.convert(inv.realizedAmount || 0, inv.currency, monthKeyOf(new Date(inv.invoiceDate))), 0);

    // ── Commercial counts ─────────────────────────────────────────────────────
    const openSOWs = await SOW.countDocuments({
      isActive: true,
      status: { $ne: 'cancelled' },
      ...siteFilter,
    });

    const openPOs = await PO.countDocuments({
      isActive: true,
      status: { $in: ['open', 'partial'] },
      ...siteFilter,
    });

    // ── Alerts ────────────────────────────────────────────────────────────────
    const alerts: { severity: string; message: string; count: number; link?: string }[] = [];

    if (overdueInvoices.length > 0) {
      alerts.push({
        severity: 'critical',
        message: `${overdueInvoices.length} invoice${overdueInvoices.length > 1 ? 's' : ''} past due date with nothing received`,
        count: overdueInvoices.length,
        link: '/invoices',
      });
    }

    const draftInvoiceCount = await Invoice.countDocuments({
      isActive: true,
      status: 'draft',
      ...siteFilter,
    });
    if (draftInvoiceCount > 0) {
      alerts.push({
        severity: 'warning',
        message: `${draftInvoiceCount} draft invoice${draftInvoiceCount > 1 ? 's' : ''} pending issue`,
        count: draftInvoiceCount,
        link: '/invoices',
      });
    }

    res.json({
      success: true,
      data: {
        fy,
        currency: fx.target,
        currencies: fx.currencies,
        conversion: fx.report(),
        forecast: {
          totalForecastValue: toCents(totalForecastValue),
          signedValue: toCents(signedValue),
          projectedValue: toCents(projectedValue),
          conversionRate,
          forecastCount: fyForecasts.length,
          quarterly: {
            q1: toCents(qTotals.q1), q2: toCents(qTotals.q2), q3: toCents(qTotals.q3), q4: toCents(qTotals.q4),
          },
          activeSites: activeSiteIds.length,
          activeCustomers: activeCustomerIds.length,
        },
        revenueForFY: toCents(revenueForFY),
        revenueRealized: toCents(revenueRealized),
        outstandingReceivables: toCents(outstandingReceivables),
        overdueReceivables: toCents(overdueReceivables),
        // Recognized in this FY, overdue, but due in another FY: in neither tile's total.
        overdueOtherFy: toCents(overdueOtherFyAmount),
        tileCounts: {
          forecasts: outlookForecastCount,
          pos: recognizedPOCount,
          outstandingInvoices: outstandingInvoiceCount,
          overdueOtherFyInvoices: overdueOtherFyCount,
          overdueInvoices: overdueInvoices.length,
          realizedInvoices: realizedInvoices.length,
        },
        openSOWs,
        openPOs,
        alerts,
      },
    });
  } catch (error) {
    next(error);
  }
});

/** Site filter for forecast users (their assigned sites); finance admins see all. */
async function siteScope(req: AuthRequest): Promise<Record<string, unknown>> {
  const isForecastUser = req.user && FORECAST_ROLES.includes(req.user.role as any) && req.user.role !== 'finance_admin';
  if (!isForecastUser) return {};
  const user = await User.findById(req.user!._id).lean();
  return { plantId: { $in: user?.assignedSites || [] } };
}

const addMonths = (key: string, offset: number): string => {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + offset, 1));
  return monthKeyOf(d);
};

/**
 * Cashflow outlook by month.
 *   past: actual receipts (invoice received amounts, by received date) for the
 *         N months ending with the current month.
 *   next: amounts still expected, by expected realization date, for the N months
 *         starting with the current month:
 *           - SoW milestones (non-cancelled SoWs): milestone amount less what has
 *             been received against it, at the milestone's realization date;
 *           - Forecast revenue amounts not yet covered by a SoW milestone, at the
 *             forecast's realization date (cancelled forecasts, and amounts mapped
 *             to cancelled SoWs, are left out).
 * Each amount is converted at the rate of its month.
 */
router.get('/cashflow', async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const direction = req.query.direction === 'past' ? 'past' : 'next';
    const count = Math.min(Math.max(parseInt(String(req.query.months), 10) || 6, 1), 24);
    const fx = await createCurrencyConverter(req.query.currency as string | undefined);
    const siteFilter = await siteScope(req);

    const currentKey = monthKeyOf(new Date());
    const firstKey = direction === 'past' ? addMonths(currentKey, -(count - 1)) : currentKey;
    const keys = Array.from({ length: count }, (_, i) => addMonths(firstKey, i));
    const buckets = new Map(keys.map((key) => [key, 0]));
    const add = (amount: number, currency: string | undefined, date: Date | string | undefined | null) => {
      if (!date || !(amount > 0)) return false;
      const key = monthKeyOf(new Date(date));
      if (!buckets.has(key)) return false;
      buckets.set(key, buckets.get(key)! + fx.convert(amount, currency, key));
      return true;
    };

    const invoices = await Invoice.find({
      isActive: true,
      status: { $nin: ['draft', 'cancelled'] },
      ...siteFilter,
    }).lean();

    // Received per SoW milestone (older invoices hold a line total only: shared pro rata).
    const receivedOf = (line: any, m: any) => {
      const lineAmount = Number(line.amount) || 0;
      const lineReceived = Number(line.receivedAmount) || 0;
      return m.receivedAmount ?? (lineAmount > 0 ? Number(m.amount) * Math.min(lineReceived, lineAmount) / lineAmount : 0);
    };

    let itemCount = 0;
    let undatedReceipts = 0;

    if (direction === 'past') {
      for (const inv of invoices) {
        for (const line of inv.lineItems || []) {
          if (!line.milestoneAllocations?.length) {
            if ((Number(line.receivedAmount) || 0) > 0) undatedReceipts += 1;
            continue;
          }
          for (const m of line.milestoneAllocations) {
            const received = Number(m.receivedAmount) || 0;
            if (received <= 0) continue;
            if (!m.receivedDate) { undatedReceipts += 1; continue; }
            if (add(received, inv.currency, m.receivedDate)) itemCount += 1;
          }
        }
      }
    } else {
      const receivedByMilestone = new Map<string, number>();
      for (const inv of invoices) {
        for (const line of inv.lineItems || []) {
          for (const m of line.milestoneAllocations || []) {
            const key = `${m.sowId}:${m.sowMilestoneId}`;
            receivedByMilestone.set(key, (receivedByMilestone.get(key) || 0) + receivedOf(line, m));
          }
        }
      }

      const sows = await SOW.find({ isActive: true, ...siteFilter }).select('forecastId status currency milestones').lean();
      const forecasts = await Forecast.find({ isActive: true, status: { $ne: 'forecast_cancelled' }, ...siteFilter })
        .select('currency revenueEntries').lean();
      const forecastCurrency = new Map(forecasts.map((f) => [String(f._id), f.currency]));

      // Forecast milestone amounts already taken up by SoW milestones, and those on cancelled SoWs.
      const coveredByForecastMilestone = new Map<string, number>();
      const cancelledForecastMilestones = new Set<string>();
      for (const sow of sows) {
        for (const m of sow.milestones || []) {
          if (!sow.forecastId || !m.forecastMilestoneId) continue;
          const key = `${sow.forecastId}:${m.forecastMilestoneId}`;
          if (sow.status === 'cancelled') cancelledForecastMilestones.add(key);
          else coveredByForecastMilestone.set(key, (coveredByForecastMilestone.get(key) || 0) + Number(m.amount || 0));
        }
      }

      for (const sow of sows) {
        if (sow.status === 'cancelled') continue;
        // SoW currency: its own, else its forecast's.
        const currency = sow.currency || (sow.forecastId ? forecastCurrency.get(String(sow.forecastId)) : undefined);
        for (const m of sow.milestones || []) {
          const open = Number(m.amount || 0) - (receivedByMilestone.get(`${sow._id}:${m._id}`) || 0);
          if (add(open, currency, m.realizationDate)) itemCount += 1;
        }
      }
      for (const forecast of forecasts) {
        for (const entry of forecast.revenueEntries || []) {
          const key = `${forecast._id}:${entry.milestoneId}`;
          if (entry.milestoneId && cancelledForecastMilestones.has(key)) continue;
          const open = Number(entry.amount || 0) - (entry.milestoneId ? coveredByForecastMilestone.get(key) || 0 : 0);
          if (add(open, forecast.currency, entry.realizationDate)) itemCount += 1;
        }
      }
    }

    const monthsOut = keys.map((key) => ({ key, amount: toCents(buckets.get(key)!) }));
    res.json({
      success: true,
      data: {
        direction,
        months: monthsOut,
        total: toCents(monthsOut.reduce((sum, m) => sum + m.amount, 0)),
        itemCount,
        undatedReceipts,
        currency: fx.target,
        conversion: fx.report(),
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
