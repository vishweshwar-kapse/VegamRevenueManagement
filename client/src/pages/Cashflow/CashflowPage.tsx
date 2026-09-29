import { useMemo, useState } from 'react';
import { Card, Typography, Select, Table, Row, Col, Statistic, Empty, Tooltip } from 'antd';
import { LineChartOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { forecastsApi } from '@/api/forecasts';
import { currencyRatesApi, CurrencyRateGrid, RateRow } from '@/api/currencyRates';
import { Forecast } from '@/types';
import { fmt } from '@/utils/format';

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

type MatrixRow = {
  key: string;
  section: string;
  cells: Record<string, Cell>;
  rowTotal: Cell;
};

const projectedOf = (forecast: Forecast) =>
  Math.max(
    (forecast.projectedValue ?? Math.max((forecast.totalValue || 0) - (forecast.signedValue || 0), 0)) || 0,
    0
  );

const ROWS = [
  { key: 'projected', label: 'Projected', valueOf: projectedOf },
  { key: 'recognized', label: 'Recognized', valueOf: (forecast: Forecast) => forecast.signedValue || 0 },
  { key: 'realized', label: 'Realized', valueOf: (_forecast: Forecast) => 0 },
] as const;

function buildMatrix(forecasts: Forecast[], fy: string, targetCurrency: string, rateRows: RateRow[]) {
  const monthColumns = getFiscalMonthColumns(fy);
  const quarterColumns = getFiscalQuarterColumns(monthColumns);
  const resolveRate = createRateResolver(rateRows);

  const rowData: MatrixRow[] = ROWS.map((row) => {
    const cells: Record<string, Cell> = {};
    const rowTotal = emptyCell();

    for (const { key: quarter, months } of quarterColumns) {
      const cell = emptyCell();

      for (const forecast of forecasts) {
        // This quarter's share of the forecast's total across all FYs
        const allFYTotal = (forecast.distributions || []).reduce(
          (sum, d) => sum + QUARTERS.reduce((s, q) => s + (d[q] || 0), 0),
          0
        );
        const qAmount = forecast.distributions?.find((d) => d.fy === fy)?.[quarter] || 0;
        const value = row.valueOf(forecast);
        if (value <= 0 || qAmount <= 0 || allFYTotal <= 0) continue;

        // Rates are maintained per month, so convert each month's third of the
        // quarter at that month's rate and sum into the quarter
        const monthlyAmount = (value * (qAmount / allFYTotal)) / 3;
        const pair = `${forecast.currency} → ${targetCurrency}`;
        for (const month of months) {
          const resolved = resolveRate(month.key, forecast.currency, targetCurrency);
          if (resolved === null) {
            addUnique(cell.missing, `${pair} (${month.label})`);
            continue;
          }
          cell.value += monthlyAmount * resolved.rate;
          if (resolved.sourceKey !== month.key) {
            const basis = `${pair} at the ${monthKeyLabel(resolved.sourceKey)} rate`;
            addUnique((cell.estimated[basis] ||= []), month.label);
          }
        }
      }

      cells[quarter] = cell;
      addCell(rowTotal, cell);
    }

    return { key: row.key, section: row.label, cells, rowTotal };
  });

  const totalCells: Record<string, Cell> = {};
  const grandTotal = emptyCell();
  for (const { key } of quarterColumns) {
    totalCells[key] = emptyCell();
    for (const row of rowData) addCell(totalCells[key], row.cells[key]);
  }
  for (const row of rowData) addCell(grandTotal, row.rowTotal);

  const totalRow: MatrixRow = { key: 'totals', section: 'Total', cells: totalCells, rowTotal: grandTotal };

  return { quarterColumns, rowData, totalRow };
}

// ─── Amount display ───────────────────────────────────────────────────────────

function Amount({ cell, strong }: { cell: Cell; strong?: boolean }) {
  const estimated = Object.entries(cell.estimated);

  if (cell.missing.length === 0 && estimated.length === 0) {
    return <Text strong={strong}>{fmt(cell.value)}</Text>;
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
          <Text strong={strong}>{fmt(cell.value)}</Text>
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

export default function CashflowPage() {
  const [fy, setFy] = useState(FY_OPTIONS[1]);
  const [selectedCurrency, setSelectedCurrency] = useState<string>();

  const { data, isLoading } = useQuery({
    queryKey: ['forecasts', fy],
    queryFn: () => forecastsApi.list({ fy, limit: 500 }),
  });

  const { data: ratesData, isLoading: ratesLoading } = useQuery({
    queryKey: ['currency-rates'],
    queryFn: () => currencyRatesApi.get(),
  });

  const forecasts: Forecast[] = (data?.data as any)?.data || [];
  const rateGrid: CurrencyRateGrid | undefined = (ratesData?.data as any)?.data;
  const currencyOptions = rateGrid?.currencies || [];
  const currency = selectedCurrency && currencyOptions.includes(selectedCurrency)
    ? selectedCurrency
    : currencyOptions[0];

  const { quarterColumns, rowData, totalRow } = useMemo(
    () => buildMatrix(forecasts, fy, currency || '', rateGrid?.rows || []),
    [forecasts, fy, currency, rateGrid]
  );

  const rowTotalOf = (key: string) => rowData.find((r) => r.key === key)?.rowTotal ?? emptyCell();

  const columns = [
    {
      title: 'Section',
      dataIndex: 'section',
      key: 'section',
      width: 180,
      fixed: 'left' as const,
      render: (value: string) => <Text strong>{value}</Text>,
    },
    ...quarterColumns.map((quarter) => ({
      title: quarter.label,
      key: quarter.key,
      width: 170,
      align: 'right' as const,
      render: (_: unknown, record: MatrixRow) => <Amount cell={record.cells[quarter.key]} />,
    })),
    {
      title: 'Row Total',
      key: 'rowTotal',
      width: 150,
      align: 'right' as const,
      fixed: 'right' as const,
      render: (_: unknown, record: MatrixRow) => <Amount cell={record.rowTotal} strong />,
    },
  ];

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <Title level={4} style={{ margin: 0 }}>
          <LineChartOutlined /> Cashflow & Runway
        </Title>
        <Text type="secondary">Projected, recognized, and realized cash view by quarter and FY</Text>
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
              Initial view: all forecast amounts not already signed are shown against projected. Amounts are
              converted using each month's rate from the currency conversion matrix; months without a rate yet use the
              latest available one and are marked with <InfoCircleOutlined />.
            </Text>
          </Col>
        </Row>
      </Card>

      <Row gutter={16} style={{ marginBottom: 16 }}>
        {ROWS.map((row) => (
          <Col span={8} key={row.key}>
            <Card>
              <Statistic
                title={currency ? `${row.label} (${currency})` : row.label}
                valueRender={() => <Amount cell={rowTotalOf(row.key)} />}
              />
            </Card>
          </Col>
        ))}
      </Row>

      <Card>
        {isLoading || ratesLoading ? (
          <Text>Loading cashflow view…</Text>
        ) : forecasts.length === 0 ? (
          <Empty description="No forecast data available for this FY" />
        ) : (
          <Table
            columns={columns}
            dataSource={[...rowData, totalRow]}
            pagination={false}
            size="small"
            bordered
            scroll={{ x: 1010 }}
            rowClassName={(record) => (record.key === 'totals' ? 'ant-table-row-total' : '')}
            summary={() => null}
          />
        )}
      </Card>
    </div>
  );
}
