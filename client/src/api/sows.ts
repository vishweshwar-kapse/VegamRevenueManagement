import apiClient from './client';
import { SOW, SOWStatus, SOWMilestoneStatus, Currency, ApiResponse } from '@/types';

export interface SOWMilestonePayload {
  _id?: string;
  milestoneNo?: string;
  forecastMilestoneId?: string;
  description: string;
  amount: number;
  recognitionDate: string;
  realizationDate: string;
}

export interface CreateSOWPayload {
  entityId?: string;
  customerId: string;
  plantId: string;
  title: string;
  description?: string;
  sowDate: string;
  status?: SOWStatus;
  milestones: SOWMilestonePayload[];
  forecastId?: string | null;
  autoCreateForecast?: boolean;
  /** Overrides the site / customer default currency; on edit, only while the SoW is on no PO. */
  currency?: Currency;
  notes?: string;
}

export interface SOWMilestoneUpdatePayload {
  description?: string;
  recognitionDate: string;
  realizationDate: string;
  amount?: number;                                  // New total for the SoW milestone
  poAllocation?: { poId: string; amount: number };  // New PO amount for the milestone
}

export interface SOWListParams {
  status?: SOWStatus;
  customerId?: string;
  plantId?: string;
  fy?: string;          // e.g. "FY26-27"
  page?: number;
  limit?: number;
}

export const sowsApi = {
  list: (params?: SOWListParams) =>
    apiClient.get<ApiResponse<SOW[]>>('/sows', { params }),

  /** Milestone Status column: where each SoW's milestones sit now, keyed by SoW _id. */
  milestoneStatus: (ids: string[]) =>
    apiClient.post<ApiResponse<Record<string, SOWMilestoneStatus>>>('/sows/milestone-status', { ids }),

  getById: (id: string) =>
    apiClient.get<ApiResponse<SOW>>(`/sows/${id}`),

  create: (payload: CreateSOWPayload) =>
    apiClient.post<ApiResponse<SOW>>('/sows', payload),

  update: (id: string, payload: Partial<CreateSOWPayload>) =>
    apiClient.put<ApiResponse<SOW>>(`/sows/${id}`, payload),

  /** Update one milestone on the SoW, its Forecast and (optionally) its PO allocation. */
  updateMilestone: (id: string, milestoneId: string, payload: SOWMilestoneUpdatePayload) =>
    apiClient.put<ApiResponse<SOW>>(`/sows/${id}/milestones/${milestoneId}`, payload),

  deactivate: (id: string) =>
    apiClient.delete<ApiResponse<null>>(`/sows/${id}`),

  uploadDocument: (id: string, file: File, remarks?: string) => {
    const fd = new FormData();
    fd.append('file', file);
    if (remarks) fd.append('remarks', remarks);
    return apiClient.post(`/sows/${id}/document`, fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
};
