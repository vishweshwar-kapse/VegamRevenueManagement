import mongoose from 'mongoose';
import { NextFunction, Request, Response } from 'express';
import Forecast, { ForecastStatus } from '../models/Forecast';
import { ForecastMilestoneStatus, buildMilestoneStatusSummaries } from './forecastMilestoneBreakdown';
import { recordStatusChange } from './statusActivity';

/**
 * A Forecast's status follows where its milestone amounts are today:
 *  - Forecast Projected: every amount is still at the Forecast or SoW stage;
 *  - FC Partial Projected / Signed: some amounts are on a PO or invoice, some are not;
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

/**
 * Mount before the Forecast, SoW, PO and invoice routers: once a change succeeds, and
 * before its response is sent, Forecast statuses are brought in line with it.
 */
export function syncForecastStatusesAfterWrite(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'GET') {
    next();
    return;
  }
  const send = res.json.bind(res);
  res.json = ((body?: any) => {
    if (res.statusCode >= 400 || body?.success === false) return send(body);
    const changedBy = (req as Request & { user?: { _id?: mongoose.Types.ObjectId } }).user?._id;
    syncForecastStatuses({ changedBy })
      .catch((error) => console.error('Forecast status sync failed:', error))
      .finally(() => send(body));
    return res;
  }) as Response['json'];
  next();
}
