import apiClient from './client';
import { ApiResponse, Expense } from '@/types';

export interface MonthlyExpensePayload {
  month: number;
  year: number;
  currency: string;
  amount: number;
}

/** A month's opening balance entered by hand on the Cashflow & Runway screen. */
export interface OpeningBalance {
  _id: string;
  month: number;
  year: number;
  currency: string;
  amount: number;
}

export const expensesApi = {
  list: (startYear: number, endYear: number) =>
    apiClient.get<ApiResponse<Expense[]>>('/expenses', { params: { startYear, endYear } }),

  saveMonthly: (payload: MonthlyExpensePayload) =>
    apiClient.put<ApiResponse<Expense>>('/expenses/monthly', payload),

  listOpeningBalances: (startYear: number, endYear: number) =>
    apiClient.get<ApiResponse<OpeningBalance[]>>('/expenses/opening-balances', { params: { startYear, endYear } }),

  saveOpeningBalance: (payload: MonthlyExpensePayload) =>
    apiClient.put<ApiResponse<OpeningBalance>>('/expenses/opening-balances', payload),

  clearOpeningBalance: (month: number, year: number) =>
    apiClient.delete<ApiResponse<null>>('/expenses/opening-balances', { params: { month, year } }),
};
