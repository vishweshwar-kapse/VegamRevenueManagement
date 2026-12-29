import { useState } from 'react';
import { Alert, Card, InputNumber, Segmented, Skeleton, Space, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { expensesApi, ExpenditureWindow } from '@/api/expenses';
import QueryError from '@/components/QueryError';
import { fmt } from '@/utils/format';
import EstimatedRateNote from '@/components/EstimatedRateNote';

const { Text } = Typography;

/**
 * Total expenditure for the past or next N months, whatever the financial year,
 * so a period that spans two FYs can be read in one figure.
 */
export default function ExpenditureWindowCard({ currency }: { currency?: string }) {
  const [direction, setDirection] = useState<'past' | 'next'>('next');
  const [months, setMonths] = useState(6);

  const { data, isLoading, isError, refetch, isPlaceholderData } = useQuery({
    // Under 'expenses' so adding or reducing a month refreshes this total too.
    queryKey: ['expenses', 'window', direction, months, currency],
    queryFn: () => expensesApi.window(direction, months, currency),
    enabled: !!currency,
    placeholderData: (previous) => previous,
  });
  const result: ExpenditureWindow | undefined = data?.data?.data;
  const isPast = direction === 'past';

  const first = result?.months[0]?.key;
  const last = result?.months[result.months.length - 1]?.key;
  const range = first && last
    ? `${dayjs(`${first}-01`).format('MMM YYYY')} – ${dayjs(`${last}-01`).format('MMM YYYY')}`
    : '';

  return (
    <Card size="small" style={{ marginTop: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
        <div>
          <Text strong>Expenditure over a period</Text>
          <Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
            {isPast ? 'The months up to and including this month' : 'This month and the months after it'}
            {' · '}across financial years · in {currency}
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
            max={36}
            precision={0}
            value={months}
            aria-label="Number of months"
            onChange={(value) => value && setMonths(value)}
            style={{ width: 64 }}
          />
          <Text type="secondary" style={{ fontSize: 12 }}>months</Text>
        </Space>
      </div>

      {isError && !result ? (
        <QueryError what="the expenditure total" onRetry={() => refetch()} />
      ) : isLoading || !result ? (
        <Skeleton active paragraph={{ rows: 1 }} />
      ) : (
        // Dimmed while other months load over the previous figures.
        <div style={{ opacity: isPlaceholderData ? 0.5 : 1, transition: 'opacity 0.2s' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
            <Text style={{ fontSize: 20, fontWeight: 700 }}>
              {result.currency} {fmt(result.total)}
            </Text>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {range} · {result.recordedMonths} of {result.months.length} month{result.months.length === 1 ? '' : 's'} have expenditure entered
            </Text>
          </div>
          {!!result.conversion.missing.length && (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 8 }}
              message={`No rate for ${result.conversion.missing.join(', ')}: those amounts are left out of the total.`}
            />
          )}
          <EstimatedRateNote details={result.conversion.estimated} style={{ marginTop: 6 }} />
        </div>
      )}
    </Card>
  );
}
