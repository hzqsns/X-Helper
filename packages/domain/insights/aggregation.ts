import { isValidPartitionId } from '@xh/contracts';
import type {
  AuthorityLedgerRecord,
  AuthorityMode,
  AuthRequestToken,
  StoredBookmarkRecord,
} from '@xh/contracts';
import { writeGate } from '../partition';
import {
  isValidInsightsWindowDays,
  pruneInsightsDailyRecords,
  verifyInsightsBatchLocalDay,
} from './calendar';
import type { InsightsTrendGranularity, InsightsWindowDays } from './calendar';
import {
  authorizeInsightsOperation,
  INSIGHTS_FORMAT_VERSION,
  validateInsightsPartitionDailyBucket,
  verifyInsightsPartitionBinding,
} from './governance';
import type {
  InsightsActorContext,
  InsightsGovernanceErrorCode,
  InsightsLiveSourceIdentity,
  InsightsPairingGrantRecord,
  InsightsPartitionBindingSnapshot,
  InsightsPartitionDailyBucket,
  InsightsPartitionState,
} from './governance';
import {
  buildInsightsTrend,
  computeFixed30DayBookmarkRates,
  computeInsightsRate,
  isNonNegativeSafeInteger,
  mergeSameDayWriteCoverage,
} from './trends';
import type {
  InsightsCoverageState,
  InsightsDailySampleInput,
  InsightsFixed30DayBookmarkSummary,
  InsightsRateValue,
  InsightsTrendErrorCode,
  InsightsTrendReport,
} from './trends';
import {
  INSIGHTS_ATOMIC_METRICS,
  INSIGHTS_DERIVED_METRIC_SPECS,
  INSIGHTS_METRIC_CODES,
  INSIGHTS_METRIC_GROUPS,
  INSIGHTS_SURFACE_SOURCE_POLICIES,
  inspectInsightsPayloadPrivacy,
  isPlainStringKeyObject,
  isValidInsightsAtomicMetric,
  isValidInsightsDerivedMetric,
  isValidInsightsMetricCode,
  isValidInsightsMetricGroup,
  isValidInsightsSurfaceSourceRole,
  validateInsightsAuthorityDeltas,
  validateInsightsSurfaceDeltaBatch,
  validateStrictObjectKeys,
} from './whitelist';
import type {
  InsightsAtomicMetricCode,
  InsightsAuthorityDeltas,
  InsightsMetricCode,
  InsightsMetricGroup,
  InsightsSurfaceSourceRole,
  InsightsWhitelistErrorCode,
} from './whitelist';

export interface InsightsConnectionSeqState {
  readonly connectionId: string;
  readonly source: InsightsSurfaceSourceRole;
  readonly partitionId: string;
  readonly lastAcceptedBatchSeq: number;
}

export type InsightsAggregationErrorCode =
  | InsightsGovernanceErrorCode
  | InsightsWhitelistErrorCode
  | InsightsTrendErrorCode
  | 'INSIGHTS_DISABLED'
  | 'STALE_INSIGHTS_REV'
  | 'STALE_PAST_DAY'
  | 'CLOCK_SKEW_FUTURE_DAY'
  | 'STALE_CONNECTION'
  | 'INVALID_BATCH_SEQ'
  | 'DUPLICATE_BATCH_SEQ'
  | 'OUT_OF_ORDER_BATCH_SEQ'
  | 'UNKNOWN_METRIC_CODE'
  | 'UNMIGRATED_PARTITION';

export interface InsightsPartitionHistoryQueryReport {
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly querySeq: number;
  readonly insightsEnabled: boolean;
  readonly insightsRev: number;
  readonly insightsTimeZone: string;
  readonly windowDays: InsightsWindowDays;
  readonly metrics: Readonly<Partial<Record<InsightsMetricCode, InsightsTrendReport>>>;
  /** `empty_searches_count / searches_count` over the window; `null` when `'search'` is `'unobserved'`. */
  readonly searchZeroResultRate: InsightsRateValue | null;
  /** Optional fixed 30-local-day active bookmark ratios computed in the same `insightsTimeZone`. */
  readonly liveBookmarks30d: InsightsFixed30DayBookmarkSummary | null;
  /** Pruned retained buckets for optional storage cleanup persistence. */
  readonly prunedPartitionBuckets: readonly InsightsPartitionDailyBucket[];
  readonly expiredBucketCount: number;
}

export function createInsightsConnectionSeqState(params: {
  readonly connectionId: string;
  readonly source: InsightsSurfaceSourceRole;
  readonly partitionId: string;
}): InsightsConnectionSeqState {
  if (!params.connectionId || typeof params.connectionId !== 'string') {
    throw new RangeError('connectionId must be a non-empty string');
  }
  if (!isValidInsightsSurfaceSourceRole(params.source)) {
    throw new RangeError(`Invalid surface source role: ${String(params.source)}`);
  }
  if (!isValidPartitionId(params.partitionId)) {
    throw new RangeError(`Invalid partitionId: ${params.partitionId}`);
  }
  return {
    connectionId: params.connectionId,
    source: params.source,
    partitionId: params.partitionId,
    lastAcceptedBatchSeq: 0,
  };
}

/**
 * Resets in-memory sequence state when a new connection opens, discarding old connection sequence numbers
 * (`F08-INSIGHTS.md §6.1`: "宿主仅在内存维护本次连接有序批次号，重复批次不累加，换连接废弃旧号").
 */
export function resetInsightsConnectionSeq(params: {
  readonly newConnectionId: string;
  readonly source: InsightsSurfaceSourceRole;
  readonly partitionId: string;
}): InsightsConnectionSeqState {
  return createInsightsConnectionSeqState({
    connectionId: params.newConnectionId,
    source: params.source,
    partitionId: params.partitionId,
  });
}

/**
 * Verifies monotonic per-connection `batchSeq` (`F08-INSIGHTS.md §6.1`, `DATA-AND-CONTRACTS.md §5.2`, `AC-F08-02`):
 * - Rejects mismatched `connectionId` (`STALE_CONNECTION`), duplicate `batchSeq` (`DUPLICATE_BATCH_SEQ`),
 *   and out-of-order `batchSeq < lastAcceptedBatchSeq` (`OUT_OF_ORDER_BATCH_SEQ`).
 * - Detects dropped intermediate batches (`batchSeq > lastAcceptedBatchSeq + 1`) so affected groups
 *   on `todayDate` are honestly marked `'partial'`.
 */
