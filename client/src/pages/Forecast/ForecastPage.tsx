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
import { forecastsApi } from '@/api/forecasts';
import { entitiesApi } from '@/api/entities';
import { customersApi } from '@/api/customers';
import { customerPlantsApi } from '@/api/customerPlants';
import { Forecast, ForecastStatus, ForecastMilestoneStatus, Customer, CustomerPlant } from '@/types';
import { useIsForecastUser, useAuthStore } from '@/store/authStore';
import { FORECAST_STATUS_LABELS, FORECAST_STATUS_COLORS, COLORS, FONT_SIZE } from '@/constants/theme';
import { fmt } from '@/utils/format';
import BulkUploadSection from '@/components/BulkUpload/BulkUploadSection';
import {
  ForecastRefData, FailedRow, generateTemplate, parseAndValidate,
  buildErrorWorkbook, exportForecasts, saveBlob,
} from '@/utils/forecastBulk';
import { rejectedRows } from '@/utils/bulkRules';
import ForecastFormDrawer from './ForecastFormDrawer';
import { CurrencyAmounts, CurrencyTotal, sumByCurrency } from '@/components/CurrencyTotals/CurrencyTotals';
import {
  MilestoneStatusCell, MilestoneStatusLineDef, MilestoneStatusTitle,
} from '@/components/MilestoneStatus/MilestoneStatusCell';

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

const FY_OPTIONS = getFYOptions();

/** Lines of the Milestone Status column, in pipeline order. */
const MILESTONE_STATUS_LINES: MilestoneStatusLineDef<keyof ForecastMilestoneStatus>[] = [
  { key: 'forecast', label: 'Forecast', color: COLORS.textSecondary,
    tip: 'Forecast milestones not yet on a SoW, or on a SoW still in Draft' },
  { key: 'sow', label: 'SoW Submitted', color: COLORS.primary,
    tip: 'Milestones on a submitted or signed SoW, the part not yet covered by a PO' },
  { key: 'po', label: 'PO', color: COLORS.purple,
    tip: 'Milestones with a PO, the part not yet invoiced' },
  { key: 'invoiced', label: 'Invoiced', color: '#d46b08',
    tip: 'Milestones invoiced, the part not yet received' },
  { key: 'received', label: 'Amount received', color: COLORS.success,
    tip: 'Milestones for which cash has been received, the amount received' },
];

/** Fiscal quarter of the Forecast Date (Apr–Jun = Q1); undefined on older, undated forecasts. */
function getQuarter(forecastDate?: string): string | undefined {
  if (!forecastDate) return undefined;
  const month = Number(forecastDate.slice(5, 7));
  return `Q${Math.floor(((month + 8) % 12) / 3) + 1}`;
}

