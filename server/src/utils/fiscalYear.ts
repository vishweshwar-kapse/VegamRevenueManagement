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
