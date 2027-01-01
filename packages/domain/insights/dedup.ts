import { isValidPartitionId } from '@xh/contracts';
import type { AuthorityLedgerRecord, StoredBookmarkRecord, StoredReminderRecord } from '@xh/contracts';
import { isValidInsightsTimestamp, isValidLocalDate } from './calendar';
import { isNonNegativeSafeInteger, mergeSameDayWriteCoverage } from './trends';
import {
  INSIGHTS_ATOMIC_METRIC_SPECS,
  INSIGHTS_SURFACE_BATCH_FLUSH_WINDOW_MS,
  INSIGHTS_SURFACE_BATCH_MAX_FIELD_DELTA,
  INSIGHTS_SURFACE_BATCH_MAX_PRIMARY_ACTIONS,
  inspectInsightsPayloadPrivacy,
  isPlainStringKeyObject,
  isValidInsightsAtomicMetric,
  isValidInsightsSurfaceSourceRole,
  validateInsightsSurfaceDeltaBatch,
  validateStrictObjectKeys,
} from './whitelist';
import type {
  InsightsAtomicMetricCode,
  InsightsAuthorityDeltas,
  InsightsSurfaceDeltas,
  InsightsSurfaceSourceRole,
} from './whitelist';

export const INSIGHTS_SEARCH_SETTLE_DEBOUNCE_MS = 500;
export const INSIGHTS_MAX_FEED_SESSION_SLOTS = 4_096;

export type InsightsSearchTargetSource = 'bookmarks' | 'timeline' | 'footprints';

export type InsightsVerifiedResultActionInputKind =
  | 'copy_link'
  | 'copy_post_url'
  | 'copy_text'
  | 'copy_markdown'
  | 'open_post';

export type InsightsVerifiedResultActionMetric =
  | 'verified_recall_actions_count.copy_link'
  | 'verified_recall_actions_count.copy_post_url'
  | 'verified_recall_actions_count.copy_text'
  | 'verified_recall_actions_count.open_post';

export type InsightsFeedSlotStage = 'staged' | 'settled' | 'reverted';

export interface InsightsFeedSessionState {
  readonly sessionId: string;
  readonly partitionId: string;
  readonly contextVersion: number;
  readonly zeroHeightAnchorEnabled: boolean;
  readonly diagnosticMode: boolean;
  readonly g1DisplayExperimentActive: boolean;
  readonly active: boolean;
  /**
   * Ephemeral page-memory outer-post dedup map (`slotKey -> stage`).
   * Never persisted and never emitted by `settleInsightsFeedSession`.
   */
  readonly outerSlots: Readonly<Record<string, InsightsFeedSlotStage>>;
  readonly pendingManualHides: number;
  readonly pendingTemporaryReveals: number;
  readonly anchorDegraded: boolean;
  readonly coverage: 'observed' | 'partial';
}

export interface InsightsZeroHeightCollapseEvidence {
  readonly hadReadingBandEvidenceBeforeCollapse?: boolean;
  readonly identityContinuous: boolean;
  readonly referenceLayoutStable: boolean;
  readonly crossedByUserScroll: boolean;
  readonly translateYOnly?: boolean;
  readonly jumpedWithoutContinuousScroll?: boolean;
  readonly revertedByProtection?: boolean;
}

export interface InsightsFeedSettlementOutput {
  readonly state: InsightsFeedSessionState;
  /** Pure integer counter deltas only — zero post IDs, handles, or slot keys (`F08-INSIGHTS.md §2.2`). */
  readonly deltas: Readonly<InsightsSurfaceDeltas>;
  readonly hasCountableActions: boolean;
  readonly coverage: 'observed' | 'partial';
  readonly anchorDegraded: boolean;
}

export interface InsightsReadySurfaceBatch {
  readonly source: InsightsSurfaceSourceRole;
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly expectedInsightsRev: number;
  readonly contextVersion: number;
  readonly boundLocalDate: string;
  readonly batchSeq: number;
  readonly deltas: Readonly<InsightsSurfaceDeltas>;
  readonly primaryActionCount: number;
  readonly coverage: 'observed' | 'partial';
}

export interface InsightsSurfaceBatchBuffer {
  readonly source: InsightsSurfaceSourceRole;
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly insightsRev: number;
  readonly contextVersion: number;
  readonly boundLocalDate: string;
  readonly nextBatchSeq: number;
  readonly pending: {
    readonly deltas: Readonly<InsightsSurfaceDeltas>;
    readonly primaryActionCount: number;
    readonly coverage: 'observed' | 'partial';
    readonly startedAtMs: number;
    readonly flushDueAtMs: number;
  } | null;
}

export interface InsightsSearchSeqTracker {
  readonly partitionId: string;
  readonly contextVersion: number;
  readonly lastSettledQuerySeq: number;
  readonly pendingTimerQuerySeq: number | null;
  readonly pendingTimerDueAtMs: number | null;
}

export interface InsightsOneTimeActionCredential {
  readonly credentialId: string;
  readonly hostRole: 'extension_workbench' | 'desktop_workbench' | 'desktop_palette';
  readonly partitionId: string;
  readonly contextVersion: number;
  readonly querySeq: number;
  readonly allowedActions: readonly InsightsVerifiedResultActionInputKind[];
}

export function createInsightsFeedSessionState(params: {
  readonly sessionId: string;
  readonly partitionId: string;
  readonly contextVersion: number;
  readonly zeroHeightAnchorEnabled?: boolean;
  readonly diagnosticMode?: boolean;
  readonly g1DisplayExperimentActive?: boolean;
}): InsightsFeedSessionState {
  const g1Active = params.g1DisplayExperimentActive === true;
  return {
    sessionId: params.sessionId,
    partitionId: params.partitionId,
    contextVersion: params.contextVersion,
    // Anchor inference stays OFF by default until AC-F08-02 / G1 verification explicitly enables it.
    zeroHeightAnchorEnabled: params.zeroHeightAnchorEnabled === true,
    diagnosticMode: params.diagnosticMode === true,
    g1DisplayExperimentActive: g1Active,
    active: Boolean(params.sessionId) && isValidPartitionId(params.partitionId) && isNonNegativeSafeInteger(params.contextVersion) && params.contextVersion >= 1,
    outerSlots: {},
    pendingManualHides: 0,
    pendingTemporaryReveals: 0,
    anchorDegraded: false,
    coverage: g1Active ? 'partial' : 'observed',
  };
}