export function verifyAndAdvanceInsightsBatchSeq(
  tracker: InsightsConnectionSeqState,
  input: {
    readonly connectionId: string;
    readonly source: InsightsSurfaceSourceRole;
    readonly partitionId: string;
    readonly batchSeq: number;
  },
):
  | {
      readonly ok: true;
      readonly tracker: InsightsConnectionSeqState;
      readonly hadSequenceGap: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'STALE_CONNECTION'
        | 'PARTITION_MISMATCH'
        | 'INVALID_BATCH_SEQ'
        | 'DUPLICATE_BATCH_SEQ'
        | 'OUT_OF_ORDER_BATCH_SEQ';
      readonly reason: string;
    } {
  if (!input.connectionId || input.connectionId !== tracker.connectionId) {
    return { ok: false, code: 'STALE_CONNECTION', reason: 'connection_id_mismatch' };
  }
  if (input.partitionId !== tracker.partitionId || input.source !== tracker.source) {
    return {
      ok: false,
      code: 'PARTITION_MISMATCH',
      reason: 'connection_tracker_partition_or_source_mismatch',
    };
  }
  if (!isNonNegativeSafeInteger(input.batchSeq) || input.batchSeq < 1) {
    return { ok: false, code: 'INVALID_BATCH_SEQ', reason: 'batch_seq_must_be_positive_integer' };
  }
  if (input.batchSeq === tracker.lastAcceptedBatchSeq) {
    return { ok: false, code: 'DUPLICATE_BATCH_SEQ', reason: 'duplicate_batch_seq_rejected' };
  }
  if (input.batchSeq < tracker.lastAcceptedBatchSeq) {
    return { ok: false, code: 'OUT_OF_ORDER_BATCH_SEQ', reason: 'out_of_order_batch_seq_rejected' };
  }
  const hadSequenceGap = input.batchSeq > tracker.lastAcceptedBatchSeq + 1;
  return {
    ok: true,
    tracker: {
      ...tracker,
      lastAcceptedBatchSeq: input.batchSeq,
    },
    hadSequenceGap,
  };
}

function splitAndValidateTargetBuckets(params: {
  readonly allBuckets: readonly InsightsPartitionDailyBucket[];
  readonly partitionId: string;
  readonly nowMs: number;
  readonly timeZone: string;
}):
  | {
      readonly ok: true;
      readonly todayDate: string;
      readonly otherPartitionBuckets: readonly InsightsPartitionDailyBucket[];
      readonly retainedTargetBuckets: readonly InsightsPartitionDailyBucket[];
      readonly expiredCount: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'INVALID_BUCKET_SHAPE'
        | 'INVALID_PARTITION'
        | 'FORBIDDEN_CONTENT_FIELD'
        | 'INVALID_TIME_ZONE'
        | 'INVALID_TIMESTAMP';
      readonly reason: string;
    } {
  const otherPartitionBuckets: InsightsPartitionDailyBucket[] = [];
  const targetBuckets: InsightsPartitionDailyBucket[] = [];
  const seenTargetDates = new Set<string>();

  for (const rawBucket of params.allBuckets) {
    const validated = validateInsightsPartitionDailyBucket(rawBucket);
    if (!validated.ok) {
      return validated;
    }
    if (validated.bucket.partitionId !== params.partitionId) {
      otherPartitionBuckets.push(validated.bucket);
      continue;
    }
    if (seenTargetDates.has(validated.bucket.localDate)) {
      return {
        ok: false,
        code: 'INVALID_BUCKET_SHAPE',
        reason: `duplicate_partition_bucket_date:${validated.bucket.localDate}`,
      };
    }
    seenTargetDates.add(validated.bucket.localDate);
    targetBuckets.push(validated.bucket);
  }

  const pruned = pruneInsightsDailyRecords({
    records: targetBuckets,
    nowMs: params.nowMs,
    timeZone: params.timeZone,
  });
  if (!pruned.ok) {
    return {
      ok: false,
      code: pruned.code === 'INVALID_TIME_ZONE' ? 'INVALID_TIME_ZONE' : 'INVALID_TIMESTAMP',
      reason: pruned.reason,
    };
  }
  if (pruned.future.length > 0 || pruned.invalid.length > 0) {
    return {
      ok: false,
      code: 'INVALID_BUCKET_SHAPE',
      reason: 'stored_buckets_contain_future_or_invalid_local_date',
    };
  }

  return {
    ok: true,
    todayDate: pruned.todayDate,
    otherPartitionBuckets,
    retainedTargetBuckets: pruned.retained,
    expiredCount: pruned.expired.length,
  };
}

function mergeDeltasIntoPartitionBuckets(params: {
  readonly partitionId: string;
  readonly todayDate: string;
  readonly otherPartitionBuckets: readonly InsightsPartitionDailyBucket[];
  readonly retainedTargetBuckets: readonly InsightsPartitionDailyBucket[];
  readonly deltas: Readonly<Partial<Record<InsightsAtomicMetricCode, number>>>;
  readonly touchedGroups: readonly InsightsMetricGroup[];
  readonly incomingCoverage: 'observed' | 'partial';
}):
  | {
      readonly ok: true;
      readonly buckets: readonly InsightsPartitionDailyBucket[];
      readonly todayBucket: InsightsPartitionDailyBucket;
    }
  | {
      readonly ok: false;
      readonly code: 'COUNTER_OVERFLOW' | 'SUBCOUNT_EXCEEDS_TOTAL';
      readonly reason: string;
    } {
  const existingIdx = params.retainedTargetBuckets.findIndex(
    b => b.localDate === params.todayDate,
  );
  const existing = existingIdx >= 0 ? params.retainedTargetBuckets[existingIdx] : undefined;

  const nextCounts: Partial<Record<InsightsAtomicMetricCode, number>> = existing
    ? { ...existing.counts }
    : {};
  const nextCoverage: Partial<Record<InsightsMetricGroup, InsightsCoverageState>> = existing
    ? { ...existing.groupCoverage }
    : {};

  for (const key of INSIGHTS_ATOMIC_METRICS) {
    const add = params.deltas[key] ?? 0;
    if (add <= 0) continue;
    const prev = nextCounts[key] ?? 0;
    if (add > Number.MAX_SAFE_INTEGER - prev) {
      return {
        ok: false,
        code: 'COUNTER_OVERFLOW',
        reason: `daily_counter_overflow:${key}`,
      };
    }
    nextCounts[key] = prev + add;
  }

  if ((nextCounts.empty_searches_count ?? 0) > (nextCounts.searches_count ?? 0)) {
    return {
      ok: false,
      code: 'SUBCOUNT_EXCEEDS_TOTAL',
      reason: 'merged_empty_searches_exceeds_searches',
    };
  }

  for (const spec of Object.values(INSIGHTS_DERIVED_METRIC_SPECS)) {
    let sum = 0;
    for (const leaf of spec.leafMetrics) {
      const val = nextCounts[leaf] ?? 0;
      if (val > Number.MAX_SAFE_INTEGER - sum) {
        return {
          ok: false,
          code: 'COUNTER_OVERFLOW',
          reason: `derived_counter_overflow:${spec.code}`,
        };
      }
      sum += val;
    }
  }

  for (const group of params.touchedGroups) {
    nextCoverage[group] = mergeSameDayWriteCoverage(nextCoverage[group], params.incomingCoverage);
  }

  const todayBucket: InsightsPartitionDailyBucket = {
    partitionId: params.partitionId,
    localDate: params.todayDate,
    groupCoverage: nextCoverage,
    counts: nextCounts,
  };

  const nextTarget = [...params.retainedTargetBuckets];
  if (existingIdx >= 0) {
    nextTarget[existingIdx] = todayBucket;
  } else {
    nextTarget.push(todayBucket);
    nextTarget.sort((a, b) => (a.localDate < b.localDate ? -1 : a.localDate > b.localDate ? 1 : 0));
  }

  return {
    ok: true,
    buckets: [...params.otherPartitionBuckets, ...nextTarget],
    todayBucket,
  };
}

