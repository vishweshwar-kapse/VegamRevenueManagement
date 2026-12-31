/**
 * Converts records saved before dated milestones existed:
 *  - Forecasts: quarterly plan -> dated Forecast milestones;
 *  - SoWs:      delivery date  -> recognition/realization dates, milestone number, Forecast link,
 *               and the old statuses -> Draft / Submitted / Signed / Cancelled (kept in legacyStatus);
 *  - POs and invoices: amounts -> split over the SoW milestones they cover.
 * Records already in the new format are left alone, so it can be run again.
 *
 * Preview (changes nothing in the database):
 *   npx ts-node scripts/migrate-legacy-milestones.ts
 * Apply (the database name must be typed; originals are saved to a file first):
 *   npx ts-node scripts/migrate-legacy-milestones.ts --apply --db=<database name>
 * Undo, right after applying and before anyone edits the records:
 *   npx ts-node scripts/migrate-legacy-milestones.ts --restore=<backup file> --db=<database name>
 *
 * Stop the server while applying. The database is MONGODB_URI, from the environment or else server/.env.
 *
 * Rules:
 *  - A SoW milestone is recognized in the month of its delivery date (last Friday, as the app does).
 *  - Realization follows the customer's fixed rule, else the site's or customer's credit period.
 *  - Each SoW milestone gets its own Forecast milestone. Its amount comes out of the Forecast's plan
 *    for that quarter first, then the nearest quarters. The Forecast total only grows when its SoWs
 *    are worth more than the plan.
 *  - What is left of a quarter becomes one Forecast milestone in the quarter's last month
 *    (--quarter-month=1 or 2 for the first or second month).
 *  - SoWs with no active Forecast are left as they are.
 *  - Cancelled SoWs get dates but no Forecast link, so the plan stays on the Forecast.
 *  - A PO or invoice amount goes to a milestone with exactly that amount open, else to the earliest
 *    open ones. If it does not fit it is left as it is and listed for review.
 */

import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
dotenv.config({ path: path.join(__dirname, '../.env') });

import mongoose from 'mongoose';
import { EJSON } from 'bson';
import { currentSOWStatus } from '../src/services/forecastMilestoneBreakdown';
import { syncForecastStatuses } from '../src/services/forecastStatus';
import {
  FISCAL_QUARTERS, FY_PATTERN, FiscalQuarter, fiscalQuarterOf, fiscalYearOf, fyDateRangeUTC, lastFridayOfMonth,
} from '../src/utils/fiscalYear';
import { formatMilestoneId, generateMilestoneSeries } from '../src/utils/milestoneId';

type Doc = Record<string, any>;
type Kind = 'forecasts' | 'sows' | 'pos' | 'invoices';
interface Change { kind: Kind; doc: Doc; set: Doc }
interface Slot { sowId: any; milestoneId: any; date: number; open: number }

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const APPLY = process.argv.includes('--apply');
const RESTORE = arg('restore');
const QUARTER_MONTH = Number(arg('quarter-month') || 3);
const OUTPUT_DIR = path.join(__dirname, '../migration-output');

const cents = (value: unknown) => Math.round((Number(value) || 0) * 100);
const money = (value: number) => (value / 100).toFixed(2);
const same = (a: unknown, b: unknown) => EJSON.stringify({ v: a ?? null }) === EJSON.stringify({ v: b ?? null });
const ISSUED = ['issued', 'partial', 'paid', 'overdue'];

const changes: Change[] = [];
const review: string[] = [];
const rows: string[][] = [['Forecast', 'Milestone', 'SoW', 'Description', 'Amount', 'Currency', 'Recognition', 'Realization', 'FY', 'Quarter']];

/** Delivery dates are UTC midnight; ones saved as midnight in India (18:30 UTC) belong to the next day. */
function deliveryDay(value: unknown): Date | null {
  if (!value) return null;
  const date = new Date(value as string);
  if (Number.isNaN(date.getTime())) return null;
  return date.getUTCHours() === 18 && date.getUTCMinutes() === 30 ? new Date(date.getTime() + 5.5 * 3600_000) : date;
}