export default function ForecastPage() {
  const screens = useBreakpoint();
  const isMobile = !screens.md;
  const isForecastUser = useIsForecastUser();
  const currentUser = useAuthStore((s) => s.user);
  const qc = useQueryClient();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedForecast, setSelectedForecast] = useState<Forecast | null>(null);
  const [fy, setFy] = useState<string | undefined>(undefined);
  const [statusFilter, setStatusFilter] = useState<keyof ForecastMilestoneStatus | undefined>(undefined);
  // Links such as /forecast?status=forecast_cancelled open with that status filter.
  const [searchParams] = useSearchParams();
  const [forecastStatusFilter, setForecastStatusFilter] = useState<ForecastStatus | undefined>(() => {
    const requested = searchParams.get('status');
    return requested && requested in FORECAST_STATUS_LABELS ? requested as ForecastStatus : undefined;
  });
  const [search, setSearch] = useState('');

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['forecasts', fy],
    queryFn: () => forecastsApi.list({ fy, limit: 200 }),
    enabled: isForecastUser,
    // Statuses follow SoWs, POs and invoices, so load them afresh on each visit.
    staleTime: 0,
  });

  const rawForecasts: Forecast[] = (data?.data as any)?.data || [];
  const forecastIds = rawForecasts.map((forecast) => forecast._id);
  const { data: milestoneStatusResponse, isLoading: isMilestoneStatusLoading } = useQuery({
    queryKey: ['forecasts', 'milestone-status', forecastIds],
    queryFn: () => forecastsApi.milestoneStatus(forecastIds),
    enabled: isForecastUser && forecastIds.length > 0,
    // POs and invoices change these figures without touching forecasts, so refetch on each visit.
    staleTime: 0,
  });
  const milestoneStatus = milestoneStatusResponse?.data?.data || {};
  // A forecast matches a milestone status if any of its milestones is at that stage.
  const statusMatched = rawForecasts
    .filter((f) => !forecastStatusFilter || f.status === forecastStatusFilter)
    .filter((f) => !statusFilter || !!milestoneStatus[f._id]?.[statusFilter]);
  const forecasts = search
    ? statusMatched.filter((f) => {
        const cName = typeof f.customerId === 'string' ? '' : (f.customerId as Customer).name;
        const pName = typeof f.plantId === 'string' ? '' : (f.plantId as CustomerPlant).plantName;
        return (
          (f.title ?? '').toLowerCase().includes(search.toLowerCase()) ||
          f.description.toLowerCase().includes(search.toLowerCase()) ||
          f.forecastId.toLowerCase().includes(search.toLowerCase()) ||
          cName.toLowerCase().includes(search.toLowerCase()) ||
          pName.toLowerCase().includes(search.toLowerCase())
        );
      })
    : statusMatched;

  const deactivateMutation = useMutation({
    mutationFn: (id: string) => forecastsApi.deactivate(id),
    onSuccess: () => {
      message.success('Forecast deleted');
      qc.invalidateQueries({ queryKey: ['forecasts'] });
      qc.invalidateQueries({ queryKey: ['dashboard-summary'] });
    },
    onError: () => message.error('Failed to remove forecast'),
  });

  const openCreate = () => {
    setSelectedForecast(null);
    setDrawerOpen(true);
  };

  const openEdit = (f: Forecast) => {
    setSelectedForecast(f);
    setDrawerOpen(true);
  };

  // ── Bulk upload ────────────────────────────────────────────────────────────
  const today = () => new Date().toISOString().slice(0, 10);

  // Reference data for the template dropdowns — restricted to what THIS user can
  // access, mirroring the drawer selectors (finance_admin sees everything;
  // others see only their assigned customers/sites). Entities aren't
  // access-controlled per user, so all are offered.
  const loadRefData = async (): Promise<ForecastRefData> => {
    const [eRes, cRes, pRes] = await Promise.all([
      entitiesApi.list(),
      customersApi.list({ isActive: true, limit: 500 }),
      customerPlantsApi.listAll(),
    ]);
    const allEntities = (eRes.data as any)?.data || [];
    const allCustomers: Customer[] = (cRes.data as any)?.data || [];
    const allPlants: CustomerPlant[] = (pRes.data as any)?.data || [];

    const isAdmin = currentUser?.role === 'finance_admin';
    const idOf = (x: unknown) => (typeof x === 'string' ? x : (x as { _id: string })?._id);
    const assignedCustomers = (currentUser?.assignedCustomers || []).map(idOf);
    const assignedSites = (currentUser?.assignedSites || []).map(idOf);

    return {
      entities: allEntities,
      customers: isAdmin ? allCustomers : allCustomers.filter((c) => assignedCustomers.includes(c._id)),
      plants: isAdmin ? allPlants : allPlants.filter((p) => assignedSites.includes(p._id)),
    };
  };

  const handleDownloadTemplate = async () => {
    try {
      const ref = await loadRefData();
      saveBlob(await generateTemplate(ref), 'forecast-import-template.xlsx');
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

      // Upload the client-valid rows; collect any server-side rejections.
      const serverFailed: FailedRow[] = [];
      let uploaded = 0;
      for (const item of valid) {
        try {
          await forecastsApi.create(item.payload);
          uploaded += 1;
        } catch (err: any) {
          const msg =
            err?.response?.data?.message ||
            err?.response?.data?.errors?.[0]?.msg ||
            'Server rejected this record';
          serverFailed.push(...rejectedRows(item.rows, msg));
        }
      }

      if (uploaded > 0) {
        qc.invalidateQueries({ queryKey: ['forecasts'] });
        qc.invalidateQueries({ queryKey: ['dashboard-summary'] });
      }

      const allFailed = [...failed, ...serverFailed];
      if (allFailed.length > 0) {
        saveBlob(await buildErrorWorkbook(ref, allFailed), `forecast-upload-errors-${today()}.xlsx`);
        Modal.warning({
          title: 'Some records could not be uploaded',
          content: `${uploaded} of ${totalRecords} record(s) uploaded. ${allFailed.length} row(s) could not be uploaded — a file with only those rows has been downloaded, with the reason commented on each flagged cell.`,
        });
      } else {
        Modal.success({
          title: 'Upload successful',
          content: `${uploaded} forecast${uploaded === 1 ? '' : 's'} uploaded successfully.`,
        });
      }
    } catch (err: any) {
      message.error(err?.message || 'Failed to process the uploaded file');
    }
  };

  const handleExport = async () => {
    if (forecasts.length === 0) {
      message.info('No records to export.');
      return;
    }
    try {
      saveBlob(await exportForecasts(forecasts), `forecasts-${fy ?? 'all'}-${today()}.xlsx`);
    } catch {
      message.error('Failed to export records');
    }
  };

  // Kept apart per currency: amounts are never converted for display.
  const totalValue: CurrencyTotal[] = sumByCurrency(forecasts, (f) => f.currency, (f) => f.totalValue || 0);
  // Count of listed forecasts in each status, every status listed even at 0.
  const FORECAST_STATUS_TEXT_COLORS: Record<ForecastStatus, string> = {
    forecast_projected: COLORS.primary,
    fc_partial_projected_signed: '#d48806',
    forecast_signed: '#08979c',
    forecast_cancelled: COLORS.error,
  };
  const statusCounts = (Object.keys(FORECAST_STATUS_LABELS) as ForecastStatus[]).map((status) => ({
    status,
    label: FORECAST_STATUS_LABELS[status],
    color: FORECAST_STATUS_TEXT_COLORS[status],
    count: forecasts.filter((f) => f.status === status).length,
  }));

  const columns = [
    {
      title: 'Forecast ID',
      dataIndex: 'forecastId',
      key: 'forecastId',
      width: 125,
      render: (id: string) => <Text code style={{ fontSize: FONT_SIZE.sm, whiteSpace: 'nowrap' }}>{id}</Text>,
    },
    {
      title: 'Forecast Title',
      dataIndex: 'title',
      key: 'title',
      render: (t?: string) => t ? (
        <Tooltip title={t}>
          <Text ellipsis style={{ maxWidth: 200, fontSize: FONT_SIZE.md }}>{t}</Text>
        </Tooltip>
      ) : <Text type="secondary">—</Text>,
    },
    {
      title: 'Customer / Site',
      key: 'customer',
      width: 180,
      render: (_: unknown, r: Forecast) => {
        const customer = typeof r.customerId === 'string' ? null : r.customerId as Customer;
        const plant = typeof r.plantId === 'string' ? null : r.plantId as CustomerPlant;
        return (
          <div>
            <Text strong style={{ fontSize: 13 }}>{customer?.name || '—'}</Text>
            {plant && (
              <Text type="secondary" style={{ display: 'block', fontSize: 11 }}>
                {plant.plantName} · {plant.plantCode}
              </Text>
            )}
          </div>
        );
      },
    },
    {
      title: 'Quarter / FY',
      dataIndex: 'fy',
      key: 'fy',
      width: 120,
      render: (v: string, r: Forecast) => (
        <Tag>{[getQuarter(r.forecastDate), v].filter(Boolean).join(' · ')}</Tag>
      ),
    },
    {
      title: 'Total Value',
      dataIndex: 'totalValue',
      key: 'totalValue',
      width: 130,
      align: 'right' as const,
      render: (v: number, r: Forecast) => (
        <Text strong style={{ fontSize: FONT_SIZE.md }}>{fmt(v, r.currency)}</Text>
      ),
    },
    {
      title: <MilestoneStatusTitle label="FC MS Status" />,
      key: 'milestoneStatus',
      width: 250,
      render: (_: unknown, r: Forecast) => (
        <MilestoneStatusCell
          summary={milestoneStatus[r._id]}
          lines={MILESTONE_STATUS_LINES}
          currency={r.currency}
          loading={isMilestoneStatusLoading}
        />
      ),
    },
    {
      title: 'Owner',
      key: 'owner',
      width: 120,
      render: (_: unknown, r: Forecast) => {
        const owner = typeof r.ownerId === 'string' ? null : (r.ownerId as any);
        return <Text style={{ fontSize: FONT_SIZE.sm }}>{owner?.name || '—'}</Text>;
      },
    },
    {
      title: 'Status',
      dataIndex: 'status',
      key: 'status',
      width: 190,
      render: (status: ForecastStatus) => (
        <Tag color={FORECAST_STATUS_COLORS[status]}>{FORECAST_STATUS_LABELS[status] || status}</Tag>
      ),
    },
    {
      title: '',
      key: 'actions',
      width: 80,
      render: (_: unknown, r: Forecast) => (
        <Space size={4}>
          <Tooltip title="Edit">
            <Button size="small" icon={<EditOutlined />} onClick={() => openEdit(r)} />
          </Tooltip>
          <Tooltip title="Delete">
            <Popconfirm
              title="Delete this forecast?"
              description="This action cannot be undone."
              onConfirm={() => deactivateMutation.mutate(r._id)}
              okText="Delete"
              okButtonProps={{ danger: true }}
            >
              <Button size="small" danger icon={<DeleteOutlined />} />
            </Popconfirm>
          </Tooltip>
        </Space>
      ),
    },
  ];

  if (!isForecastUser) {
    return (
      <Card>
        <Empty description="You don't have access to the Forecast module." />
      </Card>
    );
  }

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16, flexWrap: 'wrap', gap: 8 }}>
        <div>
          <Title level={isMobile ? 5 : 4} style={{ margin: 0 }}>Revenue Forecast</Title>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.md }}>
            Site-level revenue predictions across financial years
          </Text>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
          {isMobile ? 'New' : 'New Forecast'}
        </Button>
      </div>

      {/* Summary strip */}
      <Row gutter={[10, 10]} style={{ marginBottom: 16 }}>
        <Col xs={24} sm={6}>
          <Card size="small" style={{ height: '100%' }} styles={{ body: { padding: '10px 14px' } }}>
            <Statistic
              title={<span style={{ fontSize: FONT_SIZE.xs }}>Total Forecasts</span>}
              value={forecasts.length}
              valueStyle={{ fontSize: isMobile ? FONT_SIZE.lg : FONT_SIZE.xl, color: COLORS.primary }}
            />
            <CurrencyAmounts totals={totalValue} color="rgba(0,0,0,0.45)" fontSize={FONT_SIZE.xs} />
          </Card>
        </Col>
        <Col xs={24} sm={18}>
          <Card size="small" style={{ height: '100%' }} styles={{ body: { padding: '10px 14px' } }}>
            <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block', marginBottom: 4 }}>
              Forecasts by status
            </Text>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'repeat(2, 1fr)' : 'repeat(4, 1fr)', gap: 8 }}>
              {statusCounts.map((item) => (
                <div key={item.status}>
                  <div style={{ fontSize: isMobile ? FONT_SIZE.lg : FONT_SIZE.xl, color: item.color }}>{item.count}</div>
                  <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>{item.label}</Text>
                </div>
              ))}
            </div>
          </Card>
        </Col>
      </Row>

      {/* Filters */}
      <Card size="small" style={{ marginBottom: 12 }} styles={{ body: { padding: '10px 12px' } }}>
        <Space wrap>
          <Select
            value={fy}
            placeholder="All fiscal years"
            allowClear
            onChange={setFy}
            style={{ width: 150 }}
            options={FY_OPTIONS.map((f) => ({ value: f, label: f }))}
          />
          <Select
            value={forecastStatusFilter}
            placeholder="All forecast statuses"
            allowClear
            style={{ width: 200 }}
            onChange={setForecastStatusFilter}
            options={(Object.keys(FORECAST_STATUS_LABELS) as ForecastStatus[])
              .map((value) => ({ value, label: FORECAST_STATUS_LABELS[value] }))}
          />
          <Select
            value={statusFilter}
            placeholder="All milestone statuses"
            allowClear
            style={{ width: 200 }}
            onChange={setStatusFilter}
            loading={!!statusFilter && isMilestoneStatusLoading}
            options={MILESTONE_STATUS_LINES.map(({ key, label }) => ({ value: key, label }))}
          />
          <Input
            prefix={<SearchOutlined />}
            placeholder="Search customer, site, title or description…"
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
        description="Download the template, fill in your forecasts, and upload. Download exports the currently filtered records."
        onDownloadTemplate={handleDownloadTemplate}
        onUpload={handleUpload}
        onExport={handleExport}
      />

      {/* Table */}
      {isError && <QueryError what="forecasts" onRetry={() => refetch()} />}
      <Card size="small" styles={{ body: { padding: 0 } }}>
        <Table
          dataSource={forecasts}
          columns={columns}
          rowKey="_id"
          loading={isLoading}
          pagination={{ pageSize: 20, showSizeChanger: false, showTotal: (t) => `${t} forecasts` }}
          size="small"
          scroll={{ x: 1340 }}
          locale={{ emptyText: search || fy || statusFilter || forecastStatusFilter
            ? 'No forecasts match the filters.'
            : 'No forecasts yet. Press New Forecast to add one.' }}
        />
      </Card>

      <ForecastFormDrawer
        open={drawerOpen}
        forecast={selectedForecast}
        onClose={() => setDrawerOpen(false)}
        onSuccess={(savedFy) => {
          if (fy && savedFy && savedFy !== fy) setFy(savedFy);
          setDrawerOpen(false);
        }}
      />
    </div>
  );
}
