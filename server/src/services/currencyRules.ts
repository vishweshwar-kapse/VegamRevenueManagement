/**
 * One currency per commercial chain: a Forecast, its SoWs, their POs and the
 * POs' invoices all carry the same currency. Amounts are never converted
 * between them; a SoW in another currency needs its own Forecast.
 */

import mongoose from 'mongoose';
import SOW from '../models/SOW';
import PO from '../models/PO';
import Forecast from '../models/Forecast';
import Invoice from '../models/Invoice';
import CustomerPlant from '../models/CustomerPlant';
import Customer from '../models/Customer';

export const CURRENCIES = ['USD', 'INR', 'EUR', 'GBP', 'SGD', 'AED'] as const;

/**
 * Numbers of the live (not cancelled) POs on any of the given SoWs. A SoW's or
 * Forecast's currency can only change while this is empty.
 */
export async function livePONumbersFor(sowIds: (mongoose.Types.ObjectId | string)[]): Promise<string[]> {
  if (sowIds.length === 0) return [];
  const pos = await PO.find({
    isActive: true,
    status: { $ne: 'cancelled' },
    'allocations.sowId': { $in: sowIds },
  }).select('poNumber').lean();
  return pos.map((po) => po.poNumber);
}

/** A record whose currency differs from the record it hangs off. */
export interface CurrencyMismatch {
  id: string;
  label: string;
}

/**
 * Checks the one-currency chain: each SoW against its Forecast, each PO against
 * its SoWs, and each invoice against its POs. Cancelled records are left out.
 * `filter` limits the SoWs, POs and invoices checked (e.g. to a user's sites).
 */
export async function findCurrencyMismatches(filter: Record<string, unknown> = {}): Promise<CurrencyMismatch[]> {
  const mismatches: CurrencyMismatch[] = [];
  const idOf = (value: unknown) => String(value);

  // SoW currency, defaulting per customer and site as currencyOfSOW does.
  const defaults = new Map<string, string | undefined>();
  const currencyOf = async (sow: { currency?: string; customerId: any; plantId?: any }) => {
    if (sow.currency) return sow.currency;
    const key = `${idOf(sow.customerId)}|${idOf(sow.plantId)}`;
    if (!defaults.has(key)) defaults.set(key, await defaultCurrencyFor(sow.customerId, sow.plantId));
    return defaults.get(key);
  };

  // SoWs against their forecasts.
  const sows = await SOW.find({ isActive: true, status: { $ne: 'cancelled' }, ...filter })
    .select('sowId currency customerId plantId forecastId').lean();
  const forecasts = await Forecast.find({
    _id: { $in: sows.map((sow) => sow.forecastId).filter(Boolean) },
    isActive: true,
    status: { $ne: 'forecast_cancelled' },
  }).select('forecastId currency').lean();
  const forecastById = new Map(forecasts.map((forecast) => [idOf(forecast._id), forecast]));
  for (const sow of sows) {
    const forecast = sow.forecastId ? forecastById.get(idOf(sow.forecastId)) : undefined;
    if (!forecast) continue;
    const currency = await currencyOf(sow);
    if (currency && currency !== forecast.currency) {
      mismatches.push({
        id: idOf(sow._id),
        label: `SoW ${sow.sowId} is in ${currency}, its forecast ${forecast.forecastId} in ${forecast.currency}`,
      });
    }
  }

  // POs against their SoWs.
  const pos = await PO.find({ isActive: true, status: { $ne: 'cancelled' }, ...filter })
    .select('poNumber currency allocations.sowId').lean();
  const poSOWIds = [...new Set(pos.flatMap((po) => (po.allocations || []).map((a) => idOf(a.sowId))))];
  const poSOWs = await SOW.find({ _id: { $in: poSOWIds } }).select('sowId currency customerId plantId').lean();
  const sowById = new Map(poSOWs.map((sow) => [idOf(sow._id), sow]));
  for (const po of pos) {
    for (const sowId of new Set((po.allocations || []).map((a) => idOf(a.sowId)))) {
      const sow = sowById.get(sowId);
      if (!sow) continue;
      const currency = await currencyOf(sow);
      if (currency && currency !== po.currency) {
        mismatches.push({
          id: idOf(po._id),
          label: `PO ${po.poNumber} is in ${po.currency}, its SoW ${sow.sowId} in ${currency}`,
        });
      }
    }
  }

  // Invoices against their POs.
  const invoices = await Invoice.find({ isActive: true, status: { $ne: 'cancelled' }, ...filter })
    .select('invoiceNumber currency lineItems.poId').lean();
  const invoicePOIds = [...new Set(invoices.flatMap((invoice) => (invoice.lineItems || []).map((line) => idOf(line.poId))))];
  const invoicePOs = await PO.find({ _id: { $in: invoicePOIds } }).select('poNumber currency').lean();
  const poById = new Map(invoicePOs.map((po) => [idOf(po._id), po]));
  for (const invoice of invoices) {
    for (const poId of new Set((invoice.lineItems || []).map((line) => idOf(line.poId)))) {
      const po = poById.get(poId);
      if (po && po.currency !== invoice.currency) {
        mismatches.push({
          id: idOf(invoice._id),
          label: `Invoice ${invoice.invoiceNumber} is in ${invoice.currency}, its PO ${po.poNumber} in ${po.currency}`,
        });
      }
    }
  }
  return mismatches;
}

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
