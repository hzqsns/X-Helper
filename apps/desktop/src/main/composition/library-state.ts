import { dataMode, type testData } from './data-mode';
import type { PartitionSummary, SyntheticKnowledgeRecord } from '@xh/contracts';

export function effectiveSelectedPartitionId(
  partitions: readonly Pick<PartitionSummary, 'partitionId'>[],
  storedSelectedPartitionId: string | null,
): string | null {
  return partitions.some(p => p.partitionId === storedSelectedPartitionId)
    ? storedSelectedPartitionId
    : null;
}

export function reconcileEffectivePartitionSwitch(params: {
  previousEffectivePartitionId: string | null | undefined;
  partitions: readonly Pick<PartitionSummary, 'partitionId'>[];
  storedSelectedPartitionId: string | null;
}): {
  effectivePartitionId: string | null;
  switched: boolean;
} {
  const effectivePartitionId = effectiveSelectedPartitionId(
    params.partitions,
    params.storedSelectedPartitionId,
  );
  const switched =
    params.previousEffectivePartitionId !== undefined &&
    params.previousEffectivePartitionId !== effectivePartitionId;
  return { effectivePartitionId, switched };
}

export function desktopDataset(
  failed: boolean,
  partitions: readonly PartitionSummary[],
  demo: ReturnType<typeof testData>,
  syntheticBookmarkStatusOverrides: ReadonlyMap<string, 'unread' | 'read' | 'archived'>,
): {
  storageStatus: 'ready' | 'unmigrated_sample' | 'core_unavailable';
  partitions: readonly PartitionSummary[];
  records: readonly SyntheticKnowledgeRecord[];
} {
  const mode = dataMode(failed, partitions.length > 0, !!demo);
  if (mode === 'UNAVAILABLE') {
    return {
      storageStatus: 'core_unavailable',
      partitions: [],
      records: [],
    };
  }
  if (!demo || mode === 'READY') {
    return {
      storageStatus: 'ready',
      partitions,
      records: [],
    };
  }
  const { PHASE1_SYNTHETIC_PARTITIONS, PHASE1_SYNTHETIC_RECORDS } = demo;
  if (syntheticBookmarkStatusOverrides.size === 0) {
    return {
      storageStatus: 'unmigrated_sample',
      partitions: PHASE1_SYNTHETIC_PARTITIONS,
      records: PHASE1_SYNTHETIC_RECORDS,
    };
  }
  const overridden = PHASE1_SYNTHETIC_RECORDS.map(r => {
    const override = syntheticBookmarkStatusOverrides.get(`${r.partitionId}:${r.postId}`);
    if (!override || !r.persistentSnapshot?.bookmark) return r;
    return {
      ...r,
      persistentSnapshot: {
        ...r.persistentSnapshot,
        bookmark: {
          ...r.persistentSnapshot.bookmark,
          status: override,
        },
      },
    };
  });
  return {
    storageStatus: 'unmigrated_sample',
    partitions: PHASE1_SYNTHETIC_PARTITIONS,
    records: overridden,
  };
}