/**
 * Discards all unsettled in-memory feed candidates immediately on account switch,
 * route exit, diagnostic start, or unbind (`F08-INSIGHTS.md §2.2`).
 */
export function invalidateInsightsFeedSession(
  session: InsightsFeedSessionState,
): InsightsFeedSessionState {
  return {
    ...session,
    active: false,
    outerSlots: {},
    pendingManualHides: 0,
    pendingTemporaryReveals: 0,
  };
}

/**
 * Evaluates whether a zero-height collapsed feed post has verified passage evidence (`F08-INSIGHTS.md §2.2`, `F08-02`).
 */
export function evaluateZeroHeightCollapseCandidate(params: {
  readonly zeroHeightAnchorEnabled: boolean;
  readonly evidence: InsightsZeroHeightCollapseEvidence;
}): {
  readonly eligible: boolean;
  readonly coverageGap: boolean;
  readonly reason:
    | 'prior_reading_band_evidence'
    | 'verified_anchor_scroll'
    | 'anchor_disabled_unverified'
    | 'protection_reverted'
    | 'identity_reused'
    | 'missing_or_unstable_reference'
    | 'not_crossed_by_scroll'
    | 'translate_y_only'
    | 'discontinuous_jump';
} {
  const { evidence } = params;
  if (evidence.revertedByProtection === true) {
    return { eligible: false, coverageGap: false, reason: 'protection_reverted' };
  }
  if (evidence.hadReadingBandEvidenceBeforeCollapse === true) {
    return { eligible: true, coverageGap: false, reason: 'prior_reading_band_evidence' };
  }
  if (!params.zeroHeightAnchorEnabled) {
    return { eligible: false, coverageGap: true, reason: 'anchor_disabled_unverified' };
  }
  if (!evidence.identityContinuous) {
    return { eligible: false, coverageGap: false, reason: 'identity_reused' };
  }
  if (!evidence.referenceLayoutStable) {
    return { eligible: false, coverageGap: true, reason: 'missing_or_unstable_reference' };
  }
  if (evidence.jumpedWithoutContinuousScroll === true) {
    return { eligible: false, coverageGap: false, reason: 'discontinuous_jump' };
  }
  if (evidence.translateYOnly === true) {
    return { eligible: false, coverageGap: false, reason: 'translate_y_only' };
  }
  if (!evidence.crossedByUserScroll) {
    return { eligible: false, coverageGap: false, reason: 'not_crossed_by_scroll' };
  }
  return { eligible: true, coverageGap: false, reason: 'verified_anchor_scroll' };
}

/**
 * Records an outer feed post candidate in page-session memory (`F08-INSIGHTS.md §2, §2.2`, `AC-F08-02`):
 * - Excludes diagnostic sessions, G1 display-altering mode, nested quote cards, protected posts,
 *   manual hides, and off-screen preloads without reading-band or verified anchor evidence.
 * - Deduplicates repeated mounts of the same outer post within the same page session (at most once).
 */
export function recordInsightsFeedCandidate(
  session: InsightsFeedSessionState,
  candidate: {
    readonly ephemeralSlotKey: string;
    readonly isOuterPost: boolean;
    readonly isProtectedPost?: boolean;
    readonly isManualHide?: boolean;
    readonly enteredReadingBand: boolean;
    readonly zeroHeightCollapse?: InsightsZeroHeightCollapseEvidence;
  },
): InsightsFeedSessionState {
  if (
    !session.active ||
    session.diagnosticMode ||
    session.g1DisplayExperimentActive ||
    !candidate.ephemeralSlotKey ||
    !candidate.isOuterPost ||
    candidate.isProtectedPost === true ||
    candidate.isManualHide === true
  ) {
    return session;
  }

  const existingStage = session.outerSlots[candidate.ephemeralSlotKey];
  if (existingStage === 'settled' || existingStage === 'staged') {
    return session;
  }
  if (existingStage === 'reverted') {
    return session;
  }

  let eligible = false;
  let coverageGap = false;

  if (candidate.enteredReadingBand) {
    eligible = true;
  } else if (candidate.zeroHeightCollapse) {
    const anchorEval = evaluateZeroHeightCollapseCandidate({
      zeroHeightAnchorEnabled: session.zeroHeightAnchorEnabled,
      evidence: candidate.zeroHeightCollapse,
    });
    eligible = anchorEval.eligible;
    coverageGap = anchorEval.coverageGap;
  }

  const nextCoverage = coverageGap
    ? mergeSameDayWriteCoverage(session.coverage, 'partial')
    : session.coverage;
  const nextAnchorDegraded = session.anchorDegraded || coverageGap;

  if (!eligible) {
    if (nextCoverage === session.coverage && nextAnchorDegraded === session.anchorDegraded) {
      return session;
    }
    return {
      ...session,
      coverage: nextCoverage,
      anchorDegraded: nextAnchorDegraded,
    };
  }

  if (Object.keys(session.outerSlots).length >= INSIGHTS_MAX_FEED_SESSION_SLOTS) {
    return {
      ...session,
      coverage: 'partial',
    };
  }

  return {
    ...session,
    coverage: nextCoverage,
    anchorDegraded: nextAnchorDegraded,
    outerSlots: {
      ...session.outerSlots,
      [candidate.ephemeralSlotKey]: 'staged',
    },
  };
}

/**
 * Discards a staged outer-post candidate when late protection resolution auto-reverts its mask
 * before settlement (`F08-INSIGHTS.md §2.2`, `AC-F08-02`).
 */
export function recordInsightsFeedProtectionRevert(
  session: InsightsFeedSessionState,
  ephemeralSlotKey: string,
): InsightsFeedSessionState {
  if (!session.active || session.diagnosticMode || !ephemeralSlotKey) {
    return session;
  }
  const existing = session.outerSlots[ephemeralSlotKey];
  if (existing !== 'staged') {
    return session;
  }
  return {
    ...session,
    outerSlots: {
      ...session.outerSlots,
      [ephemeralSlotKey]: 'reverted',
    },
  };
}

/**
 * Records a confirmed user-initiated manual hide (`feed.manual_hide` -> `manual_hides_count`).
 * Menu exposure, cancel, and re-renders are excluded; undoing and hiding again counts as another manual operation.
 */
