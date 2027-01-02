import { useEffect, useRef, useState } from 'react';
import type { PartitionSearchOutput, SearchBookmarkFilter, SearchScope } from '@xh/contracts';
import type { DesktopSearchOutput, XHelperDesktopBridge } from '../../ipc/registry';

export interface LibrarySearchProps {
  revision?: number;
  search?: XHelperDesktopBridge['searchPartition'];
}

export function useLibrarySearch(
  local: PartitionSearchOutput,
  search: LibrarySearchProps['search'],
  partitionId: string | null,
  query: string,
  revision: number,
  options?: { scope?: SearchScope; bookmarkFilter?: SearchBookmarkFilter },
): DesktopSearchOutput & { loading: boolean } {
  const scope = options?.scope;
  const bookmarkFilter = options?.bookmarkFilter;
  const seq = useRef(0);
  const [response, setResponse] = useState<{ fullKey: string; viewKey: string; value: DesktopSearchOutput }>();
  const viewKey = JSON.stringify([partitionId, query, scope ?? 'all', bookmarkFilter ?? 'all']);
  const fullKey = JSON.stringify([partitionId, query, revision, scope ?? 'all', bookmarkFilter ?? 'all']);
  useEffect(() => {
    if (!search || !partitionId) return;
    const querySeq = ++seq.current;
    let active = true;
    function unavailable() {
      if (active) setResponse({ fullKey, viewKey, value: { status: 'core_unavailable', items: [], dailyDigest: [],
        emptyReason: 'core_unavailable', commands: [], normalizedRepoQuery: null, selectedPartition: null } });
    }
    void search({
      partitionId,
      query,
      querySeq,
      ...(scope ? { scope } : {}),
      ...(bookmarkFilter ? { bookmarkFilter } : {}),
    }).then(value => {
      if (!active || querySeq !== seq.current) return;
      // Never cache a mixed response under the key of the requested account.
      if ((value.selectedPartition && value.selectedPartition.partitionId !== partitionId) ||
          value.items.some(row => row.partitionId !== partitionId) ||
          value.dailyDigest.some(row => row.partitionId !== partitionId)) {
        unavailable();
        return;
      }
      setResponse({ fullKey, viewKey, value });
    }, (error: unknown) => {
      if (String(error).includes('STALE_CONTEXT')) return;
      unavailable();
    });
    return () => { active = false; };
  }, [search, partitionId, query, scope, bookmarkFilter, viewKey, fullKey]);
  if (!search || !partitionId) return { ...local, loading: false };
  if (response?.fullKey === fullKey) return { ...response.value, loading: false };
  if (response?.viewKey === viewKey) return { ...response.value, loading: true };
  return { ...local, loading: true, items: [], dailyDigest: [], emptyReason: null };
}