const ALLOWED_ACCUMULATE_SURFACE_INPUT_KEYS: ReadonlySet<string> = new Set([
  'ledger',
  'expectedMode',
  'state',
  'buckets',
  'seqTracker',
  'actor',
  'binding',
  'connectionId',
  'nowMs',
  'requiresSendRefCard',
  'webSender',
  'batch',
]);

const ALLOWED_SURFACE_BATCH_KEYS: ReadonlySet<string> = new Set([
  'partitionId',
  'authorityEpoch',
  'expectedInsightsRev',
  'contextVersion',
  'source',
  'boundLocalDate',
  'batchSeq',
  'deltas',
  'coverage',
]);

const ALLOWED_BINDING_WRAPPER_KEYS: ReadonlySet<string> = new Set(['snapshot', 'live']);

const ALLOWED_ACCUMULATE_AUTHORITY_INPUT_KEYS: ReadonlySet<string> = new Set([
  'ledger',
  'expectedMode',
  'state',
  'buckets',
  'actor',
  'requiredBusinessCapability',
  'partitionId',
  'authorityEpoch',
  'commitNowMs',
  'deltas',
  'observedGroupsWhenZeroDelta',
  'capturedInsightsEnabled',
  'capturedInsightsRev',
]);

const ALLOWED_QUERY_HISTORY_INPUT_KEYS: ReadonlySet<string> = new Set([
  'ledger',
  'expectedMode',
  'state',
  'buckets',
  'actor',
  'partitionId',
  'authorityEpoch',
  'querySeq',
  'windowDays',
  'nowMs',
  'granularity',
  'metrics',
  'activeBookmarks',
]);

/**
 * Pure `store.insightsAccumulate` reducer for UI surface batches (`F08-INSIGHTS.md §2.1, §3, §6.1, §6.2`, `DATA-AND-CONTRACTS.md §3.3, §5.2`, `AC-F08-01..05, 07`):
 * - Strictly validates top-level input & batch envelopes (whitelisted keys only; rejects any content, postId, handle, URL, query, timestamp, or telemetry key).
 * - Enforces `hostRole × surfaceSource × expectedMode × actor.kind` authorization and mandatory confirmed account `binding` for web feed sources.
 * - Verifies partition isolation, authority mode (`FROZEN_SEALED_BACKUP` on sealed `EXT_IDB`), `migrationPhase === 'IDLE'`,
 *   `authorityEpoch`, `insightsEnabled === true`, `expectedInsightsRev === state.insightsRev`, midnight civil-day alignment,
 *   per-connection monotonic `batchSeq` replay/order/gap checks, 20-action surface whitelist, and 90-day retention pruning.
 */