export function recordInsightsFeedManualHide(
  session: InsightsFeedSessionState,
  event: {
    readonly confirmedHiddenOnPage: boolean;
    readonly isMenuExposureOrCancel?: boolean;
    readonly isDuplicateRender?: boolean;
  },
): InsightsFeedSessionState {
  if (
    !session.active ||
    session.diagnosticMode ||
    !event.confirmedHiddenOnPage ||
    event.isMenuExposureOrCancel === true ||
    event.isDuplicateRender === true
  ) {
    return session;
  }
  return {
    ...session,
    pendingManualHides: session.pendingManualHides + 1,
  };
}

/**
 * Records a confirmed user-initiated single-post temporary reveal (`feed.reveal` -> `temporary_reveals_count`).
 * Does NOT subtract from confirmed `masked_posts_count`; excludes full-page reveal, programmatic restore, and DOM reuse.
 */
export function recordInsightsFeedTemporaryReveal(
  session: InsightsFeedSessionState,
  event: {
    readonly bodyBecameVisible: boolean;
    readonly isFullPageReveal?: boolean;
    readonly isProgrammaticRestore?: boolean;
    readonly isDomReuse?: boolean;
  },
): InsightsFeedSessionState {
  if (
    !session.active ||
    session.diagnosticMode ||
    !event.bodyBecameVisible ||
    event.isFullPageReveal === true ||
    event.isProgrammaticRestore === true ||
    event.isDomReuse === true
  ) {
    return session;
  }
  return {
    ...session,
    pendingTemporaryReveals: session.pendingTemporaryReveals + 1,
  };
}

/**
 * Settles all currently staged outer-post hides and pending manual hides / reveals into a pure
 * integer surface delta map, keeping settled slot markers in page memory so later remounts do not
 * double-count while stripping every post/slot identifier from the output (`AC-F08-01`, `AC-F08-02`).
 */
export function settleInsightsFeedSession(
  session: InsightsFeedSessionState,
): InsightsFeedSettlementOutput {
  if (!session.active || session.diagnosticMode) {
    return {
      state: session,
      deltas: {},
      hasCountableActions: false,
      coverage: session.coverage,
      anchorDegraded: session.anchorDegraded,
    };
  }

  let maskedCount = 0;
  const updatedSlots: Record<string, InsightsFeedSlotStage> = {};
  for (const [slotKey, stage] of Object.entries(session.outerSlots)) {
    if (stage === 'staged') {
      maskedCount++;
      updatedSlots[slotKey] = 'settled';
    } else {
      updatedSlots[slotKey] = stage;
    }
  }

  const deltas: Partial<Record<InsightsAtomicMetricCode, number>> = {};
  if (maskedCount > 0) deltas.masked_posts_count = maskedCount;
  if (session.pendingManualHides > 0) deltas.manual_hides_count = session.pendingManualHides;
  if (session.pendingTemporaryReveals > 0) {
    deltas.temporary_reveals_count = session.pendingTemporaryReveals;
  }

  const nextState: InsightsFeedSessionState = {
    ...session,
    outerSlots: updatedSlots,
    pendingManualHides: 0,
    pendingTemporaryReveals: 0,
  };

  return {
    state: nextState,
    deltas,
    hasCountableActions: Object.keys(deltas).length > 0,
    coverage: session.coverage,
    anchorDegraded: session.anchorDegraded,
  };
}

export function createInsightsSurfaceBatchBuffer(params: {
  readonly source: InsightsSurfaceSourceRole;
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly insightsRev: number;
  readonly contextVersion: number;
  readonly boundLocalDate: string;
  readonly initialBatchSeq?: number;
}): InsightsSurfaceBatchBuffer {
  if (!isValidInsightsSurfaceSourceRole(params.source)) {
    throw new RangeError(`Invalid surface source role: ${String(params.source)}`);
  }
  if (!isValidPartitionId(params.partitionId)) {
    throw new RangeError(`Invalid partitionId: ${params.partitionId}`);
  }
  if (!isValidLocalDate(params.boundLocalDate)) {
    throw new RangeError(`Invalid boundLocalDate: ${params.boundLocalDate}`);
  }
  const initialBatchSeq = params.initialBatchSeq ?? 1;
  if (!isNonNegativeSafeInteger(initialBatchSeq) || initialBatchSeq < 1) {
    throw new RangeError(`Invalid initialBatchSeq: ${String(initialBatchSeq)}`);
  }
  return {
    source: params.source,
    partitionId: params.partitionId,
    authorityEpoch: params.authorityEpoch,
    insightsRev: params.insightsRev,
    contextVersion: params.contextVersion,
    boundLocalDate: params.boundLocalDate,
    nextBatchSeq: initialBatchSeq,
    pending: null,
  };
}

export function discardInsightsSurfaceBatchBuffer(
  buffer: InsightsSurfaceBatchBuffer,
): InsightsSurfaceBatchBuffer {
  return {
    ...buffer,
    pending: null,
  };
}

const ALLOWED_APPEND_SURFACE_INPUT_KEYS: ReadonlySet<string> = new Set([
  'deltas',
  'nowMs',
  'coverage',
]);

const ALLOWED_SEARCH_COMPLETION_INPUT_KEYS: ReadonlySet<string> = new Set([
  'partitionId',
  'contextVersion',
  'querySeq',
  'settlementTrigger',
  'requestedSources',
  'enabledSourcesAtStart',
  'succeededSources',
  'matchCount',
  'isBlankQuery',
  'isCommandMode',
  'isImeComposing',
  'isSuperseded',
  'isPagination',
  'isAutoRefresh',
  'scopeChangedMidFlight',
  'isMigrationFrozen',
  'isUnauthorized',
  'isOffline',
]);

const ALLOWED_RESULT_ACTION_INPUT_KEYS: ReadonlySet<string> = new Set([
  'credential',
  'consumedCredentialIds',
  'callerRole',
  'origin',
  'partitionId',
  'contextVersion',
  'activeQuerySeq',
  'action',
  'hostExecutionConfirmed',
]);

const ALLOWED_REFERENCE_SHOWN_INPUT_KEYS: ReadonlySet<string> = new Set([
  'hostRole',
  'trigger',
  'reqId',
  'countedReqIds',
  'uiReadyConfirmed',
  'dt01Connected',
  'senderHasSendRefCard',
  'senderInsightsScope',
]);

