import { useState } from 'react';
import { Button, Card, Col, Input, Row, Select, Space, Table, Tag, Typography } from 'antd';
import { ClearOutlined, FilterOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { activityLogsApi, StatusActivityFilters } from '@/api/activityLogs';
import {
  StatusActivity, StatusActivityEntityType, ForecastStatus, POStatus, InvoiceStatus,
} from '@/types';
import {
  FORECAST_STATUS_LABELS, PO_STATUS_COLORS, PO_STATUS_LABELS, INVOICE_STATUS_COLORS,
  INVOICE_STATUS_LABELS,
} from '@/constants/theme';
import { sowStatusHistoryLabel } from '@/utils/sowStatus';
import { FONT_SIZE } from '@/constants/theme';

const { Title, Text } = Typography;
const PAGE_SIZE = 25;

const ENTITY_LABELS: Record<StatusActivityEntityType, string> = {
  forecast: 'Forecast',
  sow: 'SoW',
  po: 'PO',
  invoice: 'Invoice',
  expenditure: 'Expenditure',
};

function statusLabel(type: StatusActivityEntityType, status?: string): string {
  // Expenditure entries hold the month's total before and after, e.g. "EUR 1,000".
  if (type === 'expenditure') return status || 'None';
  if (!status) return 'Created';
  if (type === 'forecast') return FORECAST_STATUS_LABELS[status as ForecastStatus] || status;
  if (type === 'sow') return sowStatusHistoryLabel(status);
  if (type === 'po') return PO_STATUS_LABELS[status as POStatus] || status;
  return INVOICE_STATUS_LABELS[status as InvoiceStatus] || status;
}

function statusColor(type: StatusActivityEntityType, status: string): string | undefined {
  if (type === 'expenditure') return 'purple';
  if (type === 'po') return PO_STATUS_COLORS[status as POStatus];
  if (type === 'invoice') return INVOICE_STATUS_COLORS[status as InvoiceStatus];
  return undefined;
}

export default function ActivityLogPage() {
  const [draftFilters, setDraftFilters] = useState<StatusActivityFilters>({});
  const [filters, setFilters] = useState<StatusActivityFilters>({ page: 1, limit: PAGE_SIZE });
  const { data: response, isLoading, isError } = useQuery({
    queryKey: ['activity-logs', filters],
    queryFn: () => activityLogsApi.list(filters),
  });
  const events: StatusActivity[] = response?.data.data || [];
  const pagination = (response?.data as any)?.pagination;
  const total = pagination?.total || 0;

  const setDraftFilter = (key: keyof StatusActivityFilters, value?: string) => {
    setDraftFilters((current) => ({ ...current, [key]: value || undefined }));
  };
  const applyFilters = () => setFilters({ ...draftFilters, page: 1, limit: PAGE_SIZE });
  const clearFilters = () => {
    setDraftFilters({});
    setFilters({ page: 1, limit: PAGE_SIZE });
  };

  const columns = [
    {
      title: 'Date / Time',
      dataIndex: 'changedAt',
      key: 'changedAt',
      width: 165,
      render: (value: string) => dayjs(value).format('DD MMM YYYY, HH:mm'),
    },
    {
      title: 'Type',
      dataIndex: 'entityType',
      key: 'entityType',
      width: 100,
      render: (value: StatusActivityEntityType) => <Tag>{ENTITY_LABELS[value]}</Tag>,
    },
    {
      title: 'Record',
      key: 'entity',
      width: 150,
      render: (_: unknown, event: StatusActivity) => <Text code>{event.entityNumber}</Text>,
    },
    {
      title: 'Status / amount change',
      key: 'transition',
      width: 250,
      render: (_: unknown, event: StatusActivity) => (
        <Space wrap size={4}>
          <Text type="secondary">{statusLabel(event.entityType, event.previousStatus)}</Text>
          <Text type="secondary">→</Text>
          <Tag color={statusColor(event.entityType, event.newStatus)}>
            {statusLabel(event.entityType, event.newStatus)}
          </Tag>
        </Space>
      ),
    },
    {
      title: 'Changed by',
      key: 'changedBy',
      width: 150,
      render: (_: unknown, event: StatusActivity) => (
        typeof event.changedBy === 'string' || !event.changedBy
          ? <Text type="secondary">{event.source === 'system' ? 'System' : '—'}</Text>
          : event.changedBy.name
      ),
    },
    {
      title: 'Related records',
      key: 'related',
      width: 320,
      render: (_: unknown, event: StatusActivity) => {
        const refs = [
          ...event.forecastIds.map((id) => `Forecast ${id}`),
          ...event.sowIds.map((id) => `SoW ${id}`),
          ...event.milestoneIds.map((id) => `Milestone ${id}`),
          ...event.poNumbers.map((id) => `PO ${id}`),
          ...event.invoiceNumbers.map((id) => `Invoice ${id}`),
        ];
        return refs.length
          ? <Text style={{ fontSize: FONT_SIZE.xs }}>{refs.join(' · ')}</Text>
          : <Text type="secondary">—</Text>;
      },
    },
    {
      title: 'Source',
      dataIndex: 'source',
      key: 'source',
      width: 90,
      render: (value: string) => value === 'system' ? 'System' : 'User',
    },
    {
      title: 'Notes',
      dataIndex: 'remarks',
      key: 'remarks',
      width: 220,
      render: (value?: string) => value || <Text type="secondary">—</Text>,
    },
  ];

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <Title level={4} style={{ margin: 0 }}>Activity Log</Title>
        <Text type="secondary">
          Status history across Forecasts, SoWs, POs and Invoices, and changes to monthly Expenditure. History is recorded from deployment onward.
        </Text>
      </div>

      <Card size="small" style={{ marginBottom: 12 }}>
        <Row gutter={[12, 12]} align="bottom">
          <Col xs={24} sm={12} md={8} lg={4}>
            <Text type="secondary">Record type</Text>
            <Select
              allowClear
              placeholder="Any type"
              style={{ width: '100%' }}
              value={draftFilters.entityType}
              onChange={(value) => setDraftFilter('entityType', value)}
              options={Object.entries(ENTITY_LABELS).map(([value, label]) => ({ value, label }))}
            />
          </Col>
          <Col xs={24} sm={12} md={8} lg={4}>
            <Text type="secondary">Forecast ID</Text>
            <Input value={draftFilters.forecastId} onChange={(event) => setDraftFilter('forecastId', event.target.value)} />
          </Col>
          <Col xs={24} sm={12} md={8} lg={4}>
            <Text type="secondary">SoW ID</Text>
            <Input value={draftFilters.sowId} onChange={(event) => setDraftFilter('sowId', event.target.value)} />
          </Col>
          <Col xs={24} sm={12} md={8} lg={4}>
            <Text type="secondary">Milestone</Text>
            <Input value={draftFilters.milestone} onChange={(event) => setDraftFilter('milestone', event.target.value)} />
          </Col>
          <Col xs={24} sm={12} md={8} lg={4}>
            <Text type="secondary">PO number</Text>
            <Input value={draftFilters.poNumber} onChange={(event) => setDraftFilter('poNumber', event.target.value)} />
          </Col>
          <Col xs={24} sm={12} md={8} lg={4}>
            <Text type="secondary">Invoice number</Text>
            <Input value={draftFilters.invoiceNumber} onChange={(event) => setDraftFilter('invoiceNumber', event.target.value)} />
          </Col>
          <Col span={24}>
            <Space>
              <Button type="primary" icon={<FilterOutlined />} onClick={applyFilters}>Apply filters</Button>
              <Button icon={<ClearOutlined />} onClick={clearFilters}>Clear</Button>
            </Space>
          </Col>
        </Row>
      </Card>

      <Card size="small" styles={{ body: { padding: 0 } }}>
        <Table
          dataSource={events}
          columns={columns}
          rowKey="_id"
          loading={isLoading}
          pagination={{
            current: filters.page || 1,
            pageSize: PAGE_SIZE,
            total,
            showSizeChanger: false,
            showTotal: (count) => `${count} status events`,
            onChange: (page) => setFilters((current) => ({ ...current, page })),
          }}
          size="small"
          scroll={{ x: 1380 }}
          locale={{
            emptyText: isError
              ? 'Unable to load activity logs.'
              : 'No status changes found. New status changes will appear here.',
          }}
        />
      </Card>
    </div>
  );
}
