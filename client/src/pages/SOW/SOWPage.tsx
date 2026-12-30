import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Card, Table, Button, Space, Typography, Select, Input, Statistic, Tag,
  Row, Col, Popconfirm, Tooltip, message, Grid, Empty, Modal,
} from 'antd';
import {
  PlusOutlined, EditOutlined, DeleteOutlined, SearchOutlined,
} from '@ant-design/icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import QueryError from '@/components/QueryError';
import { sowsApi } from '@/api/sows';
import { entitiesApi } from '@/api/entities';
import { customersApi } from '@/api/customers';
import { customerPlantsApi } from '@/api/customerPlants';
import { forecastsApi } from '@/api/forecasts';
import { SOW, SOWStatus, SOWMilestoneStatus, Customer, CustomerPlant, Forecast } from '@/types';
import { useIsForecastUser, useAuthStore } from '@/store/authStore';
import { SOW_STATUS_OPTIONS, SOW_STATUS_COLORS, SOW_STATUS_LABELS, COLORS, FONT_SIZE } from '@/constants/theme';
import { currentSowStatus } from '@/utils/sowStatus';
import { fmt } from '@/utils/format';
import { getFYOptions } from '@/utils/forecastBulk';
import BulkUploadSection from '@/components/BulkUpload/BulkUploadSection';
import { saveBlob, today, FailedRow } from '@/utils/excelBulk';
import {
  SowRefData, generateTemplate, parseAndValidate, buildSowErrorWorkbook,
  exportSows,
} from '@/utils/sowBulk';
import { rejectedRows, fetchAllPages } from '@/utils/bulkRules';
import SOWFormDrawer from './SOWFormDrawer';
import {
  MilestoneStatusCell, MilestoneStatusLineDef, MilestoneStatusTitle,
} from '@/components/MilestoneStatus/MilestoneStatusCell';

const { Title, Text } = Typography;
const { useBreakpoint } = Grid;

const FY_OPTIONS = getFYOptions();

/** Lines of the SoW Milestone Status column, in pipeline order. Only this SoW's milestones count. */
const SOW_MILESTONE_STATUS_LINES: MilestoneStatusLineDef<keyof SOWMilestoneStatus>[] = [
  { key: 'draft', label: 'Draft', color: COLORS.textSecondary,
    tip: 'Milestones of this SoW while it is in Draft, the part not yet covered by a PO' },
  { key: 'sow', label: 'SoW Submitted', color: COLORS.primary,
    tip: 'Milestones of this submitted or signed SoW, the part not yet covered by a PO' },
  { key: 'cancelled', label: 'Cancelled', color: COLORS.error,
    tip: 'Milestones of this cancelled SoW' },
  { key: 'po', label: 'PO', color: COLORS.purple,
    tip: 'Milestones with a PO, the part not yet invoiced' },
  { key: 'invoiced', label: 'Invoiced', color: '#d46b08',
    tip: 'Milestones invoiced, the part not yet received' },
  { key: 'received', label: 'Amount received', color: COLORS.success,
    tip: 'Milestones for which cash has been received, the amount received' },
];

