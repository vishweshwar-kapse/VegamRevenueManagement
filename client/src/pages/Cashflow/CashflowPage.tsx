import { useEffect, useMemo, useState } from 'react';
import { Button, Card, Typography, Select, Table, Row, Col, Statistic, Empty, Tooltip, InputNumber, Popover, Space, message } from 'antd';
import { CaretDownOutlined, CaretRightOutlined, LineChartOutlined, InfoCircleOutlined, SaveOutlined, EditOutlined, FlagFilled } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { forecastsApi } from '@/api/forecasts';
import { currencyRatesApi, CurrencyRateGrid, RateRow } from '@/api/currencyRates';
import { expensesApi, OpeningBalance } from '@/api/expenses';
import { Expense, Forecast } from '@/types';
import { fmt } from '@/utils/format';
import type { ForecastMilestoneBreakdownItem } from '@/types';

const { Title, Text } = Typography;

const QUARTERS = ['q1', 'q2', 'q3', 'q4'] as const;

function getFYOptions(): string[] {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const fyStart = month >= 4 ? year : year - 1;
  return [-1, 0, 1, 2].map((offset) => {
    const s = fyStart + offset;
    return `FY${String(s).slice(-2)}-${String(s + 1).slice(-2)}`;
  });
}

const FY_OPTIONS = getFYOptions();

type QuarterKey = (typeof QUARTERS)[number];

type MonthColumn = {
  key: string;        // "YYYY-MM"
  label: string;      // "Apr 2026"
  month: number;      // 1–12
  year: number;
};

function getFiscalMonthColumns(fy: string): MonthColumn[] {
  const startYear = Number.parseInt(fy.replace('FY', '').split('-')[0], 10);
  const fyStartYear = startYear < 50 ? 2000 + startYear : 1900 + startYear;

  return Array.from({ length: 12 }, (_, index) => {
    const monthDate = new Date(fyStartYear, 3 + index, 1);
    const month = monthDate.getMonth() + 1;
    const year = monthDate.getFullYear();
    return {
      key: `${year}-${String(month).padStart(2, '0')}`,
      label: `${monthDate.toLocaleString('en-US', { month: 'short' })} ${year}`,
      month,
      year,
    };
  });
}

type QuarterColumn = {
  key: QuarterKey;
  label: string;      // "Q1 (Apr–Jun 2026)"
  months: MonthColumn[];
};

function getFiscalQuarterColumns(months: MonthColumn[]): QuarterColumn[] {
  return QUARTERS.map((key, index) => {
    const qMonths = months.slice(index * 3, index * 3 + 3);
    const first = qMonths[0].label.split(' ')[0];
    const last = qMonths[2].label;
    return { key, label: `${key.toUpperCase()} (${first}–${last})`, months: qMonths };
  });
}

// ─── Currency conversion ──────────────────────────────────────────────────────
// The admin grid stores rates[target][source] = how many `target` units one
// `source` unit is worth (shown on /admin/currency-rates as row "source",
// column "To target"). The reverse entry is used as a fallback via 1 / rate.

function getRate(rates: RateRow['rates'] | undefined, from: string, to: string): number | null {
  if (from === to) return 1;
  const direct = rates?.[to]?.[from];
  if (direct && direct > 0) return direct;
  const reverse = rates?.[from]?.[to];
  if (reverse && reverse > 0) return 1 / reverse;
  return null;
}

const monthKey = (year: number, month: number) => `${year}-${String(month).padStart(2, '0')}`;

const monthKeyLabel = (key: string) => {
  const [year, month] = key.split('-').map(Number);
  return `${new Date(year, month - 1, 1).toLocaleString('en-US', { month: 'short' })} ${year}`;
};

type ResolvedRate = { rate: number; sourceKey: string } | null;

