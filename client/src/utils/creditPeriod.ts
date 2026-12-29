import { Dayjs } from 'dayjs';
import { Customer, CustomerPlant } from '@/types';

/** Credit period in calendar days: the site's own, else the customer's default. */
export function creditPeriodDaysFor(customer?: Customer, plant?: CustomerPlant): number | undefined {
  const days = plant?.creditPeriodDays ?? customer?.defaultCreditPeriodDays;
  return typeof days === 'number' && days >= 0 ? days : undefined;
}

/** Recognition dates are kept as the last Friday of the recognition month. */
export function lastFridayOf(month: Dayjs): Dayjs {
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
  if (!next) {
    // No credit period to work from: clear a date the new recognition has passed.
    return isBeforeRecognition(nextRecognition, currentRealization, unit) ? null : currentRealization ?? null;
  }
  const previous = autoRealizationDate(previousRecognition, creditDays);
  const untouched = !currentRealization || (!!previous && currentRealization.isSame(previous, unit));
  const auto = unit === 'month' ? next.startOf('month') : next;
  if (!untouched) {
    // A date set by hand is kept unless the new recognition is now after it.
    return currentRealization && nextRecognition && isBeforeRecognition(nextRecognition, currentRealization, unit)
      ? auto
      : currentRealization ?? null;
  }
  return auto;
}

/**
 * True when a realization comes before its recognition (the last Friday of the
 * recognition month). Where realization is picked as a month, the same month is
 * allowed: the server stores it as the recognition date.
 */
export function isBeforeRecognition(
  recognitionMonth: Dayjs | null | undefined,
  realization: Dayjs | null | undefined,
  unit: 'month' | 'day',
): boolean {
  if (!recognitionMonth || !realization) return false;
  return unit === 'month'
    ? realization.isBefore(recognitionMonth, 'month')
    : realization.isBefore(lastFridayOf(recognitionMonth), 'day');
}

/** A DatePicker disabledDate that blocks realizations before the recognition. */
export const disableBeforeRecognition = (recognitionMonth: Dayjs | null | undefined, unit: 'month' | 'day') =>
  (current: Dayjs) => isBeforeRecognition(recognitionMonth, current, unit);
