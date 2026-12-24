import { useState } from 'react';
import { Alert, Button, Card, Select, Space, Table, Tabs, Typography, message } from 'antd';
import { BarChartOutlined, DownloadOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { reportsApi } from '@/api/reports';
import { CustomerReport, CustomerReportRow } from '@/types';
import { FONT_SIZE } from '@/constants/theme';
import { fmt } from '@/utils/format';
import { getFYOptions } from '@/utils/forecastBulk';
import { loadExcelJS, saveBlob, setupSheet, today, workbookToBlob } from '@/utils/excelBulk';

const { Title, Text } = Typography;

const FY_OPTIONS = getFYOptions();
const CURRENT_FY = FY_OPTIONS[1];
const QUARTERS = [
  { key: 'q1', label: 'Q1 (Apr–Jun)' },
  { key: 'q2', label: 'Q2 (Jul–Sep)' },
  { key: 'q3', label: 'Q3 (Oct–Dec)' },
  { key: 'q4', label: 'Q4 (Jan–Mar)' },
] as const;

type ReportKind = 'revenue' | 'receipts';

const REPORTS: Record<ReportKind, {
  tab: string;
  title: string;
  description: string;
  countLabel: string;
  totalLabel: string;
  fetch: (fy: string, currency?: string) => ReturnType<typeof reportsApi.revenueByCustomer>;
}> = {
  revenue: {
    tab: 'Revenue by Customer',
    title: 'Revenue by Customer',
    description: 'Revenue Recognized (PO): PO amounts on SoW milestones recognized in the FY, by quarter of the recognition date. '
      + 'Forecast outlook is the forecast amount recognized in the FY, for comparison.',
    countLabel: 'POs',
    totalLabel: 'Recognized (PO)',
    fetch: reportsApi.revenueByCustomer,
  },
  receipts: {
    tab: 'Cash Receipts by Customer',
    title: 'Cash Receipts by Customer',
    description: 'Cash received against invoices, by quarter of the received date.',
    countLabel: 'Invoices',
    totalLabel: 'Received',
    fetch: reportsApi.receiptsByCustomer,
  },
};

function CustomerReportView({ kind }: { kind: ReportKind }) {
  const config = REPORTS[kind];
  const [fy, setFy] = useState(CURRENT_FY);
  // Shares the dashboard's display currency choice.
  const [displayCurrency, setDisplayCurrency] = useState<string | undefined>(
    () => localStorage.getItem('dashboard-currency') || undefined,
  );
  const chooseCurrency = (value: string) => {
    setDisplayCurrency(value);
    localStorage.setItem('dashboard-currency', value);
  };

  const { data, isLoading, isError } = useQuery({
    queryKey: ['reports', kind, fy, displayCurrency],
    queryFn: () => config.fetch(fy, displayCurrency),
    placeholderData: (previous) => previous,
  });
  const report = data?.data?.data as CustomerReport | undefined;
  const currency = report?.currency || displayCurrency || 'USD';
  const showOutlook = kind === 'revenue';

  const amount = (value: number | undefined) => (
    <Text style={{ whiteSpace: 'nowrap' }}>{fmt(value || 0)}</Text>
  );

  const columns = [
    {
      title: 'Customer',
      key: 'customer',
      fixed: 'left' as const,
      width: 220,
      render: (_: unknown, row: CustomerReportRow) => (
        <div>
          <Text strong>{row.customerName}</Text>
          {row.customerCode && (
            <Text type="secondary" style={{ display: 'block', fontSize: FONT_SIZE.xs }}>{row.customerCode}</Text>
          )}
        </div>
      ),
    },
    ...(showOutlook ? [{
      title: 'Forecast Outlook',
      dataIndex: 'outlook',
      key: 'outlook',
      align: 'right' as const,
      width: 140,
      render: (value: number) => <Text type="secondary" style={{ whiteSpace: 'nowrap' }}>{fmt(value || 0)}</Text>,
    }] : []),
    ...QUARTERS.map((q) => ({
      title: q.label,
      dataIndex: q.key,
      key: q.key,
      align: 'right' as const,
      width: 130,
      render: amount,
    })),
    {
      title: `Total ${config.totalLabel}`,
      dataIndex: 'total',
      key: 'total',
      align: 'right' as const,
      width: 150,
      render: (value: number) => <Text strong style={{ whiteSpace: 'nowrap' }}>{fmt(value || 0)}</Text>,
    },
    {
      title: config.countLabel,
      dataIndex: 'count',
      key: 'count',
      align: 'right' as const,
      width: 90,
    },
  ];

  const handleDownload = async () => {
    if (!report?.rows.length) {
      message.info('There is nothing to download for this FY');
      return;
    }
    try {
      const ExcelJS = await loadExcelJS();
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet(config.title.slice(0, 31));
      const headers = [
        'Customer', 'Customer Code',
        ...(showOutlook ? ['Forecast Outlook'] : []),
        ...QUARTERS.map((q) => q.label),
        `Total ${config.totalLabel}`, config.countLabel,
      ];
      setupSheet(ws, headers, headers.map((_, i) => (i === 0 ? 32 : 16)));
      const amountsOf = (row: CustomerReport['totals']) => [
        ...(showOutlook ? [row.outlook || 0] : []),
        ...QUARTERS.map((q) => row[q.key]),
        row.total, row.count,
      ];
      for (const row of report.rows) ws.addRow([row.customerName, row.customerCode || '', ...amountsOf(row)]);
      const totalRow = ws.addRow(['Total', '', ...amountsOf(report.totals)]);
      totalRow.font = { bold: true };
      ws.addRow([]);
      ws.addRow([`${report.fy} · All amounts in ${report.currency}`]);
      ws.addRow([config.description]);
      for (let c = 3; c <= headers.length - 1; c += 1) ws.getColumn(c).numFmt = '#,##0.00';
      const file = `${kind === 'revenue' ? 'revenue' : 'cash-receipts'}-by-customer-${report.fy}-${report.currency}-${today()}.xlsx`;
      saveBlob(await workbookToBlob(wb), file);
    } catch {
      message.error('Failed to download the report');
    }
  };

  return (
    <div>
      <Space wrap style={{ marginBottom: 12, width: '100%', justifyContent: 'space-between' }}>
        <Space wrap>
          <Select value={fy} onChange={setFy} style={{ width: 120 }}
            options={FY_OPTIONS.map((value) => ({ value, label: value }))} />
          <Select value={currency} onChange={chooseCurrency} style={{ width: 100 }}
            options={(report?.currencies || [currency]).map((c) => ({ value: c, label: c }))} />
          <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>All amounts in {currency}</Text>
        </Space>
        <Button icon={<DownloadOutlined />} onClick={() => void handleDownload()} disabled={!report?.rows.length}>
          Download Excel
        </Button>
      </Space>

      <Text type="secondary" style={{ display: 'block', fontSize: FONT_SIZE.sm, marginBottom: 12 }}>
        {config.description}
      </Text>

      {isError && <Alert type="error" showIcon style={{ marginBottom: 12 }} message="Could not load the report" />}
      {!!report?.conversion.missing.length && (
        <Alert type="warning" showIcon style={{ marginBottom: 12 }}
          message={`Some amounts are left out: no conversion rate is maintained for ${report.conversion.missing.join(', ')}.`} />
      )}
      {!!report?.conversion.estimated.length && (
        <Alert type="info" showIcon style={{ marginBottom: 12 }}
          message="Some amounts use the latest available rate"
          description={<ul style={{ margin: 0, paddingLeft: 18 }}>{report.conversion.estimated.map((e) => <li key={e}>{e}</li>)}</ul>} />
      )}
      {!!report?.undatedCount && (
        <Alert type="info" showIcon style={{ marginBottom: 12 }}
          message={`${report.undatedCount} receipt${report.undatedCount === 1 ? ' has' : 's have'} no received date and ${report.undatedCount === 1 ? 'is' : 'are'} not included. Add the received date on the invoice to include ${report.undatedCount === 1 ? 'it' : 'them'}.`} />
      )}

      <Table<CustomerReportRow>
        dataSource={report?.rows || []}
        columns={columns}
        rowKey="customerId"
        loading={isLoading}
        pagination={false}
        size="small"
        scroll={{ x: 900 }}
        locale={{ emptyText: `No ${kind === 'revenue' ? 'revenue' : 'cash receipts'} for ${fy}` }}
        summary={() => report?.rows.length ? (
          <Table.Summary fixed>
            <Table.Summary.Row style={{ background: '#fafafa' }}>
              <Table.Summary.Cell index={0}><Text strong>Total</Text></Table.Summary.Cell>
              {showOutlook && (
                <Table.Summary.Cell index={1} align="right">
                  <Text strong type="secondary">{fmt(report.totals.outlook || 0)}</Text>
                </Table.Summary.Cell>
              )}
              {QUARTERS.map((q, i) => (
                <Table.Summary.Cell key={q.key} index={(showOutlook ? 2 : 1) + i} align="right">
                  <Text strong>{fmt(report.totals[q.key])}</Text>
                </Table.Summary.Cell>
              ))}
              <Table.Summary.Cell index={(showOutlook ? 6 : 5)} align="right">
                <Text strong>{fmt(report.totals.total)}</Text>
              </Table.Summary.Cell>
              <Table.Summary.Cell index={(showOutlook ? 7 : 6)} align="right">
                <Text strong>{report.totals.count}</Text>
              </Table.Summary.Cell>
            </Table.Summary.Row>
          </Table.Summary>
        ) : null}
      />
    </div>
  );
}

export default function ReportsPage() {
  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <Title level={4} style={{ margin: 0 }}>
          <BarChartOutlined /> Reports
        </Title>
        <Text type="secondary">Financial-year reports by customer</Text>
      </div>
      <Card>
        <Tabs
          items={(Object.keys(REPORTS) as ReportKind[]).map((kind) => ({
            key: kind,
            label: REPORTS[kind].tab,
            children: <CustomerReportView kind={kind} />,
          }))}
        />
      </Card>
    </div>
  );
}
