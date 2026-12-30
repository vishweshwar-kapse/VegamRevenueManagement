import { Button, Popconfirm, Tooltip } from 'antd';
import { StopOutlined, CheckCircleOutlined } from '@ant-design/icons';

interface Props {
  /** Whether the record is active now: the button then deactivates it, otherwise reactivates it. */
  active: boolean;
  /** What the record is, in lower case, e.g. "customer". */
  noun: string;
  description?: string;
  loading?: boolean;
  onConfirm: () => void;
}

/**
 * The one Deactivate / Reactivate action used on admin pages.
 * Records that are only switched off use this; the red bin is kept for real deletes.
 */
export default function ActiveToggleButton({ active, noun, description, loading, onConfirm }: Props) {
  const action = active ? 'Deactivate' : 'Reactivate';
  return (
    <Tooltip title={action}>
      <Popconfirm
        title={`${action} this ${noun}?`}
        description={description}
        onConfirm={onConfirm}
        okText={action}
        okButtonProps={{ danger: active, loading }}
        // Keep clicks from reaching a clickable table row behind the button.
        onPopupClick={(e) => e.stopPropagation()}
      >
        <Button
          size="small"
          danger={active}
          aria-label={action}
          icon={active ? <StopOutlined /> : <CheckCircleOutlined />}
          onClick={(e) => e.stopPropagation()}
        />
      </Popconfirm>
    </Tooltip>
  );
}
