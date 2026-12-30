import { Alert, Button } from 'antd';

/** Shown when data could not be loaded, so a failure never looks like "no data". */
export default function QueryError({ what = 'data', onRetry }: { what?: string; onRetry?: () => void }) {
  return (
    <Alert
      type="error"
      showIcon
      style={{ marginBottom: 12 }}
      message={`Could not load ${what}`}
      description="The figures below may be missing or out of date. Check your connection and try again."
      action={onRetry && <Button size="small" onClick={onRetry}>Retry</Button>}
    />
  );
}
