import apiClient from './client';
import { Invoice, InvoiceStatus, ApiResponse, ReceiptsAttention } from '@/types';

export interface InvoiceLineItemPayload {
  poId: string;
  description?: string;
  amount: number;
  receivedAmount?: number;
  milestoneAllocations?: {
    sowId: string;
    sowMilestoneId: string;
    amount: number;
    receipts?: InvoiceReceiptEntry[];
  }[];
}

/** A receipt as sent to the server: amount, date (YYYY-MM-DD) and an optional note. */
export interface InvoiceReceiptEntry {
  amount: number;
  date: string;
  note?: string;
}

export interface InvoiceMilestoneAllocationPayload {
  poId: string;
  amount: number;
  milestoneAllocations: {
    sowId: string;
    sowMilestoneId: string;
    amount: number;
  }[];
}

/** All receipts for one milestone on the invoice (the full list replaces the saved one). */
export interface InvoiceReceiptPayload {
  poId: string;
  sowId: string;
  sowMilestoneId: string;
  receipts: InvoiceReceiptEntry[];
}

export interface CreateInvoicePayload {
  customerId: string;
  plantId?: string;
  invoiceDate: string;   // ISO date string
  payByDate: string;     // ISO date string
  lineItems: InvoiceLineItemPayload[];
  taxAmount?: number;
  taxDescription?: string;
  description?: string;
  notes?: string;
  /** A past invoice's original number (Bulk Upload of past records, finance admins only). */
  invoiceNumber?: string;
}

export interface InvoiceListParams {
  status?: InvoiceStatus;
  customerId?: string;
  poId?: string;
  /** Issued invoices, not fully paid, due for payment from today to this many days ahead. */
  dueWithinDays?: number;
  page?: number;
  limit?: number;
}

export const invoicesApi = {
  list: (params?: InvoiceListParams) =>
    apiClient.get<ApiResponse<Invoice[]>>('/invoices', { params }),

  getById: (id: string) =>
    apiClient.get<ApiResponse<Invoice>>(`/invoices/${id}`),

  /** Overdue and partly received invoices, receivables aging, and short receipts. */
  receiptsAttention: () =>
    apiClient.get<ApiResponse<ReceiptsAttention>>('/invoices/receipts-attention'),

  create: (payload: CreateInvoicePayload) =>
    apiClient.post<ApiResponse<Invoice>>('/invoices', payload),

  update: (id: string, payload: Partial<CreateInvoicePayload>) =>
    apiClient.put<ApiResponse<Invoice>>(`/invoices/${id}`, payload),

  updateMilestoneAllocations: (id: string, lineItems: InvoiceMilestoneAllocationPayload[]) =>
    apiClient.put<ApiResponse<Invoice>>(`/invoices/${id}/milestone-allocations`, { lineItems }),

  updateReceivedAmounts: (id: string, milestones: InvoiceReceiptPayload[]) =>
    apiClient.put<ApiResponse<Invoice>>(`/invoices/${id}/received-amounts`, { milestones }),

  issue: (id: string) =>
    apiClient.post<ApiResponse<Invoice>>(`/invoices/${id}/issue`),

  cancel: (id: string, remarks?: string) =>
    apiClient.post<ApiResponse<null>>(`/invoices/${id}/cancel`, { remarks }),

  deactivate: (id: string) =>
    apiClient.delete<ApiResponse<null>>(`/invoices/${id}`),

  // Fetch the generated PDF as a blob (auth header is applied by the client interceptor).
  downloadPdf: (id: string) =>
    apiClient.get(`/invoices/${id}/pdf`, { responseType: 'blob' }),
};
