import { Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { SOW } from '@/types';
import { FONT_SIZE } from '@/constants/theme';
import { AMOUNT_FORMAT } from '@/utils/format';

const { Text } = Typography;

/** Read-only details of a billed milestone, laid out as in the PO and SoW drawers. */
export interface MilestoneDetails {
  stage: string;
  forecast: string;
  sow: string;
  paymentMilestone: string;
  poNumber: string;
  invoices: string[];      // Issued invoices on the milestone, plus the open one
  description: string;
  recognitionDate?: string;
  realizationDate?: string;
}

export function sowMilestoneDetails(sow: SOW | undefined, sowMilestoneId: string) {
  const milestone = sow?.milestones.find((item) => item._id === sowMilestoneId);
  return {
    forecast: sow?.forecastId && typeof sow.forecastId !== 'string' ? sow.forecastId.forecastId : '—',
    sow: sow?.sowId || '—',
    paymentMilestone: milestone?.forecastMilestoneId || milestone?.milestoneNo || '—',
    description: milestone?.description || '—',
    recognitionDate: milestone?.recognitionDate,
    realizationDate: milestone?.realizationDate,
  };
}

const renderMonth = (value?: string) => (value ? dayjs(value).format('MMM YYYY') : '—');

export const milestoneDetailColumns = [
  { title: 'Stage', dataIndex: 'stage', key: 'stage', width: 80, render: (stage: string) => <Tag>{stage}</Tag> },
  { title: 'Forecast', dataIndex: 'forecast', key: 'forecast', width: 140 },
  { title: 'SoW', dataIndex: 'sow', key: 'sow', width: 125, render: (sow: string) => <Text code>{sow}</Text> },
  { title: 'Payment Milestone', dataIndex: 'paymentMilestone', key: 'paymentMilestone', width: 130 },
  { title: 'PO', dataIndex: 'poNumber', key: 'poNumber', width: 95 },
  {
    title: 'Invoice',
    dataIndex: 'invoices',
    key: 'invoices',
    width: 110,
    render: (numbers: string[]) => numbers.length > 0
      ? numbers.map((number) => <div key={number}>{number}</div>)
      : '—',
  },
  { title: 'Description', dataIndex: 'description', key: 'description', width: 140 },
  { title: 'Recognition', dataIndex: 'recognitionDate', key: 'recognitionDate', width: 115, render: renderMonth },
  { title: 'Realization', dataIndex: 'realizationDate', key: 'realizationDate', width: 110, render: renderMonth },
];

/** Inside an invoice the Invoice column only repeats the invoice being viewed, so it is left out. */
export const invoiceMilestoneColumns = milestoneDetailColumns.filter((column) => column.key !== 'invoices');

/** One label/value line inside the Milestone Allocation cell. */
export function AllocationFigure({ label, value, color }: { label: string; value: number; color?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
      <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>{label}</Text>
      <Text strong style={{ fontSize: FONT_SIZE.xs, color }}>{value.toLocaleString(undefined, AMOUNT_FORMAT)}</Text>
    </div>
  );
}
