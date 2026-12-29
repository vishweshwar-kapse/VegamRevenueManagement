/**
 * Format a numeric value for display as a complete, grouped figure with an
 * optional currency prefix.  Used consistently across all list pages, KPI
 * strips and drawers.
 *
 * Figures are never abbreviated to K / M — finance users need the exact
 * amount.  Decimals are shown only when the value actually has them, so
 * whole amounts stay clean while invoice-level paise/cents are preserved.
 */
/** Like fmt, rounded to the nearest whole number (half away from zero): no decimals. Used on the dashboard. */
export function fmtWhole(value: number, currency?: string): string {
  const prefix = currency ? `${currency} ` : '';
  const n = Number.isFinite(value) ? value : 0;
  const rounded = Math.sign(n) * Math.round(Math.abs(n));
  return `${prefix}${rounded.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

/** Number format for amounts outside the dashboard: always two decimal places. */
export const AMOUNT_FORMAT: Intl.NumberFormatOptions = {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
};

export function fmt(value: number, currency?: string): string {
  const prefix = currency ? `${currency} ` : '';
  const n = Number.isFinite(value) ? value : 0;
  return `${prefix}${n.toLocaleString(undefined, AMOUNT_FORMAT)}`;
}
