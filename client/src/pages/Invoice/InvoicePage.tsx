import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Card, Table, Button, Tag, Space, Typography, Select, Input, Statistic,
  Row, Col, Popconfirm, Tooltip, message, Grid, Empty, Modal,
} from 'antd';
import {
  PlusOutlined, EditOutlined, DeleteOutlined, SearchOutlined,
} from '@ant-design/icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import QueryError from '@/components/QueryError';
import InvoiceStatusTag from './InvoiceStatusTag';
import dayjs from 'dayjs';
import { invoicesApi } from '@/api/invoices';
import { customersApi } from '@/api/customers';
import { customerPlantsApi } from '@/api/customerPlants';
import { posApi } from '@/api/pos';
import { sowsApi } from '@/api/sows';
import { Invoice, InvoiceStatus, Customer, CustomerPlant, PO, SOW } from '@/types';
import { useIsForecastUser, useAuthStore } from '@/store/authStore';
import { COLORS, FONT_SIZE } from '@/constants/theme';
import { fmt } from '@/utils/format';
import BulkUploadSection from '@/components/BulkUpload/BulkUploadSection';
import { saveBlob, today, FailedRow } from '@/utils/excelBulk';
import {
  InvoiceRefData, generateTemplate, parseAndValidate, buildInvoiceErrorWorkbook,
  exportInvoices,
} from '@/utils/invoiceBulk';
import { rejectedRows, fetchAllPages } from '@/utils/bulkRules';
import InvoiceFormDrawer from './InvoiceFormDrawer';
import { CurrencyAmounts, CurrencyTotal, sumByCurrency } from '@/components/CurrencyTotals/CurrencyTotals';

const { Title, Text } = Typography;
const { useBreakpoint } = Grid;

const unique = (values: (string | undefined)[]): string[] =>
  Array.from(new Set(values.filter((value): value is string => !!value)));

/** The milestones an invoice bills, with the SoW each belongs to. */
const billedMilestones = (invoice: Invoice) =>
  (invoice.lineItems || []).flatMap((line) => (line.milestoneAllocations || []).map((item) => {
    const sow = typeof item.sowId === 'string' ? undefined : item.sowId;
    return {
      key: item.sowMilestoneId,
      sow,
      milestone: sow?.milestones?.find((milestone) => milestone._id === item.sowMilestoneId),
      amount: item.amount,
    };
  }));

