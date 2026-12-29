import type { SearchResultRow, PartitionSummary } from '@xh/contracts';

export function prepareReference(row: SearchResultRow, selected: string | null, partitions: readonly PartitionSummary[]) {
  const part = partitions.find(p => p.partitionId === row.partitionId);
  if (!part || part.partitionId !== selected) throw new Error('STALE_CONTEXT');
  return { sourcePartitionId: row.partitionId, sourceDisplayHandle: part.displayHandle, row };
}
