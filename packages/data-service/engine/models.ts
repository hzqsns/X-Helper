import { createHash } from 'node:crypto';
import { canonicalizeMigrationBundle } from '@xh/domain';
import type { InsightsFixed30DayBookmarkSummary, InsightsTrendErrorCode } from '@xh/domain';
import type {
  AuthorityLedgerRecord,
  PartitionMigrationBundle,
  RecallUpdateAction,
} from '@xh/contracts';

export interface WorkerInitConfig {
  dbPath: string;
  mediaDir: string;
}

export interface QueryBookmarkLiveInsightsInput {
  readonly partitionId: string;
  readonly nowMs: number;
  readonly timeZone: string;
  readonly expectedAuthorityEpoch?: number;
}

export type BookmarkLiveInsightsErrorCode =
  | 'PARTITION_REQUIRED'
  | 'INVALID_PARTITION'
  | 'UNMIGRATED_PARTITION'
  | 'MIGRATION_FROZEN'
  | 'EPOCH_MISMATCH'
  | InsightsTrendErrorCode;

export type BookmarkLiveInsightsWorkerResult =
  | {
      readonly ok: true;
      readonly partitionId: string;
      readonly authorityEpoch: number;
      readonly summary: InsightsFixed30DayBookmarkSummary;
    }
  | {
      readonly ok: false;
      readonly code: BookmarkLiveInsightsErrorCode;
      readonly error: string;
    };

export type BookmarkLiveInsightsSnapshotResult =
  | {
      readonly ok: true;
      readonly partitionId: string;
      readonly authorityEpoch: number;
      readonly partitionRevision: number;
      readonly summary: InsightsFixed30DayBookmarkSummary;
    }
  | {
      readonly ok: false;
      readonly code: BookmarkLiveInsightsErrorCode | 'CORE_UNAVAILABLE';
      readonly error: string;
    };

export interface MediaStoreInput {
  saveId: string;
  partitionId: string;
  authorityEpoch: number;
  postId: string;
  ext: 'webp' | 'jpg' | 'png' | 'mp4';
  tier: 'snapshot' | 'full';
  bytesBase64: string;
  expectedSha256?: string;
  nowMs?: number;
}

export function isoDateFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function computeBundleSha256(bundle: Omit<PartitionMigrationBundle, 'migrationId'> | PartitionMigrationBundle): string {
  return createHash('sha256').update(canonicalizeMigrationBundle(bundle), 'utf8').digest('hex');
}

export interface ReconciledRecallMutation {
  readonly partitionId: string;
  readonly mutationId: string;
  readonly op: 'update' | 'import';
  readonly action?: RecallUpdateAction;
  readonly recallRev: number;
  readonly currentRecallRev: number;
  readonly imported?: number;
  readonly superseded: boolean;
}

export interface PartitionRecallPreflightSummary {
  readonly ledger: AuthorityLedgerRecord | null;
  readonly hasRecallState: boolean;
  readonly recallCorrupted: boolean;
  readonly effectiveStableAccountId: string | null;
  readonly identityConflict?: boolean;
}

export interface WorkerRequestEnvelope {
  id: number;
  method: string;
  params: unknown;
}

export interface WorkerResponseEnvelope {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

