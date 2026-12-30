import { fmt } from '@/utils/format';

export interface CurrencyTotal {
  currency: string;
  amount: number;
}

/** Totals kept apart per currency, never converted; largest first. */
export function sumByCurrency<T>(
  items: T[],
  currencyOf: (item: T) => string | undefined,
  amountOf: (item: T) => number,
): CurrencyTotal[] {
  const totals = new Map<string, number>();
  for (const item of items) {
    const currency = currencyOf(item) || '—';
    totals.set(currency, (totals.get(currency) || 0) + (Number(amountOf(item)) || 0));
  }
  return [...totals].map(([currency, amount]) => ({ currency, amount }))
    .sort((a, b) => b.amount - a.amount);
}

/** One line per currency, e.g. "EUR 100,000" then "USD 50,000"; "0" when there is nothing. */
export function CurrencyAmounts({ totals, color, fontSize }: {
  totals: CurrencyTotal[];
  color?: string;
  fontSize: number;
}) {
  if (totals.length === 0) return <div style={{ fontSize, color }}>0</div>;
  return (
    <div>
      {totals.map(({ currency, amount }) => (
        <div key={currency} style={{ fontSize, color, lineHeight: 1.3, whiteSpace: 'nowrap' }}>
          {fmt(amount, currency)}
        </div>
      ))}
    </div>
  );
}
