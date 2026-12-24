import { Dayjs } from 'dayjs';
import { Customer, CustomerPlant } from '@/types';

/** Credit period in calendar days: the site's own, else the customer's default. */
export function creditPeriodDaysFor(customer?: Customer, plant?: CustomerPlant): number | undefined {
  const days = plant?.creditPeriodDays ?? customer?.defaultCreditPeriodDays;
  return typeof days === 'number' && days >= 0 ? days : undefined;
}

/** Recognition dates are kept as the last Friday of the recognition month. */
function lastFridayOf(month: Dayjs): Dayjs {
  const lastDay = month.endOf('month').startOf('day');
  return lastDay.subtract((lastDay.day() + 2) % 7, 'day');
}

/** Expected cash-in date: the recognition date plus the credit period. */
export function autoRealizationDate(recognition: Dayjs | null | undefined, creditDays: number | undefined): Dayjs | null {
  if (!recognition || creditDays === undefined) return null;
  return lastFridayOf(recognition).add(creditDays, 'day');
}

/**
 * The realization to show after a row's recognition month changes. It is
 * recalculated from the credit period unless the user had already set a
 * realization different from the one calculated for the old recognition month,
 * so a manual date is never overwritten.
 *
 * @param unit 'month' where realization is picked as a month, 'day' where it is a full date.
 */
export function realizationAfterRecognitionChange(
  previousRecognition: Dayjs | null | undefined,
  nextRecognition: Dayjs | null | undefined,
  currentRealization: Dayjs | null | undefined,
  creditDays: number | undefined,
  unit: 'month' | 'day',
): Dayjs | null {
  const next = autoRealizationDate(nextRecognition, creditDays);
  if (!next) return currentRealization ?? null;
  const previous = autoRealizationDate(previousRecognition, creditDays);
  const untouched = !currentRealization || (!!previous && currentRealization.isSame(previous, unit));
  if (!untouched) return currentRealization ?? null;
  return unit === 'month' ? next.startOf('month') : next;
}
