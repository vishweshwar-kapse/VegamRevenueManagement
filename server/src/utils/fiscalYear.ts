/** Fiscal year labels look like "FY26-27" (April 2026 – March 2027). */
export const FY_PATTERN = /^FY\d{2}-\d{2}$/;

/**
 * Date range covered by a fiscal year, as [start, end) in UTC.
 * Dates entered in the app are stored as UTC midnight ("YYYY-MM-DD"), so UTC
 * boundaries keep 31 March and 1 April on the correct side.
 */
export const FISCAL_QUARTERS = ['q1', 'q2', 'q3', 'q4'] as const;
export type FiscalQuarter = (typeof FISCAL_QUARTERS)[number];

const fyLabel = (startYear: number) =>
  `FY${String(startYear).slice(-2)}-${String(startYear + 1).slice(-2)}`;

/** Fiscal year a date falls in (UTC), e.g. 30 Oct 2026 → "FY26-27". */
export function fiscalYearOf(date: Date): string {
  const month = date.getUTCMonth() + 1;
  return fyLabel(month >= 4 ? date.getUTCFullYear() : date.getUTCFullYear() - 1);
}

/** Fiscal quarter a date falls in (UTC): Apr–Jun = q1 … Jan–Mar = q4. */
export function fiscalQuarterOf(date: Date): FiscalQuarter {
  return FISCAL_QUARTERS[Math.floor(((date.getUTCMonth() + 9) % 12) / 3)];
}

/** Returns the last Friday of the UTC month containing date. */
export function lastFridayOfMonth(date: Date): Date {
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
  const daysSinceFriday = (lastDay.getUTCDay() + 2) % 7;
  lastDay.setUTCDate(lastDay.getUTCDate() - daysSinceFriday);
  return lastDay;
}

export function fyDateRangeUTC(fy: string): { start: Date; end: Date } {
  const startYY = parseInt(fy.replace('FY', '').split('-')[0], 10);
  const startYear = startYY < 50 ? 2000 + startYY : 1900 + startYY;
  return {
    start: new Date(Date.UTC(startYear, 3, 1)),
    end: new Date(Date.UTC(startYear + 1, 3, 1)),
  };
}

const dayKey = (date: Date) => date.toISOString().slice(0, 10);
const monthKey = (date: Date) => date.toISOString().slice(0, 7);
const dayLabel = (date: Date) =>
  date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
const monthOnlyLabel = (date: Date) =>
  date.toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });

/**
 * Realization can never come before recognition (recognition being the last Friday
 * of its month). A realization in an earlier month is an error. One earlier in the
 * same month is moved to the recognition date: screens that pick realization as a
 * month send the 1st of that month. Returns the realization date to store, or the
 * problem.
 */
export function realizationOnOrAfterRecognition(
  recognition: Date,
  realization: Date,
  what = 'a milestone',
): { date: Date } | { error: string } {
  if (monthKey(realization) < monthKey(recognition)) {
    return { error: `The realization date (${monthOnlyLabel(realization)}) cannot be before the recognition date (${dayLabel(recognition)}) for ${what}` };
  }
  return { date: dayKey(realization) < dayKey(recognition) ? new Date(recognition) : realization };
}

/** A receipt cannot be dated before its milestone's recognition date. */
export function receiptBeforeRecognition(recognition: Date, received: Date, what = 'a milestone'): string | null {
  return dayKey(received) < dayKey(recognition)
    ? `A receipt dated ${dayLabel(received)} cannot be before the recognition date (${dayLabel(recognition)}) of ${what}`
    : null;
}
