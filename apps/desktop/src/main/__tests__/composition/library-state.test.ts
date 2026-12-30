import { it, expect } from 'vitest';
import { desktopDataset, effectiveSelectedPartitionId, reconcileEffectivePartitionSwitch } from '../../composition/library-state';

it('drops all rows on failure and never sends synthetic records for a real partition', () => {
  const shared = { partitionId: 'part_abc', displayHandle: 'mori', displayName: 'Mori',
    footprintState: 'off' as const, dailyDigestEnabled: false };
  const demo = { PHASE1_SYNTHETIC_PARTITIONS: [], PHASE1_SYNTHETIC_RECORDS: [] };
  expect(desktopDataset(true, [shared], demo, new Map())).toEqual({ storageStatus: 'core_unavailable', partitions: [], records: [] });
  expect(desktopDataset(false, [shared], demo, new Map())).toEqual({ storageStatus: 'ready', partitions: [shared], records: [] });
  expect(desktopDataset(false, [], null, new Map()).storageStatus).toBe('ready');
});

it('detects effective partition transitions across A->B, A->null, reverse-migration auto-select, and same-partition refreshes (P1-06)', () => {
  const partA = { partitionId: 'part_a' };
  const partB = { partitionId: 'part_b' };

  expect(effectiveSelectedPartitionId([partA], 'part_a')).toBe('part_a');
  // Reverse-migrating sole shared partition A leaves storedSelectedPartitionId='part_a' on disk, but effective is null!
  expect(effectiveSelectedPartitionId([], 'part_a')).toBeNull();

  // Initial bootstrap records baseline without firing a spurious switch
  expect(
    reconcileEffectivePartitionSwitch({
      previousEffectivePartitionId: undefined,
      partitions: [partA],
      storedSelectedPartitionId: 'part_a',
    }),
  ).toEqual({ effectivePartitionId: 'part_a', switched: false });

  // Same-account data refresh -> switched: false (must not clear diagnostics or re-hide tray-shown card)
  expect(
    reconcileEffectivePartitionSwitch({
      previousEffectivePartitionId: 'part_a',
      partitions: [partA],
      storedSelectedPartitionId: 'part_a',
    }),
  ).toEqual({ effectivePartitionId: 'part_a', switched: false });

  // Sole partition reverse-migrated: A -> null -> switched: true
  expect(
    reconcileEffectivePartitionSwitch({
      previousEffectivePartitionId: 'part_a',
      partitions: [],
      storedSelectedPartitionId: 'part_a',
    }),
  ).toEqual({ effectivePartitionId: null, switched: true });

  // Dual partitions A & B, A reverse-migrated and B auto-selected: A -> B -> switched: true
  expect(
    reconcileEffectivePartitionSwitch({
      previousEffectivePartitionId: 'part_a',
      partitions: [partB],
      storedSelectedPartitionId: 'part_b',
    }),
  ).toEqual({ effectivePartitionId: 'part_b', switched: true });

  // Returning to A: null/B -> A -> switched: true
  expect(
    reconcileEffectivePartitionSwitch({
      previousEffectivePartitionId: null,
      partitions: [partA],
      storedSelectedPartitionId: 'part_a',
    }),
  ).toEqual({ effectivePartitionId: 'part_a', switched: true });
});