export function accumulateInsightsSurfaceBatch(input: {
  readonly ledger: AuthorityLedgerRecord | null | undefined;
  readonly expectedMode: AuthorityMode;
  readonly state: InsightsPartitionState;
  readonly buckets: readonly InsightsPartitionDailyBucket[];
  readonly seqTracker: InsightsConnectionSeqState;
  readonly actor: InsightsActorContext;
  readonly binding?: {
    readonly snapshot: InsightsPartitionBindingSnapshot;
    readonly live: InsightsLiveSourceIdentity;
  };
  readonly connectionId: string;
  readonly nowMs: number;
  readonly requiresSendRefCard?: boolean;
  readonly webSender?: {
    readonly grants: readonly InsightsPairingGrantRecord[];
    readonly token: AuthRequestToken;
    readonly expectedInsightsAuthRev: number;
  };
  readonly batch: {
    readonly partitionId: string;
    readonly authorityEpoch: number;
    readonly expectedInsightsRev: number;
    readonly contextVersion?: number;
    readonly source: unknown;
    readonly boundLocalDate: string;
    readonly batchSeq: number;
    readonly deltas: unknown;
    readonly coverage?: 'observed' | 'partial';
  };
}):
  | {
      readonly ok: true;
      readonly localDate: string;
      readonly buckets: readonly InsightsPartitionDailyBucket[];
      readonly todayBucket: InsightsPartitionDailyBucket;
      readonly seqTracker: InsightsConnectionSeqState;
      readonly expiredPrunedCount: number;
    }
  | {
      readonly ok: false;
      readonly code: InsightsAggregationErrorCode;
      readonly reason: string;
      readonly actualAuthorityEpoch?: number;
      readonly offendingKey?: string;
    } {
  const inputEnvCheck = validateStrictObjectKeys(input, ALLOWED_ACCUMULATE_SURFACE_INPUT_KEYS);
  if (!inputEnvCheck.ok) {
    return inputEnvCheck;
  }
  const batchEnvCheck = validateStrictObjectKeys(input.batch, ALLOWED_SURFACE_BATCH_KEYS);
  if (!batchEnvCheck.ok) {
    return batchEnvCheck;
  }
  const batchPrivacyCheck = inspectInsightsPayloadPrivacy(input.batch);
  if (!batchPrivacyCheck.ok) {
    return {
      ok: false,
      code: 'FORBIDDEN_CONTENT_FIELD',
      reason: `forbidden_batch_field:${batchPrivacyCheck.offendingKey}`,
      offendingKey: batchPrivacyCheck.offendingKey,
    };
  }

  const { batch } = input;
  if (!batch.partitionId) {
    return { ok: false, code: 'PARTITION_REQUIRED', reason: 'partition_id_required' };
  }
  if (!isValidPartitionId(batch.partitionId)) {
    return { ok: false, code: 'INVALID_PARTITION', reason: 'invalid_partition_id' };
  }
  if (!isNonNegativeSafeInteger(batch.authorityEpoch) || batch.authorityEpoch < 1) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid_authority_epoch' };
  }
  if (!isNonNegativeSafeInteger(batch.expectedInsightsRev) || batch.expectedInsightsRev < 1) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid_expected_insights_rev' };
  }
  if (
    batch.contextVersion !== undefined &&
    (!isNonNegativeSafeInteger(batch.contextVersion) || batch.contextVersion < 1)
  ) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid_batch_context_version' };
  }

  const gate = writeGate(input.ledger, batch.authorityEpoch, input.expectedMode);
  if (!gate.ok) {
    return {
      ok: false,
      code: gate.code,
      reason: gate.error,
      actualAuthorityEpoch: 'actualAuthorityEpoch' in gate ? gate.actualAuthorityEpoch : undefined,
    };
  }
  if (
    gate.ledger.partitionId !== batch.partitionId ||
    input.state.partitionId !== batch.partitionId
  ) {
    return { ok: false, code: 'PARTITION_MISMATCH', reason: 'partition_mismatch' };
  }
  if (input.state.formatVersion !== INSIGHTS_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT_VERSION',
      reason: 'unsupported_insights_format_version',
    };
  }

  if (!isValidInsightsSurfaceSourceRole(batch.source)) {
    return {
      ok: false,
      code: 'INVALID_SURFACE_SOURCE',
      reason: 'unrecognized_surface_source_role',
    };
  }
  const sourcePolicy = INSIGHTS_SURFACE_SOURCE_POLICIES[batch.source];
  if (
    !isPlainStringKeyObject(input.actor) ||
    input.actor.hostRole !== sourcePolicy.requiredHostRole
  ) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      reason: 'host_role_source_mismatch',
    };
  }

  if (sourcePolicy.requiresConfirmedWebBinding && input.binding === undefined) {
    return {
      ok: false,
      code: 'UNBOUND_PARTITION',
      reason: 'web_source_requires_confirmed_partition_binding',
    };
  }
  if (input.binding !== undefined) {
    const bindingWrapCheck = validateStrictObjectKeys(input.binding, ALLOWED_BINDING_WRAPPER_KEYS);
    if (!bindingWrapCheck.ok) {
      return bindingWrapCheck;
    }
    const bindingCheck = verifyInsightsPartitionBinding(
      input.binding.snapshot,
      input.binding.live,
      {
        ledger: gate.ledger,
        batchContextVersion: batch.contextVersion,
      },
    );
    if (!bindingCheck.ok) {
      return bindingCheck;
    }
    if (bindingCheck.partitionId !== batch.partitionId) {
      return { ok: false, code: 'PARTITION_MISMATCH', reason: 'binding_partition_mismatch' };
    }
  }

  const auth = authorizeInsightsOperation(input.actor, 'accumulate_surface', {
    targetPartitionId: batch.partitionId,
    expectedMode: input.expectedMode,
    surfaceSource: batch.source,
    ledgerStableAccountId: gate.ledger.stableAccountId,
    requiresSendRefCard: input.requiresSendRefCard,
  });
  if (!auth.ok) {
    return auth;
  }

  if (input.webSender !== undefined) {
    if (batch.source !== 'desktop_main_reference') {
      return {
        ok: false,
        code: 'FORBIDDEN',
        reason: 'web_sender_only_applicable_to_desktop_main_reference',
      };
    }
    const senderAuth = authorizeInsightsOperation(
      {
        kind: 'paired_profile',
        hostRole: 'extension_feed',
        grants: input.webSender.grants,
        token: input.webSender.token,
        expectedInsightsAuthRev: input.webSender.expectedInsightsAuthRev,
      },
      'accumulate_surface',
      {
        targetPartitionId: batch.partitionId,
        expectedMode: 'SHARED_SQLITE',
        surfaceSource: 'extension_feed',
        ledgerStableAccountId: gate.ledger.stableAccountId,
        requiresSendRefCard: true,
      },
    );
    if (!senderAuth.ok) {
      return senderAuth;
    }
  }

  if (batch.expectedInsightsRev !== input.state.insightsRev) {
    return {
      ok: false,
      code: 'STALE_INSIGHTS_REV',
      reason: 'batch_insights_rev_superseded',
    };
  }
  if (!input.state.insightsEnabled) {
    return {
      ok: false,
      code: 'INSIGHTS_DISABLED',
      reason: 'partition_insights_currently_disabled',
    };
  }

  const dayCheck = verifyInsightsBatchLocalDay({
    boundLocalDate: batch.boundLocalDate,
    nowMs: input.nowMs,
    timeZone: input.state.insightsTimeZone,
  });
  if (!dayCheck.ok) {
    return { ok: false, code: dayCheck.code, reason: dayCheck.reason };
  }

  const validatedDeltas = validateInsightsSurfaceDeltaBatch(batch.deltas, batch.source);
  if (!validatedDeltas.ok) {
    return validatedDeltas;
  }
  if (
    batch.coverage !== undefined &&
    batch.coverage !== 'observed' &&
    batch.coverage !== 'partial'
  ) {
    return {
      ok: false,
      code: 'INVALID_COVERAGE_STATE',
      reason: 'surface_batch_coverage_must_be_observed_or_partial',
    };
  }

  const seqCheck = verifyAndAdvanceInsightsBatchSeq(input.seqTracker, {
    connectionId: input.connectionId,
    source: validatedDeltas.source,
    partitionId: batch.partitionId,
    batchSeq: batch.batchSeq,
  });
  if (!seqCheck.ok) {
    return seqCheck;
  }

  const split = splitAndValidateTargetBuckets({
    allBuckets: input.buckets,
    partitionId: batch.partitionId,
    nowMs: input.nowMs,
    timeZone: input.state.insightsTimeZone,
  });
  if (!split.ok) {
    return split;
  }

  const effectiveIncomingCoverage: 'observed' | 'partial' =
    seqCheck.hadSequenceGap || batch.coverage === 'partial' ? 'partial' : 'observed';

  const merged = mergeDeltasIntoPartitionBuckets({
    partitionId: batch.partitionId,
    todayDate: dayCheck.localDate,
    otherPartitionBuckets: split.otherPartitionBuckets,
    retainedTargetBuckets: split.retainedTargetBuckets,
    deltas: validatedDeltas.deltas,
    touchedGroups: validatedDeltas.touchedGroups,
    incomingCoverage: effectiveIncomingCoverage,
  });
  if (!merged.ok) {
    return merged;
  }

  return {
    ok: true,
    localDate: dayCheck.localDate,
    buckets: merged.buckets,
    todayBucket: merged.todayBucket,
    seqTracker: seqCheck.tracker,
    expiredPrunedCount: split.expiredCount,
  };
}