/**
 * Coalesces arbitrary incoming surface counter increments into bounded batches of at most 20 primary actions
 * (and <= 20 per field, with `empty_searches_count` paired proportionally to `searches_count` without double-counting
 * primary quota) and a 5-second flush deadline (`F08-INSIGHTS.md §6.1`, `F08-02`: 41 actions -> 20, 20, 1; idle -> `nextWakeAtMs: null`).
 */
export function appendInsightsSurfaceActions(
  buffer: InsightsSurfaceBatchBuffer,
  input: {
    readonly deltas: Readonly<InsightsSurfaceDeltas>;
    readonly nowMs: number;
    readonly coverage?: 'observed' | 'partial';
  },
):
  | {
      readonly ok: true;
      readonly buffer: InsightsSurfaceBatchBuffer;
      readonly readyBatches: readonly InsightsReadySurfaceBatch[];
      readonly nextWakeAtMs: number | null;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'INVALID_PAYLOAD_SHAPE'
        | 'FORBIDDEN_CONTENT_FIELD'
        | 'INVALID_TIMESTAMP'
        | 'INVALID_SURFACE_DELTAS'
        | 'SOURCE_METRIC_FORBIDDEN'
        | 'SUBCOUNT_EXCEEDS_TOTAL';
      readonly reason: string;
      readonly offendingKey?: string;
    } {
  const envCheck = validateStrictObjectKeys(input, ALLOWED_APPEND_SURFACE_INPUT_KEYS);
  if (!envCheck.ok) {
    return envCheck;
  }
  if (!isPlainStringKeyObject(input.deltas)) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD_SHAPE',
      reason: 'surface_deltas_must_be_plain_object',
    };
  }
  const privacyCheck = inspectInsightsPayloadPrivacy(input.deltas);
  if (!privacyCheck.ok) {
    return {
      ok: false,
      code: 'FORBIDDEN_CONTENT_FIELD',
      reason: `forbidden_delta_field:${privacyCheck.offendingKey}`,
      offendingKey: privacyCheck.offendingKey,
    };
  }
  if (!isValidInsightsTimestamp(input.nowMs)) {
    return { ok: false, code: 'INVALID_TIMESTAMP', reason: 'invalid_now_ms' };
  }

  const incomingEntries: Array<{ key: InsightsAtomicMetricCode; count: number }> = [];
  for (const rawKey of Object.keys(input.deltas)) {
    if (!isValidInsightsAtomicMetric(rawKey)) {
      return {
        ok: false,
        code: 'SOURCE_METRIC_FORBIDDEN',
        reason: `metric_not_permitted:${rawKey}`,
      };
    }
    const spec = INSIGHTS_ATOMIC_METRIC_SPECS[rawKey];
    if (spec.category !== 'surface' || !spec.allowedSurfaceSources.includes(buffer.source)) {
      return {
        ok: false,
        code: 'SOURCE_METRIC_FORBIDDEN',
        reason: `metric_not_permitted:${rawKey}`,
      };
    }
    const rawVal = input.deltas[rawKey];
    if (rawVal === undefined) continue;
    if (!isNonNegativeSafeInteger(rawVal)) {
      return {
        ok: false,
        code: 'INVALID_SURFACE_DELTAS',
        reason: `non_integer_or_negative_delta:${rawKey}`,
      };
    }
    if (rawVal > 0 && rawKey !== 'empty_searches_count') {
      incomingEntries.push({ key: rawKey, count: rawVal });
    }
  }

  const incomingSearches = input.deltas.searches_count ?? 0;
  let remainingEmptySearches = input.deltas.empty_searches_count ?? 0;
  if (!isNonNegativeSafeInteger(remainingEmptySearches) || !isNonNegativeSafeInteger(incomingSearches)) {
    return {
      ok: false,
      code: 'INVALID_SURFACE_DELTAS',
      reason: 'invalid_search_deltas',
    };
  }
  if (remainingEmptySearches > incomingSearches) {
    return {
      ok: false,
      code: 'SUBCOUNT_EXCEEDS_TOTAL',
      reason: 'empty_searches_count_exceeds_searches_count',
    };
  }

  const incomingCoverage = input.coverage ?? 'observed';
  const readyBatches: InsightsReadySurfaceBatch[] = [];
  let nextBatchSeq = buffer.nextBatchSeq;
  let pendingDeltas: Partial<Record<InsightsAtomicMetricCode, number>> = buffer.pending
    ? { ...buffer.pending.deltas }
    : {};
  let pendingPrimary = buffer.pending?.primaryActionCount ?? 0;
  let pendingCoverage: 'observed' | 'partial' = buffer.pending?.coverage ?? incomingCoverage;
  let startedAtMs = buffer.pending?.startedAtMs ?? input.nowMs;

  if (buffer.pending && input.nowMs >= buffer.pending.flushDueAtMs && pendingPrimary > 0) {
    readyBatches.push({
      source: buffer.source,
      partitionId: buffer.partitionId,
      authorityEpoch: buffer.authorityEpoch,
      expectedInsightsRev: buffer.insightsRev,
      contextVersion: buffer.contextVersion,
      boundLocalDate: buffer.boundLocalDate,
      batchSeq: nextBatchSeq++,
      deltas: pendingDeltas,
      primaryActionCount: pendingPrimary,
      coverage: pendingCoverage,
    });
    pendingDeltas = {};
    pendingPrimary = 0;
    pendingCoverage = incomingCoverage;
    startedAtMs = input.nowMs;
  } else if (buffer.pending) {
    pendingCoverage = mergeSameDayWriteCoverage(pendingCoverage, incomingCoverage);
  }

  const flushPendingNow = () => {
    if (pendingPrimary <= 0) return;
    const validated = validateInsightsSurfaceDeltaBatch(pendingDeltas, buffer.source);
    if (!validated.ok) {
      throw new Error(`Internal batch invariant failed: ${validated.code}`);
    }
    readyBatches.push({
      source: buffer.source,
      partitionId: buffer.partitionId,
      authorityEpoch: buffer.authorityEpoch,
      expectedInsightsRev: buffer.insightsRev,
      contextVersion: buffer.contextVersion,
      boundLocalDate: buffer.boundLocalDate,
      batchSeq: nextBatchSeq++,
      deltas: validated.deltas,
      primaryActionCount: validated.primaryActionCount,
      coverage: pendingCoverage,
    });
    pendingDeltas = {};
    pendingPrimary = 0;
    pendingCoverage = incomingCoverage;
    startedAtMs = input.nowMs;
  };

  for (const entry of incomingEntries) {
    let left = entry.count;
    while (left > 0) {
      if (pendingPrimary === 0) {
        startedAtMs = input.nowMs;
        pendingCoverage = incomingCoverage;
      }
      const currentField = pendingDeltas[entry.key] ?? 0;
      const roomByPrimary = INSIGHTS_SURFACE_BATCH_MAX_PRIMARY_ACTIONS - pendingPrimary;
      const roomByField = INSIGHTS_SURFACE_BATCH_MAX_FIELD_DELTA - currentField;
      const room = Math.min(roomByPrimary, roomByField);
      if (room <= 0) {
        flushPendingNow();
        continue;
      }
      const take = Math.min(left, room);
      pendingDeltas[entry.key] = currentField + take;
      pendingPrimary += take;
      left -= take;

      if (entry.key === 'searches_count' && remainingEmptySearches > 0) {
        const takeEmpty = Math.min(take, remainingEmptySearches);
        pendingDeltas.empty_searches_count = (pendingDeltas.empty_searches_count ?? 0) + takeEmpty;
        remainingEmptySearches -= takeEmpty;
      }

      if (pendingPrimary >= INSIGHTS_SURFACE_BATCH_MAX_PRIMARY_ACTIONS) {
        flushPendingNow();
      }
    }
  }

  const nextPending =
    pendingPrimary > 0
      ? {
          deltas: pendingDeltas,
          primaryActionCount: pendingPrimary,
          coverage: pendingCoverage,
          startedAtMs,
          flushDueAtMs: startedAtMs + INSIGHTS_SURFACE_BATCH_FLUSH_WINDOW_MS,
        }
      : null;

  return {
    ok: true,
    buffer: {
      ...buffer,
      nextBatchSeq,
      pending: nextPending,
    },
    readyBatches,
    nextWakeAtMs: nextPending ? nextPending.flushDueAtMs : null,
  };
}

