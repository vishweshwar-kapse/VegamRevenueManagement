import { useState } from 'react';
import { Badge, Button, Input, List, Modal, Select, Tag, Tooltip, Typography, message } from 'antd';
import { CommentOutlined } from '@ant-design/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { dashboardApi } from '@/api/forecasts';
import { ActionAlert, AlertTrackingStatus } from '@/types';

const { Text } = Typography;

export const ALERT_STATUS_OPTIONS: { value: AlertTrackingStatus; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'closed', label: 'Closed' },
];

const errorMessage = (error: any) => error?.response?.data?.message || 'Could not save. Try again.';

/** Status select and comments button for one Action Required alert. */
export default function AlertTrackingControls({ alert, isMobile }: { alert: ActionAlert; isMobile: boolean }) {
  const qc = useQueryClient();
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const tracking = alert.tracking;
  const comments = tracking?.comments || [];

  const mutation = useMutation({
    mutationFn: (body: { status?: AlertTrackingStatus; comment?: string }) =>
      dashboardApi.updateAlert(alert.key, body.status ? { ...body, items: alert.items } : body),
    onSuccess: (_result, body) => {
      if (body.comment) setDraft('');
      qc.invalidateQueries({ queryKey: ['dashboard-summary'] });
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  // The row opens the alert's page, so clicks on these controls stay here.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return (
    <span onClick={stop} onKeyDown={stop} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      {tracking?.reopened && (
        <Tooltip title="Closed earlier, but a new record has come up since">
          <Tag color="orange" style={{ marginInlineEnd: 0 }}>Reopened</Tag>
        </Tooltip>
      )}
      <Select
        size="small"
        value={tracking?.status || 'open'}
        options={ALERT_STATUS_OPTIONS}
        onChange={(status: AlertTrackingStatus) => mutation.mutate({ status })}
        loading={mutation.isPending && !commentsOpen}
        style={{ width: isMobile ? 104 : 118 }}
        aria-label="Alert status"
      />
      <Tooltip title={comments.length ? `${comments.length} comment${comments.length === 1 ? '' : 's'}` : 'Add a comment'}>
        <Badge count={comments.length} size="small" color="#8c8c8c">
          <Button size="small" icon={<CommentOutlined />} onClick={() => setCommentsOpen(true)} aria-label="Comments" />
        </Badge>
      </Tooltip>

      <Modal
        title="Comments"
        open={commentsOpen}
        onCancel={() => setCommentsOpen(false)}
        footer={null}
        width={isMobile ? '100%' : 560}
        destroyOnClose
      >
        <Text strong style={{ display: 'block', marginBottom: 4 }}>{alert.message}</Text>
        {tracking?.updatedByName && tracking.updatedAt && (
          <Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 12 }}>
            Last updated by {tracking.updatedByName}, {dayjs(tracking.updatedAt).format('DD MMM YYYY, HH:mm')}
          </Text>
        )}
        <List
          size="small"
          dataSource={comments}
          locale={{ emptyText: 'No comments yet' }}
          style={{ maxHeight: 320, overflowY: 'auto', marginBottom: 12 }}
          renderItem={(comment) => (
            <List.Item style={{ display: 'block' }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {comment.byName || 'Someone'} · {dayjs(comment.at).format('DD MMM YYYY, HH:mm')}
              </Text>
              <div style={{ whiteSpace: 'pre-wrap' }}>{comment.text}</div>
            </List.Item>
          )}
        />
        <Input.TextArea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Add a comment"
          autoSize={{ minRows: 2, maxRows: 6 }}
          maxLength={2000}
        />
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
          <Button
            type="primary"
            disabled={!draft.trim()}
            loading={mutation.isPending}
            onClick={() => mutation.mutate({ comment: draft.trim() })}
          >
            Add Comment
          </Button>
        </div>
      </Modal>
    </span>
  );
}
