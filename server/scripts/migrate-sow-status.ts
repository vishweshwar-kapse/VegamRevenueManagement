/**
 * Converts SoW statuses to the Draft / Submitted / Signed / Cancelled list.
 * The old value is kept in `legacyStatus`, so the change can be reversed.
 *
 * Preview (changes nothing): npx ts-node scripts/migrate-sow-status.ts
 * Apply:                     npx ts-node scripts/migrate-sow-status.ts --apply
 */

import dotenv from 'dotenv';
import path from 'path';
dotenv.config({ path: path.join(__dirname, '../.env') });

import mongoose from 'mongoose';

const CLOSED = ['closed', 'archived'];

// Order matters: the first matching rule converts the SoW.
const RULES: { from: string[]; to: string; when?: Record<string, unknown>; note?: string }[] = [
  { from: ['partially_accepted', 'accepted'], to: 'signed' },
  { from: CLOSED, to: 'signed', when: { signedValue: { $gt: 0 } }, note: 'has PO value' },
  { from: CLOSED, to: 'cancelled', when: { signedValue: { $not: { $gt: 0 } } }, note: 'no PO value' },
  { from: ['draft', 'linked'], to: 'submitted', when: { submittedToCustomer: true }, note: 'marked submitted to customer' },
  { from: ['linked'], to: 'draft', when: { submittedToCustomer: { $ne: true } } },
];

async function migrate() {
  const apply = process.argv.includes('--apply');
  await mongoose.connect(process.env.MONGODB_URI!);
  const sows = mongoose.connection.collection('sows');

  for (const rule of RULES) {
    for (const from of rule.from) {
      const filter = { status: from, legacyStatus: { $exists: false }, ...rule.when };
      const count = apply
        ? (await sows.updateMany(filter, { $set: { status: rule.to, legacyStatus: from } })).modifiedCount
        : await sows.countDocuments(filter);
      if (count > 0) {
        console.log(`${from} -> ${rule.to}${rule.note ? ` (${rule.note})` : ''}: ${count}`);
      }
    }
  }
  console.log(apply ? 'Done.' : 'Preview only; nothing was changed. Add --apply to convert.');
}

migrate()
  .catch((error) => {
    console.error('SoW status migration failed:', error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
