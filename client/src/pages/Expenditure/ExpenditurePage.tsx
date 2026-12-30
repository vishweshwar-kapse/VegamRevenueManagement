import { useState } from 'react';
import QueryError from '@/components/QueryError';
import {
  Alert, Button, Card, Typography, Select, Table, Space, Modal, InputNumber, Input, Tooltip, Popover, message,
} from 'antd';
import { WalletOutlined, PlusOutlined, MinusOutlined, HistoryOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { expensesApi } from '@/api/expenses';
import { currencyRatesApi } from '@/api/currencyRates';
import { Expense, ExpenseLineItem, User } from '@/types';
import { fmt } from '@/utils/format';
import ExpenditureWindowCard from './ExpenditureWindowCard';
import EstimatedRateNote from '@/components/EstimatedRateNote';

const { Title, Text } = Typography;

function getFYOptions(): string[] {
  const now = new Date();
  const fyStart = now.getMonth() + 1 >= 4 ? now.getFullYear() : now.getFullYear() - 1;
  return [-1, 0, 1, 2].map((offset) => {
    const s = fyStart + offset;
    return `FY${String(s).slice(-2)}-${String(s + 1).slice(-2)}`;
  });
}

const FY_OPTIONS = getFYOptions();

/** The calendar year the FY starts in, e.g. FY26-27 → 2026. */
const startYearOf = (fy: string) => {
  const yy = Number.parseInt(fy.replace('FY', '').split('-')[0], 10);
  return yy < 50 ? 2000 + yy : 1900 + yy;
};

interface MonthCol {
  key: string;
  month: number;
  year: number;
  short: string;
  label: string;
  expense?: Expense;
  total: number;
}

const nameOf = (user?: string | User) => (user && typeof user !== 'string' ? user.name : undefined);

/** A month's changes, newest first. */
function History({ col }: { col: MonthCol }) {
  const items: ExpenseLineItem[] = [...(col.expense?.lineItems || [])].reverse();
  return (
    <div style={{ maxWidth: 420 }}>
      {items.map((item, index) => {
        const sign = item.amount < 0 ? '−' : '+';
        const color = item.amount < 0 ? '#cf1322' : '#389e0d';
        return (
          <div key={index} style={{ padding: '6px 0', borderBottom: index < items.length - 1 ? '1px solid #f0f0f0' : undefined }}>
            <Space style={{ width: '100%', justifyContent: 'space-between' }} align="start">
              <div>
                <Text style={{ fontSize: 12 }}>{item.description || '—'}</Text>
                <Text type="secondary" style={{ display: 'block', fontSize: 11 }}>
                  {item.recordedAt ? dayjs(item.recordedAt).format('DD MMM YYYY, HH:mm') : 'Before history was kept'}
                  {nameOf(item.recordedBy) ? ` · ${nameOf(item.recordedBy)}` : ''}
                </Text>
              </div>
              <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                <Text strong style={{ color }}>{sign} {fmt(Math.abs(item.amount), col.expense?.currency)}</Text>
                {item.enteredCurrency && item.enteredAmount !== undefined && (
                  <Text type="secondary" style={{ display: 'block', fontSize: 11 }}>
                    entered as {fmt(Math.abs(item.enteredAmount), item.enteredCurrency)}
                  </Text>
                )}
              </div>
            </Space>
          </div>
        );
      })}
    </div>
  );
}

export default function ExpenditurePage() {
  const queryClient = useQueryClient();
  const [fy, setFy] = useState(FY_OPTIONS[1]);
  const startYear = startYearOf(fy);

  const { data: ratesData } = useQuery({
    queryKey: ['currency-rates'],
    queryFn: () => currencyRatesApi.get(),
  });
  const rateCurrencies: string[] = (ratesData?.data as any)?.data?.currencies || [];
  const currencyOptions = rateCurrencies.length ? rateCurrencies : ['USD'];

  // Display currency: shared with the dashboard and reports.
  const [chosenDisplay, setChosenDisplay] = useState<string | undefined>(
    () => localStorage.getItem('dashboard-currency') || undefined,
  );
  const displayCurrency = chosenDisplay && currencyOptions.includes(chosenDisplay) ? chosenDisplay : currencyOptions[0];
  const chooseDisplay = (value: string) => {
    setChosenDisplay(value);
    localStorage.setItem('dashboard-currency', value);
  };

  const { data: listData, isLoading, isError, refetch } = useQuery({
    queryKey: ['expenses', fy, displayCurrency],
    queryFn: () => expensesApi.list(startYear, startYear + 1, displayCurrency),
    enabled: !!displayCurrency,
  });
  const expenses: Expense[] = (listData?.data as any)?.data || [];
  const conversion: { missing: string[]; estimated: string[] } | undefined = (listData?.data as any)?.conversion;

  // April to March, one column per month.
  const months: MonthCol[] = Array.from({ length: 12 }, (_, index) => {
    const month = ((index + 3) % 12) + 1;
    const year = month >= 4 ? startYear : startYear + 1;
    const expense = expenses.find((e) => e.month === month && e.year === year);
    const date = new Date(year, month - 1, 1);
    return {
      key: `${year}-${month}`,
      month,
      year,
      short: dayjs(date).format('MMM YYYY'),
      label: dayjs(date).format('MMM YYYY'),
      expense,
      total: expense?.totalAmount || 0,
    };
  });
  const displayOf = (col: MonthCol) => (col.total > 0 ? col.expense?.displayAmount ?? 0 : 0);
  const fyTotal = months.reduce((sum, col) => sum + displayOf(col), 0);

  // ── Add / reduce dialog ─────────────────────────────────────────────────────
  const [dialog, setDialog] = useState<{ col: MonthCol; action: 'add' | 'reduce' } | null>(null);
  const [amount, setAmount] = useState<number | null>(null);
  const [entryCurrency, setEntryCurrency] = useState<string>('USD');
  const [note, setNote] = useState('');

  const openDialog = (col: MonthCol, action: 'add' | 'reduce') => {
    setDialog({ col, action });
    setAmount(null);
    setNote('');
    setEntryCurrency(displayCurrency || currencyOptions[0]);
  };

  const adjustMutation = useMutation({
    mutationFn: () => expensesApi.adjust({
      month: dialog!.col.month,
      year: dialog!.col.year,
      currency: entryCurrency,
      amount: Number(amount),
      action: dialog!.action,
      note: note.trim() || undefined,
    }),
    onSuccess: () => {
      message.success(dialog?.action === 'reduce' ? 'Expenditure reduced' : 'Expenditure added');
      queryClient.invalidateQueries({ queryKey: ['expenses'] });
      setDialog(null);
    },
    onError: (error: any) => {
      message.error(error?.response?.data?.message || 'Failed to update the expenditure');
    },
  });

  const change = Number(amount) || 0;
  const monthCurrency = dialog && dialog.col.total > 0 ? dialog.col.expense?.currency : undefined;
  // Same currency: the server's limit can be checked here as well.
  const tooMuch = dialog?.action === 'reduce' && monthCurrency === entryCurrency && change > dialog.col.total + 0.005;

  // ── Table: one row of amounts, one row of actions ───────────────────────────
  type RowKey = 'amount' | 'actions';
  const rows: { key: RowKey }[] = [{ key: 'amount' }, { key: 'actions' }];

  const columns = [
    {
      title: '',
      key: 'label',
      fixed: 'left' as const,
      width: 150,
      render: (_: unknown, row: { key: RowKey }) => (row.key === 'amount'
        ? (
          <div>
            <Text strong>Expenditure</Text>
            <Text type="secondary" style={{ display: 'block', fontSize: 11 }}>in {displayCurrency}</Text>
          </div>
        )
        : <Text type="secondary" style={{ fontSize: 12 }}>Add / Reduce</Text>),
    },
    ...months.map((col) => ({
      title: col.short,
      key: col.key,
      align: 'right' as const,
      width: 130,
      render: (_: unknown, row: { key: RowKey }) => {
        if (row.key === 'actions') {
          return (
            <Space size={4}>
              <Tooltip title="Add expenditure">
                <Button size="small" icon={<PlusOutlined />} onClick={() => openDialog(col, 'add')} />
              </Tooltip>
              <Tooltip title={col.total > 0 ? 'Reduce expenditure' : 'Nothing to reduce'}>
                <Button size="small" danger icon={<MinusOutlined />} disabled={col.total <= 0} onClick={() => openDialog(col, 'reduce')} />
              </Tooltip>
              {(col.expense?.lineItems?.length || 0) > 0 && (
                <Popover title={`${col.label} — changes`} trigger="click" content={<History col={col} />}>
                  <Tooltip title="History">
                    <Button size="small" type="text" icon={<HistoryOutlined />} />
                  </Tooltip>
                </Popover>
              )}
            </Space>
          );
        }
        if (col.total <= 0 || !col.expense) return <Text type="secondary">—</Text>;
        return (
          <div style={{ whiteSpace: 'nowrap' }}>
            <Text strong>{fmt(displayOf(col))}</Text>
            {col.expense.currency !== displayCurrency && (
              <Text type="secondary" style={{ display: 'block', fontSize: 11 }}>{fmt(col.total, col.expense.currency)}</Text>
            )}
          </div>
        );
      },
    })),
    {
      title: `Total ${fy}`,
      key: 'total',
      align: 'right' as const,
      fixed: 'right' as const,
      width: 140,
      render: (_: unknown, row: { key: RowKey }) => (row.key === 'amount'
        ? <Text strong>{fmt(fyTotal, displayCurrency)}</Text>
        : null),
    },
  ];

  // Nothing could be loaded: show the error alone, so it never reads as "no data".
  if (isError && !listData) return <QueryError what="expenditure" onRetry={() => refetch()} />;

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <Title level={4} style={{ margin: 0 }}>
          <WalletOutlined /> Expenditure
        </Title>
        <Text type="secondary">
          Total expenditure for each month. It is deducted from the cashflow on the Cashflow &amp; Runway page.
        </Text>
      </div>

      <Card size="small" style={{ marginBottom: 16 }}>
        <Space size={24} wrap>
          <Space>
            <Text strong>Financial year</Text>
            <Select
              value={fy}
              style={{ width: 130 }}
              options={FY_OPTIONS.map((option) => ({ value: option, label: option }))}
              onChange={setFy}
            />
          </Space>
          <Space>
            <Text strong>Display currency</Text>
            <Select
              value={displayCurrency}
              style={{ width: 110 }}
              options={currencyOptions.map((c) => ({ value: c, label: c }))}
              onChange={chooseDisplay}
            />
          </Space>
        </Space>
      </Card>

      {!!conversion?.missing?.length && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={`No rate for ${conversion.missing.join(', ')}: those months show 0 in ${displayCurrency}. Add the rate on the Currency Rates page.`}
        />
      )}
      <EstimatedRateNote details={conversion?.estimated ?? []} style={{ marginBottom: 8 }} />

      <Card size="small">
        <Table
          rowKey="key"
          size="middle"
          loading={isLoading}
          dataSource={rows}
          columns={columns}
          pagination={false}
          bordered
          scroll={{ x: 150 + 12 * 130 + 140 }}
        />
        <Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
          A grey figure under an amount is what the month is kept in, when that differs from the display currency.
        </Text>
      </Card>

      <ExpenditureWindowCard currency={displayCurrency} />

      <Modal
        open={!!dialog}
        title={dialog ? `${dialog.action === 'reduce' ? 'Reduce' : 'Add'} expenditure — ${dialog.col.label}` : ''}
        okText={dialog?.action === 'reduce' ? 'Reduce' : 'Add'}
        okButtonProps={{
          danger: dialog?.action === 'reduce',
          disabled: change <= 0 || tooMuch,
          loading: adjustMutation.isPending,
        }}
        onOk={() => adjustMutation.mutate()}
        onCancel={() => setDialog(null)}
        destroyOnClose
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <div>
            <Text type="secondary">Current expenditure: </Text>
            <Text strong>
              {dialog && dialog.col.total > 0 && dialog.col.expense
                ? fmt(dialog.col.total, dialog.col.expense.currency)
                : 'none'}
            </Text>
          </div>
          <div>
            <Text strong style={{ display: 'block', marginBottom: 4 }}>
              {dialog?.action === 'reduce' ? 'Amount to reduce' : 'Amount to add'}
            </Text>
            {/* The currency picker sits in front of the amount: one currency control. */}
            <InputNumber
              autoFocus
              min={0}
              precision={2}
              value={amount ?? undefined}
              onChange={setAmount}
              style={{ width: 280 }}
              addonBefore={(
                <Select
                  value={entryCurrency}
                  style={{ width: 90 }}
                  options={currencyOptions.map((c) => ({ value: c, label: c }))}
                  onChange={setEntryCurrency}
                />
              )}
              status={tooMuch ? 'error' : undefined}
              onPressEnter={() => change > 0 && !tooMuch && adjustMutation.mutate()}
            />
          </div>
          {monthCurrency && monthCurrency !== entryCurrency && (
            <Text type="secondary" style={{ fontSize: 12 }}>
              This month is kept in {monthCurrency}. The {entryCurrency} amount is converted at {dialog?.col.short}&apos;s rate,
              and the display amount changes by its {displayCurrency} equivalent.
            </Text>
          )}
          {tooMuch && <Text type="danger">Cannot reduce by more than the current expenditure.</Text>}
          <div>
            <Text strong style={{ display: 'block', marginBottom: 4 }}>Note (optional)</Text>
            <Input
              value={note}
              maxLength={200}
              placeholder={dialog?.action === 'reduce' ? 'e.g. Vendor refund' : 'e.g. Salaries, rent'}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
        </Space>
      </Modal>
    </div>
  );
}