/** Same rule as client/src/utils/creditPeriod.ts autoRealizationDate. */
function realizationFor(recognition: Date, customer: Doc | undefined, plant: Doc | undefined): Date {
  const rule = customer?.realizationRule;
  if (rule && rule.monthsAfter >= 0 && rule.dayOfMonth >= 1) {
    const y = recognition.getUTCFullYear();
    const m = recognition.getUTCMonth() + rule.monthsAfter;
    const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const date = new Date(Date.UTC(y, m, Math.min(rule.dayOfMonth, lastDay)));
    return date < recognition ? recognition : date;
  }
  const days = plant?.creditPeriodDays ?? customer?.defaultCreditPeriodDays ?? 30;
  return new Date(recognition.getTime() + days * 86_400_000);
}

function datesFor(recognition: Date, customer: Doc | undefined, plant: Doc | undefined) {
  return {
    recognitionDate: recognition,
    realizationDate: realizationFor(recognition, customer, plant),
    fy: fiscalYearOf(recognition),
    quarter: fiscalQuarterOf(recognition),
  };
}

/** Old statuses, as scripts/migrate-sow-status.ts converts them. */
function convertedStatus(sow: Doc): string {
  const hasPO = Number(sow.signedValue) > 0;
  switch (sow.status) {
    case 'partially_accepted':
    case 'accepted': return 'signed';
    case 'closed':
    case 'archived': return hasPO ? 'signed' : 'cancelled';
    case 'linked': return sow.submittedToCustomer ? 'submitted' : 'draft';
    case 'draft': return sow.submittedToCustomer && sow.legacyStatus === undefined ? 'submitted' : 'draft';
    default: return sow.status;
  }
}

/** Takes `amount` from the slots: one with exactly that open, else the earliest. Null if it does not fit. */
function takeFrom(slots: Slot[], amount: number, exactOnly = false): { slot: Slot; amount: number }[] | null {
  const exact = slots.find((slot) => slot.open === amount);
  if (exact) {
    exact.open = 0;
    return [{ slot: exact, amount }];
  }
  if (exactOnly || slots.reduce((sum, slot) => sum + slot.open, 0) < amount) return null;
  const taken: { slot: Slot; amount: number }[] = [];
  let left = amount;
  for (const slot of slots) {
    const part = Math.min(slot.open, left);
    if (part <= 0) continue;
    slot.open -= part;
    left -= part;
    taken.push({ slot, amount: part });
  }
  return taken;
}

