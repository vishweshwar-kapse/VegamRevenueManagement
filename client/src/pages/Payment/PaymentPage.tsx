import { useState } from 'react';
import QueryError from '@/components/QueryError';
import { useSearchParams } from 'react-router-dom';
import { Card, Typography, Row, Col, Table, Tabs, Tag, Tooltip, Grid, Empty } from 'antd';
import { DollarOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { invoicesApi } from '@/api/invoices';
import { AgingRow, AttentionInvoice, ReceiptDifference, ReceiptsAttention } from '@/types';
import { fmt } from '@/utils/format';
import { CurrencyAmounts, sumByCurrency } from '@/components/CurrencyTotals/CurrencyTotals';

const { Title, Text } = Typography;
const { useBreakpoint } = Grid;

const dateText = (value?: string) => (value ? dayjs(value).format('DD MMM YYYY') : '—');

const customerCell = (customerName: string, siteName?: string) => (
  <div>
    <Text strong style={{ fontSize: 13 }}>{customerName}</Text>
    {siteName && <Text type="secondary" style={{ display: 'block', fontSize: 11 }}>{siteName}</Text>}
  </div>
);

const daysTag = (days: number) => {
  if (days <= 0) return <Tag>Not due</Tag>;
  const color = days > 90 ? 'red' : days > 60 ? 'volcano' : days > 30 ? 'orange' : 'gold';
  return <Tag color={color}>{days} day{days === 1 ? '' : 's'}</Tag>;
};

/** Columns shared by the overdue and partially received lists. */
const invoiceColumns = (withReceived: boolean) => [
  {
    title: 'Invoice #',
    dataIndex: 'invoiceNumber',
    key: 'invoiceNumber',
    width: 140,
    render: (n: string) => <Text code style={{ fontSize: 12 }}>{n}</Text>,
  },
  {
    title: 'Customer / Site',
    key: 'customer',
    render: (_: unknown, r: AttentionInvoice) => customerCell(r.customerName, r.siteName),
  },
  { title: 'Invoice Date', dataIndex: 'invoiceDate', key: 'invoiceDate', width: 115, render: dateText },
  { title: 'Payment Due Date', dataIndex: 'payByDate', key: 'payByDate', width: 130, render: dateText },
  {
    title: 'Days Overdue',
    dataIndex: 'daysPastDue',
    key: 'daysPastDue',
    width: 110,
    sorter: (a: AttentionInvoice, b: AttentionInvoice) => a.daysPastDue - b.daysPastDue,
    defaultSortOrder: 'descend' as const,
    render: daysTag,
  },
  {
    title: 'Expected Amount',
    dataIndex: 'expected',
    key: 'expected',
    align: 'right' as const,
    width: 140,
    render: (v: number, r: AttentionInvoice) => fmt(v, r.currency),
  },
  ...(withReceived ? [{
    title: 'Received Amount',
    dataIndex: 'received',
    key: 'received',
    align: 'right' as const,
    width: 140,
    render: (v: number, r: AttentionInvoice) => <Text style={{ color: '#389e0d' }}>{fmt(v, r.currency)}</Text>,
  }] : []),
  {
    title: 'Outstanding',
    dataIndex: 'outstanding',
    key: 'outstanding',
    align: 'right' as const,
    width: 140,
    render: (v: number, r: AttentionInvoice) => <Text strong style={{ color: '#cf1322' }}>{fmt(v, r.currency)}</Text>,
  },
  {
    title: 'Account Manager',
    dataIndex: 'requestedBy',
    key: 'requestedBy',
    width: 140,
    render: (name?: string) => name || <Text type="secondary">—</Text>,
  },
];

const AGING_COLUMNS: { key: keyof AgingRow; title: string }[] = [
  { key: 'notDue', title: 'Not yet due' },
  { key: 'd1to30', title: '1–30 days' },
  { key: 'd31to60', title: '31–60 days' },
  { key: 'd61to90', title: '61–90 days' },
  { key: 'd90plus', title: 'Over 90 days' },
];

export default function PaymentPage() {
  const screens = useBreakpoint();
  const isMobile = !screens.md;
  // Links such as /payments?tab=aging open a given tab.
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState(() => {
    const requested = searchParams.get('tab');
    return requested && ['overdue', 'partial', 'aging', 'differences'].includes(requested) ? requested : 'overdue';
  });

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['invoices', 'receipts-attention'],
    queryFn: () => invoicesApi.receiptsAttention(),
    staleTime: 0,
  });
  const report: ReceiptsAttention | undefined = (data?.data as any)?.data;
  const overdue = report?.overdue || [];
  const partial = report?.partial || [];
  const aging = report?.aging || [];
  const differences = report?.differences || [];

  const tileFont = isMobile ? 16 : 18;
  const tiles = [
    { key: 'overdue', label: 'Overdue', count: overdue.length, noun: 'invoice',
      totals: sumByCurrency(overdue, (r) => r.currency, (r) => r.outstanding), color: '#cf1322' },
    { key: 'partial', label: 'Partially received', count: partial.length, noun: 'invoice',
      totals: sumByCurrency(partial, (r) => r.currency, (r) => r.outstanding), color: '#d46b08' },
    { key: 'aging', label: 'Total receivables', count: aging.reduce((s, r) => s + r.count, 0), noun: 'invoice',
      totals: sumByCurrency(aging, (r) => r.currency, (r) => r.total), color: '#1677ff' },
    { key: 'differences', label: 'Receipt differences', count: differences.length, noun: 'milestone',
      totals: sumByCurrency(differences, (r) => r.currency, (r) => r.difference), color: '#722ed1' },
  ];

  const agingColumns = [
    {
      title: 'Customer',
      key: 'customer',
      render: (_: unknown, r: AgingRow) => (
        <div>
          <Text strong style={{ fontSize: 13 }}>{r.customerName}</Text>
          {r.customerCode && <Text type="secondary" style={{ display: 'block', fontSize: 11 }}>{r.customerCode}</Text>}
        </div>
      ),
    },
    { title: 'Currency', dataIndex: 'currency', key: 'currency', width: 90 },
    ...AGING_COLUMNS.map(({ key, title }) => ({
      title,
      dataIndex: key,
      key,
      align: 'right' as const,
      width: 125,
      render: (v: number) => (v ? (
        <Text style={{ color: key === 'notDue' ? undefined : key === 'd1to30' ? '#d48806' : '#cf1322' }}>{fmt(v)}</Text>
      ) : <Text type="secondary">—</Text>),
    })),
    {
      title: 'Total Outstanding',
      dataIndex: 'total',
      key: 'total',
      align: 'right' as const,
      width: 150,
      render: (v: number, r: AgingRow) => <Text strong>{fmt(v, r.currency)}</Text>,
    },
    { title: 'Invoices', dataIndex: 'count', key: 'count', align: 'right' as const, width: 85 },
  ];

  // Totals per currency for the aging table's summary rows.
  const agingTotals = [...new Set(aging.map((r) => r.currency))].map((currency) => {
    const rows = aging.filter((r) => r.currency === currency);
    const sum = (key: keyof AgingRow) => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0);
    return { currency, buckets: AGING_COLUMNS.map(({ key }) => sum(key)), total: sum('total'), count: sum('count') };
  });

  const differenceColumns = [
    {
      title: 'Invoice #',
      dataIndex: 'invoiceNumber',
      key: 'invoiceNumber',
      width: 140,
      render: (n: string) => <Text code style={{ fontSize: 12 }}>{n}</Text>,
    },
    {
      title: 'Customer / Site',
      key: 'customer',
      render: (_: unknown, r: ReceiptDifference) => customerCell(r.customerName, r.siteName),
    },
    {
      title: 'SoW / Milestone',
      key: 'milestone',
      render: (_: unknown, r: ReceiptDifference) => (
        <div>
          {r.sowId && (
            <Tooltip title={r.sowTitle || 'No title'}>
              <Tag style={{ cursor: 'default' }}>{r.sowId}</Tag>
            </Tooltip>
          )}
          <Text style={{ display: 'block', fontSize: 12 }}>
            {[r.milestoneNo, r.milestoneDescription].filter(Boolean).join(' · ') || '—'}
          </Text>
        </div>
      ),
    },
    { title: 'Received Date', dataIndex: 'receivedDate', key: 'receivedDate', width: 120, render: dateText },
    {
      title: 'Expected Amount',
      dataIndex: 'expected',
      key: 'expected',
      align: 'right' as const,
      width: 140,
      render: (v: number, r: ReceiptDifference) => fmt(v, r.currency),
    },
    {
      title: 'Received Amount',
      dataIndex: 'received',
      key: 'received',
      align: 'right' as const,
      width: 140,
      render: (v: number, r: ReceiptDifference) => fmt(v, r.currency),
    },
    {
      title: 'Difference',
      dataIndex: 'difference',
      key: 'difference',
      align: 'right' as const,
      width: 140,
      sorter: (a: ReceiptDifference, b: ReceiptDifference) => a.difference - b.difference,
      render: (v: number, r: ReceiptDifference) => (
        <Text strong style={{ color: v < 0 ? '#cf1322' : '#389e0d' }}>{v > 0 ? '+' : ''}{fmt(v, r.currency)}</Text>
      ),
    },
  ];

  const emptyText = (text: string) => ({ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={text} /> });

  // Nothing could be loaded: show the error alone, so it never reads as "no data".
  if (isError && !data) return <QueryError what="receipts" onRetry={() => refetch()} />;

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <Title level={4} style={{ margin: 0 }}>
          <DollarOutlined /> Receipts - Attention
        </Title>
        <Text type="secondary">
          Invoices whose money is late, incomplete or short, as of {dateText(report?.asOf)}.{' '}
          <Tooltip
            overlayStyle={{ maxWidth: 420 }}
            title={(
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                <li>Only issued invoices are included; drafts and cancelled invoices are left out.</li>
                <li>Amounts exclude tax, as received amounts are recorded without tax.</li>
                <li>Amounts are in each invoice's own currency and are never converted.</li>
                <li>Received amounts are entered on each invoice in the Invoices module.</li>
              </ul>
            )}
          >
            <InfoCircleOutlined style={{ cursor: 'help' }} />
          </Tooltip>
        </Text>
      </div>

      {isError && <QueryError what="receipts" onRetry={() => refetch()} />}

      <Row gutter={[12, 12]} style={{ marginBottom: 16 }}>
        {tiles.map((tile) => (
          <Col key={tile.key} xs={24} sm={12} lg={6}>
            <Card
              size="small"
              hoverable
              loading={isLoading}
              onClick={() => setTab(tile.key)}
              role="button"
              tabIndex={0}
              aria-pressed={tab === tile.key}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setTab(tile.key); } }}
              style={{ borderTop: `3px solid ${tile.color}`, height: '100%', ...(tab === tile.key ? { boxShadow: `0 0 0 1px ${tile.color}` } : {}) }}
            >
              <div style={{ fontSize: 12, color: '#8c8c8c', marginBottom: 4 }}>{tile.label}</div>
              <CurrencyAmounts totals={tile.totals} color={tile.color} fontSize={tileFont} />
              <div style={{ fontSize: 11, color: '#8c8c8c', marginTop: 2 }}>
                {tile.count} {tile.noun}{tile.count === 1 ? '' : 's'}
              </div>
            </Card>
          </Col>
        ))}
      </Row>

      <Card size="small">
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={[
            {
              key: 'overdue',
              label: `Overdue (${overdue.length})`,
              children: (
                <>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
                    Past the payment due date with something still to receive, partly paid invoices included. Account Manager: follow up with the customer for payment.
                  </Text>
                  <Table
                    rowKey="_id" size="small" loading={isLoading} dataSource={overdue}
                    columns={invoiceColumns(true)} pagination={{ pageSize: 20, hideOnSinglePage: true }}
                    scroll={{ x: 1000 }} locale={emptyText('No overdue invoices')}
                  />
                </>
              ),
            },
            {
              key: 'partial',
              label: `Partially received (${partial.length})`,
              children: (
                <>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
                    Some money received, the rest still outstanding. Days Overdue shows how late the balance is.
                  </Text>
                  <Table
                    rowKey="_id" size="small" loading={isLoading} dataSource={partial}
                    columns={invoiceColumns(true)} pagination={{ pageSize: 20, hideOnSinglePage: true }}
                    scroll={{ x: 1140 }} locale={emptyText('No partially received invoices')}
                  />
                </>
              ),
            },
            {
              key: 'aging',
              label: 'Receivables aging',
              children: (
                <>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
                    Outstanding amount of every unpaid invoice, by customer and currency, grouped by days past the payment due date.
                  </Text>
                  <Table
                    rowKey={(r) => `${r.customerName}:${r.currency}`} size="small" loading={isLoading}
                    dataSource={aging} columns={agingColumns} pagination={false}
                    scroll={{ x: 1100 }} locale={emptyText('No outstanding receivables')}
                    summary={() => agingTotals.length ? (
                      <>
                        {agingTotals.map((t) => (
                          <Table.Summary.Row key={t.currency} style={{ background: '#fafafa' }}>
                            <Table.Summary.Cell index={0}><Text strong>Total</Text></Table.Summary.Cell>
                            <Table.Summary.Cell index={1}><Text strong>{t.currency}</Text></Table.Summary.Cell>
                            {t.buckets.map((v, i) => (
                              <Table.Summary.Cell key={i} index={i + 2} align="right">
                                <Text strong>{v ? fmt(v) : '—'}</Text>
                              </Table.Summary.Cell>
                            ))}
                            <Table.Summary.Cell index={7} align="right"><Text strong>{fmt(t.total, t.currency)}</Text></Table.Summary.Cell>
                            <Table.Summary.Cell index={8} align="right"><Text strong>{t.count}</Text></Table.Summary.Cell>
                          </Table.Summary.Row>
                        ))}
                      </>
                    ) : null}
                  />
                </>
              ),
            },
            {
              key: 'differences',
              label: `Receipt differences (${differences.length})`,
              children: (
                <>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
                    Milestones where a receipt was recorded but the amount received differs from the amount billed
                    (for example a short payment, bank charges or withholding).
                  </Text>
                  <Table
                    rowKey="key" size="small" loading={isLoading} dataSource={differences}
                    columns={differenceColumns} pagination={{ pageSize: 20, hideOnSinglePage: true }}
                    scroll={{ x: 1100 }} locale={emptyText('No receipt differences')}
                  />
                </>
              ),
            },
          ]}
        />
      </Card>
    </div>
  );
}
