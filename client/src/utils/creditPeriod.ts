import { Dayjs } from 'dayjs';
import { Customer, CustomerPlant } from '@/types';

/** Credit period in calendar days: the site's own, else the customer's default. */
export function creditPeriodDaysFor(customer?: Customer, plant?: CustomerPlant): number | undefined {
  const days = plant?.creditPeriodDays ?? customer?.defaultCreditPeriodDays;
  return typeof days === 'number' && days >= 0 ? days : undefined;
}

/**
 * How the expected cash (realization) date follows from recognition:
 *  - { days }: the recognition date (last Friday of its month) plus a credit period;
 *  - { monthsAfter, dayOfMonth }: a fixed day of a later month, e.g. 3 and 5 →
 *    recognized in January, realized on 5 April.
 */
export type RealizationRule = { days: number } | { monthsAfter: number; dayOfMonth: number };

/** A customer's fixed realization rule if it has one, else the site's or customer's credit period. */
export function realizationRuleFor(customer?: Customer, plant?: CustomerPlant): RealizationRule | undefined {
  const fixed = customer?.realizationRule;
  if (fixed && fixed.monthsAfter >= 0 && fixed.dayOfMonth >= 1) {
    return { monthsAfter: fixed.monthsAfter, dayOfMonth: fixed.dayOfMonth };
  }
  const days = creditPeriodDaysFor(customer, plant);
  return days === undefined ? undefined : { days };
}

/** A rule in words, e.g. "30 days after recognition" or "5th of the 3rd month after recognition". */
export function describeRealizationRule(rule: RealizationRule | undefined): string {
  if (!rule) return 'not set';
  if ('days' in rule) return `${rule.days} days after recognition`;
  const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
  return `${ordinal(rule.dayOfMonth)} of the ${ordinal(rule.monthsAfter)} month after recognition`;
}

/** Recognition dates are kept as the last Friday of the recognition month. */
export function lastFridayOf(month: Dayjs): Dayjs {
  const lastDay = month.endOf('month').startOf('day');
  return lastDay.subtract((lastDay.day() + 2) % 7, 'day');
}

/** Expected cash-in date from the recognition month and the realization rule. */
export function autoRealizationDate(recognition: Dayjs | null | undefined, rule: RealizationRule | undefined): Dayjs | null {
  if (!recognition || !rule) return null;
  if ('days' in rule) return lastFridayOf(recognition).add(rule.days, 'day');
  const month = recognition.startOf('month').add(rule.monthsAfter, 'month');
  const date = month.date(Math.min(rule.dayOfMonth, month.daysInMonth()));
  // Never before the recognition date (e.g. 0 months after with an early day).
  return date.isBefore(lastFridayOf(recognition), 'day') ? lastFridayOf(recognition) : date;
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
  rule: RealizationRule | undefined,
  unit: 'month' | 'day',
): Dayjs | null {
  const next = autoRealizationDate(nextRecognition, rule);
  if (!next) {
    // No credit period to work from: clear a date the new recognition has passed.
    return isBeforeRecognition(nextRecognition, currentRealization, unit) ? null : currentRealization ?? null;
  }
  const previous = autoRealizationDate(previousRecognition, rule);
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

/**
 * An invoice's default pay-by date. A customer with a fixed rule (e.g. 5th of the
 * 3rd month) uses it from the invoice month; otherwise the invoice date plus the
 * site's or customer's credit period (30 days when neither is set).
 */
export function defaultPayByDate(invoiceDate: Dayjs, customer?: Customer, plant?: CustomerPlant): Dayjs {
  const fixed = customer?.realizationRule;
  if (fixed && fixed.monthsAfter >= 0 && fixed.dayOfMonth >= 1) {
    const month = invoiceDate.startOf('month').add(fixed.monthsAfter, 'month');
    const date = month.date(Math.min(fixed.dayOfMonth, month.daysInMonth()));
    return date.isBefore(invoiceDate, 'day') ? invoiceDate : date;
  }
  return invoiceDate.add(creditPeriodDaysFor(customer, plant) ?? 30, 'day');
}
