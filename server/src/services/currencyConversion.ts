import CurrencyRateGrid, { IRateRow } from '../models/CurrencyRate';
import { FiscalQuarter, FISCAL_QUARTERS } from '../utils/fiscalYear';

/**
 * Converts amounts into one display currency using the admin rate grid, with the
 * same rules as the Cashflow screen:
 *  - rates[to][from] is how many `to` units one `from` unit is worth; the reverse
 *    entry is used as 1 / rate when the direct one is missing.
 *  - a month without a rate uses the latest earlier month that has one
 *    (reported in `estimated`);
 *  - with no rate at all the amount is left out (reported in `missing`).
 */

type Rates = IRateRow['rates'];

function getRate(rates: Rates | undefined, from: string, to: string): number | null {
  if (from === to) return 1;
  const direct = rates?.[to]?.[from];
  if (direct && direct > 0) return direct;
  const reverse = rates?.[from]?.[to];
  if (reverse && reverse > 0) return 1 / reverse;
  return null;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "YYYY-MM" of a date (UTC, as the app stores dates at UTC midnight). */
export const monthKeyOf = (date: Date) => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;

export const monthLabel = (key: string) => {
  const [year, month] = key.split('-').map(Number);
  return `${new Date(Date.UTC(year, month - 1, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${year}`;
};

/** The three "YYYY-MM" months of a fiscal quarter, e.g. FY26-27 q4 → 2027-01..03. */
export function fiscalQuarterMonthKeys(fy: string, quarter: FiscalQuarter): string[] {
  const startYY = parseInt(fy.replace('FY', '').split('-')[0], 10);
  const startYear = startYY < 50 ? 2000 + startYY : 1900 + startYY;
  const firstMonthIndex = 3 + FISCAL_QUARTERS.indexOf(quarter) * 3; // 0-based from Jan of startYear
  return [0, 1, 2].map((i) => {
    const m = firstMonthIndex + i;
    return `${startYear + Math.floor(m / 12)}-${pad((m % 12) + 1)}`;
  });
}

export interface CurrencyConverter {
  currencies: string[];
  target: string;
  /** Converts `amount` of `from` at the rate for month `key` ("YYYY-MM"). */
  convert: (amount: number, from: string | undefined, key: string) => number;
  /** Spreads a quarter's amount evenly over its three months, converting each. */
  convertQuarter: (amount: number, from: string | undefined, fy: string, quarter: FiscalQuarter) => number;
  report: () => { missing: string[]; estimated: string[] };
  /**
   * Months that had an amount to convert but no rate of their own, in month order:
   * each currency pair with the earlier month whose rate was used, or null when no
   * rate could be found (the amount was left out).
   */
  rateGaps: () => RateGap[];
}

export interface RateGap {
  key: string;                                        // "YYYY-MM"
  pairs: { pair: string; usedKey: string | null }[];  // e.g. "USD → INR", "2026-11"
}

export async function createCurrencyConverter(requested?: string): Promise<CurrencyConverter> {
  const grid = await CurrencyRateGrid.findOne().lean();
  const currencies = grid?.currencies?.length ? grid.currencies : ['USD'];
  const target = requested && currencies.includes(requested)
    ? requested
    : currencies.includes('USD') ? 'USD' : currencies[0];

  const rows = (grid?.rows || [])
    .map((r) => ({ key: `${r.year}-${pad(r.month)}`, rates: r.rates }))
    .sort((a, b) => a.key.localeCompare(b.key));

  const missing = new Set<string>();
  const estimated = new Map<string, Set<string>>();
  const cache = new Map<string, { rate: number; sourceKey: string } | null>();
  const gaps = new Map<string, Map<string, string | null>>(); // month → pair → month used
  const noteGap = (key: string, pair: string, usedKey: string | null) => {
    if (!gaps.has(key)) gaps.set(key, new Map());
    gaps.get(key)!.set(pair, usedKey);
  };

  const resolve = (key: string, from: string) => {
    const cacheKey = `${key}|${from}`;
    if (!cache.has(cacheKey)) {
      let found: { rate: number; sourceKey: string } | null = null;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].key > key) continue;
        const rate = getRate(rows[i].rates, from, target);
        if (rate !== null) { found = { rate, sourceKey: rows[i].key }; break; }
      }
      cache.set(cacheKey, found);
    }
    return cache.get(cacheKey)!;
  };

  const convert = (amount: number, from: string | undefined, key: string) => {
    if (!amount) return 0;
    const source = from || target;
    if (source === target) return amount;
    const pair = `${source} → ${target}`;
    const resolved = resolve(key, source);
    if (!resolved) {
      missing.add(pair);
      noteGap(key, pair, null);
      return 0;
    }
    if (resolved.sourceKey !== key) {
      noteGap(key, pair, resolved.sourceKey);
      const basis = `${pair} at the ${monthLabel(resolved.sourceKey)} rate`;
      if (!estimated.has(basis)) estimated.set(basis, new Set());
      estimated.get(basis)!.add(key);
    }
    return amount * resolved.rate;
  };

  return {
    currencies,
    target,
    convert,
    convertQuarter: (amount, from, fy, quarter) =>
      fiscalQuarterMonthKeys(fy, quarter).reduce((sum, key) => sum + convert(amount / 3, from, key), 0),
    report: () => ({
      missing: [...missing],
      estimated: [...estimated].map(([basis, months]) => `${basis} for ${[...months].sort().map(monthLabel).join(', ')}`),
    }),
    rateGaps: () => [...gaps]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, pairs]) => ({
        key,
        pairs: [...pairs].sort(([a], [b]) => a.localeCompare(b)).map(([pair, usedKey]) => ({ pair, usedKey })),
      })),
  };
}