/**
 * Flushes a pending surface batch if `nowMs >= pending.flushDueAtMs` (or when `force === true`, e.g. right before midnight).
 * When no batch remains pending, `nextWakeAtMs` is `null` ("空闲不唤醒").
 */
export function flushDueInsightsSurfaceBatch(
  buffer: InsightsSurfaceBatchBuffer,
  nowMs: number,
  options?: { readonly force?: boolean },
): {
  readonly buffer: InsightsSurfaceBatchBuffer;
  readonly flushedBatch: InsightsReadySurfaceBatch | null;
  readonly nextWakeAtMs: number | null;
} {
  if (!buffer.pending) {
    return { buffer, flushedBatch: null, nextWakeAtMs: null };
  }
  const shouldFlush = options?.force === true || nowMs >= buffer.pending.flushDueAtMs;
  if (!shouldFlush) {
    return {
      buffer,
      flushedBatch: null,
      nextWakeAtMs: buffer.pending.flushDueAtMs,
    };
  }
  const flushedBatch: InsightsReadySurfaceBatch = {
    source: buffer.source,
    partitionId: buffer.partitionId,
    authorityEpoch: buffer.authorityEpoch,
    expectedInsightsRev: buffer.insightsRev,
    contextVersion: buffer.contextVersion,
    boundLocalDate: buffer.boundLocalDate,
    batchSeq: buffer.nextBatchSeq,
    deltas: buffer.pending.deltas,
    primaryActionCount: buffer.pending.primaryActionCount,
    coverage: buffer.pending.coverage,
  };
  return {
    buffer: {
      ...buffer,
      nextBatchSeq: buffer.nextBatchSeq + 1,
      pending: null,
    },
    flushedBatch,
    nextWakeAtMs: null,
  };
}

export function createInsightsSearchSeqTracker(params: {
  readonly partitionId: string;
  readonly contextVersion: number;
}): InsightsSearchSeqTracker {
  return {
    partitionId: params.partitionId,
    contextVersion: params.contextVersion,
    lastSettledQuerySeq: 0,
    pendingTimerQuerySeq: null,
    pendingTimerDueAtMs: null,
  };
}

/**
 * Evaluates search completion & deduplicates per `querySeq` without storing or hashing query strings (`F08-INSIGHTS.md §2.3`, `F08-08`):
 * - Intersects `requestedSources` with `enabledSourcesAtStart`; if empty (e.g. only disabled footprints selected), counts neither search nor empty result.
 * - Requires ALL targets in that initial intersection to succeed without mid-flight scope invalidation; any target failure excludes both numerator and denominator.
 * - Supports 500ms debounce scheduling and immediate early settlement when a verified result action succeeds before 500ms (preventing duplicate count when the 500ms timer later fires).
 */
