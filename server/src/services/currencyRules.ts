/**
 * One currency per commercial chain: a Forecast, its SoWs, their POs and the
 * POs' invoices all carry the same currency. Amounts are never converted
 * between them; a SoW in another currency needs its own Forecast.
 */

import mongoose from 'mongoose';
import SOW from '../models/SOW';
import CustomerPlant from '../models/CustomerPlant';
import Customer from '../models/Customer';

export const CURRENCIES = ['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED'] as const;

/** The site's currency, else the customer's default. */
export async function defaultCurrencyFor(
  customerId: mongoose.Types.ObjectId | string,
  plantId?: mongoose.Types.ObjectId | string | null
): Promise<string | undefined> {
  if (plantId) {
    const plant = await CustomerPlant.findById(plantId).select('currency').lean();
    if (plant?.currency) return plant.currency;
  }
  const customer = await Customer.findById(customerId).select('defaultCurrency').lean();
  return customer?.defaultCurrency || undefined;
}

/** A SoW's currency; SoWs saved before it was stored use their site's default. */
export async function currencyOfSOW(sow: { currency?: string; customerId: any; plantId?: any }) {
  return sow.currency || defaultCurrencyFor(sow.customerId, sow.plantId);
}

/**
 * The one currency of the given SoWs, for a PO linking them. Returns an error
 * message when they differ.
 */
export async function currencyOfSOWs(
  sowIds: (mongoose.Types.ObjectId | string)[]
): Promise<{ currency?: string; error?: string }> {
  const sows = await SOW.find({ _id: { $in: sowIds } }).select('sowId currency customerId plantId').lean();
  const byCurrency = new Map<string, string[]>();
  for (const sow of sows) {
    const currency = await currencyOfSOW(sow);
    if (!currency) return { error: `Could not determine the currency of SoW ${sow.sowId}` };
    byCurrency.set(currency, [...(byCurrency.get(currency) || []), sow.sowId]);
  }
  if (byCurrency.size > 1) {
    const parts = [...byCurrency].map(([currency, ids]) => `${ids.join(', ')} in ${currency}`);
    return { error: `All SoWs on a PO must be in one currency: ${parts.join('; ')}. Register a separate PO for each currency.` };
  }
  return { currency: [...byCurrency.keys()][0] };
}

/**
 * Before a SoW is linked to a Forecast: a Forecast in another currency is
 * switched to the SoW's currency if no other SoW is linked to it; otherwise the
 * link is refused. Returns an error message, or null when the link may go ahead.
 * The caller saves the forecast.
 */
export async function alignForecastCurrency(
  forecast: any,
  sowCurrency: string,
  sowId: mongoose.Types.ObjectId | string | undefined,
  changedBy: mongoose.Types.ObjectId | undefined
): Promise<string | null> {
  if (!sowCurrency || forecast.currency === sowCurrency) return null;
  const otherSOWs = await SOW.find({
    forecastId: forecast._id,
    isActive: true,
    ...(sowId ? { _id: { $ne: sowId } } : {}),
  }).select('sowId').lean();
  if (otherSOWs.length > 0) {
    return `Forecast ${forecast.forecastId} is in ${forecast.currency} and already has `
      + `${otherSOWs.map((sow) => sow.sowId).join(', ')}. A forecast holds one currency: `
      + `create a new forecast for this ${sowCurrency} SoW.`;
  }
  const previous = forecast.currency;
  forecast.currency = sowCurrency;
  forecast.history.push({
    action: 'currency_changed',
    changedBy,
    changedAt: new Date(),
    previousValue: forecast.totalValue,
    newValue: forecast.totalValue,
    remarks: `Currency changed from ${previous} to ${sowCurrency} to match its SoW (amounts not converted)`,
  });
  return null;
}