/**
 * Pure authoritative transaction insights accumulator (`F08-INSIGHTS.md §6.1, §6.2`, `DATA-AND-CONTRACTS.md §3.3, §5.2`):
 * - Non-participating paired profiles (`scope: 'none' | 'view'`), disabled `insightsEnabled`,
 *   operations initiated while disabled (`capturedInsightsEnabled === false`), or operations spanning a `clear` / toggle
 *   (`capturedInsightsRev !== state.insightsRev`) cleanly skip stats (`ok: true, applied: false`) without failing the business write!
 */
export function accumulateInsightsAuthorityDelta(input: {
  readonly ledger: AuthorityLedgerRecord | null | undefined;
  readonly expectedMode: AuthorityMode;
  readonly state: InsightsPartitionState;
  readonly buckets: readonly InsightsPartitionDailyBucket[];
  readonly actor: InsightsActorContext;
  readonly requiredBusinessCapability: 'write_bookmarks' | 'write_footprints' | 'import_delete';
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly commitNowMs: number;
  readonly deltas: Readonly<InsightsAuthorityDeltas> | unknown;
  readonly observedGroupsWhenZeroDelta?: readonly InsightsMetricGroup[];
  readonly capturedInsightsEnabled?: boolean;
  readonly capturedInsightsRev?: number;
}):
  | {
      readonly ok: true;
      readonly applied: boolean;
      readonly skippedReason:
        | null
        | 'caller_not_participating'
        | 'insights_disabled'
        | 'stale_insights_rev'
        | 'no_delta';
      readonly localDate: string | null;
      readonly buckets: readonly InsightsPartitionDailyBucket[];
    }
  | {
      readonly ok: false;
      readonly code: InsightsAggregationErrorCode;
      readonly reason: string;
      readonly actualAuthorityEpoch?: number;
      readonly offendingKey?: string;
    } {
  const envCheck = validateStrictObjectKeys(input, ALLOWED_ACCUMULATE_AUTHORITY_INPUT_KEYS);
  if (!envCheck.ok) {
    return envCheck;
  }
  if (!input.partitionId) {
    return { ok: false, code: 'PARTITION_REQUIRED', reason: 'partition_id_required' };
  }
  if (!isValidPartitionId(input.partitionId)) {
    return { ok: false, code: 'INVALID_PARTITION', reason: 'invalid_partition_id' };
  }
  const gate = writeGate(input.ledger, input.authorityEpoch, input.expectedMode);
  if (!gate.ok) {
    return {
      ok: false,
      code: gate.code,
      reason: gate.error,
      actualAuthorityEpoch: 'actualAuthorityEpoch' in gate ? gate.actualAuthorityEpoch : undefined,
    };
  }
  if (
    gate.ledger.partitionId !== input.partitionId ||
    input.state.partitionId !== input.partitionId
  ) {
    return { ok: false, code: 'PARTITION_MISMATCH', reason: 'partition_mismatch' };
  }
  if (input.state.formatVersion !== INSIGHTS_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT_VERSION',
      reason: 'unsupported_insights_format_version',
    };
  }

  const auth = authorizeInsightsOperation(input.actor, 'accumulate_business', {
    targetPartitionId: input.partitionId,
    expectedMode: input.expectedMode,
    ledgerStableAccountId: gate.ledger.stableAccountId,
    requiredBusinessCapability: input.requiredBusinessCapability,
  });
  const isNonParticipatingPairedCaller =
    !auth.ok &&
    input.actor.kind === 'paired_profile' &&
    auth.code === 'FORBIDDEN' &&
    auth.reason === 'insights_participate_scope_required';
  if (!auth.ok && !isNonParticipatingPairedCaller) {
    return auth;
  }

  const validatedDeltas = validateInsightsAuthorityDeltas(input.deltas);
  if (!validatedDeltas.ok) {
    return validatedDeltas;
  }

  if (isNonParticipatingPairedCaller) {
    return {
      ok: true,
      applied: false,
      skippedReason: 'caller_not_participating',
      localDate: null,
      buckets: input.buckets,
    };
  }

  if (
    input.capturedInsightsRev !== undefined &&
    input.capturedInsightsRev !== input.state.insightsRev
  ) {
    return {
      ok: true,
      applied: false,
      skippedReason: 'stale_insights_rev',
      localDate: null,
      buckets: input.buckets,
    };
  }

  if (!input.state.insightsEnabled || input.capturedInsightsEnabled === false) {
    return {
      ok: true,
      applied: false,
      skippedReason: 'insights_disabled',
      localDate: null,
      buckets: input.buckets,
    };
  }

  const extraGroups = (input.observedGroupsWhenZeroDelta ?? []).filter(isValidInsightsMetricGroup);
  const groupSet = new Set<InsightsMetricGroup>([
    ...validatedDeltas.touchedGroups,
    ...extraGroups,
  ]);
  const touchedGroups = INSIGHTS_METRIC_GROUPS.filter(g => groupSet.has(g));

  const split = splitAndValidateTargetBuckets({
    allBuckets: input.buckets,
    partitionId: input.partitionId,
    nowMs: input.commitNowMs,
    timeZone: input.state.insightsTimeZone,
  });
  if (!split.ok) {
    return split;
  }

  if (touchedGroups.length === 0) {
    return {
      ok: true,
      applied: false,
      skippedReason: 'no_delta',
      localDate: split.todayDate,
      buckets: [...split.otherPartitionBuckets, ...split.retainedTargetBuckets],
    };
  }

  const merged = mergeDeltasIntoPartitionBuckets({
    partitionId: input.partitionId,
    todayDate: split.todayDate,
    otherPartitionBuckets: split.otherPartitionBuckets,
    retainedTargetBuckets: split.retainedTargetBuckets,
    deltas: validatedDeltas.deltas,
    touchedGroups,
    incomingCoverage: 'observed',
  });
  if (!merged.ok) {
    return merged;
  }

  return {
    ok: true,
    applied: true,
    skippedReason: null,
    localDate: split.todayDate,
    buckets: merged.buckets,
  };
}