export function evaluateInsightsSearchCompletion(
  tracker: InsightsSearchSeqTracker,
  input: {
    readonly partitionId: string | null;
    readonly contextVersion: number;
    readonly querySeq: number;
    readonly settlementTrigger: 'debounce_settled' | 'explicit_submit' | 'early_result_action';
    readonly requestedSources: readonly InsightsSearchTargetSource[];
    readonly enabledSourcesAtStart: readonly InsightsSearchTargetSource[];
    readonly succeededSources: readonly InsightsSearchTargetSource[];
    readonly matchCount: number;
    readonly isBlankQuery?: boolean;
    readonly isCommandMode?: boolean;
    readonly isImeComposing?: boolean;
    readonly isSuperseded?: boolean;
    readonly isPagination?: boolean;
    readonly isAutoRefresh?: boolean;
    readonly scopeChangedMidFlight?: boolean;
    readonly isMigrationFrozen?: boolean;
    readonly isUnauthorized?: boolean;
    readonly isOffline?: boolean;
  },
): {
  readonly countable: boolean;
  readonly tracker: InsightsSearchSeqTracker;
  readonly deltas: Readonly<InsightsSurfaceDeltas>;
  readonly reason:
    | 'counted'
    | 'invalid_envelope_or_forbidden_content'
    | 'partition_unselected_or_mismatch'
    | 'stale_context_version'
    | 'invalid_query_seq'
    | 'duplicate_or_superseded_query_seq'
    | 'excluded_query_intent'
    | 'empty_enabled_scope'
    | 'target_failed_or_incomplete';
} {
  if (!validateStrictObjectKeys(input, ALLOWED_SEARCH_COMPLETION_INPUT_KEYS).ok) {
    return {
      countable: false,
      tracker,
      deltas: {},
      reason: 'invalid_envelope_or_forbidden_content',
    };
  }
  const clearMatchedTimer = (current: InsightsSearchSeqTracker): InsightsSearchSeqTracker =>
    current.pendingTimerQuerySeq !== null && current.pendingTimerQuerySeq <= input.querySeq
      ? { ...current, pendingTimerQuerySeq: null, pendingTimerDueAtMs: null }
      : current;

  if (!input.partitionId || !isValidPartitionId(input.partitionId) || input.partitionId !== tracker.partitionId) {
    return {
      countable: false,
      tracker,
      deltas: {},
      reason: 'partition_unselected_or_mismatch',
    };
  }
  if (input.contextVersion !== tracker.contextVersion) {
    return {
      countable: false,
      tracker,
      deltas: {},
      reason: 'stale_context_version',
    };
  }
  if (!isNonNegativeSafeInteger(input.querySeq) || input.querySeq < 1) {
    return {
      countable: false,
      tracker,
      deltas: {},
      reason: 'invalid_query_seq',
    };
  }
  if (input.isSuperseded === true || input.querySeq <= tracker.lastSettledQuerySeq) {
    return {
      countable: false,
      tracker: clearMatchedTimer(tracker),
      deltas: {},
      reason: 'duplicate_or_superseded_query_seq',
    };
  }
  if (
    input.isBlankQuery === true ||
    input.isCommandMode === true ||
    input.isImeComposing === true ||
    input.isPagination === true ||
    input.isAutoRefresh === true
  ) {
    return {
      countable: false,
      tracker: clearMatchedTimer(tracker),
      deltas: {},
      reason: 'excluded_query_intent',
    };
  }
  if (
    input.isMigrationFrozen === true ||
    input.isUnauthorized === true ||
    input.isOffline === true ||
    input.scopeChangedMidFlight === true ||
    !isNonNegativeSafeInteger(input.matchCount)
  ) {
    return {
      countable: false,
      tracker: clearMatchedTimer(tracker),
      deltas: {},
      reason: 'target_failed_or_incomplete',
    };
  }

  const enabledSet = new Set(input.enabledSourcesAtStart);
  const targetScope = [...new Set(input.requestedSources)].filter(src => enabledSet.has(src));
  if (targetScope.length === 0) {
    return {
      countable: false,
      tracker: clearMatchedTimer(tracker),
      deltas: {},
      reason: 'empty_enabled_scope',
    };
  }

  const succeededSet = new Set(input.succeededSources);
  for (const target of targetScope) {
    if (!succeededSet.has(target)) {
      return {
        countable: false,
        tracker: clearMatchedTimer(tracker),
        deltas: {},
        reason: 'target_failed_or_incomplete',
      };
    }
  }

  const deltas: InsightsSurfaceDeltas =
    input.matchCount === 0
      ? { searches_count: 1, empty_searches_count: 1 }
      : { searches_count: 1 };

  return {
    countable: true,
    tracker: {
      ...tracker,
      lastSettledQuerySeq: input.querySeq,
      pendingTimerQuerySeq: null,
      pendingTimerDueAtMs: null,
    },
    deltas,
    reason: 'counted',
  };
}

export function scheduleInsightsSearchDebounce(
  tracker: InsightsSearchSeqTracker,
  params: { readonly querySeq: number; readonly nowMs: number },
): InsightsSearchSeqTracker {
  if (
    !isNonNegativeSafeInteger(params.querySeq) ||
    params.querySeq <= tracker.lastSettledQuerySeq ||
    !isValidInsightsTimestamp(params.nowMs)
  ) {
    return tracker;
  }
  return {
    ...tracker,
    pendingTimerQuerySeq: params.querySeq,
    pendingTimerDueAtMs: params.nowMs + INSIGHTS_SEARCH_SETTLE_DEBOUNCE_MS,
  };
}

export function mapVerifiedResultActionToMetric(
  action: InsightsVerifiedResultActionInputKind,
): InsightsVerifiedResultActionMetric | null {
  switch (action) {
    case 'copy_link':
      return 'verified_recall_actions_count.copy_link';
    case 'copy_post_url':
      return 'verified_recall_actions_count.copy_post_url';
    case 'copy_text':
    case 'copy_markdown':
      return 'verified_recall_actions_count.copy_text';
    case 'open_post':
      return 'verified_recall_actions_count.open_post';
    default:
      return null;
  }
}

/**
 * Verifies a host-confirmed search result action against a one-time in-memory action credential (`DATA-AND-CONTRACTS.md §5.2`, `AC-F08-03`, `F08-03`):
 * - Only `'extension_workbench' | 'desktop_workbench' | 'desktop_palette'` roles are permitted (rejects `'reference'`, `'popup'`, `'content'`, etc.).
 * - Excludes generic `copyText`, reference-card copy, diagnostic summary copy, cancelled/failed actions, stale query/context, and replayed credentials.
 * - Maps Markdown citation (`'copy_markdown'`) to `'verified_recall_actions_count.copy_text'`.
 */
