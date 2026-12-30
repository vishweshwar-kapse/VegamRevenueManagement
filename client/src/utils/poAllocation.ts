import { SOW } from '@/types';

/** What a PO applies to one linked SOW. */
export interface AllocationRow {
  sowId: string;
  amount: number;
  milestoneAllocations: { sowMilestoneId: string; amount: number }[];
}

/**
 * Spread the PO value over the linked SOWs' milestones, earliest recognition first
 * within each SOW. Amounts this PO already holds are kept as far as the value
 * allows; the rest goes to milestones that other POs have not covered.
 * Used by the PO form and the PO bulk upload, so both allocate the same way.
 */
export function allocatePOValue(
  poValue: number,
  sows: SOW[],
  saved: AllocationRow[],
  coveredByOtherPOs: Map<string, number>,
): AllocationRow[] {
  let remaining = poValue;
  const take = (wanted: number) => {
    const amount = Math.round(Math.max(Math.min(wanted, remaining), 0) * 100) / 100;
    remaining -= amount;
    return amount;
  };
  const savedAmounts = new Map(saved.flatMap((allocation) =>
    allocation.milestoneAllocations.map((item) => [item.sowMilestoneId, item.amount] as const)));
  const rows = sows.map((sow) => ({
    sowId: sow._id,
    items: (sow.milestones || [])
      .filter((milestone) => !!milestone._id)
      .sort((a, b) => (a.recognitionDate || '').localeCompare(b.recognitionDate || ''))
      .map((milestone) => ({
        sowMilestoneId: milestone._id!,
        limit: Number(milestone.amount) - (coveredByOtherPOs.get(milestone._id!) || 0),
        amount: 0,
      })),
  }));
  const items = rows.flatMap((row) => row.items);
  items.forEach((item) => { item.amount = take(savedAmounts.get(item.sowMilestoneId) || 0); });
  items.forEach((item) => { item.amount += take(item.limit - item.amount); });

  return rows.map((row) => ({
    sowId: row.sowId,
    amount: row.items.reduce((sum, item) => sum + item.amount, 0),
    milestoneAllocations: row.items.map(({ sowMilestoneId, amount }) => ({ sowMilestoneId, amount })),
  }));
}
