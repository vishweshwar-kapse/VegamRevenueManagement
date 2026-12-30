import apiClient from './client';
import { ApiResponse, StatusActivity, StatusActivityEntityType } from '@/types';

export interface StatusActivityFilters {
  entityType?: StatusActivityEntityType;
  entityId?: string;
  forecastId?: string;
  sowId?: string;
  milestone?: string;
  poNumber?: string;
  invoiceNumber?: string;
  page?: number;
  limit?: number;
}

export const activityLogsApi = {
  list: (params?: StatusActivityFilters) =>
    apiClient.get<ApiResponse<StatusActivity[]>>('/activity-logs', { params }),
};