// Resolves the rate for a month, carrying forward the latest earlier month that
// has one when the month itself has not been maintained yet.
function createRateResolver(rateRows: RateRow[]) {
  const sorted = rateRows
    .map((r) => ({ key: monthKey(r.year, r.month), rates: r.rates }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const cache = new Map<string, ResolvedRate>();

  return (key: string, from: string, to: string): ResolvedRate => {
    if (from === to) return { rate: 1, sourceKey: key };
    const cacheKey = `${key}|${from}|${to}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey)!;

    let resolved: ResolvedRate = null;
    for (let i = sorted.length - 1; i >= 0; i--) {
      if (sorted[i].key > key) continue;
      const rate = getRate(sorted[i].rates, from, to);
      if (rate !== null) {
        resolved = { rate, sourceKey: sorted[i].key };
        break;
      }
    }
    cache.set(cacheKey, resolved);
    return resolved;
  };
}

// A converted amount.
//  - `missing`: rates with no earlier month to fall back on; the value is unknown (shown as ??).
//  - `estimated`: months converted at a carried-forward rate, grouped by
//    "<pair> at the <month> rate" → months it was applied to.
type Cell = { value: number; missing: string[]; estimated: Record<string, string[]> };

const emptyCell = (): Cell => ({ value: 0, missing: [], estimated: {} });

const addUnique = (list: string[], item: string) => {
  if (!list.includes(item)) list.push(item);
};

function addCell(target: Cell, source: Cell) {
  target.value += source.value;
  for (const m of source.missing) addUnique(target.missing, m);
  for (const [basis, months] of Object.entries(source.estimated)) {
    const list = (target.estimated[basis] ||= []);
    for (const m of months) addUnique(list, m);
  }
}

function subtractCell(target: Cell, source: Cell) {
  target.value -= source.value;
  for (const m of source.missing) addUnique(target.missing, m);
  for (const [basis, months] of Object.entries(source.estimated)) {
    const list = (target.estimated[basis] ||= []);
    for (const m of months) addUnique(list, m);
  }
}

type MatrixRow = {
  key: string;
  section: string;
  monthCells: Record<string, Cell>;
  cells: Record<string, Cell>;
  rowTotal: Cell;
};

// Each row's amount for a forecast in one quarter of the selected FY. The server's
// fyView already matches signed value against the plan and carries unsigned
// amounts from ended FYs into the current quarter.
// label: full name · lines: how the table shows it · short: summary card title
const ROWS: readonly { key: string; label: string; lines?: string[]; short?: string }[] = [
  { key: 'projected', label: 'Projected' },
  {
    key: 'orderBooked',
    label: 'Recognized - Order Booked (PO)',
    lines: ['Recognized', 'Order Booked', 'PO'],
    short: 'Recognized - OB',
  },
  {
    key: 'receivables',
    label: 'Recognized - Accounts Receivable (Invoiced)',
    lines: ['Recognized', 'Accounts Receivable', 'Invoiced'],
    short: 'Recognized - AR',
  },
  { key: 'realized', label: 'Realized' },
  { key: 'expenses', label: 'Expenses' },
];

type MilestoneMap = Record<string, ForecastMilestoneBreakdownItem[]>;

const EMPTY_FORECASTS: Forecast[] = [];
const EMPTY_MILESTONE_MAP: MilestoneMap = {};
const EMPTY_EXPENSES: Expense[] = [];
const EMPTY_OPENING_BALANCES: OpeningBalance[] = [];
const OVERRIDE_COLOR = '#1677ff';
const EMPTY_CURRENCIES: string[] = [];

function fQuarterAmount(
  forecast: Forecast,
  quarter: QuarterKey,
  field: 'projected' | 'signed',
) {
  return forecast.fyView?.quarters[quarter][field] || 0;
}

function realizationMonthKey(realizationDate: string | undefined): string | null {
  if (!realizationDate) return null;
  const date = new Date(realizationDate);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function buildMatrix(
  forecasts: Forecast[],
  fy: string,
  targetCurrency: string,
  rateRows: RateRow[],
  milestoneMap: MilestoneMap,
  expenses: Expense[],
  openingBalances: OpeningBalance[],
) {
  const monthColumns = getFiscalMonthColumns(fy);
  const quarterColumns = getFiscalQuarterColumns(monthColumns);
  const resolveRate = createRateResolver(rateRows);

  const rowData: MatrixRow[] = ROWS.map((row) => {
    const monthCells: Record<string, Cell> = {};
    const cells: Record<string, Cell> = {};
    const rowTotal = emptyCell();

    for (const { key: quarter, months } of quarterColumns) {
      const quarterCell = emptyCell();

      for (const month of months) {
        const monthCell = emptyCell();
        if (row.key === 'expenses') {
          for (const expense of expenses) {
            if (expense.year !== month.year || expense.month !== month.month || expense.totalAmount <= 0) continue;
            const pair = `${expense.currency} → ${targetCurrency}`;
            const resolved = resolveRate(month.key, expense.currency, targetCurrency);
            if (resolved === null) {
              addUnique(monthCell.missing, `${pair} (${month.label})`);
              continue;
            }
            monthCell.value += expense.totalAmount * resolved.rate;
            if (resolved.sourceKey !== month.key) {
              const basis = `${pair} at the ${monthKeyLabel(resolved.sourceKey)} rate`;
              addUnique((monthCell.estimated[basis] ||= []), month.label);
            }
          }
        } else for (const forecast of forecasts) {
          const pair = `${forecast.currency} → ${targetCurrency}`;
          const milestoneItems = milestoneMap[String(forecast._id)] || [];

          if (milestoneItems.length > 0) {
            for (const milestone of milestoneItems) {
              const includeProjected = row.key === 'projected'
                && (milestone.stage === 'forecast_only' || milestone.stage === 'sow_only');
              // PO in place, no invoice yet → Order Booked; invoice raised → Accounts Receivable.
              const includeRecognized = (row.key === 'orderBooked' && milestone.stage === 'po_only')
                || (row.key === 'receivables' && milestone.stage === 'invoiced');
              const includeRealized = row.key === 'realized'
                && milestone.stage === 'invoiced'
                && Number(milestone.receivedAmount || 0) > 0;
              if (!includeProjected && !includeRecognized && !includeRealized) continue;
              if (realizationMonthKey(milestone.realizationDate) !== month.key) continue;

              const resolved = resolveRate(month.key, forecast.currency, targetCurrency);
              if (resolved === null) {
                addUnique(monthCell.missing, `${pair} (${month.label})`);
                continue;
              }
              const cashflowAmount = includeRealized
                ? Number(milestone.receivedAmount || 0)
                : Number(milestone.amount || 0);
              monthCell.value += cashflowAmount * resolved.rate;
              if (resolved.sourceKey !== month.key) {
                const basis = `${pair} at the ${monthKeyLabel(resolved.sourceKey)} rate`;
                addUnique((monthCell.estimated[basis] ||= []), month.label);
              }
            }
          } else {
            const quarterAmount = row.key === 'projected'
              ? fQuarterAmount(forecast, quarter, 'projected')
              // Older forecasts have no milestones: their PO-signed share counts as Order Booked.
              : row.key === 'orderBooked'
                ? fQuarterAmount(forecast, quarter, 'signed')
                : 0;
            if (quarterAmount <= 0) continue;

            const resolved = resolveRate(month.key, forecast.currency, targetCurrency);
            if (resolved === null) {
              addUnique(monthCell.missing, `${pair} (${month.label})`);
              continue;
            }
            monthCell.value += quarterAmount / 3 * resolved.rate;
            if (resolved.sourceKey !== month.key) {
              const basis = `${pair} at the ${monthKeyLabel(resolved.sourceKey)} rate`;
              addUnique((monthCell.estimated[basis] ||= []), month.label);
            }
          }
        }

        monthCells[month.key] = monthCell;
        addCell(quarterCell, monthCell);
      }

      cells[quarter] = quarterCell;
      addCell(rowTotal, quarterCell);
    }

    return { key: row.key, section: row.label, monthCells, cells, rowTotal };
  });

  // Net movement per month: every row added, expenses subtracted.
  const netMonthCells: Record<string, Cell> = {};
  for (const month of monthColumns) {
    netMonthCells[month.key] = emptyCell();
    for (const row of rowData) {
      if (row.key === 'expenses') subtractCell(netMonthCells[month.key], row.monthCells[month.key]);
      else addCell(netMonthCells[month.key], row.monthCells[month.key]);
    }
  }

  // Opening balance: the month's hand-entered figure, else the previous month's
  // closing balance (the FY's first month opens at 0 unless entered).
  // Closing balance: opening balance plus the month's net movement.
  const enteredByMonth = new Map(openingBalances.map((b) => [monthKey(b.year, b.month), b]));
  const openingMonthCells: Record<string, Cell> = {};
  const closingMonthCells: Record<string, Cell> = {};
  const enteredMonths: Record<string, boolean> = {};
  const previousClosingByMonth: Record<string, Cell | null> = {};
  let previousClosing: Cell | null = null;
  for (const month of monthColumns) {
    previousClosingByMonth[month.key] = previousClosing;
    const opening = emptyCell();
    const entered = enteredByMonth.get(month.key);
    if (entered) {
      enteredMonths[month.key] = true;
      const pair = `${entered.currency} → ${targetCurrency}`;
      const resolved = resolveRate(month.key, entered.currency, targetCurrency);
      if (resolved === null) {
        addUnique(opening.missing, `${pair} (${month.label})`);
      } else {
        opening.value = entered.amount * resolved.rate;
        if (resolved.sourceKey !== month.key) {
          addUnique((opening.estimated[`${pair} at the ${monthKeyLabel(resolved.sourceKey)} rate`] ||= []), month.label);
        }
      }
    } else if (previousClosing) {
      addCell(opening, previousClosing);
    }
    const closing = emptyCell();
    addCell(closing, opening);
    addCell(closing, netMonthCells[month.key]);
    openingMonthCells[month.key] = opening;
    closingMonthCells[month.key] = closing;
    previousClosing = closing;
  }

  // A quarter (or the FY) opens with its first month and closes with its last.
  const firstMonth = monthColumns[0].key;
  const lastMonth = monthColumns[monthColumns.length - 1].key;
  const openingRow: MatrixRow = {
    key: 'opening',
    section: 'Opening Balance',
    monthCells: openingMonthCells,
    cells: Object.fromEntries(quarterColumns.map((q) => [q.key, openingMonthCells[q.months[0].key]])),
    rowTotal: openingMonthCells[firstMonth],
  };
  const closingRow: MatrixRow = {
    key: 'closing',
    section: 'Closing Balance',
    monthCells: closingMonthCells,
    cells: Object.fromEntries(quarterColumns.map((q) => [q.key, closingMonthCells[q.months[q.months.length - 1].key]])),
    rowTotal: closingMonthCells[lastMonth],
  };
  // Which quarter / FY cells show a hand-entered opening balance.
  const enteredQuarters: Record<string, boolean> = Object.fromEntries(
    quarterColumns.map((q) => [q.key, !!enteredMonths[q.months[0].key]]),
  );

  return {
    quarterColumns, rowData, openingRow, closingRow,
    enteredMonths, enteredQuarters, previousClosingByMonth,
  };
}

// ─── Amount display ───────────────────────────────────────────────────────────

function Amount({ cell, strong, color }: { cell: Cell; strong?: boolean; color?: string }) {
  const estimated = Object.entries(cell.estimated);

  if (cell.missing.length === 0 && estimated.length === 0) {
    return <Text strong={strong} style={color ? { color } : undefined}>{fmt(cell.value)}</Text>;
  }

  if (cell.missing.length === 0) {
    const tooltip = (
      <div>
        <div>Estimated — rates not yet maintained for these months, so the latest available rate is used:</div>
        <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
          {estimated.map(([basis, months]) => <li key={basis}>{months.join(', ')}: {basis}</li>)}
        </ul>
        <div>Maintain those months in Administration → Currency Conversion Rates to use actual rates.</div>
      </div>
    );

    return (
      <Tooltip title={tooltip}>
        <span style={{ cursor: 'help', whiteSpace: 'nowrap' }}>
          <Text strong={strong} style={color ? { color } : undefined}>{fmt(cell.value)}</Text>
          <InfoCircleOutlined style={{ marginLeft: 6, fontSize: '0.75em', color: '#8c8c8c' }} />
        </span>
      </Tooltip>
    );
  }

  const tooltip = (
    <div>
      <div>Conversion rate not maintained for:</div>
      <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
        {cell.missing.map((m) => <li key={m}>{m}</li>)}
      </ul>
      <div>
        Maintain the relevant rates in Administration → Currency Conversion Rates to see the actual value.
      </div>
    </div>
  );

  return (
    <Tooltip title={tooltip}>
      <Text strong={strong} type="warning" style={{ cursor: 'help' }}>??</Text>
    </Tooltip>
  );
}

/** Marks an opening balance entered by hand instead of carried from the previous month's closing balance. */
function EnteredMarker({ previousClosing }: { previousClosing?: Cell | null }) {
  const title = previousClosing
    ? `Entered manually. The previous month's closing balance is ${fmt(previousClosing.value)}.`
    : 'Entered manually.';
  return (
    <Tooltip title={title}>
      <FlagFilled style={{ marginLeft: 6, fontSize: '0.8em', color: OVERRIDE_COLOR }} aria-label="Entered manually" />
    </Tooltip>
  );
}

/** A month's opening balance: shows the figure (blue, with a flag, when entered by hand) and lets the user edit it. */
function OpeningBalanceCell({ cell, entered, previousClosing, month, currency, onSave, onClear, saving }: {
  cell: Cell;
  entered: boolean;
  previousClosing: Cell | null;
  month: MonthColumn;
  currency: string;
  onSave: (amount: number) => Promise<unknown>;
  onClear: () => Promise<unknown>;
  saving: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<number | null>(null);

  const content = (
    <div style={{ width: 230 }}>
      <Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 6 }}>
        Opening balance for {month.label}
      </Text>
      <InputNumber
        autoFocus
        precision={2}
        value={draft ?? undefined}
        addonBefore={currency}
        style={{ width: '100%' }}
        onChange={setDraft}
        onPressEnter={() => draft !== null && onSave(draft).then(() => setOpen(false))}
      />
      <Space style={{ marginTop: 8, width: '100%', justifyContent: 'space-between' }}>
        {entered ? (
          <Button size="small" loading={saving} onClick={() => onClear().then(() => setOpen(false))}>
            Use previous closing
          </Button>
        ) : <span />}
        <Button
          size="small"
          type="primary"
          loading={saving}
          disabled={draft === null}
          onClick={() => onSave(draft!).then(() => setOpen(false))}
        >
          Save
        </Button>
      </Space>
    </div>
  );

  return (
    <Popover
      content={content}
      trigger="click"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setDraft(Math.round(cell.value * 100) / 100);
      }}
    >
      <span style={{ cursor: 'pointer', whiteSpace: 'nowrap' }}>
        <Amount cell={cell} color={entered ? OVERRIDE_COLOR : undefined} />
        {entered && <EnteredMarker previousClosing={previousClosing} />}
        <Tooltip title="Edit the opening balance">
          <EditOutlined style={{ marginLeft: 6, fontSize: '0.75em', color: '#8c8c8c' }} />
        </Tooltip>
      </span>
    </Popover>
  );
}

