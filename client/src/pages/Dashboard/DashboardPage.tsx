import { useState } from 'react';
import { Row, Col, Card, Typography, List, Badge, Space, Grid, Select, Skeleton, Alert, Tag, Tooltip } from 'antd';
import {
  InfoCircleOutlined,
  ExclamationCircleOutlined,
  ClockCircleOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useAuthStore } from '@/store/authStore';
import { canOpen } from '@/constants/pageAccess';
import { useQuery } from '@tanstack/react-query';
import QueryError from '@/components/QueryError';
import { dashboardApi } from '@/api/forecasts';
import { DashboardSummary } from '@/types';
import { fmtWhole } from '@/utils/format';
import CashflowOutlookCard from './CashflowOutlookCard';
import AlertTrackingControls from './AlertTrackingControls';

const { Title, Text } = Typography;
const { useBreakpoint } = Grid;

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

function getFYDateRangeLabel(fy: string): string {
  const startYY = Number.parseInt(fy.replace('FY', '').split('-')[0], 10);
  const startYear = startYY < 50 ? 2000 + startYY : 1900 + startYY;
  return `01 Apr ${startYear} – 31 Mar ${startYear + 1}`;
}

const FY_OPTIONS = getFYOptions();
const CURRENT_FY = FY_OPTIONS[1];

const SeverityIcon = ({ severity }: { severity: string }) => {
  if (severity === 'critical') return <ExclamationCircleOutlined style={{ color: '#ff4d4f' }} />;
  if (severity === 'warning')  return <WarningOutlined style={{ color: '#faad14' }} />;
  return <ClockCircleOutlined style={{ color: '#1677ff' }} />;
};

/** A tile's title, with an info icon that explains on hover what the tile counts. */
const TileTitle = ({ title, tip }: { title: string; tip: string }) => (
  <div style={{ fontSize: 11, color: '#8c8c8c', marginBottom: 4 }}>
    {title}{' '}
    <Tooltip title={tip}>
      <InfoCircleOutlined aria-label={`What ${title} counts`} style={{ fontSize: 11 }} />
    </Tooltip>
  </div>
);

const alertBadgeColor = (s: string) =>
  s === 'critical' ? '#ff4d4f' : s === 'warning' ? '#faad14' : '#1677ff';