export default function InvoicePage() {
  const screens = useBreakpoint();
  const isMobile = !screens.md;
  const isForecastUser = useIsForecastUser();
  const currentUser = useAuthStore((s) => s.user);
  const qc = useQueryClient();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedInvoice, setSelectedInvoice] = useState<Invoice | null>(null);
  // Links such as /invoices?status=draft open with that status filter.
  const [searchParams] = useSearchParams();
  const [statusFilter, setStatusFilter] = useState<InvoiceStatus | undefined>(
    () => {
      const requested = searchParams.get('status');
      return requested && ['draft', 'issued', 'partial', 'paid', 'cancelled', 'overdue'].includes(requested)
        ? requested as InvoiceStatus
        : undefined;
    },
  );
  // /invoices?due=14 lists issued invoices due for payment in the next 14 days.
  const [dueWithinDays, setDueWithinDays] = useState<number | undefined>(() => {
    const days = Number(searchParams.get('due'));
    return Number.isInteger(days) && days >= 1 && days <= 90 ? days : undefined;
  });
  const [search, setSearch] = useState('');

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['invoices', statusFilter, dueWithinDays],
    queryFn: () => invoicesApi.list(dueWithinDays ? { dueWithinDays, limit: 200 } : { status: statusFilter, limit: 200 }),
    enabled: isForecastUser,
  });

  const rawInvoices: Invoice[] = (data?.data as any)?.data || [];
  const invoices = search
    ? rawInvoices.filter((inv) => {
        const cName = typeof inv.customerId === 'string' ? '' : (inv.customerId as Customer).name;
        return (
          inv.invoiceNumber.toLowerCase().includes(search.toLowerCase()) ||
          cName.toLowerCase().includes(search.toLowerCase())
        );
      })
    : rawInvoices;

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['invoices'] });
    qc.invalidateQueries({ queryKey: ['pos'] });
    qc.invalidateQueries({ queryKey: ['forecast-milestone-breakdown'] });
    qc.invalidateQueries({ queryKey: ['forecasts'] });
    qc.invalidateQueries({ queryKey: ['dashboard-summary'] });
  };

  const removeMutation = useMutation({
    mutationFn: (id: string) => invoicesApi.deactivate(id),
    onSuccess: () => { message.success('Invoice deleted'); invalidate(); },
    onError: (e: any) => message.error(e?.response?.data?.message || 'Failed to remove invoice'),
  });

  const openCreate = () => { setSelectedInvoice(null); setDrawerOpen(true); };
  const openEdit = (inv: Invoice) => { setSelectedInvoice(inv); setDrawerOpen(true); };

  // ── Bulk upload ────────────────────────────────────────────────────────────
  // Reference data restricted to what THIS user can access (admins see all).
  const loadRefData = async (): Promise<InvoiceRefData> => {
    const [cRes, pRes, allPos, allSows, allInvoices] = await Promise.all([
      customersApi.list({ isActive: true, limit: 500 }),
      customerPlantsApi.listAll(),
      fetchAllPages<PO>((page, limit) => posApi.list({ page, limit })),
      fetchAllPages<SOW>((page, limit) => sowsApi.list({ page, limit })),
      fetchAllPages<Invoice>((page, limit) => invoicesApi.list({ page, limit })),
    ]);
    const allCustomers: Customer[] = (cRes.data as any)?.data || [];
    const allPlants: CustomerPlant[] = (pRes.data as any)?.data || [];

    const isAdmin = currentUser?.role === 'finance_admin';
    const idOf = (x: unknown) => (typeof x === 'string' ? x : (x as { _id: string })?._id);
    const aCust = (currentUser?.assignedCustomers || []).map(idOf);
    const aSite = (currentUser?.assignedSites || []).map(idOf);

    return {
      customers: isAdmin ? allCustomers : allCustomers.filter((c) => aCust.includes(c._id)),
      plants: isAdmin ? allPlants : allPlants.filter((p) => aSite.includes(p._id)),
      pos: isAdmin ? allPos : allPos.filter((po) => aCust.includes(String(idOf(po.customerId)))),
      sows: allSows,
      invoices: allInvoices,
    };
  };

  const handleDownloadTemplate = async () => {
    try {
      const ref = await loadRefData();
      saveBlob(await generateTemplate(ref), 'invoice-import-template.xlsx');
    } catch {
      message.error('Failed to generate the template');
    }
  };

  const handleUpload = async (file: File) => {
    try {
      const ref = await loadRefData();
      const { valid, failed, totalDataRows, totalRecords } = await parseAndValidate(file, ref);
      if (totalDataRows === 0) {
        message.warning('The uploaded file has no data rows.');
        return;
      }

      const serverFailed: FailedRow[] = [];
      let uploaded = 0;
      for (const item of valid) {
        try {
          await invoicesApi.create(item.payload);
          uploaded += 1;
        } catch (err: any) {
          const msg = err?.response?.data?.message || err?.response?.data?.errors?.[0]?.msg || 'Server rejected this record';
          serverFailed.push(...rejectedRows(item.rows, msg));
        }
      }

      if (uploaded > 0) invalidate();

      const allFailed = [...failed, ...serverFailed];
      if (allFailed.length > 0) {
        saveBlob(await buildInvoiceErrorWorkbook(ref, allFailed), `invoice-upload-errors-${today()}.xlsx`);
        Modal.warning({
          title: 'Some records could not be uploaded',
          content: `${uploaded} of ${totalRecords} record(s) uploaded as drafts. ${allFailed.length} row(s) could not be uploaded — a file with only those rows has been downloaded, with the reason commented on each flagged cell.`,
        });
      } else {
        Modal.success({
          title: 'Upload successful',
          content: `${uploaded} invoice${uploaded === 1 ? '' : 's'} created as draft${uploaded === 1 ? '' : 's'}. Review and issue them from the list.`,
        });
      }
    } catch (err: any) {
      message.error(err?.message || 'Failed to process the uploaded file');
    }
  };

  const handleExport = async () => {
    if (invoices.length === 0) {
      message.info('No records to export.');
      return;
    }
    try {
      saveBlob(await exportInvoices(invoices), `invoices-${today()}.xlsx`);
    } catch {
      message.error('Failed to export records');
    }
  };

  // Kept apart per currency: amounts are never converted for display.
  const totalBilled: CurrencyTotal[] = sumByCurrency(
    invoices.filter((i) => i.status !== 'cancelled' && i.status !== 'draft'),
    (i) => i.currency,
    (i) => i.totalAmount || 0,
  );
  const drafts = invoices.filter((i) => i.status === 'draft').length;
  const outstanding: CurrencyTotal[] = sumByCurrency(invoices, (i) => i.currency, (i) => i.outstandingAmount || 0)
    .filter((total) => total.amount !== 0);

  const columns = [
    {
      title: 'Invoice #',
      dataIndex: 'invoiceNumber',
      key: 'invoiceNumber',
      width: 140,
      render: (n: string) => <Text code style={{ fontSize: FONT_SIZE.sm }}>{n}</Text>,
    },
    {
      title: 'Customer / Site',
      key: 'customer',
      width: 170,
      render: (_: unknown, r: Invoice) => {
        const customer = typeof r.customerId === 'string' ? null : r.customerId as Customer;
        const plant = typeof r.plantId === 'string' ? null : r.plantId as CustomerPlant;
        return (
          <div>
            <Text strong style={{ fontSize: FONT_SIZE.md }}>{customer?.name || '—'}</Text>
            {plant && (
              <Text type="secondary" style={{ display: 'block', fontSize: FONT_SIZE.xs }}>
                {plant.plantName} · {plant.plantCode}
              </Text>
            )}
          </div>
        );
      },
    },
    {
      title: 'Linked PO / SoW / Forecast',
      key: 'links',
      width: 215,
      render: (_: unknown, r: Invoice) => {
        const poNumbers = unique((r.lineItems || []).map((line) =>
          line.poNumber || (typeof line.poId === 'string' ? '' : line.poId.poNumber)));
        const sows = billedMilestones(r).map((item) => item.sow);
        // ID → title, for the hover text on SoW and forecast tags (a PO has no title).
        const titles = new Map<string, string | undefined>();
        for (const sow of sows) {
          if (!sow?.sowId) continue;
          titles.set(sow.sowId, sow.title);
          const forecast = sow.forecastId;
          if (forecast && typeof forecast !== 'string' && forecast.forecastId) titles.set(forecast.forecastId, forecast.title);
        }
        const links: [string, string[], string | undefined, boolean][] = [
          ['PO', poNumbers, undefined, false],
          ['SoW', unique(sows.map((sow) => sow?.sowId)), undefined, true],
          ['Forecast', unique(sows.map((sow) =>
            sow?.forecastId && typeof sow.forecastId !== 'string' ? sow.forecastId.forecastId : undefined)), 'blue', true],
        ];
        return (
          <Space direction="vertical" size={2}>
            {links.map(([label, values, color, hasTitle]) => (
              <Space key={label} wrap size={[4, 4]}>
                <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>{label}</Text>
                {values.length
                  ? values.map((value) => hasTitle ? (
                    <Tooltip key={value} title={titles.get(value) || 'No title'}>
                      <Tag color={color} style={{ cursor: 'default' }}>{value}</Tag>
                    </Tooltip>
                  ) : <Tag key={value} color={color}>{value}</Tag>)
                  : <Text type="secondary">—</Text>}
              </Space>
            ))}
          </Space>
        );
      },
    },
    {
      title: 'Payment Milestones',
      key: 'milestones',
      width: 215,
      render: (_: unknown, r: Invoice) => {
        const items = billedMilestones(r);
        if (items.length === 0) return <Text type="secondary">Not allocated</Text>;
        return items.map(({ key, milestone, amount }) => (
          <div key={key}>
            <Text style={{ fontSize: FONT_SIZE.sm }}>
              {milestone?.forecastMilestoneId || milestone?.milestoneNo || '—'}
            </Text>
            <Text type="secondary" style={{ display: 'block', fontSize: FONT_SIZE.xs }}>
              {fmt(amount, r.currency)}
              {milestone && amount < milestone.amount - 0.01 && ` of ${fmt(milestone.amount, r.currency)}`}
            </Text>
          </div>
        ));
      },
    },
    {
      title: 'Invoice Date',
      dataIndex: 'invoiceDate',
      key: 'invoiceDate',
      width: 110,
      render: (d: string) => <Text style={{ fontSize: FONT_SIZE.xs }}>{dayjs(d).format('DD MMM YYYY')}</Text>,
    },
    {
      title: <>Payment<br />Due Date</>,
      dataIndex: 'payByDate',
      key: 'payByDate',
      width: 110,
      render: (d: string) => <Text style={{ fontSize: FONT_SIZE.xs }}>{dayjs(d).format('DD MMM YYYY')}</Text>,
    },
    {
      title: <Tooltip title="Expected Amount">Expected Amt</Tooltip>,
      dataIndex: 'invoiceValue',
      key: 'invoiceValue',
      width: 130,
      align: 'right' as const,
      render: (v: number, r: Invoice) => (
        <Text strong style={{ fontSize: FONT_SIZE.md }}>{fmt(v || 0, r.currency)}</Text>
      ),
    },
    {
      title: <Tooltip title="Received Amount">Received Amt</Tooltip>,
      dataIndex: 'realizedAmount',
      key: 'realizedAmount',
      width: 130,
      align: 'right' as const,
      render: (v: number, r: Invoice) => (
        <Text strong style={{ fontSize: FONT_SIZE.md, color: COLORS.success }}>{fmt(v || 0, r.currency)}</Text>
      ),
    },
    {
      title: 'Status',
      dataIndex: 'status',
      key: 'status',
      width: 130,
      render: (_: InvoiceStatus, r: Invoice) => <InvoiceStatusTag invoice={r} />,
    },
    {
      title: '',
      key: 'actions',
      width: 80,
      render: (_: unknown, r: Invoice) => {
        const removable = r.status === 'draft' || r.status === 'cancelled';
        return (
          <Space size={4}>
            <Tooltip title="Edit">
              <Button size="small" icon={<EditOutlined />} onClick={() => openEdit(r)} />
            </Tooltip>
            <Tooltip title={removable ? 'Delete' : 'Only draft or cancelled invoices can be deleted. Cancel it from its drawer first.'}>
              {/* The span lets the tooltip show while the button is disabled. */}
              <span>
              <Popconfirm
                title="Delete this invoice?"
                description="This action cannot be undone."
                disabled={!removable}
                onConfirm={() => removeMutation.mutate(r._id)}
                okText="Delete"
                okButtonProps={{ danger: true }}
              >
                <Button size="small" danger disabled={!removable} icon={<DeleteOutlined />} />
              </Popconfirm>
              </span>
            </Tooltip>
          </Space>
        );
      },
    },
  ];

  if (!isForecastUser) {
    return (
      <Card>
        <Empty description="You don't have access to the Invoices module." />
      </Card>
    );
  }

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16, flexWrap: 'wrap', gap: 8 }}>
        <div>
          <Title level={isMobile ? 5 : 4} style={{ margin: 0 }}>Invoices</Title>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.md }}>
            Raise invoices against purchase orders and generate the invoice PDF
          </Text>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
          {isMobile ? 'New' : 'New Invoice'}
        </Button>
      </div>

      {/* Summary strip */}
      <Row gutter={[10, 10]} style={{ marginBottom: 16 }}>
        {[
          { label: 'Billed (issued)', value: totalBilled as number | CurrencyTotal[], color: COLORS.primary },
          { label: 'Outstanding',     value: outstanding as number | CurrencyTotal[], color: COLORS.purple },
          { label: 'Drafts',          value: drafts,      color: COLORS.success },
        ].map((item) => (
          <Col xs={24} sm={8} key={item.label}>
            <Card size="small" styles={{ body: { padding: '10px 14px' } }}>
              {Array.isArray(item.value) ? (
                <>
                  <div style={{ fontSize: FONT_SIZE.xs, color: 'rgba(0,0,0,0.45)', marginBottom: 4 }}>{item.label}</div>
                  <CurrencyAmounts totals={item.value} color={item.color} fontSize={isMobile ? FONT_SIZE.lg : FONT_SIZE.xl} />
                </>
              ) : (
                <Statistic
                  title={<span style={{ fontSize: FONT_SIZE.xs }}>{item.label}</span>}
                  value={item.value}
                  valueStyle={{ fontSize: isMobile ? FONT_SIZE.lg : FONT_SIZE.xl, color: item.color }}
                />
              )}
            </Card>
          </Col>
        ))}
      </Row>

      {/* Filters */}
      <Card size="small" style={{ marginBottom: 12 }} styles={{ body: { padding: '10px 12px' } }}>
        <Space wrap>
          <Select
            value={statusFilter}
            placeholder="All statuses"
            allowClear
            style={{ width: 160 }}
            onChange={(value) => { setStatusFilter(value); setDueWithinDays(undefined); }}
            options={[
              { value: 'draft',     label: 'Draft' },
              { value: 'issued',    label: 'Issued' },
              { value: 'partial',   label: 'Partially Paid' },
              { value: 'paid',      label: 'Paid' },
              { value: 'overdue',   label: 'Overdue' },
              { value: 'cancelled', label: 'Cancelled' },
            ]}
          />
          {dueWithinDays && (
            <Tag closable color="blue" onClose={() => setDueWithinDays(undefined)} style={{ marginInlineEnd: 0, padding: '4px 8px' }}>
              Due for payment in the next {dueWithinDays} days
            </Tag>
          )}
          <Input
            prefix={<SearchOutlined />}
            placeholder="Search invoice # or customer…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            allowClear
            style={{ width: isMobile ? '100%' : 280 }}
          />
        </Space>
      </Card>

      {/* Bulk Upload */}
      <BulkUploadSection
        title="Bulk Upload"
        description="Download the template, fill in your invoices (one PO line per row), and upload — they're created as drafts. Download exports the currently filtered records."
        onDownloadTemplate={handleDownloadTemplate}
        onUpload={handleUpload}
        onExport={handleExport}
      />

      {/* Table */}
      {isError && <QueryError what="invoices" onRetry={() => refetch()} />}
      <Card size="small" styles={{ body: { padding: 0 } }}>
        <Table
          dataSource={invoices}
          columns={columns}
          rowKey="_id"
          loading={isLoading}
          pagination={{ pageSize: 20, showSizeChanger: false, showTotal: (t) => `${t} invoices` }}
          size="small"
          scroll={{ x: 1410 }}
          locale={{ emptyText: search || statusFilter || dueWithinDays
            ? 'No invoices match the filters.'
            : 'No invoices yet. Press New Invoice to add one.' }}
        />
      </Card>

      <InvoiceFormDrawer
        open={drawerOpen}
        invoice={selectedInvoice}
        onClose={() => setDrawerOpen(false)}
        onSuccess={() => setDrawerOpen(false)}
      />

    </div>
  );
}
