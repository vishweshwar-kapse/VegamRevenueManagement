import { useState } from 'react';
import QueryError from '@/components/QueryError';
import { useSearchParams } from 'react-router-dom';
import { Alert, Button, Card, Segmented, Select, Space, Table, Tabs, Tooltip, Typography, message } from 'antd';
import { BarChartOutlined, DownloadOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { reportsApi } from '@/api/reports';
import { customerPlantsApi } from '@/api/customerPlants';
import { Customer, CustomerPlant, CustomerReport, CustomerReportAmounts } from '@/types';
import { FONT_SIZE } from '@/constants/theme';
import { fmt } from '@/utils/format';
import { getFYOptions } from '@/utils/forecastBulk';
import { loadExcelJS, saveBlob, setupSheet, today, workbookToBlob } from '@/utils/excelBulk';

const { Title, Text } = Typography;

/** A table row: a customer, or one of its sites (nested under it). */
interface ReportTableRow extends CustomerReportAmounts {
  key: string;
  name: string;
  code?: string;
  isSite: boolean;
  children?: ReportTableRow[];
}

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
  fetch: (fy: string, currency?: string, sites?: string[], samePOFy?: boolean) => ReturnType<typeof reportsApi.revenueByCustomer>;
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

function CustomerReportView({ kind, samePOFyAtStart = false }: { kind: ReportKind; samePOFyAtStart?: boolean }) {
  const config = REPORTS[kind];
  const [fy, setFy] = useState(CURRENT_FY);
  // Receipts report: all receipts, or only those on a PO dated in the same FY
  // (the dashboard's Revenue Realized, whose tile opens the report that way).
  const offersPOFy = kind === 'receipts';
  const [samePOFy, setSamePOFy] = useState(offersPOFy && samePOFyAtStart);
  const description = samePOFy
    ? 'Cash received against invoices on POs dated in the same FY, by quarter of the received date (as Revenue Realized on the dashboard).'
    : config.description;
  // Shares the dashboard's display currency choice.
  const [displayCurrency, setDisplayCurrency] = useState<string | undefined>(
    () => localStorage.getItem('dashboard-currency') || undefined,
  );
  const chooseCurrency = (value: string) => {
    setDisplayCurrency(value);
    localStorage.setItem('dashboard-currency', value);
  };

  // Site filter: none chosen means all sites.
  const [siteFilter, setSiteFilter] = useState<string[]>([]);
  const { data: plantsResponse } = useQuery({
    queryKey: ['plants', 'all-including-inactive'],
    queryFn: () => customerPlantsApi.listAllIncludingInactive(),
  });
  const siteOptions = (() => {
    const plants = ((plantsResponse?.data as any)?.data || []) as CustomerPlant[];
    const groups = new Map<string, { label: string; options: { value: string; label: string; search: string }[] }>();
    for (const plant of plants) {
      const customer = typeof plant.customerId === 'string' ? undefined : plant.customerId as Customer;
      const customerName = customer?.name || 'Other';
      const group = groups.get(customerName) || { label: customerName, options: [] };
      const inactive = plant.isActive === false ? ' — inactive' : '';
      group.options.push({
        value: plant._id,
        label: `${plant.plantName} (${plant.plantCode})${inactive}`,
        search: `${customerName} ${plant.plantName} ${plant.plantCode}`.toLowerCase(),
      });
      groups.set(customerName, group);
    }
    const sorted = [...groups.values()].sort((a, b) => a.label.localeCompare(b.label));
    // Amounts whose SoW/PO/invoice has no site are filed under 'none' by the server.
    return [
      ...sorted,
      { label: 'Other', options: [{ value: 'none', label: 'No site', search: 'no site none' }] },
    ];
  })();

  const { data, isLoading, isError, refetch, isPlaceholderData } = useQuery({
    queryKey: ['reports', kind, fy, displayCurrency, siteFilter, samePOFy],
    queryFn: () => config.fetch(fy, displayCurrency, siteFilter, samePOFy),
    placeholderData: (previous) => previous,
  });
  const report = data?.data?.data as CustomerReport | undefined;
  const tableRows: ReportTableRow[] = (report?.rows || []).map((row) => ({
    ...row,
    key: row.customerId,
    name: row.customerName,
    code: row.customerCode,
    isSite: false,
    children: row.sites.map((site) => ({
      ...site,
      key: `${row.customerId}:${site.siteId}`,
      name: site.siteName,
      code: site.siteCode,
      isSite: true,
    })),
  }));
  const [expandedKeys, setExpandedKeys] = useState<React.Key[]>([]);
  const allExpanded = tableRows.length > 0 && tableRows.every((row) => expandedKeys.includes(row.key));
  const currency = report?.currency || displayCurrency || 'USD';
  const showOutlook = kind === 'revenue';

  const amount = (value: number | undefined) => (
    <Text style={{ whiteSpace: 'nowrap' }}>{fmt(value || 0)}</Text>
  );

  const columns = [
    {
      title: 'Customer / Site',
      key: 'customer',
      fixed: 'left' as const,
      width: 260,
      render: (_: unknown, row: ReportTableRow) => (
        <div style={{ display: 'inline-block', verticalAlign: 'top' }}>
          {row.isSite ? <Text>{row.name}</Text> : <Text strong>{row.name}</Text>}
          {(row.code || !row.isSite) && (
            <Text type="secondary" style={{ display: 'block', fontSize: FONT_SIZE.xs }}>
              {[row.code, !row.isSite ? `${row.children?.length || 0} site${row.children?.length === 1 ? '' : 's'}` : '']
                .filter(Boolean).join(' · ')}
            </Text>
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
        'Customer', 'Site', 'Code',
        ...(showOutlook ? ['Forecast Outlook'] : []),
        ...QUARTERS.map((q) => q.label),
        `Total ${config.totalLabel}`, config.countLabel,
      ];
      setupSheet(ws, headers, headers.map((_, i) => (i <= 1 ? 30 : 16)));
      const amountsOf = (row: CustomerReport['totals']) => [
        ...(showOutlook ? [row.outlook || 0] : []),
        ...QUARTERS.map((q) => row[q.key]),
        row.total, row.count,
      ];
      // Each customer row, then its sites.
      for (const row of report.rows) {
        ws.addRow([row.customerName, 'All sites', row.customerCode || '', ...amountsOf(row)]).font = { bold: true };
        for (const site of row.sites) ws.addRow(['', site.siteName, site.siteCode || '', ...amountsOf(site)]);
      }
      const totalRow = ws.addRow(['Total', '', '', ...amountsOf(report.totals)]);
      totalRow.font = { bold: true };
      ws.addRow([]);
      ws.addRow([`${report.fy} · All amounts in ${report.currency}`]);
      const chosenSites = siteOptions.flatMap((group) => group.options
        .filter((option) => siteFilter.includes(option.value))
        .map((option) => `${group.label} · ${option.label}`));
      ws.addRow([chosenSites.length ? `Sites: ${chosenSites.join('; ')}` : 'Sites: all']);
      ws.addRow([description]);
      for (let c = 4; c <= headers.length - 1; c += 1) ws.getColumn(c).numFmt = '#,##0.00';
      const file = `${kind === 'revenue' ? 'revenue' : samePOFy ? 'cash-receipts-same-fy-po' : 'cash-receipts'}-by-customer-${report.fy}-${report.currency}-${today()}.xlsx`;
      saveBlob(await workbookToBlob(wb), file);
    } catch {
      message.error('Failed to download the report');
    }
  };

  return (
    <div>
      <Space wrap style={{ marginBottom: 12, width: '100%', justifyContent: 'space-between' }}>
        <Space wrap>
          <Select
            mode="multiple"
            allowClear
            showSearch
            value={siteFilter}
            onChange={setSiteFilter}
            placeholder="All sites"
            maxTagCount="responsive"
            style={{ minWidth: 220, maxWidth: 420 }}
            options={siteOptions}
            filterOption={(input, option: any) => (option?.search ?? '').includes(input.toLowerCase())}
          />
          <Select value={fy} onChange={setFy} style={{ width: 120 }}
            options={FY_OPTIONS.map((value) => ({ value, label: value }))} />
          <Select value={currency} onChange={chooseCurrency} style={{ width: 100 }}
            options={(report?.currencies || [currency]).map((c) => ({ value: c, label: c }))} />
          {offersPOFy && (
            <Tooltip title="Same FY POs: only receipts on a PO whose PO date is in the chosen FY, as counted in Revenue Realized on the dashboard.">
              <Segmented
                value={samePOFy ? 'same' : 'all'}
                onChange={(value) => setSamePOFy(value === 'same')}
                options={[
                  { value: 'all', label: 'All receipts' },
                  { value: 'same', label: 'Same FY POs' },
                ]}
              />
            </Tooltip>
          )}
          <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>All amounts in {currency}</Text>
        </Space>
        <Space>
          <Button
            onClick={() => setExpandedKeys(allExpanded ? [] : tableRows.map((row) => row.key))}
            disabled={!tableRows.length}
          >
            {allExpanded ? 'Collapse sites' : 'Expand all sites'}
          </Button>
          <Button icon={<DownloadOutlined />} onClick={() => void handleDownload()} disabled={!report?.rows.length}>
            Download Excel
          </Button>
        </Space>
      </Space>

      <Text type="secondary" style={{ display: 'block', fontSize: FONT_SIZE.sm, marginBottom: 12 }}>
        {description}
      </Text>

      {isError && <QueryError what="the report" onRetry={() => refetch()} />}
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
      {samePOFy && !!report?.otherFyPOCount && (
        <Alert type="info" showIcon style={{ marginBottom: 12 }}
          message={`${report.otherFyPOCount} receipt${report.otherFyPOCount === 1 ? ' is' : 's are'} on a PO from another FY and not included. Choose All receipts to include ${report.otherFyPOCount === 1 ? 'it' : 'them'}.`} />
      )}

      <Table<ReportTableRow>
        dataSource={tableRows}
        columns={columns}
        rowKey="key"
        expandable={{ expandedRowKeys: expandedKeys, onExpandedRowsChange: (keys) => setExpandedKeys([...keys]) }}
        rowClassName={(row) => (row.isSite ? 'report-site-row' : '')}
        // Also while another year, currency or site loads over the previous figures.
        loading={isLoading || isPlaceholderData}
        pagination={false}
        size="small"
        scroll={{ x: 900 }}
        locale={{ emptyText: isError && !data
          ? 'The report could not be loaded. Press Retry above.'
          : `No ${kind === 'revenue' ? 'revenue' : 'cash receipts'} for ${fy}` }}
        summary={() => report?.rows.length ? (
          <Table.Summary fixed>
            <Table.Summary.Row style={{ background: '#fafafa' }}>
              <Table.Summary.Cell index={0} className="report-total-label"><Text strong>Total</Text></Table.Summary.Cell>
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
  // Links such as /reports?tab=receipts open a given report.
  const [searchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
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
          defaultActiveKey={requestedTab && requestedTab in REPORTS ? requestedTab : undefined}
          items={(Object.keys(REPORTS) as ReportKind[]).map((kind) => ({
            key: kind,
            label: REPORTS[kind].tab,
            children: <CustomerReportView kind={kind} samePOFyAtStart={kind === requestedTab && searchParams.get('po') === 'same'} />,
          }))}
        />
      </Card>
    </div>
  );
}
