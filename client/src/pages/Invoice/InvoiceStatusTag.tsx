import { Space, Tag, Tooltip } from 'antd';
import { Invoice } from '@/types';
import { INVOICE_STATUS_COLORS, INVOICE_STATUS_LABELS } from '@/constants/theme';

/**
 * An invoice's status. A partly paid invoice past its pay-by date also shows
 * Overdue; the days past due show on hover.
 */
export default function InvoiceStatusTag({ invoice }: { invoice: Pick<Invoice, 'status' | 'isOverdue' | 'overdueDays'> }) {
  const { status, isOverdue, overdueDays } = invoice;
  const pastDue = isOverdue && overdueDays > 0
    ? `${overdueDays} day${overdueDays === 1 ? '' : 's'} past the pay-by date`
    : undefined;
  return (
    <Space size={4} wrap>
      <Tooltip title={status === 'overdue' ? pastDue : undefined}>
        <Tag color={INVOICE_STATUS_COLORS[status]} style={{ marginInlineEnd: 0 }}>{INVOICE_STATUS_LABELS[status]}</Tag>
      </Tooltip>
      {isOverdue && status !== 'overdue' && (
        <Tooltip title={pastDue}>
          <Tag color={INVOICE_STATUS_COLORS.overdue} style={{ marginInlineEnd: 0 }}>{INVOICE_STATUS_LABELS.overdue}</Tag>
        </Tooltip>
      )}
    </Space>
  );
}