export function evaluateInsightsSearchResultAction(params: {
  readonly credential: InsightsOneTimeActionCredential | null;
  readonly consumedCredentialIds: ReadonlySet<string>;
  readonly callerRole: string;
  readonly origin: 'search_result' | 'generic_copy' | 'reference_card' | 'diagnostics_copy';
  readonly partitionId: string;
  readonly contextVersion: number;
  readonly activeQuerySeq: number;
  readonly action: InsightsVerifiedResultActionInputKind;
  readonly hostExecutionConfirmed: boolean;
}): {
  readonly countable: boolean;
  readonly metric: InsightsVerifiedResultActionMetric | null;
  readonly deltas: Readonly<InsightsSurfaceDeltas>;
  readonly consumedCredentialId: string | null;
  readonly reason:
    | 'counted'
    | 'invalid_envelope_or_forbidden_content'
    | 'excluded_origin'
    | 'forbidden_role'
    | 'missing_or_invalid_credential'
    | 'credential_already_consumed'
    | 'context_or_query_mismatch'
    | 'action_not_permitted'
    | 'execution_not_confirmed';
} {
  if (!validateStrictObjectKeys(params, ALLOWED_RESULT_ACTION_INPUT_KEYS).ok) {
    return {
      countable: false,
      metric: null,
      deltas: {},
      consumedCredentialId: null,
      reason: 'invalid_envelope_or_forbidden_content',
    };
  }
  if (params.origin !== 'search_result') {
    return {
      countable: false,
      metric: null,
      deltas: {},
      consumedCredentialId: null,
      reason: 'excluded_origin',
    };
  }
  if (
    params.callerRole !== 'extension_workbench' &&
    params.callerRole !== 'desktop_workbench' &&
    params.callerRole !== 'desktop_palette'
  ) {
    return {
      countable: false,
      metric: null,
      deltas: {},
      consumedCredentialId: null,
      reason: 'forbidden_role',
    };
  }
  const { credential } = params;
  if (!credential || !credential.credentialId) {
    return {
      countable: false,
      metric: null,
      deltas: {},
      consumedCredentialId: null,
      reason: 'missing_or_invalid_credential',
    };
  }
  if (params.consumedCredentialIds.has(credential.credentialId)) {
    return {
      countable: false,
      metric: null,
      deltas: {},
      consumedCredentialId: null,
      reason: 'credential_already_consumed',
    };
  }
  if (
    credential.hostRole !== params.callerRole ||
    credential.partitionId !== params.partitionId ||
    credential.contextVersion !== params.contextVersion ||
    credential.querySeq !== params.activeQuerySeq ||
    params.activeQuerySeq < 1
  ) {
    return {
      countable: false,
      metric: null,
      deltas: {},
      consumedCredentialId: null,
      reason: 'context_or_query_mismatch',
    };
  }
  const metric = mapVerifiedResultActionToMetric(params.action);
  if (!metric || !credential.allowedActions.includes(params.action)) {
    return {
      countable: false,
      metric: null,
      deltas: {},
      consumedCredentialId: null,
      reason: 'action_not_permitted',
    };
  }
  if (!params.hostExecutionConfirmed) {
    return {
      countable: false,
      metric: null,
      deltas: {},
      consumedCredentialId: null,
      reason: 'execution_not_confirmed',
    };
  }
  return {
    countable: true,
    metric,
    deltas: { [metric]: 1 },
    consumedCredentialId: credential.credentialId,
    reason: 'counted',
  };
}

/**
 * Evaluates Desktop Main pinned reference card display (`reference.shown` -> `reference_shown_count`, `F08-INSIGHTS.md §2`, `F08-03`).
 */
export function evaluateInsightsReferenceShown(params: {
  readonly hostRole: string;
  readonly trigger: 'local_pin' | 'web_send' | 'account_switch_restore' | 'focus_change';
  readonly reqId: string;
  readonly countedReqIds: ReadonlySet<string>;
  readonly uiReadyConfirmed: boolean;
  readonly dt01Connected?: boolean;
  readonly senderHasSendRefCard?: boolean;
  readonly senderInsightsScope?: 'none' | 'view' | 'participate';
}): {
  readonly countable: boolean;
  readonly deltas: Readonly<InsightsSurfaceDeltas>;
  readonly countedReqId: string | null;
  readonly reason:
    | 'counted'
    | 'invalid_envelope_or_forbidden_content'
    | 'forbidden_role'
    | 'excluded_trigger'
    | 'duplicate_req_id'
    | 'ui_not_ready'
    | 'sender_not_participating';
} {
  if (!validateStrictObjectKeys(params, ALLOWED_REFERENCE_SHOWN_INPUT_KEYS).ok) {
    return {
      countable: false,
      deltas: {},
      countedReqId: null,
      reason: 'invalid_envelope_or_forbidden_content',
    };
  }
  if (params.hostRole !== 'desktop_main_reference') {
    return { countable: false, deltas: {}, countedReqId: null, reason: 'forbidden_role' };
  }
  if (params.trigger !== 'local_pin' && params.trigger !== 'web_send') {
    return { countable: false, deltas: {}, countedReqId: null, reason: 'excluded_trigger' };
  }
  if (!params.reqId || params.countedReqIds.has(params.reqId)) {
    return { countable: false, deltas: {}, countedReqId: null, reason: 'duplicate_req_id' };
  }
  if (!params.uiReadyConfirmed) {
    return { countable: false, deltas: {}, countedReqId: null, reason: 'ui_not_ready' };
  }
  if (params.trigger === 'web_send') {
    if (
      params.dt01Connected !== true ||
      params.senderHasSendRefCard !== true ||
      params.senderInsightsScope !== 'participate'
    ) {
      return {
        countable: false,
        deltas: {},
        countedReqId: null,
        reason: 'sender_not_participating',
      };
    }
  }
  return {
    countable: true,
    deltas: { reference_shown_count: 1 },
    countedReqId: params.reqId,
    reason: 'counted',
  };
}

/**
 * Authoritative `bookmark.created` delta (`F08-INSIGHTS.md §2, §2.3`, `AC-F08-03`):
 * - Counts ONLY when a brand-new `saveId` generation is committed (fresh save or explicit manual re-save after tombstone deletion).
 * - Excludes duplicate upserts on the same `saveId`, native link enrichment on an existing manual save, metadata/media updates,
 *   tombstone-suppressed attempts, replays/superseded requests, migrations, and bulk imports.
 */
export function deriveBookmarkCreatedInsightsDelta(params: {
  readonly previousSaveId: string | null;
  readonly committedSaveId: string;
  readonly trigger: 'manual' | 'x_native_sync';
  readonly isReplayOrSuperseded?: boolean;
  readonly isMigration?: boolean;
  readonly isBulkImport?: boolean;
}): Readonly<InsightsAuthorityDeltas> {
  if (
    params.isReplayOrSuperseded === true ||
    params.isMigration === true ||
    params.isBulkImport === true ||
    !params.committedSaveId
  ) {
    return {};
  }
  if (params.previousSaveId !== null && params.previousSaveId === params.committedSaveId) {
    return {};
  }
  return params.trigger === 'x_native_sync'
    ? { 'bookmarks_added_count.native_linked': 1 }
    : { 'bookmarks_added_count.manual_only': 1 };
}

