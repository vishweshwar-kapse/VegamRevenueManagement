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
import { createCurrencyConverter, CurrencyConverter, monthKeyOf, monthLabel } from '../services/currencyConversion';
import { overdueState, receiptsOf } from '../services/receipts';
import { currentSOWStatus } from '../services/forecastMilestoneBreakdown';
import StatusActivity from '../models/StatusActivity';
import AlertTracking, { AlertTrackingStatus } from '../models/AlertTracking';
import { findCurrencyMismatches } from '../services/currencyRules';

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

interface AlertTrackingView {
  status: AlertTrackingStatus;
  reopened: boolean;          // was Closed, but a record it did not cover has come up
  comments: { id: string; text: string; byName?: string; at: Date }[];
  updatedAt?: Date;
  updatedByName?: string;
}

const nameOf = (user: unknown) =>
  user && typeof user === 'object' && 'name' in user ? String((user as { name: unknown }).name) : undefined;

function trackingView(tracking: any, items: string[]): AlertTrackingView {
  if (!tracking) return { status: 'open', reopened: false, comments: [] };
  const known = new Set<string>(tracking.items || []);
  const reopened = tracking.status === 'closed' && items.some((item) => !known.has(item));
  return {
    status: reopened ? 'open' : tracking.status,
    reopened,
    comments: (tracking.comments || []).map((comment: any) => ({
      id: String(comment._id),
      text: comment.text,
      byName: nameOf(comment.by),
      at: comment.at,
    })),
    updatedAt: tracking.updatedAt,
    updatedByName: nameOf(tracking.updatedBy),
  };
}

const ALERT_STATUSES: AlertTrackingStatus[] = ['open', 'in_progress', 'closed'];