export default function CashflowPage() {
  const [fy, setFy] = useState(FY_OPTIONS[1]);
  const [selectedCurrency, setSelectedCurrency] = useState<string>();
  const [expandedQuarters, setExpandedQuarters] = useState<Record<string, boolean>>({});
  // Month and year are cleared (null) after a save, until the user picks again.
  const [expenseMonth, setExpenseMonth] = useState<number | null>(new Date().getMonth() + 1);
  const [expenseYear, setExpenseYear] = useState<number | null>(new Date().getFullYear());
  const [expenseCurrency, setExpenseCurrency] = useState('USD');
  const [expenseAmount, setExpenseAmount] = useState<number | null>(null);
  const queryClient = useQueryClient();
  const fyStartYear = Number.parseInt(fy.replace('FY', '').split('-')[0], 10);
  const calendarStartYear = fyStartYear < 50 ? 2000 + fyStartYear : 1900 + fyStartYear;

  const { data, isLoading } = useQuery({
    queryKey: ['forecasts', 'cashflow', fy],
    queryFn: async () => {
      const response = await forecastsApi.list({ fy, cashflow: true, limit: 500 });
      const forecasts: Forecast[] = (response.data as any)?.data || [];
      const breakdownEntries = await Promise.all(
        forecasts.map(async (forecast) => {
          try {
            const breakdownResponse = await forecastsApi.milestoneBreakdown(forecast._id);
            const breakdown = (breakdownResponse.data as any)?.data as
              | { items?: ForecastMilestoneBreakdownItem[] }
              | undefined;
            return [forecast._id, breakdown?.items || []] as const;
          } catch {
            return [forecast._id, []] as const;
          }
        }),
      );
      return {
        forecasts,
        milestoneMap: Object.fromEntries(breakdownEntries) as MilestoneMap,
      };
    },
  });

  const { data: ratesData, isLoading: ratesLoading } = useQuery({
    queryKey: ['currency-rates'],
    queryFn: () => currencyRatesApi.get(),
  });

  const { data: expenseRows = EMPTY_EXPENSES, isLoading: expensesLoading } = useQuery({
    queryKey: ['expenses', fy],
    queryFn: async () => {
      const response = await expensesApi.list(calendarStartYear, calendarStartYear + 1);
      return ((response.data as any)?.data || []) as Expense[];
    },
  });

  const { data: openingBalances = EMPTY_OPENING_BALANCES, isLoading: openingLoading } = useQuery({
    queryKey: ['opening-balances', fy],
    queryFn: async () => {
      const response = await expensesApi.listOpeningBalances(calendarStartYear, calendarStartYear + 1);
      return ((response.data as any)?.data || []) as OpeningBalance[];
    },
  });

  const saveOpeningMutation = useMutation({
    mutationFn: ({ month, amount }: { month: MonthColumn; amount: number }) => expensesApi.saveOpeningBalance({
      month: month.month,
      year: month.year,
      currency: currency || 'USD',
      amount,
    }),
    onSuccess: () => {
      message.success('Opening balance saved');
      queryClient.invalidateQueries({ queryKey: ['opening-balances'] });
    },
    onError: (error: any) => {
      message.error(error?.response?.data?.message || error?.response?.data?.errors?.[0]?.msg || 'Failed to save the opening balance');
    },
  });

  const clearOpeningMutation = useMutation({
    mutationFn: (month: MonthColumn) => expensesApi.clearOpeningBalance(month.month, month.year),
    onSuccess: () => {
      message.success('Opening balance now follows the previous month\'s closing balance');
      queryClient.invalidateQueries({ queryKey: ['opening-balances'] });
    },
    onError: (error: any) => {
      message.error(error?.response?.data?.message || 'Failed to reset the opening balance');
    },
  });

  const forecasts: Forecast[] = data?.forecasts || EMPTY_FORECASTS;
  const milestoneMap: MilestoneMap = data?.milestoneMap || EMPTY_MILESTONE_MAP;
  const rateGrid: CurrencyRateGrid | undefined = (ratesData?.data as any)?.data;
  const currencyOptions = rateGrid?.currencies || EMPTY_CURRENCIES;
  const currency = selectedCurrency && currencyOptions.includes(selectedCurrency)
    ? selectedCurrency
    : currencyOptions[0];
  const selectedExpense = expenseRows.find(
    (expense) => expense.month === expenseMonth && expense.year === expenseYear,
  );

  useEffect(() => {
    if (expenseYear !== null && expenseYear !== calendarStartYear && expenseYear !== calendarStartYear + 1) {
      setExpenseYear(calendarStartYear);
    }
  }, [calendarStartYear, expenseYear]);

  useEffect(() => {
    setExpenseCurrency(
      selectedExpense?.currency
        || (currencyOptions.includes(currency || '') ? currency || 'USD' : currencyOptions[0] || 'USD'),
    );
    setExpenseAmount(selectedExpense ? selectedExpense.totalAmount : null);
  }, [expenseMonth, expenseYear, selectedExpense, currencyOptions, currency]);

  const saveExpenseMutation = useMutation({
    mutationFn: () => expensesApi.saveMonthly({
      month: expenseMonth!,
      year: expenseYear!,
      currency: expenseCurrency,
      amount: Number(expenseAmount || 0),
    }),
    onSuccess: () => {
      message.success('Monthly expenses saved');
      queryClient.invalidateQueries({ queryKey: ['expenses'] });
      // Clear the entry for the next one; the currency resets via the effect above.
      setExpenseMonth(null);
      setExpenseYear(null);
      setExpenseAmount(null);
    },
    onError: (error: any) => {
      message.error(error?.response?.data?.message || 'Failed to save monthly expenses');
    },
  });

  const {
    quarterColumns, rowData, openingRow, closingRow,
    enteredMonths, enteredQuarters, previousClosingByMonth,
  } = useMemo(
    () => buildMatrix(forecasts, fy, currency || '', rateGrid?.rows || [], milestoneMap, expenseRows, openingBalances),
    [forecasts, fy, currency, rateGrid, milestoneMap, expenseRows, openingBalances]
  );

  const rowTotalOf = (key: string) => rowData.find((r) => r.key === key)?.rowTotal ?? emptyCell();

  const toggleQuarter = (quarter: QuarterKey) => {
    setExpandedQuarters((current) => ({ ...current, [quarter]: !current[quarter] }));
  };

  const columns = [
    {
      title: 'Section',
      dataIndex: 'section',
      key: 'section',
      width: 180,
      fixed: 'left' as const,
      render: (value: string, record: MatrixRow) => {
        const lines = ROWS.find((row) => row.key === record.key)?.lines;
        if (!lines) return <Text strong>{value}</Text>;
        return (
          <div style={{ lineHeight: 1.3 }}>
            {lines.map((line, index) => (
              <Text key={line} strong={index === 0} type={index === 0 ? undefined : 'secondary'} style={{ display: 'block' }}>
                {line}
              </Text>
            ))}
          </div>
        );
      },
    },
    ...quarterColumns.map((quarter) => {
      const expanded = !!expandedQuarters[quarter.key];
      const toggleButton = (
        <Button
          type="text"
          size="small"
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${quarter.key.toUpperCase()}`}
          icon={expanded ? <CaretDownOutlined /> : <CaretRightOutlined />}
          onClick={() => toggleQuarter(quarter.key)}
        />
      );

      if (!expanded) {
        return {
          title: <span>{toggleButton}{quarter.label}</span>,
          key: quarter.key,
          width: 190,
          align: 'right' as const,
          render: (_: unknown, record: MatrixRow) => (
            <span style={{ whiteSpace: 'nowrap' }}>
              <Amount
                cell={record.cells[quarter.key]}
                strong={record.key === 'closing'}
                color={record.key === 'opening' && enteredQuarters[quarter.key] ? OVERRIDE_COLOR : undefined}
              />
              {record.key === 'opening' && enteredQuarters[quarter.key] && (
                <EnteredMarker previousClosing={previousClosingByMonth[quarter.months[0].key]} />
              )}
            </span>
          ),
        };
      }

      return {
        title: <span>{toggleButton}{quarter.label}</span>,
        key: quarter.key,
        children: [
          ...quarter.months.map((month) => ({
            title: month.label,
            key: month.key,
            width: 135,
            align: 'right' as const,
            render: (_: unknown, record: MatrixRow) => record.key === 'opening' ? (
              <OpeningBalanceCell
                cell={record.monthCells[month.key]}
                entered={!!enteredMonths[month.key]}
                previousClosing={previousClosingByMonth[month.key]}
                month={month}
                currency={currency || 'USD'}
                saving={saveOpeningMutation.isPending || clearOpeningMutation.isPending}
                onSave={(amount) => saveOpeningMutation.mutateAsync({ month, amount })}
                onClear={() => clearOpeningMutation.mutateAsync(month)}
              />
            ) : (
              <Amount cell={record.monthCells[month.key]} strong={record.key === 'closing'} />
            ),
          })),
          {
            title: `${quarter.key.toUpperCase()} Total`,
            key: `${quarter.key}-total`,
            width: 145,
            align: 'right' as const,
            render: (_: unknown, record: MatrixRow) => (
              <span style={{ whiteSpace: 'nowrap' }}>
                <Amount
                  cell={record.cells[quarter.key]}
                  strong={record.key === 'closing'}
                  color={record.key === 'opening' && enteredQuarters[quarter.key] ? OVERRIDE_COLOR : undefined}
                />
                {record.key === 'opening' && enteredQuarters[quarter.key] && (
                  <EnteredMarker previousClosing={previousClosingByMonth[quarter.months[0].key]} />
                )}
              </span>
            ),
          },
        ],
      };
    }),
  ];

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <Title level={4} style={{ margin: 0 }}>
          <LineChartOutlined /> Cashflow & Runway
        </Title>
        <Text type="secondary">
          Projected, recognized (order booked and receivable), and realized cash view by quarter and FY. Expand a quarter to see its months and quarter total.
        </Text>
      </div>

      <Card style={{ marginBottom: 16 }}>
        <Row gutter={[16, 16]} align="middle">
          <Col span={24} sm={12} md={6}>
            <Text strong>Financial year</Text>
            <Select
              value={fy}
              style={{ width: 170, display: 'block', marginTop: 8 }}
              options={FY_OPTIONS.map((option) => ({ value: option, label: option }))}
              onChange={setFy}
            />
          </Col>
          <Col span={24} sm={12} md={6}>
            <Text strong>Display currency</Text>
            <Select
              value={currency}
              loading={ratesLoading}
              placeholder={ratesLoading ? 'Loading…' : 'No currencies configured'}
              disabled={currencyOptions.length === 0}
              style={{ width: 170, display: 'block', marginTop: 8 }}
              options={currencyOptions.map((c) => ({ value: c, label: c }))}
              onChange={setSelectedCurrency}
            />
          </Col>
          <Col span={24} md={12}>
            <Text type="secondary">
              Milestone view: Forecast and SoW milestones are projected; milestones with a PO but no invoice are
              Recognized - Order Booked (PO); invoiced milestones are Recognized - Accounts Receivable (Invoiced).
              Received invoice amounts appear in the Realized row.
              Each amount is shown in its realization month. Amounts are converted using that month's currency rate;
              months without a rate use the latest available one and are marked with
              {' '}<InfoCircleOutlined />.
            </Text>
          </Col>
        </Row>
      </Card>

      <Card title="Monthly Aggregate Expenses" style={{ marginBottom: 16 }}>
        <Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
          Enter or update the total expenses for a month. The amount is converted to the display currency and deducted from the cashflow total.
        </Text>
        <Row gutter={[16, 12]} align="bottom">
          <Col xs={24} sm={12} md={5}>
            <Text strong>Month</Text>
            <Select
              value={expenseMonth ?? undefined}
              placeholder="Select month"
              style={{ width: '100%', display: 'block', marginTop: 8 }}
              options={Array.from({ length: 12 }, (_, index) => ({
                value: index + 1,
                label: new Date(2024, index, 1).toLocaleString('en-US', { month: 'long' }),
              }))}
              onChange={setExpenseMonth}
            />
          </Col>
          <Col xs={24} sm={12} md={4}>
            <Text strong>Year</Text>
            <Select
              value={expenseYear ?? undefined}
              placeholder="Select year"
              style={{ width: '100%', display: 'block', marginTop: 8 }}
              options={[calendarStartYear, calendarStartYear + 1].map((year) => ({
                value: year,
                label: String(year),
              }))}
              onChange={setExpenseYear}
            />
          </Col>
          <Col xs={24} sm={12} md={5}>
            <Text strong>Currency</Text>
            <Select
              value={expenseCurrency}
              style={{ width: '100%', display: 'block', marginTop: 8 }}
              disabled={currencyOptions.length === 0}
              options={currencyOptions.map((option) => ({ value: option, label: option }))}
              onChange={setExpenseCurrency}
            />
          </Col>
          <Col xs={24} sm={12} md={6}>
            <Text strong>Expenses</Text>
            <InputNumber
              min={0}
              precision={2}
              value={expenseAmount ?? undefined}
              placeholder="Enter monthly expenses"
              style={{ width: '100%', display: 'block', marginTop: 8 }}
              addonBefore={expenseCurrency}
              onChange={setExpenseAmount}
            />
          </Col>
          <Col xs={24} md={4}>
            <Button
              type="primary"
              icon={<SaveOutlined />}
              loading={saveExpenseMutation.isPending}
              disabled={!currencyOptions.includes(expenseCurrency) || expenseAmount === null || expenseMonth === null || expenseYear === null}
              style={{ width: '100%' }}
              onClick={() => saveExpenseMutation.mutate()}
            >
              Save Expenses
            </Button>
          </Col>
        </Row>
      </Card>

      <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
        {ROWS.map((row) => (
          <Col flex="1 1 200px" key={row.key}>
            <Card>
              <Statistic
                title={(
                  <Tooltip title={row.short ? row.label : undefined}>
                    {currency ? `${row.short || row.label} (${currency})` : row.short || row.label}
                  </Tooltip>
                )}
                valueRender={() => <Amount cell={rowTotalOf(row.key)} />}
              />
            </Card>
          </Col>
        ))}
      </Row>

      <Card>
        {isLoading || ratesLoading || expensesLoading || openingLoading ? (
          <Text>Loading cashflow view…</Text>
        ) : forecasts.length === 0 && expenseRows.length === 0 && openingBalances.length === 0 ? (
          <Empty description="No forecast data available for this FY" />
        ) : (
          <Table
            columns={columns}
            dataSource={[openingRow, ...rowData, closingRow]}
            pagination={false}
            size="small"
            bordered
            scroll={{
              x: 180 + quarterColumns.reduce(
                (width, quarter) => width + (expandedQuarters[quarter.key] ? 550 : 190),
                0,
              ),
            }}
            rowClassName={(record) => (record.key === 'closing' ? 'ant-table-row-total' : '')}
            summary={() => null}
          />
        )}
      </Card>
    </div>
  );
}
