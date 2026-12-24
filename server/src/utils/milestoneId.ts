import mongoose from 'mongoose';

export type MilestoneOrigin = 'F' | 'S';

export async function generateMilestoneSeries(year = new Date().getFullYear()): Promise<string> {
  if (!Number.isSafeInteger(year) || year < 1) {
    throw new Error('Milestone series year must be a positive integer');
  }
  const collection = mongoose.connection.collection('milestonesequences');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await collection.findOneAndUpdate(
        { _id: `milestones:${year}` },
        { $inc: { sequence: 1 } },
        { upsert: true, returnDocument: 'after' }
      );
      const sequence = result.value?.sequence;
      if (!Number.isSafeInteger(sequence) || sequence < 1) {
        throw new Error('Failed to allocate a milestone number');
      }
      return `${String(year).slice(-2)}-${String(sequence).padStart(4, '0')}`;
    } catch (error) {
      const isDuplicateKey = typeof error === 'object'
        && error !== null
        && 'code' in error
        && error.code === 11000;
      if (!isDuplicateKey || attempt === 2) throw error;
    }
  }

  throw new Error('Failed to allocate a milestone number');
}

export function formatMilestoneId(origin: MilestoneOrigin, series: string, sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error('Milestone sequence must be a positive integer');
  }
  return `M${origin}-${series}-${String(sequence).padStart(3, '0')}`;
}

export function parseMilestoneSequence(
  milestoneId: string | undefined,
  origin: MilestoneOrigin,
  series: string
): number | undefined {
  if (!milestoneId) return undefined;
  const prefix = `M${origin}-${series}-`;
  if (!milestoneId.startsWith(prefix)) return undefined;
  const suffix = milestoneId.slice(prefix.length);
  if (!/^\d{3,}$/.test(suffix)) return undefined;
  const sequence = Number(suffix);
  return Number.isSafeInteger(sequence) && sequence > 0
    ? sequence
    : undefined;
}
