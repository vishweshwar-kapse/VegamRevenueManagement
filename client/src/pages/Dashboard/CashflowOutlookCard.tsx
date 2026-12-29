import { useState } from 'react';
import { InputNumber, Segmented, Skeleton, Space, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import QueryError from '@/components/QueryError';
import dayjs from 'dayjs';
import { dashboardApi } from '@/api/forecasts';
import { DashboardCashflow } from '@/types';
import { fmtWhole } from '@/utils/format';

const { Text } = Typography;

interface Props {
  currency: string;
  isMobile: boolean;
}

/**
 * Cash in bank by month for a chosen window:
 *   Past N months → actual receipts, by received date.
 *   Next N months → money already received this month at its received date, plus
 *                   amounts still expected at their expected realization date.
 */
export default function CashflowOutlookCard({ currency, isMobile }: Props) {
  const [direction, setDirection] = useState<'past' | 'next'>('next');
  const [months, setMonths] = useState(6);

  const { data, isLoading, isError, refetch, isPlaceholderData } = useQuery({
    // Under 'dashboard-summary' so the screens that refresh the dashboard refresh this too.
    queryKey: ['dashboard-summary', 'cashflow', direction, months, currency],
    queryFn: () => dashboardApi.cashflow(direction, months, currency),
    placeholderData: (previous) => previous,
  });
  const cashflow: DashboardCashflow | null = (data?.data as any)?.data || null;
  const isPast = direction === 'past';
  const color = isPast ? '#52c41a' : '#13c2c2';

  return (
    <div style={{
      border: '1px solid #b5f5ec',
      borderRadius: 8,
      background: '#f6fffd',
      padding: isMobile ? 10 : 14,
      marginBottom: isMobile ? 12 : 20,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
          <Text strong style={{ fontSize: isMobile ? 13 : 15, color: '#08979c' }}>Cashflow Outlook</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {isPast
              ? 'Actual receipts, by received date'
              : 'Received amounts by received date, the rest by expected realization date'}
            {' · '}All amounts in {currency}
          </Text>
        </div>
        <Space size={8} wrap>
          <Segmented
            size="small"
            value={direction}
            onChange={(value) => setDirection(value as 'past' | 'next')}
            options={[{ label: 'Past', value: 'past' }, { label: 'Next', value: 'next' }]}
          />
          <InputNumber
            size="small"
            min={1}
            max={24}
            precision={0}
            value={months}
            onChange={(value) => value && setMonths(value)}
            style={{ width: 64 }}
          />
          <Text type="secondary" style={{ fontSize: 12 }}>months</Text>
        </Space>
      </div>

      {isError && !cashflow ? (
        <QueryError what="the cashflow outlook" onRetry={() => refetch()} />
      ) : isLoading || !cashflow ? (
        <Skeleton active paragraph={{ rows: 2 }} />
      ) : (
        // Dimmed while other months load over the previous figures.
        <div style={{ opacity: isPlaceholderData ? 0.5 : 1, transition: 'opacity 0.2s' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
            <Text style={{ fontSize: isMobile ? 16 : 20, fontWeight: 700, color }}>
              {currency} {fmtWhole(cashflow.total)}
            </Text>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {isPast ? 'Received' : 'Expected'} in {monthRangeLabel(cashflow)}
              {' · '}{cashflow.itemCount} {isPast ? 'receipt' : 'amount'}{cashflow.itemCount === 1 ? '' : 's'}
            </Text>
          </div>
          {cashflow.undatedReceipts > 0 && (
            <div style={{ fontSize: 11, color: '#d46b08', marginTop: 8 }}>
              Not included: {cashflow.undatedReceipts} receipt{cashflow.undatedReceipts === 1 ? '' : 's'} without a received date.
              Add the date in the invoice drawer to include {cashflow.undatedReceipts === 1 ? 'it' : 'them'}.
            </div>
          )}
          {!isPast && (
            <div style={{ fontSize: 11, color: '#8c8c8c', marginTop: 8 }}>
              Unpaid amounts whose expected realization date has already passed are not shown.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function monthRangeLabel(cashflow: DashboardCashflow): string {
  const first = cashflow.months[0]?.key;
  const last = cashflow.months[cashflow.months.length - 1]?.key;
  if (!first || !last) return '';
  const label = (key: string) => dayjs(`${key}-01`).format('MMM YYYY');
  return first === last ? label(first) : `${label(first)} – ${label(last)}`;
}
