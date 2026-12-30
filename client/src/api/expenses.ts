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

/** Expenditure over a rolling window of months, in one display currency. */
export interface ExpenditureWindow {
  direction: 'past' | 'next';
  months: { key: string; amount: number; recorded: boolean }[];  // key: YYYY-MM
  total: number;
  recordedMonths: number;
  currency: string;
  conversion: { missing: string[]; estimated: string[] };
}

export const expensesApi = {
  /** Total for the N months ending (past) or starting (next) with the current month, across financial years. */
  window: (direction: 'past' | 'next', months: number, displayCurrency?: string) =>
    apiClient.get<ApiResponse<ExpenditureWindow>>('/expenses/window', { params: { direction, months, displayCurrency } }),

  list: (startYear: number, endYear: number, displayCurrency?: string) =>
    apiClient.get<ApiResponse<Expense[]>>('/expenses', { params: { startYear, endYear, displayCurrency } }),

  saveMonthly: (payload: MonthlyExpensePayload) =>
    apiClient.put<ApiResponse<Expense>>('/expenses/monthly', payload),

  /** Add to or reduce a month's expenditure; each change is kept in the month's history. */
  adjust: (payload: MonthlyExpensePayload & { action: 'add' | 'reduce'; note?: string }) =>
    apiClient.post<ApiResponse<Expense>>('/expenses/adjust', payload),

  listOpeningBalances: (startYear: number, endYear: number) =>
    apiClient.get<ApiResponse<OpeningBalance[]>>('/expenses/opening-balances', { params: { startYear, endYear } }),

  saveOpeningBalance: (payload: MonthlyExpensePayload) =>
    apiClient.put<ApiResponse<OpeningBalance>>('/expenses/opening-balances', payload),

  clearOpeningBalance: (month: number, year: number) =>
    apiClient.delete<ApiResponse<null>>('/expenses/opening-balances', { params: { month, year } }),
};