// Set an Action Required alert's status and/or add a comment to it.
// Body: { status?, comment?, items? } — items are the records the alert covers now,
// kept with the status so that a Closed alert opens again when a new one comes up.
router.put('/alerts/:key', async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const key = String(req.params.key || '');
    const { status, comment, items } = req.body || {};
    if (!/^[A-Za-z0-9@:_-]{1,120}$/.test(key)) {
      res.status(400).json({ success: false, message: 'Unknown alert' });
      return;
    }
    // Site-limited users keep their own statuses (key ends with @their id).
    const scope = key.includes('@') ? key.slice(key.indexOf('@') + 1) : '';
    if (scope && scope !== String(req.user!._id)) {
      res.status(403).json({ success: false, message: 'This alert belongs to another user' });
      return;
    }
    if (status !== undefined && !ALERT_STATUSES.includes(status)) {
      res.status(400).json({ success: false, message: 'Status must be Open, In Progress or Closed' });
      return;
    }
    const text = typeof comment === 'string' ? comment.trim() : '';
    if (comment !== undefined && (!text || text.length > 2000)) {
      res.status(400).json({ success: false, message: 'A comment needs 1 to 2000 characters' });
      return;
    }
    if (status === undefined && !text) {
      res.status(400).json({ success: false, message: 'Give a status or a comment' });
      return;
    }

    const tracking = await AlertTracking.findOne({ key }) || new AlertTracking({ key });
    if (status !== undefined) {
      tracking.status = status;
      if (Array.isArray(items)) tracking.items = items.map(String).slice(0, 1000);
    }
    if (text) tracking.comments.push({ text, by: req.user!._id as mongoose.Types.ObjectId, at: new Date() });
    tracking.updatedBy = req.user!._id as mongoose.Types.ObjectId;
    await tracking.save();
    await tracking.populate('comments.by updatedBy', 'name');
    res.json({ success: true, data: trackingView(tracking.toObject(), tracking.items) });
  } catch (error) {
    next(error);
  }
});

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
    // Revenue expected to be recognized in the FY, each amount at its latest stage
    // and counted once:
    //  - SoW milestones of SoWs that are not cancelled and whose forecast is not
    //    cancelled, at the SoW milestone's recognition date;
    //  - forecast milestone amounts not yet taken up by such a SoW milestone, at the
    //    forecast's recognition date. Cancelled forecasts are left out, and so are
    //    forecast milestones mapped to a cancelled SoW;
    //  - forecasts saved before revenue entries existed: their quarterly plan, unless
    //    a SoW already stands for them.
    // Each amount is converted at the rate of its recognition month.
    const outlookForecasts = allForecasts.filter((f) => f.status !== 'forecast_cancelled');
    const outlookSows = await SOW.find({ isActive: true, ...siteFilter })
      .select('forecastId status signedValue currency milestones').lean();
    const forecastCurrencyOf = new Map(allForecasts.map((f) => [String(f._id), f.currency]));
    const cancelledForecastIds = new Set(allForecasts
      .filter((f) => f.status === 'forecast_cancelled')
      .map((f) => String(f._id)));
    // Every SoW, PO and invoice sits under a forecast, so the tile counts forecasts.
    const outlookForecastIds = new Set<string>();

    const qTotals = { q1: 0, q2: 0, q3: 0, q4: 0 };
    const addOutlook = (amount: number, currency: string | undefined, date: Date | string) => {
      const when = new Date(date);
      qTotals[fiscalQuarterOf(when)] += fx.convert(amount, currency, monthKeyOf(when));
    };
    const coveredBySow = new Map<string, number>();      // forecast milestone → SoW amounts
    const cancelledMilestones = new Set<string>();         // forecast milestones on a cancelled SoW
    const forecastsWithSow = new Set<string>();
    for (const sow of outlookSows) {
      const cancelled = currentSOWStatus(sow as any) === 'cancelled'
        || (!!sow.forecastId && cancelledForecastIds.has(String(sow.forecastId)));
      if (!cancelled && sow.forecastId) forecastsWithSow.add(String(sow.forecastId));
      for (const m of sow.milestones || []) {
        const key = sow.forecastId && m.forecastMilestoneId ? `${sow.forecastId}:${m.forecastMilestoneId}` : undefined;
        if (cancelled) {
          if (key) cancelledMilestones.add(key);
          continue;
        }
        const amount = Number(m.amount) || 0;
        if (key) coveredBySow.set(key, (coveredBySow.get(key) || 0) + amount);
        if (amount <= 0 || !m.recognitionDate || !inFy(m.recognitionDate)) continue;
        addOutlook(amount, sow.currency || (sow.forecastId ? forecastCurrencyOf.get(String(sow.forecastId)) : undefined), m.recognitionDate);
        if (sow.forecastId) outlookForecastIds.add(String(sow.forecastId));
      }
    }

    for (const forecast of outlookForecasts) {
      if (forecast.revenueEntries?.length) {
        for (const entry of forecast.revenueEntries) {
          const key = entry.milestoneId ? `${forecast._id}:${entry.milestoneId}` : undefined;
          if (key && cancelledMilestones.has(key)) continue;
          const open = (Number(entry.amount) || 0) - (key ? coveredBySow.get(key) || 0 : 0);
          if (open <= 0.005 || !inFy(entry.recognitionDate)) continue;
          addOutlook(open, forecast.currency, entry.recognitionDate);
          outlookForecastIds.add(String(forecast._id));
        }
      } else if (!forecastsWithSow.has(String(forecast._id))) {
        const plan = (forecast.distributions || []).find((d) => d.fy === fy);
        for (const q of FISCAL_QUARTERS) {
          qTotals[q] += fx.convertQuarter(Number(plan?.[q]) || 0, forecast.currency, fy, q);
          if (Number(plan?.[q]) > 0) outlookForecastIds.add(String(forecast._id));
        }
      }
    }
    const outlookForecastCount = outlookForecastIds.size;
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
    // The part still to be received (excluding tax) of invoices past their expected
    // (payment due) date, where that date is in the FY: nothing received, or partly
    // paid. Converted at the current month's rate.
    const now = new Date();
    const thisMonth = monthKeyOf(now);
    const isOverdue = (inv: (typeof invoices)[number]) => overdueState(inv).isOverdue;
    const unpaidOf = (inv: (typeof invoices)[number]) =>
      Math.max((Number(inv.invoiceValue) || 0) - (Number(inv.realizedAmount) || 0), 0);
    const overdueInvoices = invoices.filter((inv) => isOverdue(inv) && inFy(inv.payByDate));
    const overdueReceivables = overdueInvoices.reduce(
      (s, inv) => s + fx.convert(unpaidOf(inv), inv.currency, thisMonth), 0);

    // ── Tile 3 · Outstanding (Invoiced, excl. Overdue) ────────────────────────
    // Invoiced amounts (excluding tax) not yet received, for SoW milestones whose
    // recognition date falls in the FY, converted at the rate of the recognition month.
    // Overdue invoices (past due date, unpaid in whole or in part) are left out: tile 4 covers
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
    // Receipts whose received date is in the FY, on a PO whose PO date is also in
    // the FY, each converted at the rate of the month it came in. Receipts without a
    // date (older invoices) are left out and counted in undatedReceipts; receipts in
    // the FY on a PO dated in another FY are counted in otherFyPOReceipts.
    const invoicePOIds = new Set<string>();
    for (const inv of invoices) for (const line of inv.lineItems || []) if (line.poId) invoicePOIds.add(String(line.poId));
    const invoicePODates = invoicePOIds.size
      ? await PO.find({ _id: { $in: [...invoicePOIds] } }).select('poDate').lean()
      : [];
    const poDateOf = new Map(invoicePODates.map((po) => [String(po._id), po.poDate]));
    let revenueRealized = 0;
    let undatedReceiptCount = 0;
    let otherFyPOReceiptCount = 0;
    const realizedInvoiceIds = new Set<string>();
    for (const inv of invoices) {
      for (const line of inv.lineItems || []) {
        if (!line.milestoneAllocations?.length) {
          if ((Number(line.receivedAmount) || 0) > 0) undatedReceiptCount += 1;
          continue;
        }
        const poInFy = inFy(poDateOf.get(String(line.poId)));
        for (const m of line.milestoneAllocations) {
          for (const receipt of receiptsOf(m)) {
            if (!receipt.date) { undatedReceiptCount += 1; continue; }
            if (!inFy(receipt.date)) continue;
            if (!poInFy) { otherFyPOReceiptCount += 1; continue; }
            revenueRealized += fx.convert(receipt.amount, inv.currency, monthKeyOf(receipt.date));
            realizedInvoiceIds.add(String(inv._id));
          }
        }
      }
    }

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
    // Each alert has a stable key, so users can keep a status and comments against it, and
    // the records it covers (items), so a Closed alert opens again when a new one comes up.
    // Users limited to some sites keep their own statuses, as they see other figures.
    const keyScope = isForecastUser ? `@${req.user!._id}` : '';
    const alerts: {
      key: string; items: string[];
      severity: string; message: string; count: number; link?: string; owner?: string; action?: string;
      tracking?: AlertTrackingView;
    }[] = [];

    const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
    const money = (amount: number) =>
      `${fx.target} ${Math.round(amount).toLocaleString('en-US')}`;
    const outstandingOf = (inv: (typeof invoices)[number]) =>
      Math.max((Number(inv.invoiceValue) || 0) - (Number(inv.realizedAmount) || 0), 0);

    // Overdue invoices, whatever their FY: past the pay-by date with something still
    // to receive, partly paid ones included. Amounts at the current month's rate.
    const lateInvoices = invoices.filter((inv) => overdueState(inv).isOverdue);
    if (lateInvoices.length > 0) {
      const partlyPaid = lateInvoices.filter((inv) => (Number(inv.realizedAmount) || 0) > 0.005).length;
      const lateAmount = lateInvoices.reduce((s, inv) => s + fx.convert(outstandingOf(inv), inv.currency, thisMonth), 0);
      alerts.push({
        key: `overdue-invoices${keyScope}`,
        items: lateInvoices.map((inv) => String(inv._id)),
        severity: 'critical',
        message: `${plural(lateInvoices.length, 'invoice')} overdue${partlyPaid ? ` (${partlyPaid} partly paid)` : ''}: ${money(lateAmount)} still to be received`,
        count: lateInvoices.length,
        link: '/invoices?status=overdue',
        owner: 'Account Manager',
        action: 'Follow up with the customer for payment and record each receipt with its date on the invoice',
      });
    }

    // Issued invoices whose pay-by (expected realization) date is in the next 14 days.
    const UPCOMING_DAYS = 14;
    const startOfToday = new Date(now);
    startOfToday.setUTCHours(0, 0, 0, 0);
    const upcomingEnd = new Date(startOfToday.getTime() + (UPCOMING_DAYS + 1) * 24 * 60 * 60 * 1000);
    const dueSoon = invoices.filter((inv) =>
      ['issued', 'partial'].includes(inv.status)
      && !!inv.payByDate
      && new Date(inv.payByDate) >= startOfToday
      && new Date(inv.payByDate) < upcomingEnd
      && outstandingOf(inv) > 0.005);
    if (dueSoon.length > 0) {
      const dueAmount = dueSoon.reduce((s, inv) => s + fx.convert(outstandingOf(inv), inv.currency, thisMonth), 0);
      alerts.push({
        key: `invoices-due-soon${keyScope}`,
        items: dueSoon.map((inv) => String(inv._id)),
        severity: 'info',
        message: `${plural(dueSoon.length, 'issued invoice')} due for payment in the next ${UPCOMING_DAYS} days: ${money(dueAmount)} expected`,
        count: dueSoon.length,
        link: `/invoices?due=${UPCOMING_DAYS}`,
        owner: 'Account Manager',
        action: 'Remind the customer of the pay-by date',
      });
    }

    const draftInvoiceIds = (await Invoice.find({
      isActive: true,
      status: 'draft',
      ...siteFilter,
    }).select('_id').lean()).map((inv) => String(inv._id));
    const draftInvoiceCount = draftInvoiceIds.length;
    if (draftInvoiceCount > 0) {
      alerts.push({
        key: `draft-invoices${keyScope}`,
        items: draftInvoiceIds,
        severity: 'warning',
        message: `${draftInvoiceCount} draft invoice${draftInvoiceCount > 1 ? 's' : ''} pending issue`,
        count: draftInvoiceCount,
        link: '/invoices?status=draft',
      });
    }

    // Forecasts, SoWs, POs and invoices cancelled in the last 30 days that are still
    // cancelled, one line for each kind.
    const CANCELLED_DAYS = 30;
    const cancelledSince = new Date(startOfToday.getTime() - CANCELLED_DAYS * 24 * 60 * 60 * 1000);
    const cancellations = await StatusActivity.find({
      entityType: { $in: ['forecast', 'sow', 'po', 'invoice'] },
      newStatus: { $in: ['cancelled', 'forecast_cancelled'] },
      changedAt: { $gte: cancelledSince },
      ...siteFilter,
    }).select('entityType entityId').lean();
    const cancelledKinds = [
      { type: 'forecast', model: Forecast as any, status: 'forecast_cancelled', noun: 'forecast', link: '/forecast?status=forecast_cancelled', number: 'forecastId',
        action: 'Its amounts are left out of Revenue Outlook and Cashflow. Reopen it if it was cancelled by mistake' },
      { type: 'sow', model: SOW as any, status: 'cancelled', noun: 'SoW', link: '/sow?status=cancelled', number: 'sowId',
        action: 'Its milestones are left out of Revenue Outlook and Cashflow, and its POs were cancelled with it' },
      { type: 'po', model: PO as any, status: 'cancelled', noun: 'PO', link: '/po?status=cancelled', number: 'poNumber',
        action: 'Its amounts are left out of Revenue Recognized. Raise a new PO if the work goes ahead' },
      { type: 'invoice', model: Invoice as any, status: 'cancelled', noun: 'invoice', link: '/invoices?status=cancelled', number: 'invoiceNumber',
        action: 'Raise a new invoice if its milestones are still to be billed' },
    ] as const;
    for (const kind of cancelledKinds) {
      const ids = [...new Set(cancellations.filter((c) => c.entityType === kind.type).map((c) => String(c.entityId)))];
      if (ids.length === 0) continue;
      const stillCancelled: Record<string, any>[] = await kind.model.find({
        _id: { $in: ids },
        isActive: true,
        status: kind.status,
      }).select(kind.number).lean();
      if (stillCancelled.length === 0) continue;
      const numbers = stillCancelled.map((record) => record[kind.number]).filter(Boolean);
      const shown = numbers.slice(0, 5).join(', ') + (numbers.length > 5 ? `, and ${numbers.length - 5} more` : '');
      alerts.push({
        key: `cancelled-${kind.type}${keyScope}`,
        items: stillCancelled.map((record) => String(record._id)),
        severity: 'warning',
        message: `${plural(stillCancelled.length, kind.noun)} cancelled in the last ${CANCELLED_DAYS} days: ${shown}`,
        count: stillCancelled.length,
        link: kind.link,
        action: kind.action,
      });
    }

    // A forecast, its SoWs, their POs and the POs' invoices must all share one currency.
    const currencyMismatches = await findCurrencyMismatches(siteFilter);
    if (currencyMismatches.length > 0) {
      const shown = currencyMismatches.slice(0, 3).map((m) => m.label).join('; ')
        + (currencyMismatches.length > 3 ? `; and ${currencyMismatches.length - 3} more` : '');
      alerts.push({
        key: `currency-mismatch${keyScope}`,
        items: currencyMismatches.map((m) => m.label),
        severity: 'critical',
        message: `${currencyMismatches.length} currency mismatch${currencyMismatches.length === 1 ? '' : 'es'}: ${shown}`,
        count: currencyMismatches.length,
        owner: 'Finance Admin',
        action: 'A forecast, its SoWs, their POs and invoices must share one currency. Change the currency on the forecast or SoW (only possible before a PO is linked), or link the record to one in the same currency',
      });
    }

    // The tiles' own conversion notes, before the outlook below adds its months.
    const tileConversion = fx.report();

    // Months shown on the dashboard (this FY's tiles, and the cashflow outlook's
    // default 6 months back and ahead) that have an amount but no rate of their own.
    await buildCashflowOutlook('past', 6, fx, siteFilter);
    await buildCashflowOutlook('next', 6, fx, siteFilter);
    for (const gap of fx.rateGaps()) {
      const usedKeys = [...new Set(gap.pairs.map((p) => p.usedKey))];
      const pairs = gap.pairs.map((p) => p.pair).join(', ');
      const effect = usedKeys.length === 1 && usedKeys[0]
        ? `its amounts use the ${monthLabel(usedKeys[0])} rate`
        : usedKeys.every((k) => k === null)
          ? 'its amounts in these currencies are left out'
          : `its amounts use an earlier month's rate, or are left out where there is none`;
      alerts.push({
        key: `rate-gap-${gap.key}${keyScope}`,
        items: gap.pairs.map((p) => p.pair),
        severity: 'warning',
        message: `No conversion rate for ${monthLabel(gap.key)} (${pairs}): ${effect}`,
        count: gap.pairs.length,
        link: '/admin/currency-rates',
        owner: 'Finance Admin',
        action: `Enter the ${monthLabel(gap.key)} rate in Currency Rates`,
      });
    }

    // Status and comments kept against each alert; Closed ones go to the end.
    const trackings = await AlertTracking.find({ key: { $in: alerts.map((alert) => alert.key) } })
      .populate('comments.by updatedBy', 'name').lean();
    const trackingByKey = new Map(trackings.map((tracking) => [tracking.key, tracking]));
    for (const alert of alerts) alert.tracking = trackingView(trackingByKey.get(alert.key), alert.items);
    alerts.sort((a, b) => Number(a.tracking?.status === 'closed') - Number(b.tracking?.status === 'closed'));

    res.json({
      success: true,
      data: {
        fy,
        currency: fx.target,
        currencies: fx.currencies,
        conversion: tileConversion,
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
          realizedInvoices: realizedInvoiceIds.size,
          undatedReceipts: undatedReceiptCount,
          otherFyPOReceipts: otherFyPOReceiptCount,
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

/** The months, amounts and counts of the cashflow outlook (see GET /cashflow). */
async function buildCashflowOutlook(
  direction: 'past' | 'next',
  count: number,
  fx: CurrencyConverter,
  siteFilter: Record<string, unknown>,
) {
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

  // Receipts entered in the invoice drawer, at their received date (both directions).
  {
    for (const inv of invoices) {
      for (const line of inv.lineItems || []) {
        if (!line.milestoneAllocations?.length) {
          if ((Number(line.receivedAmount) || 0) > 0) undatedReceipts += 1;
          continue;
        }
        for (const m of line.milestoneAllocations) {
          // Each receipt in the month it came in.
          for (const receipt of receiptsOf(m)) {
            if (!receipt.date) { undatedReceipts += 1; continue; }
            if (add(receipt.amount, inv.currency, receipt.date)) itemCount += 1;
          }
        }
      }
    }
  }
  if (direction === 'next') {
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

  const months = keys.map((key) => ({ key, amount: toCents(buckets.get(key)!) }));
  return {
    months,
    total: toCents(months.reduce((sum, m) => sum + m.amount, 0)),
    itemCount,
    undatedReceipts,
  };
}

/**
 * Cashflow outlook by month.
 *   past: actual receipts (invoice received amounts, by received date) for the
 *         N months ending with the current month.
 *   next: for the N months starting with the current month, each amount at the date
 *         the cash comes in:
 *           - what has been received (entered in the invoice drawer), at its received
 *             date, so this month's receipts are included;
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

    const outlook = await buildCashflowOutlook(direction, count, fx, siteFilter);
    res.json({
      success: true,
      data: {
        direction,
        ...outlook,
        currency: fx.target,
        conversion: fx.report(),
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