/**
 * Authoritative `bookmark.marked_read` delta (`F08-INSIGHTS.md §2`, `AC-F08-03`):
 * - Counts ONLY active user transitions from `'unread' | 'archived'` to `'read'` on the same active `saveId`.
 * - Excludes `'read' -> 'read'` repeats, direct `'unread' -> 'archived'`, notification clicks, and replays.
 */
export function deriveBookmarkMarkedReadInsightsDelta(params: {
  readonly previousStatus: StoredBookmarkRecord['status'];
  readonly nextStatus: StoredBookmarkRecord['status'];
  readonly sameSaveGeneration: boolean;
  readonly isUserInitiated: boolean;
  readonly isReplayOrSuperseded?: boolean;
  readonly isMigration?: boolean;
}): Readonly<InsightsAuthorityDeltas> {
  if (
    params.isReplayOrSuperseded === true ||
    params.isMigration === true ||
    !params.sameSaveGeneration ||
    !params.isUserInitiated
  ) {
    return {};
  }
  if (
    (params.previousStatus === 'unread' || params.previousStatus === 'archived') &&
    params.nextStatus === 'read'
  ) {
    return { rereads_completed_count: 1 };
  }
  return {};
}

/**
 * Authoritative `timeline.added` delta (`F08-INSIGHTS.md §2`, `AC-F08-09`):
 * - Counts net-new self-authored timeline records added in the authoritative transaction.
 * - Excludes duplicate re-imports, same-post excerpt enrichments, skipped non-self posts, replays, and migrations.
 */
export function deriveTimelineAddedInsightsDelta(params: {
  readonly source: 'official_archive' | 'web_passive';
  readonly netAddedSelfCount: number;
  readonly isMigration?: boolean;
  readonly isReplay?: boolean;
}): Readonly<InsightsAuthorityDeltas> {
  if (
    params.isMigration === true ||
    params.isReplay === true ||
    !isNonNegativeSafeInteger(params.netAddedSelfCount) ||
    params.netAddedSelfCount === 0
  ) {
    return {};
  }
  return params.source === 'official_archive'
    ? { timeline_imported_count: params.netAddedSelfCount }
    : { timeline_observed_count: params.netAddedSelfCount };
}

/**
 * Authoritative `reading.recorded` delta (`F08-INSIGHTS.md §2`, `AC-F08-09`):
 * - Counts ONLY when F03 `footprintState === 'active'`, `requestClearEpoch === ledgerClearEpoch`,
 *   and the authoritative F03 transaction accepted a net-new reading session.
 */
export function deriveReadingRecordedInsightsDelta(params: {
  readonly footprintState: AuthorityLedgerRecord['footprintState'];
  readonly requestClearEpoch: number;
  readonly ledgerClearEpoch: number;
  readonly acceptedNewSession: boolean;
  readonly isReplay?: boolean;
  readonly isMigration?: boolean;
}): Readonly<InsightsAuthorityDeltas> {
  if (
    params.isReplay === true ||
    params.isMigration === true ||
    params.footprintState !== 'active' ||
    params.requestClearEpoch !== params.ledgerClearEpoch ||
    !params.acceptedNewSession
  ) {
    return {};
  }
  return { reading_sessions_count: 1 };
}

/**
 * Authoritative `reminder.confirmed` delta (`F08-INSIGHTS.md §2`, `AC-F08-10`):
 * - Counts once per `(reminderId, reminderRev)` when the sole active scheduler transitions `'due' | 'delivering' -> 'accepted'`.
 */
export function deriveReminderConfirmedInsightsDelta(params: {
  readonly previousState: StoredReminderRecord['state'];
  readonly nextState: StoredReminderRecord['state'];
  readonly expectedReminderRev: number;
  readonly committedReminderRev: number;
  readonly isStaleGeneration?: boolean;
  readonly isDuplicateCallback?: boolean;
}): Readonly<InsightsAuthorityDeltas> {
  if (
    params.isStaleGeneration === true ||
    params.isDuplicateCallback === true ||
    params.expectedReminderRev !== params.committedReminderRev ||
    (params.previousState !== 'due' && params.previousState !== 'delivering') ||
    params.nextState !== 'accepted'
  ) {
    return {};
  }
  return { reminders_delivered_count: 1 };
}

/**
 * Verified `reminder.opened` delta (`F08-INSIGHTS.md §2`, `AC-F08-10`):
 * - Deduplicates per `(reminderId, reminderRev)` and never marks the bookmark `'read'`.
 */
export function deriveReminderOpenedInsightsDelta(params: {
  readonly reminderId: string;
  readonly reminderRev: number;
  readonly reminderState: StoredReminderRecord['state'];
  readonly openedGenerationKeys: ReadonlySet<string>;
  readonly isStaleGeneration?: boolean;
}): {
  readonly countable: boolean;
  readonly generationKey: string | null;
  readonly deltas: Readonly<InsightsSurfaceDeltas>;
} {
  if (
    params.isStaleGeneration === true ||
    !params.reminderId ||
    !isNonNegativeSafeInteger(params.reminderRev) ||
    params.reminderState === 'cancelled' ||
    params.reminderState === 'due'
  ) {
    return { countable: false, generationKey: null, deltas: {} };
  }
  const generationKey = `${params.reminderId}@${params.reminderRev}`;
  if (params.openedGenerationKeys.has(generationKey)) {
    return { countable: false, generationKey: null, deltas: {} };
  }
  return {
    countable: true,
    generationKey,
    deltas: { reminders_opened_count: 1 },
  };
}

/**
 * Verified `digest.opened` & `reencounter.opened` delta (`F08-INSIGHTS.md §2`, `AC-F08-10`):
 * - Counts ONLY explicit `'user_expand'` once per view cycle; excludes auto-exposure, refresh, close, and programmatic restore.
 */
export function derivePromptOpenedInsightsDelta(params: {
  readonly kind: 'digest' | 'reencounter';
  readonly trigger: 'user_expand' | 'auto_expose' | 'refresh' | 'close' | 'programmatic_restore';
  readonly alreadyCountedInCurrentOpenCycle?: boolean;
}): Readonly<InsightsSurfaceDeltas> {
  if (params.trigger !== 'user_expand' || params.alreadyCountedInCurrentOpenCycle === true) {
    return {};
  }
  return params.kind === 'digest'
    ? { digest_opens_count: 1 }
    : { reencounter_opens_count: 1 };
}