/**
 * Records an isolated stats collection/calculation gap on `todayDate` (`F08-INSIGHTS.md §6.1`, `F08-06`, `AC-F08-05`):
 * - Preserves all existing counts on `(partitionId, todayDate)` (e.g. `4 -> "4 次 · 部分记录"`).
 * - Marks `affectedGroups` as sticky `'partial'` so subsequent same-day writes never overwrite the gap back to `'observed'`.
 */
export function recordInsightsIsolatedGap(params: {
  readonly state: Pick<InsightsPartitionState, 'partitionId' | 'insightsTimeZone' | 'insightsEnabled'>;
  readonly buckets: readonly InsightsPartitionDailyBucket[];
  readonly affectedGroups: readonly InsightsMetricGroup[];
  readonly nowMs: number;
}):
  | {
      readonly ok: true;
      readonly localDate: string;
      readonly buckets: readonly InsightsPartitionDailyBucket[];
    }
  | {
      readonly ok: false;
      readonly code:
        | 'INVALID_PARTITION'
        | 'INVALID_TIME_ZONE'
        | 'INVALID_TIMESTAMP'
        | 'INVALID_BUCKET_SHAPE'
        | 'FORBIDDEN_CONTENT_FIELD';
      readonly reason: string;
    } {
  if (!isValidPartitionId(params.state.partitionId)) {
    return { ok: false, code: 'INVALID_PARTITION', reason: 'invalid_partition_id' };
  }
  const split = splitAndValidateTargetBuckets({
    allBuckets: params.buckets,
    partitionId: params.state.partitionId,
    nowMs: params.nowMs,
    timeZone: params.state.insightsTimeZone,
  });
  if (!split.ok) {
    return split;
  }

  const validGroups = params.affectedGroups.filter(isValidInsightsMetricGroup);
  if (validGroups.length === 0) {
    return {
      ok: true,
      localDate: split.todayDate,
      buckets: [...split.otherPartitionBuckets, ...split.retainedTargetBuckets],
    };
  }

  const merged = mergeDeltasIntoPartitionBuckets({
    partitionId: params.state.partitionId,
    todayDate: split.todayDate,
    otherPartitionBuckets: split.otherPartitionBuckets,
    retainedTargetBuckets: split.retainedTargetBuckets,
    deltas: {},
    touchedGroups: validGroups,
    incomingCoverage: 'partial',
  });
  if (!merged.ok) {
    return {
      ok: true,
      localDate: split.todayDate,
      buckets: [...split.otherPartitionBuckets, ...split.retainedTargetBuckets],
    };
  }

  return {
    ok: true,
    localDate: split.todayDate,
    buckets: merged.buckets,
  };
}

const ALLOWED_ACCUMULATE_AUTHORITY_ISOLATED_INPUT_KEYS: ReadonlySet<string> = new Set([
  ...ALLOWED_ACCUMULATE_AUTHORITY_INPUT_KEYS,
  'fallbackGroups',
]);

/**
 * Isolates internal stats errors inside an authoritative business transaction (`F08-INSIGHTS.md §6.1`, `F08-06`):
 * - Hard authority gate failures (`EPOCH_MISMATCH`, `MIGRATION_FROZEN`, `FROZEN_SEALED_BACKUP`, `UNPAIRED`, `FORBIDDEN`) still fail normally.
 * - Internal stats calculation/overflow/timezone issues skip the increment without failing the business write,
 *   and mark `affectedGroups` on `todayDate` as `'partial'` whenever `todayDate` is writable.
 */
export function accumulateInsightsAuthorityDeltaIsolated(
  input: Parameters<typeof accumulateInsightsAuthorityDelta>[0] & {
    readonly fallbackGroups: readonly InsightsMetricGroup[];
  },
): {
  readonly businessMayCommit: boolean;
  readonly statsApplied: boolean;
  readonly degradedToPartial: boolean;
  readonly statsUnavailableNotice: boolean;
  readonly errorCode: InsightsAggregationErrorCode | null;
  readonly buckets: readonly InsightsPartitionDailyBucket[];
} {
  const envCheck = validateStrictObjectKeys(
    input,
    ALLOWED_ACCUMULATE_AUTHORITY_ISOLATED_INPUT_KEYS,
  );
  if (!envCheck.ok) {
    return {
      businessMayCommit: false,
      statsApplied: false,
      degradedToPartial: false,
      statsUnavailableNotice: false,
      errorCode: envCheck.code,
      buckets: input.buckets,
    };
  }
  const { fallbackGroups, ...authorityInput } = input;
  const res = accumulateInsightsAuthorityDelta(authorityInput);
  if (res.ok) {
    return {
      businessMayCommit: true,
      statsApplied: res.applied,
      degradedToPartial: false,
      statsUnavailableNotice: false,
      errorCode: null,
      buckets: res.buckets,
    };
  }

  const hardAuthorityErrors: ReadonlySet<InsightsAggregationErrorCode> = new Set([
    'PARTITION_REQUIRED',
    'INVALID_PARTITION',
    'PARTITION_MISMATCH',
    'ACCOUNT_ID_CONFLICT',
    'EPOCH_MISMATCH',
    'MIGRATION_FROZEN',
    'FROZEN_SEALED_BACKUP',
    'UNPAIRED',
    'FORBIDDEN',
  ]);
  if (hardAuthorityErrors.has(res.code)) {
    return {
      businessMayCommit: false,
      statsApplied: false,
      degradedToPartial: false,
      statsUnavailableNotice: false,
      errorCode: res.code,
      buckets: input.buckets,
    };
  }

  const gapRes = recordInsightsIsolatedGap({
    state: authorityInput.state,
    buckets: authorityInput.buckets,
    affectedGroups: fallbackGroups,
    nowMs: authorityInput.commitNowMs,
  });
  if (gapRes.ok) {
    return {
      businessMayCommit: true,
      statsApplied: false,
      degradedToPartial: true,
      statsUnavailableNotice: false,
      errorCode: res.code,
      buckets: gapRes.buckets,
    };
  }

  return {
    businessMayCommit: true,
    statsApplied: false,
    degradedToPartial: false,
    statsUnavailableNotice: true,
    errorCode: res.code,
    buckets: input.buckets,
  };
}