async function plan(series: (createdAt: unknown) => Promise<string>) {
  const col = (name: string) => mongoose.connection.collection(name);
  const load = (name: string) => col(name).find({ isActive: true }).sort({ createdAt: 1, _id: 1 }).toArray() as Promise<Doc[]>;
  const [forecasts, sows, pos, invoices] = await Promise.all([load('forecasts'), load('sows'), load('pos'), load('invoices')]);
  const byId = (docs: Doc[]) => new Map(docs.map((doc) => [String(doc._id), doc]));
  const customers = byId(await col('customers').find().toArray() as Doc[]);
  const plants = byId(await col('customerplants').find().toArray() as Doc[]);
  const forecastById = byId(forecasts);

  // ── SoWs: dates, numbers, status ──────────────────────────────────────────
  const milestonesOf = new Map<string, Doc[]>();        // SoW -> its milestones after the change
  const toLink = new Map<string, { sow: Doc; milestone: Doc }[]>(); // Forecast -> SoW milestones to link
  const sowSets = new Map<string, Doc>();
  for (const sow of sows) {
    const id = String(sow._id);
    const forecast = forecastById.get(String(sow.forecastId));
    const milestones: Doc[] = (sow.milestones || []).map((m: Doc) => ({ ...m }));
    milestonesOf.set(id, milestones);
    // Dating its milestones would add them to the outlook with no Forecast behind them.
    if (!forecast) {
      review.push(`SoW ${sow.sowId}: no active forecast; left as it is.`);
      continue;
    }
    const set: Doc = {};
    const status = convertedStatus(sow);
    if (status !== sow.status) Object.assign(set, { status, legacyStatus: sow.status });

    const undated = milestones.filter((m) => !m.recognitionDate);
    if (undated.length) {
      const missing = undated.filter((m) => !deliveryDay(m.deliveryDate));
      if (missing.length) {
        review.push(`SoW ${sow.sowId}: ${missing.length} milestone(s) without a delivery date; milestones not converted.`);
      } else if (undated.length !== milestones.length) {
        review.push(`SoW ${sow.sowId}: some milestones are dated and some are not; milestones not converted.`);
      } else {
        const number = sow.milestoneSeries || await series(sow.createdAt);
        let next = 1;
        for (const m of milestones) {
          Object.assign(m, {
            milestoneNo: formatMilestoneId('S', number, next++),
            ...datesFor(lastFridayOfMonth(deliveryDay(m.deliveryDate)!),
              customers.get(String(sow.customerId)), plants.get(String(sow.plantId || forecast.plantId))),
          });
        }
        milestones.sort((a, b) => a.recognitionDate - b.recognitionDate);
        Object.assign(set, { milestones, milestoneSeries: number, nextMilestoneSequence: next });

        if (currentSOWStatus({ ...sow, status } as any) === 'cancelled') {
          review.push(`SoW ${sow.sowId}: cancelled; not linked, so its amount stays on forecast ${forecast.forecastId}.`);
        } else if (sow.currency && sow.currency !== forecast.currency) {
          review.push(`SoW ${sow.sowId}: ${sow.currency}, but forecast ${forecast.forecastId} is ${forecast.currency}; not linked, so both count in the outlook until this is corrected.`);
        } else if (forecast.revenueEntries?.length) {
          review.push(`SoW ${sow.sowId}: forecast ${forecast.forecastId} already has dated milestones; not linked, so both count in the outlook until it is linked on screen.`);
        } else {
          for (const milestone of milestones) {
            if (cents(milestone.amount) <= 0) {
              review.push(`SoW ${sow.sowId}: milestone "${milestone.description}" has no amount; not linked.`);
              continue;
            }
            const list = toLink.get(String(forecast._id)) || [];
            list.push({ sow, milestone });
            toLink.set(String(forecast._id), list);
          }
        }
      }
    }
    if (Object.keys(set).length) sowSets.set(id, set);
  }

  // ── Forecasts: quarterly plan -> dated milestones ─────────────────────────
  for (const forecast of forecasts) {
    if (forecast.revenueEntries?.length) continue;
    const customer = customers.get(String(forecast.customerId));
    const plant = plants.get(String(forecast.plantId));
    // Quarters numbered in sequence, so the nearest one can be found.
    const quarters = new Map<number, { fy: string; quarter: FiscalQuarter; left: number }>();
    const indexOf = (fy: string, quarter: FiscalQuarter) =>
      fyDateRangeUTC(fy).start.getUTCFullYear() * 4 + FISCAL_QUARTERS.indexOf(quarter);
    const badFy = (forecast.distributions || []).find((d: Doc) => !FY_PATTERN.test(d.fy));
    if (badFy) {
      review.push(`Forecast ${forecast.forecastId}: unreadable financial year "${badFy.fy}"; not converted.`);
      continue;
    }
    for (const d of forecast.distributions || []) {
      for (const quarter of FISCAL_QUARTERS) {
        const index = indexOf(d.fy, quarter);
        quarters.set(index, { fy: d.fy, quarter, left: (quarters.get(index)?.left || 0) + cents(d[quarter]) });
      }
    }
    const before = [...quarters.values()].reduce((sum, q) => sum + q.left, 0);
    if (before !== cents(forecast.totalValue)) {
      review.push(`Forecast ${forecast.forecastId}: total ${money(cents(forecast.totalValue))} but its quarters add up to ${money(before)}; the quarters are used.`);
    }

    const links = (toLink.get(String(forecast._id)) || [])
      .sort((a, b) => a.milestone.recognitionDate - b.milestone.recognitionDate);
    const entries: { entry: Doc; milestone?: Doc; sow?: Doc }[] = [];
    let moved = 0;
    // Every SoW milestone takes from its own quarter before any borrows from another.
    const need = links.map(({ milestone }) => {
      const quarter = quarters.get(indexOf(milestone.fy, milestone.quarter));
      const part = Math.min(quarter?.left || 0, cents(milestone.amount));
      if (quarter) quarter.left -= part;
      return cents(milestone.amount) - part;
    });
    links.forEach(({ sow, milestone }, i) => {
      const own = indexOf(milestone.fy, milestone.quarter);
      const nearest = [...quarters.entries()].sort(([a], [b]) => Math.abs(a - own) - Math.abs(b - own) || b - a);
      for (const [, quarter] of nearest) {
        const part = Math.min(quarter.left, need[i]);
        quarter.left -= part;
        need[i] -= part;
        moved += part;
      }
      const { recognitionDate, realizationDate, fy, quarter } = milestone;
      entries.push({ sow, milestone, entry: { recognitionDate, realizationDate, fy, quarter, amount: Number(milestone.amount) } });
    });
    for (const { fy, quarter, left } of quarters.values()) {
      if (left <= 0) continue;
      const start = fyDateRangeUTC(fy).start;
      const month = new Date(Date.UTC(start.getUTCFullYear(), 3 + FISCAL_QUARTERS.indexOf(quarter) * 3 + QUARTER_MONTH - 1, 1));
      entries.push({ entry: { ...datesFor(lastFridayOfMonth(month), customer, plant), amount: left / 100 } });
    }
    if (!entries.length) {
      review.push(`Forecast ${forecast.forecastId}: no planned amount; not converted.`);
      continue;
    }
    if (moved > 0) {
      review.push(`Forecast ${forecast.forecastId}: ${money(moved)} ${forecast.currency} moved to the quarters its SoWs are delivered in.`);
    }

    entries.sort((a, b) => a.entry.recognitionDate - b.entry.recognitionDate);
    const number = forecast.milestoneSeries || await series(forecast.createdAt);
    const byFy = new Map<string, Doc>();
    entries.forEach(({ entry, milestone, sow }, i) => {
      entry.milestoneId = formatMilestoneId('F', number, i + 1);
      if (milestone) milestone.forecastMilestoneId = entry.milestoneId;
      const d = byFy.get(entry.fy) || { fy: entry.fy, q1: 0, q2: 0, q3: 0, q4: 0, total: 0 };
      d[entry.quarter] = (cents(d[entry.quarter]) + cents(entry.amount)) / 100;
      d.total = (cents(d.total) + cents(entry.amount)) / 100;
      byFy.set(entry.fy, d);
      rows.push([forecast.forecastId, entry.milestoneId, sow?.sowId || '', milestone?.description || forecast.description,
        money(cents(entry.amount)), forecast.currency, entry.recognitionDate.toISOString().slice(0, 10),
        entry.realizationDate.toISOString().slice(0, 10), entry.fy, entry.quarter]);
    });
    const distributions = [...byFy.values()].sort((a, b) => a.fy.localeCompare(b.fy));
    const total = distributions.reduce((sum, d) => sum + cents(d.total), 0);
    const set: Doc = {
      revenueEntries: entries.map(({ entry }) => entry),
      milestoneSeries: number,
      nextMilestoneSequence: entries.length + 1,
      distributions,
    };
    if (total !== cents(forecast.totalValue)) {
      Object.assign(set, {
        totalValue: total / 100,
        projection: total / 100,
        projectedValue: Math.max(total - cents(forecast.signedValue), 0) / 100,
      });
    }
    if (total > before) {
      review.push(`Forecast ${forecast.forecastId}: raised from ${money(before)} to ${money(total)} ${forecast.currency}, because its SoWs are worth more than its plan.`);
    }
    if (!forecast.forecastDate && !byFy.has(forecast.fy)) set.fy = distributions[0].fy;
    changes.push({ kind: 'forecasts', doc: forecast, set });
  }
  for (const sow of sows) {
    const set = sowSets.get(String(sow._id));
    if (set) changes.push({ kind: 'sows', doc: sow, set });
  }

  // ── POs: amounts -> SoW milestones ────────────────────────────────────────
  const slotsOf = new Map<string, Slot[]>();            // SoW -> open milestone amounts
  for (const sow of sows) {
    const milestones = milestonesOf.get(String(sow._id))!;
    if (milestones.some((m) => !m.recognitionDate)) continue;
    slotsOf.set(String(sow._id), milestones
      .map((m) => ({ sowId: sow._id, milestoneId: m._id, date: +new Date(m.recognitionDate), open: cents(m.amount) }))
      .sort((a, b) => a.date - b.date));
  }
  const sowNo = new Map(sows.map((sow) => [String(sow._id), sow.sowId]));
  const activePOs = pos.filter((po) => po.status !== 'cancelled');
  const poAllocations = new Map(activePOs.map((po) =>
    [String(po._id), (po.allocations || []).map((a: Doc) => ({ ...a })) as Doc[]]));
  for (const allocations of poAllocations.values()) {
    for (const a of allocations) for (const m of a.milestoneAllocations || []) {
      const slot = slotsOf.get(String(a.sowId))?.find((s) => String(s.milestoneId) === String(m.sowMilestoneId));
      if (slot) slot.open -= cents(m.amount);
    }
  }
  const changedPOs = new Set<string>();
  for (const exactOnly of [true, false]) {
    for (const po of activePOs) {
      const allocations = poAllocations.get(String(po._id))!;
      if (!exactOnly && !allocations.length) review.push(`PO ${po.poNumber}: not allocated to any SoW.`);
      for (const a of allocations) {
        if (a.milestoneAllocations?.length || cents(a.amount) <= 0) continue;
        const slots = slotsOf.get(String(a.sowId)) || [];
        const taken = takeFrom(slots, cents(a.amount), exactOnly);
        if (!taken) {
          if (!exactOnly) {
            review.push(`PO ${po.poNumber}: ${money(cents(a.amount))} ${po.currency} is more than the ${money(slots.reduce((s, x) => s + x.open, 0))} open on SoW ${sowNo.get(String(a.sowId)) || '(not found)'}; not split.`);
          }
          continue;
        }
        a.milestoneAllocations = taken.map(({ slot, amount }) =>
          ({ _id: new mongoose.Types.ObjectId(), sowMilestoneId: slot.milestoneId, amount: amount / 100 }));
        changedPOs.add(String(po._id));
      }
    }
  }
  for (const po of activePOs) {
    if (changedPOs.has(String(po._id))) changes.push({ kind: 'pos', doc: po, set: { allocations: poAllocations.get(String(po._id)) } });
  }

  // ── Invoices: amounts -> the PO's milestones. Issued ones first, then drafts. ──
  const poSlots = new Map<string, Slot[]>();
  for (const [poId, allocations] of poAllocations) {
    poSlots.set(poId, allocations.flatMap((a) => (a.milestoneAllocations || []).map((m: Doc) => ({
      sowId: a.sowId,
      milestoneId: m.sowMilestoneId,
      date: +new Date(milestonesOf.get(String(a.sowId))?.find((x) => String(x._id) === String(m.sowMilestoneId))?.recognitionDate || 0),
      open: cents(m.amount),
    }))).sort((a, b) => a.date - b.date));
  }
  const liveInvoices = [
    ...invoices.filter((inv) => ISSUED.includes(inv.status)),
    ...invoices.filter((inv) => inv.status === 'draft'),
  ];
  for (const inv of liveInvoices) {
    if (inv.status === 'draft') continue;
    for (const line of inv.lineItems || []) for (const m of line.milestoneAllocations || []) {
      const slot = poSlots.get(String(line.poId))?.find((s) => String(s.milestoneId) === String(m.sowMilestoneId));
      if (slot) slot.open -= cents(m.amount);
    }
  }
  for (const inv of liveInvoices) {
    const lineItems: Doc[] = (inv.lineItems || []).map((line: Doc) => ({ ...line }));
    if (inv.status === 'draft' && lineItems.length > 1) {
      review.push(`Invoice ${inv.invoiceNumber}: draft for ${lineItems.length} POs, but an invoice can now bill only one; not split.`);
      continue;
    }
    let changed = false;
    for (const line of lineItems) {
      if (line.milestoneAllocations?.length || cents(line.amount) <= 0) continue;
      const slots = poSlots.get(String(line.poId)) || [];
      // A draft does not use up the PO, so other drafts still see the full amount.
      const taken = takeFrom(inv.status === 'draft' ? slots.map((s) => ({ ...s })) : slots, cents(line.amount));
      if (!taken) {
        review.push(`Invoice ${inv.invoiceNumber}: ${money(cents(line.amount))} does not fit the open milestones of PO ${line.poNumber}; not split.`);
        continue;
      }
      line.milestoneAllocations = taken.map(({ slot, amount }) =>
        ({ _id: new mongoose.Types.ObjectId(), sowId: slot.sowId, sowMilestoneId: slot.milestoneId, amount: amount / 100 }));
      changed = true;
      if (cents(line.receivedAmount) > 0) {
        review.push(`Invoice ${inv.invoiceNumber}: ${money(cents(line.receivedAmount))} received without a date; enter the receipt dates on screen.`);
      }
    }
    if (changed) changes.push({ kind: 'invoices', doc: inv, set: { lineItems } });
  }
}

