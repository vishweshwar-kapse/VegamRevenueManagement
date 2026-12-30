import { SOW, SOWStatus } from '@/types';
import { SOW_STATUS_LABELS } from '@/constants/theme';

/** Statuses used before the list became Draft / Submitted / Signed / Cancelled. */
const LEGACY_LABELS: Record<string, string> = {
  linked: 'Linked',
  partially_accepted: 'Partially Accepted',
  accepted: 'Fully Accepted',
  closed: 'Closed/Cancelled',
  archived: 'Archived',
};

/** Label for a status in the activity history, which still holds older values. */
export function sowStatusHistoryLabel(status: string): string {
  return SOW_STATUS_LABELS[status as SOWStatus] || LEGACY_LABELS[status] || status;
}

/**
 * Current status of a SoW, translating records that server/scripts/migrate-sow-status.ts
 * has not converted yet. Keep the two mappings in step.
 */
export function currentSowStatus(sow: Pick<SOW, 'status' | 'signedValue'>): SOWStatus {
  switch (sow.status as string) {
    case 'linked': return 'draft';
    case 'partially_accepted':
    case 'accepted': return 'signed';
    case 'closed':
    case 'archived': return (sow.signedValue || 0) > 0 ? 'signed' : 'cancelled';
    default: return sow.status;
  }
}
