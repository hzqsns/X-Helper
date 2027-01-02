import {
  cloneRecallState,
  hasRecallState,
  isValidPartitionId,
  isValidPostId,
  isValidRecallAccountId,
  isValidRecallState,
  type PairingGrant,
  type PartitionMigrationBundle,
  type RecallState,
  type StoredTimelineRecord,
} from '@xh/contracts';

import { mergeRecallRecord, mergeRecallState } from '../timeline/service';

export function canonicalizeMigrationBundle(
  bundle: Omit<PartitionMigrationBundle, 'migrationId'> | PartitionMigrationBundle,
): string {
  return JSON.stringify(bundle);
}

/**
 * Checks whether a pairing grant carries the explicit F05 recall management sub-scope
 * (`DATA-AND-CONTRACTS.md §3` & `§4.2.1`: requires `read_search` + `manage_settings` +
 * explicit `recallManagementGranted === true`; never inferred from `authRev`).
 */
export function hasRecallManagementGrant(
  grant: Pick<PairingGrant, 'capabilities' | 'recallManagementGranted' | 'revokedAtMs'> | null | undefined,
): boolean {
  if (!grant || grant.revokedAtMs !== null) return false;
  return (
    grant.capabilities.includes('read_search') &&
    grant.capabilities.includes('manage_settings') &&
    grant.recallManagementGranted === true
  );
}

/**
 * Determines whether migrating `sourceRecall` into `targetRecall` requires the F05 recall management sub-scope
 * in addition to `import_delete` (`DATA-AND-CONTRACTS.md §4.2.1` #4).
 * Pure default/empty recall state requires NO extra recall grant so legacy pairings remain migration-compatible.
 */
export function migrationRequiresRecallGrant(params: {
  readonly sourceRecall: RecallState | undefined;
  readonly targetRecall?: RecallState | undefined;
  readonly replacingSealedTarget?: boolean;
}): boolean {
  if (hasRecallState(params.sourceRecall)) return true;
  if (params.replacingSealedTarget === false && hasRecallState(params.targetRecall)) return true;
  return false;
}

export interface MigrationRecallIntegrityInput {
  readonly partitionId: string;
  readonly targetStableAccountId?: string | null;
  readonly targetRecall?: RecallState | undefined;
  readonly existingTimelines?: readonly StoredTimelineRecord[];
  readonly sourceStableAccountId?: string | null;
  readonly sourceRecall?: RecallState | undefined;
  readonly incomingTimelines?: readonly StoredTimelineRecord[];
}

export type MigrationRecallIntegrityResult =
  | { readonly ok: true; readonly resolvedOwnerAccountId: string | null }
  | {
      readonly ok: false;
      readonly code: 'INVALID_INPUT' | 'FORBIDDEN';
      readonly error: 'CORRUPT_RECALL_STATE' | 'INVALID_PARTITION' | 'INVALID_OWNER_ACCOUNT_ID' | 'ACCOUNT_MISMATCH';
    };

/**
 * Verifies cross-endpoint migration integrity across `ledger.stableAccountId`, existing `recall.ownerAccountId`,
 * incoming `sourceRecall.ownerAccountId`, and every non-null `authorAccountId` on timeline rows:
 * - Rejects corrupted or future-format `RecallState` (never defaults to enabled);
 * - Rejects the entire bundle if any two known non-null stable account IDs conflict (`ACCOUNT_MISMATCH`);
 * - Allows legacy timeline rows lacking `authorAccountId` (`null` / `undefined`) to migrate intact while keeping their unverified identity.
 */
export function verifyMigrationRecallIntegrity(
  params: MigrationRecallIntegrityInput,
): MigrationRecallIntegrityResult {
  if (!isValidPartitionId(params.partitionId)) {
    return { ok: false, code: 'FORBIDDEN', error: 'INVALID_PARTITION' };
  }
  if (params.targetRecall !== undefined && !isValidRecallState(params.targetRecall)) {
    return { ok: false, code: 'INVALID_INPUT', error: 'CORRUPT_RECALL_STATE' };
  }
  if (params.sourceRecall !== undefined && !isValidRecallState(params.sourceRecall)) {
    return { ok: false, code: 'INVALID_INPUT', error: 'CORRUPT_RECALL_STATE' };
  }

  const distinctAccountIds = new Set<string>();
  const recordAccountId = (value: unknown): boolean => {
    if (value === null || value === undefined) return true;
    if (!isValidRecallAccountId(value)) return false;
    distinctAccountIds.add(value);
    return true;
  };

  if (
    !recordAccountId(params.targetStableAccountId) ||
    !recordAccountId(params.targetRecall?.ownerAccountId) ||
    !recordAccountId(params.sourceStableAccountId) ||
    !recordAccountId(params.sourceRecall?.ownerAccountId)
  ) {
    return { ok: false, code: 'INVALID_INPUT', error: 'INVALID_OWNER_ACCOUNT_ID' };
  }

  for (const list of [params.existingTimelines ?? [], params.incomingTimelines ?? []]) {
    for (const row of list) {
      if (!row || row.partitionId !== params.partitionId || !isValidPostId(row.postId)) {
        return { ok: false, code: 'FORBIDDEN', error: 'INVALID_PARTITION' };
      }
      const rowWithFlag = row as StoredTimelineRecord & { readonly isSelfAuthor?: unknown };
      if (rowWithFlag.isSelfAuthor === false && row.authorAccountId != null) {
        return { ok: false, code: 'INVALID_INPUT', error: 'INVALID_OWNER_ACCOUNT_ID' };
      }
      if (!recordAccountId(row.authorAccountId)) {
        return { ok: false, code: 'INVALID_INPUT', error: 'INVALID_OWNER_ACCOUNT_ID' };
      }
    }
  }

  if (distinctAccountIds.size > 1) {
    return { ok: false, code: 'FORBIDDEN', error: 'ACCOUNT_MISMATCH' };
  }

  const resolvedOwnerAccountId =
    distinctAccountIds.size === 1 ? ([...distinctAccountIds][0] ?? null) : null;
  return { ok: true, resolvedOwnerAccountId };
}