const originalsOf = ({ doc, set }: Change) => Object.fromEntries(Object.keys(set).map((key) => [key, doc[key]]));

async function apply(dbName: string, stamp: string) {
  const file = path.join(OUTPUT_DIR, `${dbName}-${stamp}-backup.json`);
  fs.writeFileSync(file, EJSON.stringify({
    database: dbName,
    changes: changes.map((change) => ({
      kind: change.kind,
      _id: change.doc._id,
      before: { ...originalsOf(change), ...(change.kind === 'forecasts' ? { status: change.doc.status } : {}) },
      absent: Object.keys(change.set).filter((key) => change.doc[key] === undefined),
      after: change.set,
    })),
  }));
  console.log(`\nOriginals saved to ${file}`);

  for (const { kind, doc, set } of changes) {
    // Only if nobody has changed the record since it was read.
    const result = await mongoose.connection.collection(kind)
      .updateOne({ _id: doc._id, updatedAt: doc.updatedAt ?? null }, { $set: set });
    if (result.matchedCount !== 1) {
      throw new Error(`${kind} ${doc._id} was changed while this ran. Undo with --restore=${file} and run again.`);
    }
  }
  const forecastIds = changes.filter((c) => c.kind === 'forecasts').map((c) => String(c.doc._id));
  if (forecastIds.length) await syncForecastStatuses({ forecastIds, record: false });
  console.log(`Applied ${changes.length} changes and recalculated the forecast statuses.`);
}

