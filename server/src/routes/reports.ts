/**
 * FY reports by customer, broken down by site. Amounts follow the dashboard's
 * definitions and are converted into the requested currency at the rate of the
 * month they fall in.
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
 *     counted in `undatedCount` and left out of the figures.
 *     Optional `poFy=same`: only receipts on a PO whose PO date is in the same FY
 *     (the dashboard's Revenue Realized); the others are counted in `otherFyPOCount`.
 *
 * The site of an amount is the site of the SoW it belongs to (a PO's or an
 * invoice's own site is optional), else the PO's / invoice's site.
 * Optional `sites`: comma-separated site ids; only amounts of those sites are reported.
 */

import { Router, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { query, validationResult } from 'express-validator';
import Forecast from '../models/Forecast';
import Invoice from '../models/Invoice';
import SOW from '../models/SOW';
import PO from '../models/PO';
import Customer from '../models/Customer';
import CustomerPlant from '../models/CustomerPlant';
import User, { FORECAST_ROLES } from '../models/User';
import { protect, AuthRequest } from '../middleware/auth';
import { FISCAL_QUARTERS, FY_PATTERN, fiscalQuarterOf, fiscalYearOf } from '../utils/fiscalYear';
import { createCurrencyConverter, monthKeyOf } from '../services/currencyConversion';
import { receiptsOf } from '../services/receipts';

const router = Router();
router.use(protect);

type Quarter = typeof FISCAL_QUARTERS[number];
const NO_SITE = 'none';

interface Amounts {
  q1: number; q2: number; q3: number; q4: number;
  total: number;
  outlook: number;
  docs: Set<string>;   // POs (revenue) or invoices (receipts) contributing
}

const emptyAmounts = (): Amounts => ({ q1: 0, q2: 0, q3: 0, q4: 0, total: 0, outlook: 0, docs: new Set() });
const toCents = (value: number) => Math.round(value * 100) / 100;

/** Customer and site totals, filled in one amount at a time. */
class ReportBuilder {
  private customers = new Map<string, Amounts & { sites: Map<string, Amounts> }>();

  /** `sites`: when given, amounts of other sites are left out. */
  constructor(private sites?: Set<string>) {}

  private skips(siteId: string | undefined) {
    return !!this.sites && !this.sites.has(siteId || NO_SITE);
  }

  private targets(customerId: string, siteId: string): Amounts[] {
    let customer = this.customers.get(customerId);
    if (!customer) {
      customer = { ...emptyAmounts(), sites: new Map() };
      this.customers.set(customerId, customer);
    }
    let site = customer.sites.get(siteId);
    if (!site) {
      site = emptyAmounts();
      customer.sites.set(siteId, site);
    }
    return [customer, site];
  }

  /** An amount in a fiscal quarter, from document `docId`. */
  add(customerId: string, siteId: string | undefined, quarter: Quarter, amount: number, docId: string) {
    if (this.skips(siteId)) return;
    for (const target of this.targets(customerId, siteId || NO_SITE)) {
      target[quarter] += amount;
      target.total += amount;
      target.docs.add(docId);
    }
  }

  addOutlook(customerId: string, siteId: string | undefined, amount: number) {
    if (this.skips(siteId)) return;
    for (const target of this.targets(customerId, siteId || NO_SITE)) target.outlook += amount;
  }

  /** Rows with names filled in, customers and sites sorted by total, largest first. */
  async finish(withOutlook: boolean) {
    const customerIds = [...this.customers.keys()];
    const siteIds = [...new Set([...this.customers.values()].flatMap((c) => [...c.sites.keys()]))]
      .filter((id) => id !== NO_SITE);
    const [customers, plants] = await Promise.all([
      Customer.find({ _id: { $in: customerIds } }).select('name displayName code').lean(),
      CustomerPlant.find({ _id: { $in: siteIds } }).select('plantName plantCode').lean(),
    ]);
    const customerById = new Map(customers.map((c) => [String(c._id), c]));
    const plantById = new Map(plants.map((p) => [String(p._id), p]));

    const shape = (amounts: Amounts) => ({
      q1: toCents(amounts.q1), q2: toCents(amounts.q2), q3: toCents(amounts.q3), q4: toCents(amounts.q4),
      total: toCents(amounts.total),
      count: amounts.docs.size,
      ...(withOutlook ? { outlook: toCents(amounts.outlook) } : {}),
    });
    const byTotal = (a: { total: number; outlook?: number }, b: { total: number; outlook?: number }) =>
      b.total - a.total || (b.outlook || 0) - (a.outlook || 0);

    const rows = [...this.customers].map(([customerId, amounts]) => {
      const customer = customerById.get(customerId);
      const sites = [...amounts.sites].map(([siteId, siteAmounts]) => {
        const plant = plantById.get(siteId);
        return {
          siteId,
          siteName: siteId === NO_SITE ? 'No site' : plant?.plantName || 'Unknown site',
          siteCode: plant?.plantCode,
          ...shape(siteAmounts),
        };
      }).sort((a, b) => byTotal(a, b) || a.siteName.localeCompare(b.siteName));
      return {
        customerId,
        customerName: customer?.displayName || customer?.name || 'Unknown customer',
        customerCode: customer?.code,
        ...shape(amounts),
        sites,
      };
    }).sort((a, b) => byTotal(a, b) || a.customerName.localeCompare(b.customerName));

    const all = emptyAmounts();
    for (const customer of this.customers.values()) {
      for (const q of FISCAL_QUARTERS) all[q] += customer[q];
      all.total += customer.total;
      all.outlook += customer.outlook;
      customer.docs.forEach((doc) => all.docs.add(doc));
    }
    return { rows, totals: shape(all) };
  }
}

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

/** Recognition date and site of each SoW milestone, keyed `${sowId}:${milestoneId}`, plus each SoW's site. */
async function loadSOWDetails(sowIds: string[]) {
  const sows = sowIds.length
    ? await SOW.find({ _id: { $in: sowIds } }).select('isActive plantId milestones._id milestones.recognitionDate').lean()
    : [];
  const recognitionDateOf = new Map<string, Date>();
  const siteOfSOW = new Map<string, string>();
  for (const sow of sows) {
    if (sow.plantId) siteOfSOW.set(String(sow._id), String(sow.plantId));
    // Deleted SoWs earn no revenue, matching the dashboard.
    if (sow.isActive === false) continue;
    for (const m of sow.milestones || []) {
      if (m._id && m.recognitionDate) recognitionDateOf.set(`${sow._id}:${m._id}`, new Date(m.recognitionDate));
    }
  }
  return { recognitionDateOf, siteOfSOW };
}

const validators = [
  query('fy').optional().matches(FY_PATTERN).withMessage('FY must look like FY26-27'),
  query('currency').optional().isString(),
  query('sites').optional().isString()
    .custom((value: string) => value.split(',').every((id) => id === NO_SITE || mongoose.isValidObjectId(id)))
    .withMessage('Sites must be site ids'),
  query('poFy').optional().isIn(['same', 'any']).withMessage('poFy must be same or any'),
];

/** The site filter from the query, or undefined for all sites. */
const siteFilterOf = (req: AuthRequest): Set<string> | undefined => {
  const value = String(req.query.sites || '').trim();
  return value ? new Set(value.split(',').map((id) => id.trim()).filter(Boolean)) : undefined;
};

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
    const report = new ReportBuilder(siteFilterOf(req));

    // Revenue Recognized (PO), at the recognition date of the SoW milestone.
    const pos = await PO.find({ isActive: true, status: { $ne: 'cancelled' }, ...siteFilter }).lean();
    const { recognitionDateOf, siteOfSOW } = await loadSOWDetails(
      [...new Set(pos.flatMap((po) => (po.allocations || []).map((a) => String(a.sowId))))]
    );
    for (const po of pos) {
      for (const allocation of po.allocations || []) {
        const siteId = siteOfSOW.get(String(allocation.sowId)) || (po.plantId ? String(po.plantId) : undefined);
        for (const m of allocation.milestoneAllocations || []) {
          const date = recognitionDateOf.get(`${allocation.sowId}:${m.sowMilestoneId}`);
          const amount = Number(m.amount) || 0;
          if (!date || !inFy(date) || amount <= 0) continue;
          report.add(
            String(po.customerId), siteId, fiscalQuarterOf(date) as Quarter,
            fx.convert(amount, po.currency, monthKeyOf(date)), String(po._id)
          );
        }
      }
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
      if (outlook > 0) report.addOutlook(String(forecast.customerId), forecast.plantId ? String(forecast.plantId) : undefined, outlook);
    }

    res.json({
      success: true,
      data: {
        fy,
        currency: fx.target,
        currencies: fx.currencies,
        conversion: fx.report(),
        ...(await report.finish(true)),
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
    const report = new ReportBuilder(siteFilterOf(req));
    let undatedCount = 0;
    const samePOFy = req.query.poFy === 'same';
    let otherFyPOCount = 0;

    const invoices = await Invoice.find({
      isActive: true,
      status: { $nin: ['draft', 'cancelled'] },
      ...siteFilter,
    }).lean();
    const { siteOfSOW } = await loadSOWDetails([...new Set(invoices.flatMap((invoice) =>
      (invoice.lineItems || []).flatMap((line) => (line.milestoneAllocations || []).map((m) => String(m.sowId)))))]);
    // PO dates, when only receipts on POs of the same FY are reported.
    const poIds = samePOFy
      ? [...new Set(invoices.flatMap((invoice) => (invoice.lineItems || []).map((line) => String(line.poId))))]
      : [];
    const poDates = poIds.length ? await PO.find({ _id: { $in: poIds } }).select('poDate').lean() : [];
    const poDateOf = new Map(poDates.map((po) => [String(po._id), po.poDate]));

    for (const invoice of invoices) {
      for (const line of invoice.lineItems || []) {
        // Older invoices hold a line-level receipt without a date.
        if (!line.milestoneAllocations?.length) {
          if ((Number(line.receivedAmount) || 0) > 0) undatedCount += 1;
          continue;
        }
        const poDate = poDateOf.get(String(line.poId));
        const poInFy = !samePOFy || (!!poDate && fiscalYearOf(new Date(poDate)) === fy);
        for (const m of line.milestoneAllocations) {
          // Each receipt in the quarter it came in.
          for (const receipt of receiptsOf(m)) {
            if (!receipt.date) { undatedCount += 1; continue; }
            const date = receipt.date;
            if (fiscalYearOf(date) !== fy) continue;
            if (!poInFy) { otherFyPOCount += 1; continue; }
            const siteId = siteOfSOW.get(String(m.sowId)) || (invoice.plantId ? String(invoice.plantId) : undefined);
            report.add(
              String(invoice.customerId), siteId, fiscalQuarterOf(date) as Quarter,
              fx.convert(receipt.amount, invoice.currency, monthKeyOf(date)), String(invoice._id)
            );
          }
        }
      }
    }

    res.json({
      success: true,
      data: {
        fy,
        currency: fx.target,
        currencies: fx.currencies,
        conversion: fx.report(),
        undatedCount,
        ...(samePOFy ? { otherFyPOCount } : {}),
        ...(await report.finish(false)),
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