/**
 * Projects a single partition's daily buckets into `InsightsDailySampleInput[]` for `buildInsightsTrend`
 * (`F08-INSIGHTS.md §2–3`, `trends.ts`):
 * - Strictly filters by `partitionId` (never reads sibling partitions).
 * - Resolves both atomic leaf metrics and derived rollup metrics (`bookmarks_added_count`, `verified_recall_actions_count`).
 * - Preserves tri-state distinction: `'unobserved'` (`null`), `'partial'` gap without recorded count (`null`),
 *   `'partial'` with recorded count (`>= 0`), and `'observed'` (`>= 0`, omitted untouched field -> `0`).
 */
export function projectInsightsMetricSamples(params: {
  readonly partitionId: string;
  readonly buckets: readonly InsightsPartitionDailyBucket[];
  readonly metric: InsightsMetricCode;
}):
  | {
      readonly ok: true;
      readonly samples: readonly InsightsDailySampleInput[];
    }
  | {
      readonly ok: false;
      readonly code:
        | 'INVALID_PARTITION'
        | 'UNKNOWN_METRIC_CODE'
        | 'INVALID_BUCKET_SHAPE'
        | 'FORBIDDEN_CONTENT_FIELD'
        | 'COUNTER_OVERFLOW';
      readonly reason: string;
    } {
  if (!isValidPartitionId(params.partitionId)) {
    return { ok: false, code: 'INVALID_PARTITION', reason: 'invalid_partition_id' };
  }
  if (!isValidInsightsMetricCode(params.metric)) {
    return { ok: false, code: 'UNKNOWN_METRIC_CODE', reason: `unknown_metric:${String(params.metric)}` };
  }

  const samples: InsightsDailySampleInput[] = [];

  for (const rawBucket of params.buckets) {
    if (!rawBucket || rawBucket.partitionId !== params.partitionId) {
      continue;
    }
    const validated = validateInsightsPartitionDailyBucket(rawBucket);
    if (!validated.ok) {
      return {
        ok: false,
        code: validated.code === 'FORBIDDEN_CONTENT_FIELD' ? 'FORBIDDEN_CONTENT_FIELD' : 'INVALID_BUCKET_SHAPE',
        reason: validated.reason,
      };
    }
    const { bucket } = validated;

    if (isValidInsightsAtomicMetric(params.metric)) {
      const group =
        params.metric === 'masked_posts_count' ||
        params.metric === 'manual_hides_count' ||
        params.metric === 'temporary_reveals_count'
          ? 'feed'
          : params.metric === 'bookmarks_added_count.manual_only' ||
              params.metric === 'bookmarks_added_count.native_linked' ||
              params.metric === 'rereads_completed_count'
            ? 'bookmarks'
            : params.metric === 'timeline_imported_count' ||
                params.metric === 'timeline_observed_count'
              ? 'timeline'
              : params.metric === 'reading_sessions_count'
                ? 'reading'
                : params.metric === 'reminders_delivered_count' ||
                    params.metric === 'reminders_opened_count' ||
                    params.metric === 'digest_opens_count' ||
                    params.metric === 'reencounter_opens_count'
                  ? 'reminders'
                  : 'search';
      const cov = bucket.groupCoverage[group];
      if (!cov || cov === 'unobserved') {
        continue;
      }
      const recorded = bucket.counts[params.metric];
      if (cov === 'observed') {
        samples.push({
          localDate: bucket.localDate,
          coverage: 'observed',
          value: recorded ?? 0,
        });
      } else {
        samples.push({
          localDate: bucket.localDate,
          coverage: 'partial',
          value: recorded !== undefined ? recorded : null,
        });
      }
      continue;
    }

    if (isValidInsightsDerivedMetric(params.metric)) {
      const spec = INSIGHTS_DERIVED_METRIC_SPECS[params.metric];
      const cov = bucket.groupCoverage[spec.group];
      if (!cov || cov === 'unobserved') {
        continue;
      }
      let sum = 0;
      let anyDefined = false;
      for (const leaf of spec.leafMetrics) {
        const val = bucket.counts[leaf];
        if (val !== undefined) {
          anyDefined = true;
          if (val > Number.MAX_SAFE_INTEGER - sum) {
            return {
              ok: false,
              code: 'COUNTER_OVERFLOW',
              reason: `derived_projection_overflow:${params.metric}`,
            };
          }
          sum += val;
        }
      }
      if (cov === 'observed') {
        samples.push({
          localDate: bucket.localDate,
          coverage: 'observed',
          value: sum,
        });
      } else {
        samples.push({
          localDate: bucket.localDate,
          coverage: 'partial',
          value: anyDefined ? sum : null,
        });
      }
    }
  }

  return { ok: true, samples };
}

/**
 * Pure `store.insightsGet` query evaluator (`F08-INSIGHTS.md §3, §4.1`, `DATA-AND-CONTRACTS.md §5.2`, `AC-F08-04, 07, 08`):
 * - Enforces partition isolation, `expectedMode`, `migrationPhase === 'IDLE'`, `authorityEpoch`, `view_summary` authorization,
 *   partition `insightsTimeZone` validation, and 90-day retention pruning (`[D - 89, D]`).
 * - Builds `7 / 30 / 90`-day trend reports via `buildInsightsTrend` and computes window `searchZeroResultRate` +
 *   optional fixed 30-day live bookmark completion/processed ratios (`computeFixed30DayBookmarkRates`).
 */
