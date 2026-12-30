// ── Design tokens ─────────────────────────────────────────────────────────────
// Single source of truth for colours and type scale used across all modules.
// Reference these instead of hardcoding hex literals or raw px values.

export const COLORS = {
  primary:       '#1677ff',
  success:       '#52c41a',
  error:         '#ff4d4f',
  purple:        '#722ed1',
  textSecondary: '#8c8c8c',
  bgSubtle:      '#fafafa',
  bgHighlight:   '#f0f5ff',
  borderLight:   '#f0f0f0',
} as const;

export const FONT_SIZE = {
  xs:  11,
  sm:  12,
  md:  13,
  lg:  14,
  xl:  18,
} as const;

// ── Status colour maps ────────────────────────────────────────────────────────
// Colocated here so both list pages and form drawers stay in sync.

import type { ForecastStatus, SOWStatus, POStatus, InvoiceStatus } from '@/types';

export const FORECAST_STATUS_COLORS: Record<ForecastStatus, string> = {
  forecast_projected:            'blue',
  fc_partial_projected_signed:   'gold',
  forecast_signed:               'cyan',
  forecast_cancelled:            'red',
};

/** Full form of a status label that is abbreviated, shown on hover. */
export const FORECAST_STATUS_FULL_FORMS: Partial<Record<ForecastStatus, string>> = {
  fc_partial_projected_signed: 'Forecast Projected / Signed: some milestones are still at Forecast or SoW, others are on a PO or invoice',
};

export const FORECAST_STATUS_LABELS: Record<ForecastStatus, string> = {
  forecast_projected:            'Forecast Projected',
  fc_partial_projected_signed:   'FC Projected / Signed',
  forecast_signed:               'Forecast Signed',
  forecast_cancelled:            'Forecast Cancelled',
};

export const SOW_STATUS_COLORS: Record<SOWStatus, string> = {
  draft:     'default',
  submitted: 'blue',
  signed:    'green',
  cancelled: 'red',
};

export const SOW_STATUS_LABELS: Record<SOWStatus, string> = {
  draft:     'Draft',
  submitted: 'Submitted',
  signed:    'Signed',
  cancelled: 'Cancelled',
};

export const SOW_STATUS_OPTIONS = (Object.keys(SOW_STATUS_LABELS) as SOWStatus[])
  .map((value) => ({ value, label: SOW_STATUS_LABELS[value] }));

// Stored values stay open/partial/closed/cancelled; these are the names users see.
export const PO_STATUS_LABELS: Record<POStatus, string> = {
  open:      'PO Received',
  partial:   'Partially Invoiced',
  closed:    'Fully Invoiced',
  cancelled: 'PO Cancelled',
};

export const PO_STATUS_DESCRIPTIONS: Record<POStatus, string> = {
  open:      'PO received from the customer; no milestone invoiced yet',
  partial:   'Some of the PO\'s milestones are invoiced, others are not',
  closed:    'Every milestone on the PO is invoiced',
  cancelled: 'PO cancelled; its amount is left out of cashflow and revenue',
};

export const PO_STATUS_OPTIONS = (Object.keys(PO_STATUS_LABELS) as POStatus[])
  .map((value) => ({ value, label: PO_STATUS_LABELS[value] }));

export const PO_STATUS_COLORS: Record<POStatus, string> = {
  open:      'blue',
  partial:   'gold',
  closed:    'green',
  cancelled: 'red',
};

export const INVOICE_STATUS_COLORS: Record<InvoiceStatus, string> = {
  draft:     'default',
  issued:    'blue',
  partial:   'gold',
  paid:      'green',
  overdue:   'volcano',
  cancelled: 'red',
};

export const INVOICE_STATUS_LABELS: Record<InvoiceStatus, string> = {
  draft:     'Draft',
  issued:    'Issued',
  partial:   'Partially Paid',
  paid:      'Paid',
  overdue:   'Overdue',
  cancelled: 'Cancelled',
};
