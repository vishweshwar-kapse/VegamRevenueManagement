import { Select, Tag, Typography, Tooltip } from 'antd';
import { LockOutlined } from '@ant-design/icons';
import { Currency } from '@/types';
import { FONT_SIZE } from '@/constants/theme';

const { Text } = Typography;

const OPTIONS = (['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED'] as Currency[]).map((value) => ({ value, label: value }));

interface Props {
  currency: Currency;
  /** Shown as a small dropdown when true, else as a tag. */
  editable: boolean;
  onChange?: (currency: Currency) => void;
  /** Short note after the field, e.g. where the currency comes from. */
  note?: string;
  /** Why the currency cannot be changed; shown on hover over a lock icon. */
  lockedReason?: string;
}

/**
 * A compact, one-line currency field for the Forecast, SoW and PO drawers, in the
 * blue information box the drawers have always used, sized to its content.
 */
export default function CurrencyField({ currency, editable, onChange, note, lockedReason }: Props) {
  return (
    <div style={{
      display: 'flex',
      width: 'fit-content',
      maxWidth: '100%',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 6,
      marginBottom: 16,
      padding: '4px 10px',
      background: '#e6f4ff',
      border: '1px solid #91caff',
      borderRadius: 8,
    }}>
      <Text style={{ fontSize: FONT_SIZE.sm }}>Currency</Text>
      {editable ? (
        <Select
          size="small"
          value={currency}
          style={{ width: 80 }}
          options={OPTIONS}
          onChange={onChange}
          aria-label="Currency"
        />
      ) : (
        <Tag color="blue" style={{ marginInlineEnd: 0 }}>{currency}</Tag>
      )}
      {lockedReason && (
        <Tooltip title={lockedReason}>
          <LockOutlined style={{ fontSize: FONT_SIZE.xs, color: 'rgba(0,0,0,0.45)' }} aria-label={lockedReason} />
        </Tooltip>
      )}
      {note && <Text type="secondary" style={{ fontSize: FONT_SIZE.xs }}>{note}</Text>}
    </div>
  );
}
