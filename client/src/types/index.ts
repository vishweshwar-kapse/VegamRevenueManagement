// ─── Shared Types ────────────────────────────────────────────────────────────

export type Currency = 'USD' | 'INR' | 'EUR' | 'GBP' | 'SGD' | 'AED';

export type UserRole =
  | 'finance_admin'
  | 'management'
  | 'account_manager'
  | 'project_manager'
  | 'am_pm'
  | 'read_only_pm';

export const USER_ROLE_LABELS: Record<UserRole, string> = {
  finance_admin: 'Finance Admin',
  management: 'Management',
  account_manager: 'Account Manager',
  project_manager: 'Project Manager',
  am_pm: 'AM / PM (Legacy)',
  read_only_pm: 'Read-Only PM',
};

export const FORECAST_ROLES: UserRole[] = ['finance_admin', 'account_manager', 'project_manager', 'am_pm'];

export type SFSModule = 'goods_receipt' | 'staging' | 'manufacturing' | 'dispatch';

export const SFS_MODULE_LABELS: Record<SFSModule, string> = {
  goods_receipt: 'Goods Receipt',
  staging: 'Staging',
  manufacturing: 'Manufacturing',
  dispatch: 'Dispatch',
};

export const SFS_MODULES: SFSModule[] = ['goods_receipt', 'staging', 'manufacturing', 'dispatch'];

export interface User {
  _id: string;
  id: string;
  name: string;
  email: string;
  role: UserRole;
  isActive: boolean;
  mustChangePassword?: boolean;
  avatarUrl?: string;
  assignedSites: string[] | CustomerPlant[];
  assignedCustomers: string[] | Customer[];
  createdAt: string;
  updatedAt: string;
}

export interface AuthState {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
}

// ─── Business Entity (seller) ─────────────────────────────────────────────────

export interface Entity {
  _id: string;
  entityCode: string;
  name: string;
  legalName?: string;
  address?: string;
  country?: string;
  city?: string;
  state?: string;
  pinCode?: string;
  gstin?: string;
  pan?: string;
  vatNumber?: string;
  taxId?: string;
  defaultCurrency: Currency;
  email?: string;
  phone?: string;
  website?: string;
  isDefault: boolean;
  isActive: boolean;
  createdBy?: string | User;
  createdAt: string;
  updatedAt: string;
}

// ─── Customer ─────────────────────────────────────────────────────────────────

export interface ContactPerson {
  name: string;
  email: string;
  phone?: string;
  designation?: string;
  isPrimary?: boolean;
}

export interface ContractVersion {
  _id: string;
  version: number;
  originalName: string;
  storedName: string;
  filePath: string;
  fileSize?: number;
  mimeType?: string;
  isLatest: boolean;
  uploadedBy: string | User;
  uploadedAt: string;
  remarks?: string;
}

export interface ManHourRate {
  roleType: string;
  ratePerHour: number;
}

export interface ModuleCost {
  moduleName: SFSModule;
  licenseCost: number;
  notes?: string;
}

export interface CostStructure {
  currency: Currency;
  manHourRates: ManHourRate[];
  sfsDeploymentCost?: number;
  sfsDeploymentNotes?: string;
  moduleCosts: ModuleCost[];
  lastUpdatedBy?: string | User;
  lastUpdatedAt?: string;
}

export interface Customer {
  _id: string;
  code: string;
  name: string;
  displayName?: string;
  industry?: string;
  parentGroup?: string;
  website?: string;
  pan?: string;
  defaultCurrency: Currency;
  defaultCreditPeriodDays: number;
  /** Fixed realization rule in place of the credit period (e.g. 5th of the 3rd month). */
  realizationRule?: { monthsAfter: number; dayOfMonth: number } | null;
  hqCountry?: string;
  hqCity?: string;
  corporateContacts: ContactPerson[];
  contractVersions: ContractVersion[];
  costStructure?: CostStructure;
  notes?: string;
  isActive: boolean;
  createdBy?: string | User;
  createdAt: string;
  updatedAt: string;
}

// ─── Customer Plant ───────────────────────────────────────────────────────────

export interface CustomerPlant {
  _id: string;
  plantCode: string;
  plantName: string;
  customerId: string | Customer;
  isDefault: boolean;
  country: string;
  city?: string;
  state?: string;
  region?: 'APAC' | 'EMEA' | 'Americas' | 'India' | 'Other';
  timezone: string;
  billingAddress?: string;
  shippingAddress?: string;
  gstin?: string;
  vatNumber?: string;
  taxId?: string;
  currency?: Currency;
  creditPeriodDays?: number;
  contacts: ContactPerson[];
  notes?: string;
  isActive: boolean;
  createdBy?: string | User;
  createdAt: string;
  updatedAt: string;
}