export default function SOWPage() {
  const screens = useBreakpoint();
  const isMobile = !screens.md;
  const isForecastUser = useIsForecastUser();
  const currentUser = useAuthStore((s) => s.user);
  const qc = useQueryClient();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedSOW, setSelectedSOW] = useState<SOW | null>(null);
  // Links such as /sow?status=cancelled open with that status filter.
  const [searchParams] = useSearchParams();
  const [statusFilter, setStatusFilter] = useState<SOWStatus | undefined>(() => {
    const requested = searchParams.get('status');
    return requested && ['draft', 'submitted', 'signed', 'cancelled'].includes(requested)
      ? requested as SOWStatus
      : undefined;
  });
  const [fyFilter, setFyFilter] = useState<string | undefined>(undefined);
  const [search, setSearch] = useState('');

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['sows', fyFilter, statusFilter],
    queryFn: () => sowsApi.list({ fy: fyFilter, status: statusFilter, limit: 200 }),
    enabled: isForecastUser,
  });

  const rawSOWs: SOW[] = (data?.data as any)?.data || [];
  const sowIds = rawSOWs.map((sow) => sow._id);
  const { data: milestoneStatusResponse, isLoading: isMilestoneStatusLoading } = useQuery({
    queryKey: ['sows', 'milestone-status', sowIds],
    queryFn: () => sowsApi.milestoneStatus(sowIds),
    enabled: isForecastUser && sowIds.length > 0,
    // POs and invoices change these figures without touching SoWs, so refetch on each visit.
    staleTime: 0,
  });
  const milestoneStatus = milestoneStatusResponse?.data?.data || {};
  const sows = search
    ? rawSOWs.filter((s) => {
        const cName = typeof s.customerId === 'string' ? '' : (s.customerId as Customer).name;
        const pName = typeof s.plantId === 'string' ? '' : (s.plantId as CustomerPlant)?.plantName || '';
        return (
          s.title.toLowerCase().includes(search.toLowerCase()) ||
          s.sowId.toLowerCase().includes(search.toLowerCase()) ||
          cName.toLowerCase().includes(search.toLowerCase()) ||
          pName.toLowerCase().includes(search.toLowerCase())
        );
      })
    : rawSOWs;

  const deactivateMutation = useMutation({
    mutationFn: (id: string) => sowsApi.deactivate(id),
    onSuccess: () => {
      message.success('SoW deleted');
      qc.invalidateQueries({ queryKey: ['sows'] });
      qc.invalidateQueries({ queryKey: ['forecasts'] });
      qc.invalidateQueries({ queryKey: ['forecast-milestone-breakdown'] });
    },
    onError: () => message.error('Failed to remove SoW'),
  });

  const openCreate = () => {
    setSelectedSOW(null);
    setDrawerOpen(true);
  };

  const openEdit = (s: SOW) => {
    setSelectedSOW(s);
    setDrawerOpen(true);
  };

  // ── Bulk upload ────────────────────────────────────────────────────────────
  // Reference data restricted to what THIS user can access (admins see all).
  const loadRefData = async (): Promise<SowRefData> => {
    const [eRes, cRes, pRes, allForecasts, allSows] = await Promise.all([
      entitiesApi.list(),
      customersApi.list({ isActive: true, limit: 500 }),
      customerPlantsApi.listAll(),
      fetchAllPages<Forecast>((page, limit) => forecastsApi.list({ page, limit })),
      fetchAllPages<SOW>((page, limit) => sowsApi.list({ page, limit })),
    ]);
    const allEntities = (eRes.data as any)?.data || [];
    const allCustomers: Customer[] = (cRes.data as any)?.data || [];
    const allPlants: CustomerPlant[] = (pRes.data as any)?.data || [];

    const isAdmin = currentUser?.role === 'finance_admin';
    const idOf = (x: unknown) => (typeof x === 'string' ? x : (x as { _id: string })?._id);
    const aCust = (currentUser?.assignedCustomers || []).map(idOf);
    const aSite = (currentUser?.assignedSites || []).map(idOf);

    return {
      entities: allEntities,
      customers: isAdmin ? allCustomers : allCustomers.filter((c) => aCust.includes(c._id)),
      plants: isAdmin ? allPlants : allPlants.filter((p) => aSite.includes(p._id)),
      forecasts: isAdmin ? allForecasts : allForecasts.filter((f) => aCust.includes(String(idOf(f.customerId)))),
      sows: allSows,
    };
  };

  const handleDownloadTemplate = async () => {
    try {
      const ref = await loadRefData();
      saveBlob(await generateTemplate(ref), 'sow-import-template.xlsx');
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
          await sowsApi.create(item.payload);
          uploaded += 1;
        } catch (err: any) {
          const msg = err?.response?.data?.message || err?.response?.data?.errors?.[0]?.msg || 'Server rejected this record';
          serverFailed.push(...rejectedRows(item.rows, msg));
        }
      }

      if (uploaded > 0) {
        qc.invalidateQueries({ queryKey: ['sows'] });
        qc.invalidateQueries({ queryKey: ['forecasts'] });
        qc.invalidateQueries({ queryKey: ['forecast-milestone-breakdown'] });
      }

      const allFailed = [...failed, ...serverFailed];
      if (allFailed.length > 0) {
        saveBlob(await buildSowErrorWorkbook(ref, allFailed), `sow-upload-errors-${today()}.xlsx`);
        Modal.warning({
          title: 'Some records could not be uploaded',
          content: `${uploaded} of ${totalRecords} record(s) uploaded. ${allFailed.length} row(s) could not be uploaded — a file with only those rows has been downloaded, with the reason commented on each flagged cell.`,
        });
      } else {
        Modal.success({
          title: 'Upload successful',
          content: `${uploaded} SoW${uploaded === 1 ? '' : 's'} uploaded successfully.`,
        });
      }
    } catch (err: any) {
      message.error(err?.message || 'Failed to process the uploaded file');
    }
  };

  const handleExport = async () => {
    if (sows.length === 0) {
      message.info('No records to export.');
      return;
    }
    try {
      saveBlob(await exportSows(sows), `sows-${today()}.xlsx`);
    } catch {
      message.error('Failed to export records');
    }
  };

  // Count of SoWs in each status, every status listed even at 0.
  const statusCounts = SOW_STATUS_OPTIONS.map(({ value, label }) => ({
    value,
    label,
    count: sows.filter((s) => currentSowStatus(s) === value).length,
  }));
  const STATUS_TEXT_COLORS: Record<string, string> = {
    draft: COLORS.textSecondary,
    submitted: COLORS.primary,
    signed: COLORS.success,
    cancelled: COLORS.error,
  };

  const columns = [
    {
      title: 'SoW ID',
      dataIndex: 'sowId',
      key: 'sowId',
      width: 130,
      render: (id: string) => <Text code style={{ fontSize: FONT_SIZE.sm }}>{id}</Text>,
    },
    {
      title: 'SoW Title',
      dataIndex: 'title',
      key: 'title',
      render: (t: string) => (
        <Tooltip title={t}>
          <Text ellipsis style={{ maxWidth: 200, fontSize: FONT_SIZE.md }}>{t}</Text>
        </Tooltip>
      ),
    },
    {
      title: 'Customer / Site',
      key: 'customer',
      render: (_: unknown, r: SOW) => {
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
      title: 'Total Value',
      dataIndex: 'totalValue',
      key: 'totalValue',
      width: 130,
      align: 'right' as const,
      render: (v: number, r: SOW) => (
        <Text strong style={{ fontSize: FONT_SIZE.md }}>{fmt(v || 0, r.currency)}</Text>
      ),
    },
    {
      title: <MilestoneStatusTitle label="SoW MS Status" fullLabel="SoW Milestone Status" />,
      key: 'milestoneStatus',
      width: 260,
      render: (_: unknown, r: SOW) => (
        <MilestoneStatusCell
          summary={milestoneStatus[r._id]}
          lines={SOW_MILESTONE_STATUS_LINES}
          currency={r.currency || ''}
          loading={isMilestoneStatusLoading}
        />
      ),
    },
    {
      title: 'Forecast',
      key: 'forecast',
      width: 110,
      render: (_: unknown, r: SOW) => {
        if (!r.forecastId) return <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>—</Text>;
        const fc = typeof r.forecastId === 'string' ? null : r.forecastId as Forecast;
        return <Text code style={{ fontSize: FONT_SIZE.xs }}>{fc?.forecastId || '—'}</Text>;
      },
    },
    {
      title: 'Status',
      key: 'status',
      width: 110,
      render: (_: unknown, r: SOW) => {
        const status = currentSowStatus(r);
        return <Tag color={SOW_STATUS_COLORS[status]}>{SOW_STATUS_LABELS[status] || status}</Tag>;
      },
    },
    {
      title: '',
      key: 'actions',
      width: 80,
      render: (_: unknown, r: SOW) => (
        <Space size={4}>
          <Tooltip title="Edit">
            <Button size="small" icon={<EditOutlined />} onClick={() => openEdit(r)} />
          </Tooltip>
          <Tooltip title="Delete">
            <Popconfirm
              title="Delete this SoW?"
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
        <Empty description="You don't have access to the SoW module." />
      </Card>
    );
  }

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16, flexWrap: 'wrap', gap: 8 }}>
        <div>
          <Title level={isMobile ? 5 : 4} style={{ margin: 0 }}>Statements of Work</Title>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.md }}>
            Manage SoWs, milestones, and forecast linkages
          </Text>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
          {isMobile ? 'New' : 'New SoW'}
        </Button>
      </div>

      {/* Summary strip */}
      <Row gutter={[10, 10]} style={{ marginBottom: 16 }}>
        <Col xs={24} sm={8}>
          <Card size="small" style={{ height: '100%' }} styles={{ body: { padding: '10px 14px' } }}>
            <Statistic
              title={<span style={{ fontSize: FONT_SIZE.xs }}>Total SoWs</span>}
              value={sows.length}
              valueStyle={{ fontSize: isMobile ? FONT_SIZE.lg : FONT_SIZE.xl, color: COLORS.primary }}
            />
          </Card>
        </Col>
        <Col xs={24} sm={16}>
          <Card size="small" style={{ height: '100%' }} styles={{ body: { padding: '10px 14px' } }}>
            <Text type="secondary" style={{ fontSize: FONT_SIZE.xs, display: 'block', marginBottom: 4 }}>
              SoWs by status
            </Text>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'repeat(2, 1fr)' : 'repeat(4, 1fr)', gap: 8 }}>
              {statusCounts.map((item) => (
                <div key={item.value}>
                  <div style={{ fontSize: isMobile ? FONT_SIZE.lg : FONT_SIZE.xl, color: STATUS_TEXT_COLORS[item.value] }}>
                    {item.count}
                  </div>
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
            value={fyFilter}
            placeholder="All fiscal years"
            allowClear
            style={{ width: 150 }}
            onChange={setFyFilter}
            options={FY_OPTIONS.map((fy) => ({ value: fy, label: fy }))}
          />
          <Select
            value={statusFilter}
            placeholder="All statuses"
            allowClear
            style={{ width: 150 }}
            onChange={setStatusFilter}
            options={SOW_STATUS_OPTIONS}
          />
          <Input
            prefix={<SearchOutlined />}
            placeholder="Search SoW ID, customer, title…"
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
        description="Download the template, fill in your SoWs (one milestone per row), and upload. Download exports the currently filtered records."
        onDownloadTemplate={handleDownloadTemplate}
        onUpload={handleUpload}
        onExport={handleExport}
      />

      {/* Table */}
      {isError && <QueryError what="SoWs" onRetry={() => refetch()} />}
      <Card size="small" styles={{ body: { padding: 0 } }}>
        <Table
          dataSource={sows}
          columns={columns}
          rowKey="_id"
          loading={isLoading}
          pagination={{ pageSize: 20, showSizeChanger: false, showTotal: (t) => `${t} SoWs` }}
          size="small"
          scroll={{ x: 1120 }}
          locale={{ emptyText: search || fyFilter || statusFilter
            ? 'No SoWs match the filters.'
            : 'No SoWs yet. Press New SoW to add one.' }}
        />
      </Card>

      <SOWFormDrawer
        open={drawerOpen}
        sow={selectedSOW}
        onClose={() => setDrawerOpen(false)}
        onSuccess={() => setDrawerOpen(false)}
      />
    </div>
  );
}