export default function DashboardPage() {
  const navigate = useNavigate();
  const role = useAuthStore((s) => s.user?.role);
  // Tiles and alerts only link to pages the user's role can open.
  const openIfAllowed = (path?: string) =>
    (path && canOpen(path, role) ? () => navigate(path) : undefined);
  // A tile that links somewhere behaves like a button, keyboard included.
  const linkProps = (path?: string) => {
    const open = openIfAllowed(path);
    return open
      ? {
        onClick: open,
        role: 'button',
        tabIndex: 0,
        onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } },
      }
      : {};
  };
  const tileLink = (path?: string) => (openIfAllowed(path) ? { hoverable: true, ...linkProps(path) } : {});
  const screens = useBreakpoint();
  const isMobile = !screens.md;

  const [fy, setFy] = useState(CURRENT_FY);
  const [displayCurrency, setDisplayCurrency] = useState<string | undefined>(
    () => localStorage.getItem('dashboard-currency') || undefined,
  );
  const chooseCurrency = (value: string) => {
    setDisplayCurrency(value);
    localStorage.setItem('dashboard-currency', value);
  };

  // isPlaceholderData: the previous year's or currency's figures are shown while the new ones load.
  const { data, isLoading, isError, refetch, isPlaceholderData } = useQuery({
    queryKey: ['dashboard-summary', fy, displayCurrency],
    queryFn: () => dashboardApi.summary(fy, displayCurrency),
    placeholderData: (previous) => previous,
  });

  const summary: DashboardSummary | null = (data?.data as any)?.data || null;
  const forecast = summary?.forecast;
  const currency = summary?.currency || displayCurrency || 'USD';
  const conversion = summary?.conversion;
  const counts = summary?.tileCounts;
  // Overdue invoices recognized in this FY but due in another one are in neither
  // invoice tile's total, so both tiles point them out.
  const overdueOtherFyNote = counts?.overdueOtherFyInvoices ? (
    <div style={{ fontSize: 11, color: '#d46b08', marginTop: 4, borderTop: '1px dashed #ffd591', paddingTop: 4 }}>
      Not included: {counts.overdueOtherFyInvoices} overdue invoice{counts.overdueOtherFyInvoices === 1 ? '' : 's'} due in another FY · {currency} {fmtWhole(summary?.overdueOtherFy || 0)}
    </div>
  ) : null;
  const countLabel = (n: number | undefined, noun: string) => `${n ?? 0} ${noun}${n === 1 ? '' : 's'}`;

  return (
    <div>
      {/* Page header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: isMobile ? 12 : 20 }}>
        <div>
          <Title level={isMobile ? 5 : 4} style={{ margin: 0 }}>Dashboard</Title>
          <Text type="secondary" style={{ fontSize: isMobile ? 11 : 13 }}>
            Commercial Operations Overview · {fy} · {currency}
          </Text>
        </div>
        <Space size={8} wrap style={{ justifyContent: 'flex-end' }}>
          {!isMobile && <Text type="secondary" style={{ fontSize: 12 }}>Display year</Text>}
          <Select
            value={fy}
            onChange={setFy}
            size="small"
            style={{ width: 110 }}
            options={FY_OPTIONS.map((f) => ({ value: f, label: f }))}
          />
          {!isMobile && <Text type="secondary" style={{ fontSize: 12 }}>Display currency</Text>}
          <Select
            value={currency}
            onChange={chooseCurrency}
            size="small"
            style={{ width: 90 }}
            options={(summary?.currencies || [currency]).map((c) => ({ value: c, label: c }))}
          />
        </Space>
      </div>

      {!isLoading && !!conversion?.missing.length && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={`Some amounts are left out: no conversion rate is maintained for ${conversion.missing.join(', ')}.`}
          description="Maintain the rates in Administration → Currency Conversion Rates to include them."
        />
      )}
      {!isLoading && !!conversion?.estimated.length && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="Some amounts are estimated: rates are not yet maintained for those months, so the latest available rate is used."
          description={<ul style={{ margin: 0, paddingLeft: 18 }}>{conversion.estimated.map((e) => <li key={e}>{e}</li>)}</ul>}
        />
      )}

      {isError && <QueryError what="the dashboard" onRetry={() => refetch()} />}
      {isLoading ? (
        <Skeleton active paragraph={{ rows: 8 }} />
      ) : isError && !data ? null : (
        <>
          {/* ── FY KPIs: all five tiles cover the selected FY ─────────────── */}
          <div style={{
            border: '1px solid #d6e4ff',
            borderRadius: 8,
            background: '#f7f9ff',
            opacity: isPlaceholderData ? 0.5 : 1,
            transition: 'opacity 0.2s',
            padding: isMobile ? 10 : 14,
            marginBottom: isMobile ? 12 : 20,
          }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
              <Text strong style={{ fontSize: isMobile ? 13 : 15, color: '#1d39c4' }}>Revenue Summary · {fy}</Text>
              {isPlaceholderData && <Text type="secondary" style={{ fontSize: 12 }}>Updating…</Text>}
              <Text type="secondary" style={{ fontSize: 12 }}>
                {getFYDateRangeLabel(fy)} · All amounts in {currency}
              </Text>
            </div>
            <div style={{
              display: 'grid',
              gridTemplateColumns: `repeat(${screens.lg ? 5 : isMobile ? 2 : 3}, minmax(0, 1fr))`,
              gap: 10,
            }}>
              <Card className="kpi-card" size="small" {...tileLink('/forecast')}
                styles={{ body: { padding: isMobile ? '10px 12px' : '14px 16px' } }}>
                <TileTitle title="Revenue Outlook" tip="Revenue expected to be recognized in this FY, each amount counted once at its latest stage: forecast milestones not yet on a SoW, and SoW milestones (including the parts on POs and invoices). Cancelled forecasts and SoWs are left out. Each amount is converted at the rate of its recognition month." />
                <div style={{ fontSize: isMobile ? 16 : 20, fontWeight: 700, color: '#722ed1' }}>
                  {currency} {fmtWhole(forecast?.totalForecastValue || 0)}
                </div>
                <div style={{ fontSize: 11, color: '#8c8c8c', marginTop: 2 }}>{countLabel(counts?.forecasts, 'forecast')}</div>
              </Card>
              <Card className="kpi-card" size="small" {...tileLink('/po')}
                styles={{ body: { padding: isMobile ? '10px 12px' : '14px 16px' } }}>
                <TileTitle title="Revenue Recognized (PO)" tip="PO amounts allocated to SoW milestones whose recognition date falls in this FY, converted at the rate of the recognition month. Cancelled POs are left out." />
                <div style={{ fontSize: isMobile ? 16 : 20, fontWeight: 700, color: '#1677ff' }}>
                  {currency} {fmtWhole(summary?.revenueForFY || 0)}
                </div>
                <div style={{ fontSize: 11, color: '#8c8c8c', marginTop: 2 }}>{countLabel(counts?.pos, 'PO')}</div>
              </Card>
              <Card className="kpi-card" size="small" {...tileLink('/payments?tab=aging')}
                styles={{ body: { padding: isMobile ? '10px 12px' : '14px 16px' } }}>
                <TileTitle title="Outstanding (Invoiced, excl. Overdue)" tip="Invoiced amounts (excluding tax) not yet received, for milestones whose recognition date falls in this FY, converted at the rate of the recognition month. Invoices past their payment due date are in Overdue instead." />
                <div style={{ fontSize: isMobile ? 16 : 20, fontWeight: 700, color: '#fa8c16' }}>
                  {currency} {fmtWhole(summary?.outstandingReceivables || 0)}
                </div>
                <div style={{ fontSize: 11, color: '#8c8c8c', marginTop: 2 }}>{countLabel(counts?.outstandingInvoices, 'invoice')}</div>
                {overdueOtherFyNote}
              </Card>
              <Card className="kpi-card" size="small" {...tileLink('/payments?tab=overdue')}
                styles={{ body: { padding: isMobile ? '10px 12px' : '14px 16px' } }}>
                <TileTitle title="Overdue (Realization Delay)" tip="The part still to be received (excluding tax) of invoices past their payment due date, where that date falls in this FY. Partly paid invoices are included. Converted at the rate of the current month." />
                <div style={{ fontSize: isMobile ? 16 : 20, fontWeight: 700, color: '#ff4d4f' }}>
                  {currency} {fmtWhole(summary?.overdueReceivables || 0)}
                </div>
                <div style={{ fontSize: 11, color: '#8c8c8c', marginTop: 2 }}>{countLabel(counts?.overdueInvoices, 'invoice')}</div>
                {overdueOtherFyNote}
              </Card>
              <Card className="kpi-card" size="small" {...tileLink('/reports?tab=receipts&po=same')}
                styles={{ body: { padding: isMobile ? '10px 12px' : '14px 16px' } }}>
                <TileTitle title="Revenue Realized" tip="Amounts received whose received date falls in this FY, on a PO whose PO date also falls in this FY, each converted at the rate of the month it was received. Receipts on a PO dated in another FY, and receipts without a received date, are left out." />
                <div style={{ fontSize: isMobile ? 16 : 20, fontWeight: 700, color: '#52c41a' }}>
                  {currency} {fmtWhole(summary?.revenueRealized || 0)}
                </div>
                <div style={{ fontSize: 11, color: '#8c8c8c', marginTop: 2 }}>{countLabel(counts?.realizedInvoices, 'invoice')}</div>
                {(counts?.undatedReceipts || 0) > 0 && (
                  <div style={{ fontSize: 11, color: '#8c8c8c', marginTop: 2 }}>
                    {countLabel(counts?.undatedReceipts, 'receipt')} without a received date not included
                  </div>
                )}
                {(counts?.otherFyPOReceipts || 0) > 0 && (
                  <div style={{ fontSize: 11, color: '#8c8c8c', marginTop: 2 }}>
                    {countLabel(counts?.otherFyPOReceipts, 'receipt')} on a PO from another FY not included
                  </div>
                )}
              </Card>
            </div>
          </div>

          {/* ── Cashflow outlook: chosen months, independent of the FY ─────── */}
          <CashflowOutlookCard
            currency={currency}
            isMobile={isMobile}
          />

          {/* ── Body ───────────────────────────────────────────────────── */}
          <Row gutter={[10, 10]}>

            <Col xs={24}>

              {/* Action Required */}
              <Card
                size="small"
                title={
                  <Space>
                    <WarningOutlined style={{ color: '#faad14' }} />
                    <span style={{ fontSize: isMobile ? 13 : 14 }}>Action Required</span>
                    {/* Closed alerts stay listed (at the end) but are not counted. */}
                    <Badge count={summary?.alerts?.filter((alert) => alert.tracking?.status !== 'closed').length || 0} style={{ backgroundColor: '#ff4d4f' }} />
                  </Space>
                }
              >
                {!summary?.alerts?.length ? (
                  <Text type="secondary" style={{ fontSize: 13 }}>No actions required — all clear.</Text>
                ) : (
                  <List
                    style={{ opacity: isPlaceholderData ? 0.5 : 1, transition: 'opacity 0.2s' }}
                    dataSource={summary.alerts}
                    rowKey="key"
                    renderItem={(alert) => (
                      <List.Item
                        {...linkProps(alert.link)}
                        style={{
                          cursor: openIfAllowed(alert.link) ? 'pointer' : 'default',
                          borderRadius: 4,
                          marginBottom: 6,
                          background: '#fafafa',
                          padding: '8px 10px',
                          flexWrap: isMobile ? 'wrap' : undefined,
                          opacity: alert.tracking?.status === 'closed' ? 0.55 : 1,
                        }}
                        actions={[
                          <Badge count={alert.count} style={{ backgroundColor: alertBadgeColor(alert.severity) }} />,
                          <AlertTrackingControls alert={alert} isMobile={isMobile} />,
                        ]}
                      >
                        <List.Item.Meta
                          avatar={<SeverityIcon severity={alert.severity} />}
                          title={<Text style={{ fontSize: isMobile ? 12 : 13 }}>{alert.message}</Text>}
                          description={alert.action ? (
                            <Space size={6} wrap style={{ fontSize: isMobile ? 11 : 12 }}>
                              {alert.owner && <Tag color="blue" style={{ marginInlineEnd: 0 }}>{alert.owner}</Tag>}
                              <Text type="secondary" style={{ fontSize: isMobile ? 11 : 12 }}>{alert.action}</Text>
                            </Space>
                          ) : undefined}
                        />
                      </List.Item>
                    )}
                  />
                )}
              </Card>

            </Col>
          </Row>
        </>
      )}
    </div>
  );
}