/**
 * Resolves the post-migration `RecallState`:
 * - Rejects corrupted `target` or `source` state and cross-account `ownerAccountId` conflicts (`RangeError`);
 * - When `replacingSealedTarget === true` (first forward switch replacing sealed Core, or reverse migration replacing sealed IDB),
 *   replaces sealed backup directly with `source` (`DATA-AND-CONTRACTS.md §4.2.1` #2);
 * - When `replacingSealedTarget === false` (merging another Profile into an active `SHARED_SQLITE` target),
 *   merges deterministically via `mergeRecallState(target, source, localDate)`.
 */
export function resolveMigratedRecallState(params: {
  readonly replacingSealedTarget: boolean;
  readonly target: RecallState | undefined;
  readonly source: RecallState | undefined;
  readonly localDate: string;
  readonly targetStableAccountId?: string | null;
  readonly sourceStableAccountId?: string | null;
}): RecallState | undefined {
  if (params.target !== undefined && !isValidRecallState(params.target)) {
    throw new RangeError('CORRUPT_RECALL_STATE: target recall state is malformed');
  }
  if (params.source !== undefined && !isValidRecallState(params.source)) {
    throw new RangeError('CORRUPT_RECALL_STATE: source recall state is malformed');
  }

  const knownIds = new Set<string>();
  for (const id of [
    params.targetStableAccountId,
    params.target?.ownerAccountId,
    params.sourceStableAccountId,
    params.source?.ownerAccountId,
  ]) {
    if (id !== null && id !== undefined) {
      if (!isValidRecallAccountId(id)) {
        throw new RangeError('INVALID_OWNER_ACCOUNT_ID');
      }
      knownIds.add(id);
    }
  }
  if (knownIds.size > 1) {
    throw new RangeError('ACCOUNT_MISMATCH: Cannot migrate recall state across conflicting stable account IDs');
  }

  if (params.replacingSealedTarget) {
    if (params.source === undefined) return undefined;
    const cloned = cloneRecallState(params.source);
    if (cloned.ownerAccountId === null && knownIds.size === 1) {
      cloned.ownerAccountId = [...knownIds][0]!;
    }
    return cloned;
  }
  const merged = mergeRecallState(params.target, params.source, params.localDate);
  if (merged && merged.ownerAccountId === null && knownIds.size === 1) {
    return { ...merged, ownerAccountId: [...knownIds][0]! };
  }
  return merged;
}

/**
 * Merges incoming migration timeline records against target records:
 * - Rejects conflicting non-null `authorAccountId`s across records or partition owner (`RangeError('ACCOUNT_MISMATCH')`);
 * - Preserves legacy rows without `authorAccountId` (`null`) intact without falsely stamping verified ownership;
 * - When `replacingSealedTarget === true`, normalizes and deduplicates `incoming` records cleanly;
 * - When `replacingSealedTarget === false`, merges against `existing` by `(partitionId, postId)` without downgrading text, date, or time.
 */
export function mergeMigratedTimelineRecords(params: {
  readonly partitionId: string;
  readonly replacingSealedTarget: boolean;
  readonly existing: readonly StoredTimelineRecord[];
  readonly incoming: readonly StoredTimelineRecord[];
  readonly expectedOwnerAccountId?: string | null;
}): StoredTimelineRecord[] {
  const integrity = verifyMigrationRecallIntegrity({
    partitionId: params.partitionId,
    targetStableAccountId: params.expectedOwnerAccountId ?? null,
    existingTimelines: params.existing.filter(r => r.partitionId === params.partitionId),
    incomingTimelines: params.incoming.filter(r => r.partitionId === params.partitionId),
  });
  if (!integrity.ok) {
    throw new RangeError(`${integrity.error}`);
  }

  const byPostId = new Map<string, StoredTimelineRecord>();
  if (!params.replacingSealedTarget) {
    for (const rec of params.existing) {
      if (rec.partitionId !== params.partitionId) continue;
      const prev = byPostId.get(rec.postId);
      byPostId.set(rec.postId, prev ? mergeRecallRecord(prev, rec) : mergeRecallRecord(undefined, rec));
    }
  }
  for (const rec of params.incoming) {
    if (rec.partitionId !== params.partitionId) continue;
    const prev = byPostId.get(rec.postId);
    byPostId.set(rec.postId, mergeRecallRecord(prev, rec));
  }
  return [...byPostId.values()];
}

export { hasRecallState, isValidRecallState, mergeRecallRecord, mergeRecallState };