// ─── Forecast ─────────────────────────────────────────────────────────────────

export type ForecastStatus =
  | 'forecast_projected'
  | 'fc_partial_projected_signed'
  | 'forecast_signed'
  | 'forecast_cancelled';

export interface ForecastDistribution {
  fy: string;
  q1: number;
  q2: number;
  q3: number;
  q4: number;
  total: number;
}

export interface ForecastRevenueEntry {
  milestoneId?: string;
  recognitionDate: string;
  realizationDate: string;
  fy: string;
  quarter: FiscalQuarterKey;
  amount: number;
}

export type ForecastMilestoneStage = 'forecast_only' | 'sow_only' | 'po_only' | 'invoiced';

export interface MilestoneStatusLine {
  count: number;
  amount: number;
}

/** Where a Forecast's value sits today. Each amount is counted at one stage only; empty stages are absent. */
export interface ForecastMilestoneStatus {
  forecast?: MilestoneStatusLine;   // milestones not on a SoW, or on a Draft SoW
  sow?: MilestoneStatusLine;        // SoWs past Draft, the part without a PO
  po?: MilestoneStatusLine;         // SoWs with a PO, the part not yet invoiced
  invoiced?: MilestoneStatusLine;   // SoWs invoiced, the part not yet received
  received?: MilestoneStatusLine;   // SoWs with cash received, the amount received
}

/** Where a SoW's own milestones sit today. Each amount is counted at one stage only; empty stages are absent. */
export interface SOWMilestoneStatus {
  draft?: MilestoneStatusLine;      // SoW in Draft, the part without a PO
  sow?: MilestoneStatusLine;        // SoW submitted or signed, the part without a PO
  cancelled?: MilestoneStatusLine;  // SoW cancelled, the part without a PO
  po?: MilestoneStatusLine;         // PO received, the part not yet invoiced
  invoiced?: MilestoneStatusLine;   // invoiced, the part not yet received
  received?: MilestoneStatusLine;   // cash received
}

export interface ForecastMilestoneBreakdownItem {
  key: string;
  stage: ForecastMilestoneStage;
  forecastMilestoneId: string;
  sowId?: string;
  sowNumber?: string;
  sowMilestoneId?: string;
  sowMilestoneNo?: string;
  poId?: string;
  poNumber?: string;
  invoiceId?: string;
  invoiceNumber?: string;
  description: string;
  recognitionDate?: string;
  realizationDate?: string;
  amount: number;
  receivedAmount?: number;
  receivedDate?: string;   // latest receipt's date (invoice stage)
  sowStatus?: string;      // the SoW's current status (e.g. cancelled)
  receipts?: InvoiceReceipt[]; // each amount received, with its date (invoice stage)
}

export interface UnallocatedMilestoneValue {
  key: string;
  reference: string;
  amount: number;
  reason: string;
}

export interface ForecastMilestoneBreakdown {
  items: ForecastMilestoneBreakdownItem[];
  unallocated: UnallocatedMilestoneValue[];
  currency: Currency;
}

export interface Forecast {
  _id: string;
  forecastId: string;
  entityId?: string | Entity;
  customerId: string | Customer;
  plantId: string | CustomerPlant;
  title?: string;   // Absent on forecasts created before titles existed
  description: string;
  forecastDate?: string;   // Absent on older forecasts
  fy: string;
  totalValue: number;
  projection?: number;
  currency: Currency;
  status: ForecastStatus;
  ownerId: string | User;
  distributions: ForecastDistribution[];
  revenueEntries?: ForecastRevenueEntry[];
  milestoneSeries?: string;
  nextMilestoneSequence?: number;
  signedValue: number;
  projectedValue: number;
  linkedSOWIds: string[];
  linkedPOIds: string[];
  notes?: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  /** Figures for the FY requested in the list call, incl. carry-over (absent when no FY filter) */
  fyView?: ForecastFyView;
}

export type FiscalQuarterKey = 'q1' | 'q2' | 'q3' | 'q4';

/**
 * A forecast's figures within one FY. Unsigned amounts from ended FYs carry over
 * into the current quarter of the current FY (computed server-side, not stored).
 */
