import { Tooltip, Typography } from 'antd';
import { InfoCircleOutlined } from '@ant-design/icons';

/** One short line saying some months use an earlier month's rate; the details show on hover. */
export default function EstimatedRateNote({ details, style }: { details: string[]; style?: React.CSSProperties }) {
  if (!details.length) return null;
  return (
    <Tooltip
      overlayStyle={{ maxWidth: 420 }}
      title={(
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {details.map((detail) => <li key={detail}>{detail}</li>)}
        </ul>
      )}
    >
      <Typography.Text type="secondary" style={{ fontSize: 12, cursor: 'help', display: 'inline-block', ...style }}>
        <InfoCircleOutlined /> Some months use an earlier month's rate
      </Typography.Text>
    </Tooltip>
  );
}
