import { useState } from 'react';
import { Alert, Collapse, Empty, Spin, Tag, Timeline, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { activityLogsApi } from '@/api/activityLogs';
import {
  ForecastStatus, InvoiceStatus, POStatus, StatusActivityEntityType,
} from '@/types';
import {
  FORECAST_STATUS_LABELS, INVOICE_STATUS_LABELS, PO_STATUS_COLORS, PO_STATUS_LABELS,
} from '@/constants/theme';
import { sowStatusHistoryLabel } from '@/utils/sowStatus';

const { Text } = Typography;

function getStatusLabel(type: StatusActivityEntityType, status: string): string {
  if (type === 'forecast') return FORECAST_STATUS_LABELS[status as ForecastStatus] || status;
  if (type === 'sow') return sowStatusHistoryLabel(status);
  if (type === 'invoice') return INVOICE_STATUS_LABELS[status as InvoiceStatus] || status;
  if (type === 'po') return PO_STATUS_LABELS[status as POStatus] || status;
  return status.charAt(0).toUpperCase() + status.slice(1);
}

interface Props {
  entityType: StatusActivityEntityType;
  entityId?: string;
}

export default function StatusActivityHistory({ entityType, entityId }: Props) {
  const [expanded, setExpanded] = useState(false);
  const { data: response, isLoading, isError } = useQuery({
    queryKey: ['activity-logs', entityType, entityId],
    queryFn: () => activityLogsApi.list({ entityType, entityId, page: 1, limit: 100 }),
    enabled: expanded && !!entityId,
  });
  const events = response?.data.data || [];

  return (
    <Collapse
      style={{ marginTop: 16 }}
      onChange={(keys) => setExpanded(Array.isArray(keys) ? keys.includes('status-history') : keys === 'status-history')}
      items={[{
        key: 'status-history',
        label: 'Status History',
        children: isLoading ? (
          <Spin />
        ) : isError ? (
          <Alert type="error" showIcon message="Unable to load status history" />
        ) : events.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No status history recorded yet." />
        ) : (
          <Timeline
            items={events.map((event) => {
              const changedBy = event.changedBy && typeof event.changedBy !== 'string'
                ? event.changedBy.name
                : event.source === 'system' ? 'System' : 'Unknown user';
              const color = entityType === 'po' && event.newStatus in PO_STATUS_COLORS
                ? PO_STATUS_COLORS[event.newStatus as POStatus]
                : undefined;
              return {
                children: (
                  <div>
                    <Text strong>
                      {event.previousStatus
                        ? `${getStatusLabel(entityType, event.previousStatus)} → `
                        : 'Created as '}
                    </Text>
                    <Tag color={color}>{getStatusLabel(entityType, event.newStatus)}</Tag>
                    <Text type="secondary" style={{ display: 'block' }}>
                      {dayjs(event.changedAt).format('DD MMM YYYY, HH:mm')} · {changedBy}
                    </Text>
                    {event.remarks && <Text type="secondary">{event.remarks}</Text>}
                  </div>
                ),
              };
            })}
          />
        ),
      }]}
    />
  );
}
