import { useEffect, useState } from 'react';
import { Modal, Button, DatePicker, InputNumber, Input, Typography, Tooltip, Alert, Grid } from 'antd';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { COLORS, FONT_SIZE } from '@/constants/theme';
import { AMOUNT_FORMAT } from '@/utils/format';

const { Text } = Typography;
const { useBreakpoint } = Grid;

/** A receipt being edited; date is YYYY-MM-DD. */
export interface ReceiptRow {
  amount: number;
  date?: string;
  note?: string;
}

interface Props {
  open: boolean;
  title: string;            // e.g. the milestone's name
  currency: string;
  invoicedAmount: number;   // the most that can be received for the milestone
  recognitionDate?: string; // the milestone's; no receipt can be dated before it
  receipts: ReceiptRow[];
  onCancel: () => void;
  onOk: (receipts: ReceiptRow[]) => void;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * The amounts received for one invoice milestone, each on its own date, so a
 * milestone paid in instalments keeps every instalment in the month it came in.
 */
export default function MilestoneReceiptsModal({ open, title, currency, invoicedAmount, recognitionDate, receipts, onCancel, onOk }: Props) {
  const isMobile = !useBreakpoint().md;
  const [rows, setRows] = useState<ReceiptRow[]>([]);
  const [showErrors, setShowErrors] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRows(receipts.map((receipt) => ({ ...receipt })));
    setShowErrors(false);
  }, [open, receipts]);

  const total = round2(rows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0));
  const left = round2(invoicedAmount - total);
  const overReceived = total > invoicedAmount + 0.01;
  const incomplete = rows.some((row) => !(row.amount > 0) || !row.date);
  const recognition = recognitionDate ? dayjs(recognitionDate.slice(0, 10)) : undefined;
  const beforeRecognition = (date?: string) => !!recognition && !!date && dayjs(date).isBefore(recognition, 'day');
  const tooEarly = rows.some((row) => beforeRecognition(row.date));

  const update = (index: number, values: Partial<ReceiptRow>) =>
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...values } : row)));

  const addRow = () => setRows((prev) => [
    ...prev,
    {
      amount: Math.max(round2(invoicedAmount - prev.reduce((sum, row) => sum + (Number(row.amount) || 0), 0)), 0),
      // Today, or the recognition date when the milestone is recognized later.
      date: (recognition && recognition.isAfter(dayjs(), 'day') ? recognition : dayjs()).format('YYYY-MM-DD'),
    },
  ]);

  const handleOk = () => {
    if (incomplete || overReceived || tooEarly) {
      setShowErrors(true);
      return;
    }
    onOk([...rows].sort((a, b) => String(a.date).localeCompare(String(b.date))));
  };

  const columns = isMobile ? '1fr 1fr 32px' : '150px 150px 1fr 32px';

  return (
    <Modal
      open={open}
      title={`Receipts: ${title}`}
      onCancel={onCancel}
      onOk={handleOk}
      okText="Done"
      width={isMobile ? '100%' : 640}
      destroyOnHidden
    >
      <Text type="secondary" style={{ display: 'block', fontSize: FONT_SIZE.sm, marginBottom: 12 }}>
        Add one line for each payment received for this milestone, excluding tax. Each payment counts as cash in the month of its date.
        {recognition && ` Receipts cannot be dated before the milestone's recognition date, ${recognition.format('DD MMM YYYY')}.`}
      </Text>

      {rows.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: columns, gap: 8, marginBottom: 4 }}>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>Received date</Text>
          <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>Amount ({currency})</Text>
          {!isMobile && <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>Note (optional)</Text>}
          <span />
        </div>
      )}
      {rows.map((row, index) => (
        <div key={index} style={{ display: 'grid', gridTemplateColumns: columns, gap: 8, marginBottom: 8, alignItems: 'center' }}>
          <DatePicker
            value={row.date ? dayjs(row.date) : null}
            format="DD MMM YYYY"
            allowClear={false}
            // Any date from the milestone's recognition date on, future dates included.
            disabledDate={(d) => !!recognition && d.isBefore(recognition, 'day')}
            status={(showErrors && !row.date) || beforeRecognition(row.date) ? 'error' : undefined}
            style={{ width: '100%' }}
            onChange={(next) => update(index, { date: next ? next.format('YYYY-MM-DD') : undefined })}
          />
          <InputNumber
            value={row.amount}
            min={0}
            precision={2}
            status={showErrors && !(row.amount > 0) ? 'error' : undefined}
            style={{ width: '100%' }}
            onChange={(next) => update(index, { amount: Number(next) || 0 })}
          />
          {!isMobile && (
            <Input
              value={row.note}
              maxLength={200}
              placeholder="e.g. bank reference"
              onChange={(e) => update(index, { note: e.target.value })}
            />
          )}
          <Tooltip title="Remove this receipt">
            <Button
              type="text"
              danger
              icon={<DeleteOutlined />}
              aria-label="Remove this receipt"
              onClick={() => setRows((prev) => prev.filter((_, i) => i !== index))}
            />
          </Tooltip>
        </div>
      ))}

      <Button
        type="dashed"
        icon={<PlusOutlined />}
        block
        onClick={addRow}
        disabled={left <= 0.005}
        style={{ marginBottom: 12 }}
      >
        Add receipt
      </Button>

      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <Text style={{ fontSize: FONT_SIZE.sm }}>Invoiced: <strong>{invoicedAmount.toLocaleString(undefined, AMOUNT_FORMAT)}</strong></Text>
        <Text style={{ fontSize: FONT_SIZE.sm }}>
          Received: <strong style={{ color: COLORS.success }}>{total.toLocaleString(undefined, AMOUNT_FORMAT)}</strong>
        </Text>
        <Text style={{ fontSize: FONT_SIZE.sm }}>
          Still to receive: <strong>{Math.max(left, 0).toLocaleString(undefined, AMOUNT_FORMAT)}</strong>
        </Text>
      </div>

      {showErrors && incomplete && (
        <Alert type="error" showIcon style={{ marginTop: 12 }} message="Each receipt needs a date and an amount greater than 0." />
      )}
      {tooEarly && (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 12 }}
          message={`A receipt is dated before the milestone's recognition date (${recognition?.format('DD MMM YYYY')}).`}
        />
      )}
      {overReceived && (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 12 }}
          message={`Receipts add up to more than the invoiced amount (${currency} ${invoicedAmount.toLocaleString(undefined, AMOUNT_FORMAT)}).`}
        />
      )}
    </Modal>
  );
}