export function queryPartitionInsightsHistory(input: {
  readonly ledger: AuthorityLedgerRecord | null | undefined;
  readonly expectedMode: AuthorityMode;
  readonly state: InsightsPartitionState;
  readonly buckets: readonly InsightsPartitionDailyBucket[];
  readonly actor: InsightsActorContext;
  readonly partitionId: string | null;
  readonly authorityEpoch: number;
  readonly querySeq: number;
  readonly windowDays: InsightsWindowDays;
  readonly nowMs: number;
  readonly granularity?: InsightsTrendGranularity;
  readonly metrics?: readonly InsightsMetricCode[];
  readonly activeBookmarks?: readonly Pick<StoredBookmarkRecord, 'savedAtMs' | 'status'>[];
}):
  | {
      readonly ok: true;
      readonly report: InsightsPartitionHistoryQueryReport;
    }
  | {
      readonly ok: false;
      readonly code: InsightsAggregationErrorCode;
      readonly reason: string;
      readonly actualAuthorityEpoch?: number;
      readonly offendingKey?: string;
    } {
  const envCheck = validateStrictObjectKeys(input, ALLOWED_QUERY_HISTORY_INPUT_KEYS);
  if (!envCheck.ok) {
    return envCheck;
  }
  if (!input.partitionId) {
    return { ok: false, code: 'PARTITION_REQUIRED', reason: 'partition_id_required' };
  }
  if (!isValidPartitionId(input.partitionId)) {
    return { ok: false, code: 'INVALID_PARTITION', reason: 'invalid_partition_id' };
  }
  if (!isNonNegativeSafeInteger(input.querySeq) || input.querySeq < 1) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid_query_seq' };
  }
  if (!isValidInsightsWindowDays(input.windowDays)) {
    return { ok: false, code: 'INVALID_WINDOW_DAYS', reason: 'unsupported_window_days' };
  }

  if (!input.ledger) {
    return { ok: false, code: 'INVALID_PARTITION', reason: 'partition_not_found' };
  }
  if (input.ledger.partitionId !== input.partitionId || input.state.partitionId !== input.partitionId) {
    return { ok: false, code: 'PARTITION_MISMATCH', reason: 'partition_mismatch' };
  }
  if (input.ledger.mode !== input.expectedMode) {
    return {
      ok: false,
      code: input.expectedMode === 'SHARED_SQLITE' ? 'UNMIGRATED_PARTITION' : 'FROZEN_SEALED_BACKUP',
      reason: 'partition_authority_mode_mismatch',
      actualAuthorityEpoch: input.ledger.authorityEpoch,
    };
  }
  if (input.ledger.migrationPhase !== 'IDLE') {
    return {
      ok: false,
      code: 'MIGRATION_FROZEN',
      reason: 'partition_migration_frozen',
      actualAuthorityEpoch: input.ledger.authorityEpoch,
    };
  }
  if (input.ledger.authorityEpoch !== input.authorityEpoch) {
    return {
      ok: false,
      code: 'EPOCH_MISMATCH',
      reason: 'authority_epoch_mismatch',
      actualAuthorityEpoch: input.ledger.authorityEpoch,
    };
  }
  if (input.state.formatVersion !== INSIGHTS_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT_VERSION',
      reason: 'unsupported_insights_format_version',
    };
  }

  const auth = authorizeInsightsOperation(input.actor, 'view_summary', {
    targetPartitionId: input.partitionId,
    expectedMode: input.expectedMode,
    ledgerStableAccountId: input.ledger.stableAccountId,
  });
  if (!auth.ok) {
    return auth;
  }

  const split = splitAndValidateTargetBuckets({
    allBuckets: input.buckets,
    partitionId: input.partitionId,
    nowMs: input.nowMs,
    timeZone: input.state.insightsTimeZone,
  });
  if (!split.ok) {
    return split;
  }

  const requestedMetrics = input.metrics ?? INSIGHTS_METRIC_CODES;
  for (const m of requestedMetrics) {
    if (!isValidInsightsMetricCode(m)) {
      return { ok: false, code: 'UNKNOWN_METRIC_CODE', reason: `unknown_metric:${String(m)}` };
    }
  }

  const metricSet = new Set<InsightsMetricCode>([
    ...requestedMetrics,
    'searches_count',
    'empty_searches_count',
  ]);
  const computedAll: Partial<Record<InsightsMetricCode, InsightsTrendReport>> = {};

  for (const metric of metricSet) {
    const projected = projectInsightsMetricSamples({
      partitionId: input.partitionId,
      buckets: split.retainedTargetBuckets,
      metric,
    });
    if (!projected.ok) {
      return projected;
    }
    const trendRes = buildInsightsTrend({
      nowMs: input.nowMs,
      timeZone: input.state.insightsTimeZone,
      windowDays: input.windowDays,
      samples: projected.samples,
      granularity: input.granularity,
    });
    if (!trendRes.ok) {
      return trendRes;
    }
    computedAll[metric] = trendRes.report;
  }

  const searchesReport = computedAll.searches_count!;
  const emptySearchesReport = computedAll.empty_searches_count!;
  let searchZeroResultRate: InsightsRateValue | null = null;
  if (searchesReport.summary.total !== null) {
    const emptyTotal = emptySearchesReport.summary.total ?? 0;
    const rateRes = computeInsightsRate(emptyTotal, searchesReport.summary.total);
    if (!rateRes.ok) {
      return rateRes;
    }
    searchZeroResultRate = rateRes.rate;
  }

  let liveBookmarks30d: InsightsFixed30DayBookmarkSummary | null = null;
  if (input.activeBookmarks !== undefined) {
    const liveRes = computeFixed30DayBookmarkRates({
      bookmarks: input.activeBookmarks,
      nowMs: input.nowMs,
      timeZone: input.state.insightsTimeZone,
    });
    if (!liveRes.ok) {
      return liveRes;
    }
    liveBookmarks30d = liveRes.summary;
  }

  const outputMetrics: Partial<Record<InsightsMetricCode, InsightsTrendReport>> = {};
  for (const m of requestedMetrics) {
    outputMetrics[m] = computedAll[m];
  }

  return {
    ok: true,
    report: {
      partitionId: input.partitionId,
      authorityEpoch: input.ledger.authorityEpoch,
      querySeq: input.querySeq,
      insightsEnabled: input.state.insightsEnabled,
      insightsRev: input.state.insightsRev,
      insightsTimeZone: input.state.insightsTimeZone,
      windowDays: input.windowDays,
      metrics: outputMetrics,
      searchZeroResultRate,
      liveBookmarks30d,
      prunedPartitionBuckets: split.retainedTargetBuckets,
      expiredBucketCount: split.expiredCount,
    },
  };
}
