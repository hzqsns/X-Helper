import { handleOf } from '../filtering';
import type { AuthorityLedgerRecord, PostTabContext } from '@xh/contracts';

/**
 * Enforces ADR-004: NEVER auto-merge two Chrome Profiles merely because `@handle` matches!
 * Only binds to an existing partition when:
 * 1. Both share the exact verified immutable `stableAccountId` (e.g. X numeric accountId), OR
 * 2. User explicitly confirmed binding to `explicitConfirmPartitionId` (and stableAccountIds do not conflict!).
 */
export function resolveProfilePartitionBinding(params: {
  existingPartitions: readonly Pick<
    AuthorityLedgerRecord,
    'partitionId' | 'displayHandle' | 'stableAccountId'
  >[];
  incomingHandle: string;
  incomingStableAccountId?: string | null;
  explicitConfirmPartitionId?: string | null;
  generatePartitionId: () => string;
}):
  | { decision: 'bind_existing'; partitionId: string; reason: 'verified_account_id' | 'explicit_user_confirm' }
  | { decision: 'require_user_confirm'; candidatePartitionId: string; reason: 'same_handle_unverified' }
  | { decision: 'create_new'; partitionId: string; reason: 'fresh_account' | 'different_stable_account_id' } {
  const cleanHandle = handleOf(params.incomingHandle);
  const incomingAcct = params.incomingStableAccountId?.trim() || null;

  if (incomingAcct) {
    const exactIdMatch = params.existingPartitions.find(
      p => p.stableAccountId !== null && p.stableAccountId === incomingAcct,
    );
    if (exactIdMatch) {
      return {
        decision: 'bind_existing',
        partitionId: exactIdMatch.partitionId,
        reason: 'verified_account_id',
      };
    }
  }

  if (params.explicitConfirmPartitionId) {
    const target = params.existingPartitions.find(
      p => p.partitionId === params.explicitConfirmPartitionId,
    );
    if (target) {
      if (
        incomingAcct &&
        target.stableAccountId &&
        target.stableAccountId !== incomingAcct
      ) {
        // Hard safety block: even user confirmation cannot merge two provably different numeric X accounts!
        return {
          decision: 'create_new',
          partitionId: params.generatePartitionId(),
          reason: 'different_stable_account_id',
        };
      }
      return {
        decision: 'bind_existing',
        partitionId: target.partitionId,
        reason: 'explicit_user_confirm',
      };
    }
  }

  const sameHandleCandidate = cleanHandle
    ? params.existingPartitions.find(p => p.displayHandle.toLowerCase() === cleanHandle)
    : undefined;

  if (sameHandleCandidate) {
    if (
      incomingAcct &&
      sameHandleCandidate.stableAccountId &&
      sameHandleCandidate.stableAccountId !== incomingAcct
    ) {
      // Old @handle was released after rename and registered by someone else! Allocate brand-new partitionId!
      return {
        decision: 'create_new',
        partitionId: params.generatePartitionId(),
        reason: 'different_stable_account_id',
      };
    }
    return {
      decision: 'require_user_confirm',
      candidatePartitionId: sameHandleCandidate.partitionId,
      reason: 'same_handle_unverified',
    };
  }

  return {
    decision: 'create_new',
    partitionId: params.generatePartitionId(),
    reason: 'fresh_account',
  };
}

/**
 * Enforces narrow post action context (`AC-F02-06`): rejects account switch, post recycling, or navigation away.
 */
export function validatePostActionContext(
  opened: PostTabContext,
  live: PostTabContext | null,
): { ok: true } | { ok: false; code: 'STALE_CONTEXT'; reason: string } {
  if (!live) {
    return { ok: false, code: 'STALE_CONTEXT', reason: 'tab_unavailable' };
  }
  const openViewer = handleOf(opened.viewerHandle);
  const liveViewer = handleOf(live.viewerHandle);
  if (!openViewer || !liveViewer || openViewer !== liveViewer) {
    return { ok: false, code: 'STALE_CONTEXT', reason: 'viewer_changed' };
  }
  if (opened.tabId !== live.tabId) {
    return { ok: false, code: 'STALE_CONTEXT', reason: 'tab_changed' };
  }
  if (opened.postId !== live.postId || handleOf(opened.authorHandle) !== handleOf(live.authorHandle)) {
    return { ok: false, code: 'STALE_CONTEXT', reason: 'post_changed' };
  }
  if (opened.routePathname !== live.routePathname) {
    return { ok: false, code: 'STALE_CONTEXT', reason: 'route_changed' };
  }
  return { ok: true };
}


export function writeGate(ledger: AuthorityLedgerRecord | null | undefined, expectedEpoch: number,
  mode: AuthorityLedgerRecord['mode']) {
  if (!ledger) return { ok: false as const, code: 'INVALID_PARTITION' as const, error: '分区不存在' };
  const actualAuthorityEpoch = ledger.authorityEpoch;
  if (ledger.mode !== mode) return { ok: false as const, actualAuthorityEpoch,
    code: mode === 'EXT_IDB' ? 'FROZEN_SEALED_BACKUP' as const : 'EPOCH_MISMATCH' as const,
    error: '本地副本已封存，仅权威库可写入' };
  if (ledger.migrationPhase !== 'IDLE') return { ok: false as const, code: 'MIGRATION_FROZEN' as const,
    actualAuthorityEpoch, error: '正在迁移本机资料，暂时冻结写入' };
  if (actualAuthorityEpoch !== expectedEpoch) return { ok: false as const, code: 'EPOCH_MISMATCH' as const,
    actualAuthorityEpoch, error: '存储权威纪元不匹配' };
  return { ok: true as const, ledger };
}

/**
 * Formats a deterministic, non-colliding short suffix of an immutable `partitionId`
 * (defaulting to the last 8 characters, expanding leftwards on suffix collision)
 * so users can distinguish multiple partitions sharing the same `@handle` and
 * cross-check against Desktop's pairing confirmation dialog.
 */
export function formatPartitionShortCode(
  partitionId: string,
  allPartitionIds: readonly string[] = [],
): string {
  const clean = partitionId.replace(/^part_/, '');
  if (!clean) return partitionId;
  const peers = allPartitionIds.filter(id => id !== partitionId);
  for (let len = Math.min(8, clean.length); len < clean.length; len += 4) {
    const suffix = clean.slice(-len);
    if (!peers.some(other => other.replace(/^part_/, '').endsWith(suffix))) {
      return suffix;
    }
  }
  return clean;
}
