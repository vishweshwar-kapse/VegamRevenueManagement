import { Tooltip, Typography } from 'antd';
import { MilestoneStatusLine } from '@/types';
import { FONT_SIZE } from '@/constants/theme';
import { fmt } from '@/utils/format';

const { Text } = Typography;

export interface MilestoneStatusLineDef<K extends string> {
  key: K;
  label: string;
  color: string;
  tip: string;
}

/**
 * Column heading: the status label on the left, "MS Amt" over the amounts. The
 * abbreviations (FC = Forecast, MS = Milestone, Amt = Amount) are spelled out on hover.
 */
export function MilestoneStatusTitle({ label, fullLabel }: { label: string; fullLabel: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
      <Tooltip title={fullLabel}><span>{label}</span></Tooltip>
      <Tooltip title="Milestone Amount"><span>MS Amt</span></Tooltip>
    </div>
  );
}

/** One line per stage that has milestones in it: "N MS · Label" and the amount. */
export function MilestoneStatusCell<K extends string>({
  summary, lines, currency, loading,
}: {
  summary?: Partial<Record<K, MilestoneStatusLine>>;
  lines: MilestoneStatusLineDef<K>[];
  currency: string;
  loading: boolean;
}) {
  if (!summary) {
    return loading ? <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>Loading…</Text> : null;
  }
  return (
    <div>
      {lines.map(({ key, label, color, tip }) => {
        const line = summary[key];
        if (!line) return null;
        return (
          <Tooltip key={key} title={`${line.count} milestone${line.count === 1 ? '' : 's'} · ${label}: ${tip}`}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, lineHeight: 1.5 }}>
              <Text style={{ fontSize: FONT_SIZE.xs, color }}>{line.count} MS · {label}</Text>
              <Text style={{ fontSize: FONT_SIZE.xs, whiteSpace: 'nowrap' }}>{fmt(line.amount, currency)}</Text>
            </div>
          </Tooltip>
        );
      })}
    </div>
  );
}