async function restore(file: string, dbName: string) {
  const backup = EJSON.parse(fs.readFileSync(file, 'utf8')) as Doc;
  if (backup.database !== dbName) throw new Error(`This backup is of ${backup.database}, not ${dbName}.`);
  let restored = 0;
  let skipped = 0;
  for (const { kind, _id, before, absent, after } of backup.changes) {
    const collection = mongoose.connection.collection(kind);
    const current = await collection.findOne({ _id }) as Doc | null;
    if (current && Object.keys(after).every((key) => same(current[key], before[key]))) continue; // never applied
    if (!current || !Object.keys(after).every((key) => same(current[key], after[key]))) {
      console.log(`Skipped ${kind} ${_id}: changed since the migration.`);
      skipped += 1;
      continue;
    }
    const set = Object.fromEntries(Object.entries(before).filter(([key]) => !absent.includes(key)));
    await collection.updateOne({ _id }, {
      ...(Object.keys(set).length ? { $set: set } : {}),
      ...(absent.length ? { $unset: Object.fromEntries(absent.map((key: string) => [key, ''])) } : {}),
    } as any);
    restored += 1;
  }
  console.log(`Restored ${restored} records${skipped ? `; ${skipped} skipped` : ''}.`);
}

async function main() {
  if (![1, 2, 3].includes(QUARTER_MONTH)) throw new Error('--quarter-month must be 1, 2 or 3');
  mongoose.set('strictQuery', true);
  await mongoose.connect(process.env.MONGODB_URI!, { autoIndex: false, autoCreate: false });
  const dbName = mongoose.connection.name;
  console.log(`Database: ${dbName} on ${mongoose.connection.host}:${mongoose.connection.port}`);
  if ((APPLY || RESTORE) && arg('db') !== dbName) {
    throw new Error(`To change this database, add --db=${dbName}`);
  }
  if (RESTORE) return restore(RESTORE, dbName);

  let previewNumber = 0;
  await plan(async (createdAt) => {
    const created = new Date((createdAt as string) || Date.now());
    return APPLY ? generateMilestoneSeries(created.getFullYear()) : `XX-${String(++previewNumber).padStart(4, '0')}`;
  });

  const count = (kind: Kind) => changes.filter((c) => c.kind === kind).length;
  const statuses = new Map<string, number>();
  for (const { kind, doc, set } of changes) {
    if (kind !== 'sows' || !set.status) continue;
    const label = `${doc.status} -> ${set.status}`;
    statuses.set(label, (statuses.get(label) || 0) + 1);
  }
  console.log(`\nTo convert: ${count('forecasts')} forecasts (${rows.length - 1} milestones), ${count('sows')} SoWs, ${count('pos')} POs, ${count('invoices')} invoices`);
  for (const [label, n] of statuses) console.log(`  SoW status ${label}: ${n}`);
  console.log(`\nFor review: ${review.length}`);
  for (const line of review) console.log(`  - ${line}`);

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  if (rows.length > 1) {
    const csv = path.join(OUTPUT_DIR, `${dbName}-${stamp}-milestones.csv`);
    // A leading apostrophe keeps text starting with = + - @ from running as a formula.
    const cell = (value: string) => `"${String(value ?? '').replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"`;
    fs.writeFileSync(csv, `\uFEFF${rows.map((row) => row.map(cell).join(',')).join('\r\n')}`);
    console.log(`\nEvery forecast milestone is listed in ${csv}`);
  }
  if (!APPLY) console.log('\nPreview only; the database was not changed.');
  else if (changes.length) await apply(dbName, stamp);
  else console.log('\nNothing to convert.');
}

main()
  .catch((error) => {
    console.error('Milestone migration failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