export interface ForecastFyView {
  fy: string;
  planned: number;          // originally planned in this FY
  signed: number;
  projected: number;        // still expected in this FY (incl. carried-in amounts)
  carriedIn: number;
  carriedInFrom: string[];
  carriedInQuarter?: FiscalQuarterKey;
  carriedOut: number;       // unsigned amounts of this ended FY moved forward
  carriedOutTo?: string;
  quarters: Record<FiscalQuarterKey, { planned: number; signed: number; projected: number }>;
}

export interface ForecastSummary {
  fy: string;
  currency: Currency;
  totalForecastValue: number;
  signedValue: number;
  projectedValue: number;
  conversionRate: number;
  forecastCount: number;
  quarterly: { q1: number; q2: number; q3: number; q4: number };
  activeSites: number;
  activeCustomers: number;
}

/** Cashflow outlook by month: actual receipts (past) or expected amounts (next). */
export interface DashboardCashflow {
  direction: 'past' | 'next';
  months: { key: string; amount: number }[];  // key: YYYY-MM
  total: number;
  itemCount: number;        // receipts (past) or expected milestone amounts (next) counted
  undatedReceipts: number;  // receipts without a received date (past only; not shown)
  currency: string;
  conversion: { missing: string[]; estimated: string[] };
}

export interface DashboardSummary {
  fy: string;
  /** Display currency every amount is converted into */
  currency: Currency;
  /** Currencies maintained in the rate grid (display-currency options) */
  currencies: string[];
  /** Conversion notes: pairs with no rate (left out) and carried-forward rates */
  conversion: { missing: string[]; estimated: string[] };
  forecast: ForecastSummary;
  revenueForFY: number;
  revenueRealized: number;
  outstandingReceivables: number;
  overdueReceivables: number;
  /** How many records each FY tile adds up */
  /** Recognized in the FY and overdue, but due in another FY: in neither invoice tile's total */
  overdueOtherFy?: number;
  tileCounts?: {
    forecasts: number;
    pos: number;
    outstandingInvoices: number;
    overdueOtherFyInvoices: number;
    overdueInvoices: number;
    realizedInvoices: number;
    undatedReceipts?: number;  // receipts without a received date, left out of Revenue Realized
    otherFyPOReceipts?: number; // receipts in the FY on a PO dated in another FY, left out of Revenue Realized
  };
  openSOWs: number;
  openPOs: number;
  alerts: ActionAlert[];
}

// ─── SOW ──────────────────────────────────────────────────────────────────────

export type SOWStatus =
  | 'draft'
  | 'submitted'
  | 'signed'
  | 'cancelled';

export interface SOWDocument {
  _id: string;
  originalName: string;
  filePath: string;
  version: number;
  isActive: boolean;
  uploadedBy: string | User;
  uploadedAt: string;
  remarks?: string;
}

export interface SOWMilestone {
  _id?: string;
  milestoneNo?: string;
  forecastMilestoneId?: string;
  description: string;
  amount: number;
  recognitionDate?: string;
  realizationDate?: string;
  fy?: string;
  quarter?: FiscalQuarterKey;
  deliveryDate?: string; // Legacy SOWs
}

