import apiClient from './client';
import { ApiResponse, CustomerReport } from '@/types';

export const reportsApi = {
  /** Revenue Recognized (PO) by customer and fiscal quarter, with the Forecast outlook. */
  revenueByCustomer: (fy: string, currency?: string, sites?: string[]) =>
    apiClient.get<ApiResponse<CustomerReport>>('/reports/revenue-by-customer', {
      params: { fy, currency, sites: sites?.length ? sites.join(',') : undefined },
    }),

  /** Cash received by customer and fiscal quarter of the received date. */
  receiptsByCustomer: (fy: string, currency?: string, sites?: string[]) =>
    apiClient.get<ApiResponse<CustomerReport>>('/reports/receipts-by-customer', {
      params: { fy, currency, sites: sites?.length ? sites.join(',') : undefined },
    }),
};
