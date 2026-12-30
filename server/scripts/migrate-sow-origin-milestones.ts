/**
 * Migrates forecast milestones created by the SoW auto-create flow from MF-* IDs
 * to their originating SoW MS-* milestone IDs.
 *
 * Run with: npx ts-node scripts/migrate-sow-origin-milestones.ts
 */

import dotenv from 'dotenv';
import path from 'path';
dotenv.config({ path: path.join(__dirname, '../.env') });

import mongoose from 'mongoose';
import Forecast from '../src/models/Forecast';
import SOW from '../src/models/SOW';
import { parseMilestoneSequence } from '../src/utils/milestoneId';

async function migrate() {
  mongoose.set('strictQuery', true);
  await mongoose.connect(process.env.MONGODB_URI!);

  const forecasts = await Forecast.find({
    isActive: true,
    'revenueEntries.milestoneId': /^MF-/,
  });

  let migratedForecasts = 0;
  let migratedSOWMilestones = 0;

  for (const forecast of forecasts) {
    const sows = await SOW.find({ forecastId: forecast._id, isActive: true });
    if (sows.length === 0) continue;

    const replacements = new Map<string, string>();
    for (const sow of sows) {
      for (const milestone of sow.milestones || []) {
        if (
          milestone.forecastMilestoneId
          && milestone.milestoneNo
          && /^MS-/.test(milestone.milestoneNo)
        ) {
          replacements.set(milestone.forecastMilestoneId, milestone.milestoneNo);
        }
      }
    }
    if (replacements.size === 0) continue;

    forecast.revenueEntries = (forecast.revenueEntries || []).map((entry) => {
      if (entry.milestoneId && replacements.has(entry.milestoneId)) {
        return {
          recognitionDate: entry.recognitionDate,
          realizationDate: entry.realizationDate,
          fy: entry.fy,
          quarter: entry.quarter,
          amount: entry.amount,
          milestoneId: replacements.get(entry.milestoneId),
        };
      }
      return entry;
    });

    let milestoneSeries: string | undefined;
    for (const sow of sows) {
      let changed = false;
      for (const milestone of sow.milestones || []) {
        if (
          milestone.forecastMilestoneId
          && replacements.has(milestone.forecastMilestoneId)
        ) {
          milestone.forecastMilestoneId = replacements.get(milestone.forecastMilestoneId);
          migratedSOWMilestones += 1;
          changed = true;
        }
      }
      if (changed) {
        await sow.save();
      }
      if (!milestoneSeries && sow.milestoneSeries) {
        milestoneSeries = sow.milestoneSeries;
      }
    }

    if (milestoneSeries) {
      forecast.milestoneSeries = milestoneSeries;
      let nextSequence = 1;
      for (const entry of forecast.revenueEntries || []) {
        const sequence = parseMilestoneSequence(entry.milestoneId, 'S', milestoneSeries);
        if (sequence) nextSequence = Math.max(nextSequence, sequence + 1);
      }
      forecast.nextMilestoneSequence = nextSequence;
    }

    await forecast.save();
    migratedForecasts += 1;
  }

  console.log(`Migrated ${migratedForecasts} forecasts and ${migratedSOWMilestones} SoW milestone links`);
  await mongoose.disconnect();
}

migrate().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect();
  process.exit(1);
});
