import { FISCAL_QUARTERS, FiscalQuarter, fiscalQuarterOf, fiscalYearOf } from '../utils/fiscalYear';

/**
 * Forecast carry-over: amounts planned in a fiscal year that has already ended,
 * and that were never signed by a PO, roll forward into the current quarter of
 * the current fiscal year. Nothing is stored — the stored distributions stay the
 * original plan and this view is computed whenever a FY is displayed.
 *
 * Signed (PO-confirmed) value is matched against the plan oldest quarter first,
 * so a PO always reduces the earliest outstanding projection.
 */

type DistributionLike = { fy: string; q1: number; q2: number; q3: number; q4: number };
type ForecastLike = { distributions?: DistributionLike[]; signedValue?: number };

export interface FyQuarterView {
  planned: number;    // originally planned in this quarter
  signed: number;     // PO-confirmed share of the plan
  projected: number;  // still expected in this quarter (incl. carried-in amounts)
}

export interface ForecastFyView {
  fy: string;
  planned: number;          // originally planned in this FY
  signed: number;
  projected: number;        // still expected in this FY (incl. carried-in amounts)
  carriedIn: number;        // unsigned amounts from ended FYs landing in this FY
  carriedInFrom: string[];  // which FYs they came from
  carriedInQuarter?: FiscalQuarter;
  carriedOut: number;       // unsigned amounts of this (ended) FY moved forward
  carriedOutTo?: string;
  quarters: Record<FiscalQuarter, FyQuarterView>;
}

export function buildForecastFyView(forecast: ForecastLike, fy: string, now: Date = new Date()): ForecastFyView {
  const currentFY = fiscalYearOf(now);
  const currentQuarter = fiscalQuarterOf(now);

  const quarters = Object.fromEntries(
    FISCAL_QUARTERS.map((q) => [q, { planned: 0, signed: 0, projected: 0 }])
  ) as Record<FiscalQuarter, FyQuarterView>;
  const view: ForecastFyView = {
    fy, planned: 0, signed: 0, projected: 0,
    carriedIn: 0, carriedInFrom: [], carriedOut: 0, quarters,
  };

  // Match the signed value against the plan, oldest quarter first.
  let unmatchedSigned = Math.max(forecast.signedValue || 0, 0);
  const distributions = [...(forecast.distributions || [])].sort((a, b) => a.fy.localeCompare(b.fy));

  for (const d of distributions) {
    for (const q of FISCAL_QUARTERS) {
      const amount = Math.max(Number(d[q]) || 0, 0);
      const signed = Math.min(amount, unmatchedSigned);
      unmatchedSigned -= signed;
      const unsigned = amount - signed;
      const ended = d.fy < currentFY;

      if (d.fy === fy) {
        quarters[q].planned += amount;
        quarters[q].signed += signed;
        if (ended) view.carriedOut += unsigned;
        else quarters[q].projected += unsigned;
      } else if (fy === currentFY && ended && unsigned > 0) {
        view.carriedIn += unsigned;
        if (!view.carriedInFrom.includes(d.fy)) view.carriedInFrom.push(d.fy);
      }
    }
  }

  if (view.carriedIn > 0) {
    quarters[currentQuarter].projected += view.carriedIn;
    view.carriedInQuarter = currentQuarter;
  }
  if (view.carriedOut > 0) view.carriedOutTo = currentFY;

  for (const q of FISCAL_QUARTERS) {
    view.planned += quarters[q].planned;
    view.signed += quarters[q].signed;
    view.projected += quarters[q].projected;
  }
  return view;
}

/**
 * Mongo filter for forecasts that belong in a FY view: those whose primary FY is
 * the FY, plus — for the current FY — any forecast with unsigned amounts planned
 * in an earlier FY (candidates for carry-over; confirm with the computed view).
 */
export function forecastFyFilter(fy: string, now: Date = new Date()): Record<string, unknown> {
  if (fy !== fiscalYearOf(now)) return { fy };
  return {
    $or: [
      { fy },
      { 'distributions.fy': { $lt: fy }, projectedValue: { $gt: 0 } },
    ],
  };
}

/** True when a forecast should be listed under the FY: primary FY match or something carried in. */
export function belongsToFy(forecast: { fy: string }, view: ForecastFyView): boolean {
  return forecast.fy === view.fy || view.carriedIn > 0;
}