export interface SOW {
  _id: string;
  sowId: string;
  entityId?: string | Entity;
  customerId: string | Customer;
  plantId?: string | CustomerPlant;
  forecastId?: string | Forecast;
  title: string;
  description?: string;
  scope?: string;
  sowDate?: string;
  startDate?: string;
  endDate?: string;
  totalValue?: number;
  signedValue: number;        // PO-confirmed amount (sum of PO allocations)
  currency?: Currency;
  milestones: SOWMilestone[];
  milestoneSeries?: string;
  nextMilestoneSequence?: number;
  currentVersion: number;
  status: SOWStatus;
  ownerId: string | User;
  documents: SOWDocument[];
  linkedPOIds: string[];
  notes?: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// ─── PO ───────────────────────────────────────────────────────────────────────

export type POStatus = 'open' | 'partial' | 'closed' | 'cancelled';

export interface POAmendment {
  amendmentNumber: number;
  previousValue: number;
  newValue: number;
  effectiveDate: string;
  remarks?: string;
  uploadedBy: string | User;
  uploadedAt: string;
}

export interface POAllocation {
  sowId: string | SOW;
  amount: number;
  milestoneAllocations?: {
    sowMilestoneId: string;
    amount: number;
  }[];
}

export interface PODocument {
  _id: string;
  originalName: string;
  filePath: string;
  fileSize?: number;
  mimeType?: string;
  uploadedBy: string | User;
  uploadedAt: string;
  remarks?: string;
}

export interface PO {
  _id: string;
  poNumber: string;
  customerId: string | Customer;
  plantId?: string | CustomerPlant;
  linkedSOWIds: Array<string | SOW>;
  allocations: POAllocation[];
  poDate: string;
  poValue: number;
  effectivePOValue: number;
  currency: Currency;
  invoicedValue: number;
  remainingValue: number;
  status: POStatus;
  ownerId: string | User;
  documents: PODocument[];
  amendments: POAmendment[];
  milestones?: string;
  notes?: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// ─── Invoice ──────────────────────────────────────────────────────────────────

export type InvoiceStatus = 'draft' | 'issued' | 'partial' | 'paid' | 'cancelled' | 'overdue';

export type StatusActivityEntityType = 'forecast' | 'sow' | 'po' | 'invoice' | 'expenditure';

export interface StatusActivity {
  _id: string;
  entityType: StatusActivityEntityType;
  entityId: string;
  entityNumber: string;
  previousStatus?: string;
  newStatus: string;
  changedBy?: string | User;
  changedAt: string;
  forecastIds: string[];
  sowIds: string[];
  milestoneIds: string[];
  poNumbers: string[];
  invoiceNumbers: string[];
  source: 'user' | 'system';
  remarks?: string;
}

export interface InvoiceRequest {
  requestedBy: string | User;
  requestedAt: string;
  requestedAmount: number;
  description: string;
  remarks?: string;
}

/** One amount received against an invoice milestone. */
export interface InvoiceReceipt {
  amount: number;
  date?: string;   // always set on new receipts; older ones can lack it
  note?: string;
}

export interface InvoiceLineItem {
  poId: string | PO;
  poNumber: string;
  description: string;
  amount: number;
  receivedAmount: number;
  milestoneAllocations?: {
    sowId: string | SOW;
    sowMilestoneId: string;
    amount: number;
    receivedAmount?: number;  // total of receipts
    receivedDate?: string;    // latest receipt's date
    receipts?: InvoiceReceipt[];
  }[];
}

export interface Invoice {
  _id: string;
  invoiceNumber: string;
  customerId: string | Customer;
  plantId?: string | CustomerPlant;
  lineItems: InvoiceLineItem[];
  poIds: Array<string | PO>;
  sowId?: string | SOW;
  invoiceDate: string;
  payByDate: string;
  invoiceValue: number;
  currency: Currency;
  status: InvoiceStatus;
  description?: string;
  milestoneDescription?: string;
  taxAmount?: number;
  taxDescription?: string;
  totalAmount: number;
  request: InvoiceRequest;
  issuedBy?: string | User;
  issuedAt?: string;
  pdfPath?: string;
  realizedAmount: number;
  outstandingAmount: number;
  overdueDays: number;
  /** Past the pay-by date with something still to receive (worked out from today's date). */
  isOverdue?: boolean;
  notes?: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// ─── Payment ──────────────────────────────────────────────────────────────────

export interface Payment {
  _id: string;
  invoiceId: string | Invoice;
  customerId: string | Customer;
  realizationDate: string;
  realizedAmount: number;
  currency: Currency;
  invoiceCurrency: Currency;
  invoiceAmount: number;
  fxDifference: number;
  fxRate?: number;
  paymentReference?: string;
  remarks?: string;
  recordedBy: string | User;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// ─── Expense ──────────────────────────────────────────────────────────────────

export type ExpenseCategory =
  | 'payroll'
  | 'infrastructure'
  | 'travel'
  | 'vendor_payments'
  | 'investments'
  | 'miscellaneous'
  | 'other';

export interface ExpenseLineItem {
  category: ExpenseCategory;
  description?: string;
  /** Positive for an addition, negative for a reduction. */
  amount: number;
  recordedBy?: string | User;
  recordedAt?: string;
  /** As typed in, when entered in another currency than the month's (amount is then the converted figure). */
  enteredAmount?: number;
  enteredCurrency?: string;
  rate?: number;
}

export interface Expense {
  _id: string;
  month: number;
  year: number;
  monthYear: string;
  currency: Currency;
  lineItems: ExpenseLineItem[];
  totalAmount: number;
  /** Present when listed with a display currency. */
  displayAmount?: number;
  displayCurrency?: string;
  isBudgeted: boolean;
  notes?: string;
  recordedBy: string | User;
  createdAt: string;
  updatedAt: string;
}

// ─── Commercial Reference ─────────────────────────────────────────────────────

export type ReferenceDocType =
  | 'msa'
  | 'global_agreement'
  | 'nda'
  | 'pricing_sheet'
  | 'rate_card'
  | 'commercial_annexure'
  | 'governance_document'
  | 'legal_addendum'
  | 'other';

export type ReferenceStatus = 'active' | 'archived' | 'expired';

export interface CommercialReference {
  _id: string;
  customerId: string | Customer;
  documentType: ReferenceDocType;
  title: string;
  description?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  currentVersion: number;
  status: ReferenceStatus;
  tags?: string[];
  notes?: string;
  uploadedBy: string | User;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// ─── Dashboard KPIs ───────────────────────────────────────────────────────────

export interface DashboardKPIs {
  revenueForFY: number;
  revenueRealized: number;
  revenueOutlook: number;
  outstandingReceivables: number;
  overdueReceivables: number;
  cashRunway: {
    status: 'green' | 'red' | 'warning';
    greenTill?: string;
    redFrom?: string;
  };
  currency: Currency;
  fy: string;
}

export type AlertTrackingStatus = 'open' | 'in_progress' | 'closed';

/** Status and comments users keep against an Action Required alert. */
export interface AlertTracking {
  status: AlertTrackingStatus;
  /** Was Closed, but a record it did not cover has come up since. */
  reopened: boolean;
  comments: { id: string; text: string; byName?: string; at: string }[];
  updatedAt?: string;
  updatedByName?: string;
}

export interface ActionAlert {
  /** Stable key the alert's status and comments are kept against. */
  key: string;
  /** The records the alert covers now. */
  items: string[];
  tracking?: AlertTracking;
  severity: 'critical' | 'warning' | 'info';
  count: number;
  message: string;
  link?: string;
  /** Who should act, e.g. "Account Manager", and what they should do. */
  owner?: string;
  action?: string;
}

// ─── Receipts - Attention ─────────────────────────────────────────────────────
// Amounts exclude tax and are in each invoice's own currency.

export interface AttentionInvoice {
  _id: string;
  invoiceNumber: string;
  customerName: string;
  siteName?: string;
  currency: string;
  invoiceDate: string;
  payByDate: string;
  daysPastDue: number;
  expected: number;
  received: number;
  outstanding: number;
  requestedBy?: string;
}

/** One unpaid invoice in the receivables aging list. */
export interface AgingRow {
  _id: string;
  invoiceNumber: string;
  customerName: string;
  customerCode?: string;
  siteName?: string;
  sows: { sowId?: string; title?: string }[];
  poNumbers: string[];
  currency: string;
  payByDate?: string;
  /** Days past the payment due date; negative while not yet due. */
  agingDays: number;
  outstanding: number;
}

export interface ReceiptDifference {
  key: string;
  invoiceId: string;
  invoiceNumber: string;
  customerName: string;
  siteName?: string;
  currency: string;
  sowId?: string;
  sowTitle?: string;
  milestoneNo?: string;
  milestoneDescription?: string;
  expected: number;
  received: number;
  difference: number;
  receivedDate?: string;
}

export interface ReceiptsAttention {
  asOf: string;
  overdue: AttentionInvoice[];
  partial: AttentionInvoice[];
  aging: AgingRow[];
  differences: ReceiptDifference[];
}

// ─── API Response ─────────────────────────────────────────────────────────────

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  message?: string;
  errors?: unknown;
}

export interface PaginatedResponse<T> {
  success: boolean;
  data: T[];
  pagination: {
    total: number;
    page: number;
    limit: number;
  };
}

// ─── Reports ──────────────────────────────────────────────────────────────────

export interface CustomerReportAmounts {
  q1: number;
  q2: number;
  q3: number;
  q4: number;
  total: number;
  outlook?: number;   // revenue report: Forecast outlook for the FY
  count: number;      // POs (revenue) or invoices (receipts) contributing
}

export interface SiteReportRow extends CustomerReportAmounts {
  siteId: string;           // 'none' for amounts with no site
  siteName: string;
  siteCode?: string;
}

export interface CustomerReportRow extends CustomerReportAmounts {
  customerId: string;
  customerName: string;
  customerCode?: string;
  sites: SiteReportRow[];
}

/** A by-customer FY report, all amounts in `currency`. */
export interface CustomerReport {
  fy: string;
  currency: string;
  currencies: string[];
  conversion: { missing: string[]; estimated: string[] };
  rows: CustomerReportRow[];
  totals: CustomerReportAmounts;
  undatedCount?: number;  // receipts report: receipts without a date, left out
  otherFyPOCount?: number; // receipts report, POs of the same FY only: receipts on a PO from another FY, left out
}
