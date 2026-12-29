import type { PartitionSearchOutput, SearchPartitionInput, SearchPartitionResult, StorageResult } from '@xh/contracts';

export async function searchLibrary(
  input: SearchPartitionInput, selected: () => string | null,
  search: (input: SearchPartitionInput) => Promise<StorageResult<SearchPartitionResult>>,
): Promise<PartitionSearchOutput> {
  if (!input.partitionId || input.partitionId !== selected()) throw new Error('STALE_CONTEXT');
  const out = await search(input);
  if (input.partitionId !== selected() || out.ok && (out.partitionId !== input.partitionId ||
      out.querySeq !== input.querySeq)) throw new Error('STALE_CONTEXT');
  if (!out.ok) throw new Error('SEARCH_UNAVAILABLE');
  return { ...out, status: 'ok', items: out.items.slice(0, 200) };
}
