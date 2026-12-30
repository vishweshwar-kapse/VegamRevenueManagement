import apiClient from './client';
import {
  Forecast, ForecastStatus, ForecastDistribution, ApiResponse, DashboardSummary, DashboardCashflow,
  AlertTracking, AlertTrackingStatus,
  ForecastMilestoneBreakdown,
  ForecastMilestoneStatus, Currency,
} from '@/types';

export interface ForecastRevenueEntryInput {
  milestoneId?: string;
  recognitionDate: string;
  realizationDate: string;
  amount: number;
}

export interface CreateForecastPayload {
  entityId?: string;
  customerId: string;
  plantId: string;
  title: string;
  description: string;
  forecastDate: string;   // The server derives the forecast's FY from this
  status?: ForecastStatus;
  distributions?: ForecastDistribution[];
  revenueEntries?: ForecastRevenueEntryInput[];
  notes?: string;
  projection: number;
  signedValue?: number;
  linkedSOWId?: string;
  linkedSOWMilestoneDescription?: string;
  /** Overrides the site / customer default; on edit, only while no SoW is on a PO. */
  currency?: Currency;
}

export interface ForecastListParams {
  fy?: string;
  cashflow?: boolean;   // With fy: also include forecasts whose milestones fall in that FY
  status?: ForecastStatus;
  customerId?: string;
  plantId?: string;
  page?: number;
  limit?: number;
}

export type UpdateForecastPayload = Partial<CreateForecastPayload> & {
  milestoneOrigin?: 'F' | 'S';
  /** Take a SoW-added milestone's amount from the Forecast's unlinked milestones. */
  fromUnassignedBalance?: boolean;
};

export const forecastsApi = {
  list: (params?: ForecastListParams) =>
    apiClient.get<ApiResponse<Forecast[]>>('/forecasts', { params }),

  getById: (id: string) =>
    apiClient.get<ApiResponse<Forecast>>(`/forecasts/${id}`),

  /** Milestone Status column: where each forecast's value sits now, keyed by forecast _id. */
  milestoneStatus: (ids: string[]) =>
    apiClient.post<ApiResponse<Record<string, ForecastMilestoneStatus>>>('/forecasts/milestone-status', { ids }),

  milestoneBreakdown: (id: string) =>
    apiClient.get<ApiResponse<ForecastMilestoneBreakdown>>(`/forecasts/${id}/milestone-breakdown`),

  create: (payload: CreateForecastPayload) =>
    apiClient.post<ApiResponse<Forecast>>('/forecasts', payload),

  update: (id: string, payload: UpdateForecastPayload) =>
    apiClient.put<ApiResponse<Forecast>>(`/forecasts/${id}`, payload),

  deactivate: (id: string) =>
    apiClient.delete<ApiResponse<null>>(`/forecasts/${id}`),

  summary: (fy?: string) =>
    apiClient.get('/forecasts/summary', { params: fy ? { fy } : undefined }),
};

export const dashboardApi = {
  summary: (fy?: string, currency?: string) =>
    apiClient.get<ApiResponse<DashboardSummary>>('/dashboard/summary', { params: { fy, currency } }),
  cashflow: (direction: 'past' | 'next', months: number, currency?: string) =>
    apiClient.get<ApiResponse<DashboardCashflow>>('/dashboard/cashflow', { params: { direction, months, currency } }),
  /** Set an Action Required alert's status (with the records it covers now) and/or add a comment. */
  updateAlert: (key: string, body: { status?: AlertTrackingStatus; items?: string[]; comment?: string }) =>
    apiClient.put<ApiResponse<AlertTracking>>(`/dashboard/alerts/${encodeURIComponent(key)}`, body),
};
