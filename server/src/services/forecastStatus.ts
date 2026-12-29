import mongoose from 'mongoose';
import { NextFunction, Request, Response } from 'express';
import Forecast, { ForecastStatus } from '../models/Forecast';
import SOW from '../models/SOW';
import PO from '../models/PO';
import Invoice from '../models/Invoice';
import { ForecastMilestoneStatus, buildMilestoneStatusSummaries } from './forecastMilestoneBreakdown';
import { recordStatusChange } from './statusActivity';

/**
 * A Forecast's status follows where its milestone amounts are today:
 *  - Forecast Projected: every amount is still at the Forecast or SoW stage;
 *  - FC Projected / Signed: some amounts are on a PO or invoice, some are not;
 *  - Forecast Signed: every amount is on a PO or invoice.
 * A milestone split between stages counts in both. A Draft SoW counts as Forecast, and
 * milestones of a cancelled SoW are left out. Forecast Cancelled is only ever set by a
 * user, and the status is never changed automatically while it is cancelled.
 */
export function statusFromMilestones(summary: ForecastMilestoneStatus): ForecastStatus {
  const projected = !!(summary.forecast || summary.sow);
  const signed = !!(summary.po || summary.invoiced || summary.received);
  if (signed && projected) return 'fc_partial_projected_signed';
  if (signed) return 'forecast_signed';
  return 'forecast_projected';
}

/**
 * Brings the status of each Forecast that is not cancelled in line with its milestones
 * (all Forecasts, or only those given). Forecasts saved before milestones existed keep
 * the status they have. Returns the status of each Forecast checked.
 */
export async function syncForecastStatuses(options: {
  forecastIds?: string[];
  changedBy?: mongoose.Types.ObjectId;
  record?: boolean;          // log each change in the status activity (default true)
} = {}): Promise<Map<string, ForecastStatus>> {
  const filter: Record<string, unknown> = {
    isActive: true,
    status: { $ne: 'forecast_cancelled' },
    'revenueEntries.0': { $exists: true },
  };
  if (options.forecastIds) filter._id = { $in: options.forecastIds };
  const forecasts = await Forecast.find(filter).select('status customerId plantId').lean();
  const result = new Map<string, ForecastStatus>();
  if (!forecasts.length) return result;

  const summaries = await buildMilestoneStatusSummaries(forecasts.map((forecast) => String(forecast._id)));
  for (const forecast of forecasts) {
    const id = String(forecast._id);
    const status = statusFromMilestones(summaries[id] || {});
    result.set(id, status);
    if (status === forecast.status) continue;
    // Only if it is still not cancelled: a user may have cancelled it meanwhile.
    const updated = await Forecast.updateOne(
      { _id: forecast._id, status: forecast.status },
      { $set: { status } },
    );
    if (!updated.modifiedCount || options.record === false) continue;
    await recordStatusChange({
      entityType: 'forecast',
      entity: { ...forecast, status },
      previousStatus: forecast.status,
      changedBy: options.changedBy,
      source: 'system',
      remarks: 'Status follows the stage of the Forecast milestones',
    });
  }
  return result;
}

type RecordKind = 'forecast' | 'sow' | 'po' | 'invoice';
type Refs = Record<RecordKind, Set<string>>;

const emptyRefs = (): Refs => ({ forecast: new Set(), sow: new Set(), po: new Set(), invoice: new Set() });
const idOf = (value: unknown): string | undefined => {
  const id = value && typeof value === 'object' && '_id' in value ? (value as { _id: unknown })._id : value;
  return id && mongoose.isValidObjectId(id) ? String(id) : undefined;
};
const addId = (set: Set<string>, value: unknown) => {
  const id = idOf(value);
  if (id) set.add(id);
};

/** The records a request body or response names, by the links each kind of record holds. */
function collectRefs(refs: Refs, kind: RecordKind, data: any, withOwnId: boolean): void {
  for (const record of Array.isArray(data) ? data : [data]) {
    if (!record || typeof record !== 'object') continue;
    if (withOwnId) addId(refs[kind], record._id);
    addId(refs.forecast, record.forecastId);
    for (const allocation of Array.isArray(record.allocations) ? record.allocations : []) {
      addId(refs.sow, allocation?.sowId);
    }
    for (const line of Array.isArray(record.lineItems) ? record.lineItems : []) {
      addId(refs.po, line?.poId);
      for (const item of Array.isArray(line?.milestoneAllocations) ? line.milestoneAllocations : []) {
        addId(refs.sow, item?.sowId);
      }
    }
  }
}

/** The Forecasts above the given records: invoice → PO → SoW → Forecast. */
async function forecastsAbove(refs: Refs): Promise<Set<string>> {
  const forecastIds = new Set(refs.forecast);
  const sowIds = new Set(refs.sow);
  const poIds = new Set(refs.po);
  if (refs.invoice.size) {
    const invoices = await Invoice.find({ _id: { $in: [...refs.invoice] } })
      .select('lineItems.poId lineItems.milestoneAllocations.sowId').lean();
    for (const invoice of invoices) {
      for (const line of invoice.lineItems || []) {
        addId(poIds, line.poId);
        for (const item of line.milestoneAllocations || []) addId(sowIds, item.sowId);
      }
    }
  }
  if (poIds.size) {
    const pos = await PO.find({ _id: { $in: [...poIds] } }).select('allocations.sowId').lean();
    for (const po of pos) for (const allocation of po.allocations || []) addId(sowIds, allocation.sowId);
  }
  if (sowIds.size) {
    const sows = await SOW.find({ _id: { $in: [...sowIds] } }).select('forecastId').lean();
    for (const sow of sows) addId(forecastIds, sow.forecastId);
  }
  return forecastIds;
}

/**
 * Mount before the Forecast, SoW, PO and invoice routers: once a change succeeds, and
 * before its response is sent, the statuses of the Forecasts it touches are brought in
 * line with it. Those are found from the record in the path and the request, as they
 * were before the change (a SoW moved to another Forecast still updates the old one),
 * and from the saved record in the response. If none can be found, all are checked.
 */
export function syncForecastStatusesAfterWrite(kind: RecordKind) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // Reads, including POST /milestone-status, change nothing.
    if (req.method === 'GET' || req.path.startsWith('/milestone-status')) {
      next();
      return;
    }
    let before = new Set<string>();
    try {
      const refs = emptyRefs();
      addId(refs[kind], req.path.split('/')[1]);
      collectRefs(refs, kind, req.body, false);
      before = await forecastsAbove(refs);
    } catch (error) {
      console.error('Forecast status sync failed:', error);
    }

    const send = res.json.bind(res);
    res.json = ((body?: any) => {
      if (res.statusCode >= 400 || body?.success === false) return send(body);
      const changedBy = (req as Request & { user?: { _id?: mongoose.Types.ObjectId } }).user?._id;
      (async () => {
        const refs = emptyRefs();
        collectRefs(refs, kind, body?.data, true);
        const touched = new Set([...before, ...await forecastsAbove(refs)]);
        await syncForecastStatuses({ changedBy, forecastIds: touched.size ? [...touched] : undefined });
      })()
        .catch((error) => console.error('Forecast status sync failed:', error))
        .finally(() => send(body));
      return res;
    }) as Response['json'];
    next();
  };
}
