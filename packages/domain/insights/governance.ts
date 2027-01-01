import { isValidPartitionId } from '@xh/contracts';
import type {
  AuthorityLedgerRecord,
  AuthorityMode,
  AuthRequestToken,
  PairingCapability,
  PairingGrant,
} from '@xh/contracts';
import { handleOf } from '../filtering';
import { verifyPairingAccess } from '../pairing';
import { writeGate } from '../partition';
import {
  isValidLocalDate,
  pruneInsightsDailyRecords,
  resolveInsightsLocalDate,
  validateInsightsTimeZone,
} from './calendar';
import {
  degradeDayCoverageOnGap,
  isNonNegativeSafeInteger,
  isValidInsightsCoverageState,
} from './trends';
import type { InsightsCoverageState } from './trends';
import {
  INSIGHTS_METRIC_GROUPS,
  INSIGHTS_SURFACE_SOURCE_POLICIES,
  inspectInsightsPayloadPrivacy,
  isPlainStringKeyObject,
  isValidInsightsMetricGroup,
  isValidInsightsSurfaceSourceRole,
  validateInsightsStoredCounts,
  validateStrictObjectKeys,
} from './whitelist';
import type {
  InsightsAtomicMetricCode,
  InsightsMetricGroup,
  InsightsSurfaceSourceRole,
} from './whitelist';

export const INSIGHTS_FORMAT_VERSION = 1;
export const INSIGHTS_GRANT_FORMAT_VERSION = 1;
export const INSIGHTS_MIGRATION_PROTOCOL_VERSION = 1;
export const INSIGHTS_INITIAL_REV = 1;

export const INSIGHTS_SHARING_SCOPES = ['none', 'view', 'participate'] as const;
export type InsightsSharingScope = (typeof INSIGHTS_SHARING_SCOPES)[number];

export type InsightsHostRole =
  | 'workbench'
  | 'palette'
  | 'extension_feed'
  | 'reminder_host'
  | 'desktop_main_reference'
  | 'authority_tx'
  | 'migration_coordinator'
  | 'device_settings'
  | 'popup'
  | 'reference_window';

export type InsightsProtectedOperation =
  | 'view_summary'
  | 'view_device_storage'
  | 'accumulate_surface'
  | 'accumulate_business'
  | 'set_enabled'
  | 'clear_history'
  | 'migrate_with_insights';

export interface InsightsAdminReceipt {
  readonly mutationId: string;
  readonly operation: 'set_enabled' | 'clear';
  readonly targetEnabled?: boolean;
  readonly resultingRev: number;
}

export interface InsightsPartitionState {
  readonly partitionId: string;
  readonly insightsEnabled: boolean;
  readonly insightsRev: number;
  readonly insightsTimeZone: string;
  readonly formatVersion: number;
  readonly lastAdminReceipt: InsightsAdminReceipt | null;
}

export interface InsightsPartitionDailyBucket {
  readonly partitionId: string;
  readonly localDate: string;
  readonly groupCoverage: Readonly<Partial<Record<InsightsMetricGroup, InsightsCoverageState>>>;
  readonly counts: Readonly<Partial<Record<InsightsAtomicMetricCode, number>>>;
}

export interface InsightsPartitionBindingSnapshot {
  readonly partitionId: string | null;
  readonly partitionDisplayHandle: string;
  readonly partitionStableAccountId: string | null;
  readonly userConfirmedBinding: boolean;
  readonly currentContextVersion: number;
  readonly handleSessionConfirmed?: boolean;
  readonly confirmedSessionId?: string | null;
  readonly confirmedTabId?: number | null;
  readonly confirmedDocumentId?: string | null;
}

export interface InsightsLiveSourceIdentity {
  readonly requestedPartitionId: string | null;
  readonly contextVersion: number;
  readonly viewerHandle?: string | null;
  readonly stableAccountId?: string | null;
  readonly identityUncertain?: boolean;
  readonly sessionId?: string | null;
  readonly tabId?: number | null;
  readonly documentId?: string | null;
}

export interface InsightsPairingGrantRecord {
  readonly grant: PairingGrant;
  readonly insightsScope?: InsightsSharingScope | string | null;
  readonly insightsAuthRev?: number;
  readonly grantFormatVersion?: number;
}

export type InsightsActorContext =
  | {
      readonly kind: 'local_trusted';
      readonly hostRole: InsightsHostRole;
      readonly hasDeviceAdminAccess?: boolean;
    }
  | {
      readonly kind: 'paired_profile';
      readonly hostRole: InsightsHostRole;
      readonly grants: readonly InsightsPairingGrantRecord[];
      readonly token: AuthRequestToken;
      readonly expectedInsightsAuthRev: number;
    };

export interface InsightsMigrationSessionDescriptor {
  readonly migrationId: string;
  readonly protocolVersion: number;
  readonly direction: 'forward' | 'reverse';
  readonly formatVersion: number;
  readonly includeInsights: boolean;
  readonly targetHasActiveAuthority: boolean;
  readonly pairingId: string;
  readonly partitionId: string;
  readonly authRev: number;
  readonly insightsAuthRev: number;
  readonly fromEpoch: number;
}

export interface InsightsMigrationSnapshotPayload {
  readonly formatVersion: number;
  readonly settings: {
    readonly insightsEnabled: boolean;
    readonly insightsRev: number;
    readonly insightsTimeZone: string;
  };
  readonly buckets: readonly InsightsPartitionDailyBucket[];
}

export type InsightsGovernanceErrorCode =
  | 'PARTITION_REQUIRED'
  | 'INVALID_PARTITION'
  | 'PARTITION_MISMATCH'
  | 'UNBOUND_PARTITION'
  | 'STALE_CONTEXT_VERSION'
  | 'IDENTITY_UNCERTAIN'
  | 'ACCOUNT_ID_CONFLICT'
  | 'HANDLE_SESSION_EXPIRED'
  | 'UNPAIRED'
  | 'FORBIDDEN'
  | 'CONFIRMATION_REQUIRED'
  | 'EPOCH_MISMATCH'
  | 'MIGRATION_FROZEN'
  | 'FROZEN_SEALED_BACKUP'
  | 'UNSUPPORTED_FORMAT_VERSION'
  | 'INVALID_TIME_ZONE'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_MUTATION_ID'
  | 'INVALID_INPUT'
  | 'INVALID_PAYLOAD_SHAPE'
  | 'MUTATION_ID_CONFLICT'
  | 'INSIGHTS_REV_CONFLICT'
  | 'FORBIDDEN_CONTENT_FIELD'
  | 'INVALID_BUCKET_SHAPE'
  | 'PREFLIGHT_INCOMPATIBLE'
  | 'MIGRATION_PAYLOAD_MISMATCH';

const MUTATION_ID_PATTERN = /^[A-Za-z0-9_:-]{1,80}$/;

const SCOPE_RANK: Readonly<Record<InsightsSharingScope, number>> = {
  none: 0,
  view: 1,
  participate: 2,
};

export function isValidInsightsSharingScope(value: unknown): value is InsightsSharingScope {
  return (
    typeof value === 'string' &&
    (INSIGHTS_SHARING_SCOPES as readonly string[]).includes(value)
  );
}

export function isValidInsightsMutationId(value: unknown): value is string {
  return typeof value === 'string' && MUTATION_ID_PATTERN.test(value);
}

/**
 * Validates the single-slot admin receipt (`DATA-AND-CONTRACTS.md §5.2`, `F08-05`):
 * - Forbids reusing bookmark receipts carrying `postId`, `saveId`, or operation timestamps.
 */
export function validateInsightsAdminReceipt(
  raw: unknown,
):
  | { readonly ok: true; readonly receipt: InsightsAdminReceipt }
  | { readonly ok: false; readonly code: 'INVALID_INPUT' | 'FORBIDDEN_CONTENT_FIELD'; readonly reason: string } {
  if (!isPlainStringKeyObject(raw)) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'receipt_must_be_plain_object' };
  }
  const allowedKeys = new Set(['mutationId', 'operation', 'targetEnabled', 'resultingRev']);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      const privacyCheck = inspectInsightsPayloadPrivacy({ [key]: raw[key] });
      if (!privacyCheck.ok && key !== 'mutationId') {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTENT_FIELD',
          reason: `forbidden_receipt_field:${privacyCheck.offendingKey}`,
        };
      }
      return { ok: false, code: 'INVALID_INPUT', reason: `unexpected_receipt_field:${key}` };
    }
  }
  if (!isValidInsightsMutationId(raw.mutationId)) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid_receipt_mutation_id' };
  }
  if (raw.operation !== 'set_enabled' && raw.operation !== 'clear') {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid_receipt_operation' };
  }
  if (!isNonNegativeSafeInteger(raw.resultingRev) || raw.resultingRev < 2) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid_receipt_resulting_rev' };
  }
  if (raw.operation === 'set_enabled') {
    if (typeof raw.targetEnabled !== 'boolean') {
      return { ok: false, code: 'INVALID_INPUT', reason: 'set_enabled_receipt_requires_boolean_target' };
    }
    return {
      ok: true,
      receipt: {
        mutationId: raw.mutationId,
        operation: 'set_enabled',
        targetEnabled: raw.targetEnabled,
        resultingRev: raw.resultingRev,
      },
    };
  }
  if (raw.targetEnabled !== undefined) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'clear_receipt_cannot_carry_target_enabled' };
  }
  return {
    ok: true,
    receipt: {
      mutationId: raw.mutationId,
      operation: 'clear',
      resultingRev: raw.resultingRev,
    },
  };
}

/**
 * Validates a persisted partition daily bucket (`DATA-AND-CONTRACTS.md §5.1`, `AC-F08-01`):
 * - Only `{ partitionId, localDate, groupCoverage, counts }` are permitted.
 * - Rejects unknown keys, forbidden content/trajectory fields, negative/float counts,
 *   `empty_searches_count > searches_count`, and counts whose metric group lacks `'observed' | 'partial'` coverage.
 */
export function validateInsightsPartitionDailyBucket(
  raw: unknown,
):
  | { readonly ok: true; readonly bucket: InsightsPartitionDailyBucket }
  | {
      readonly ok: false;
      readonly code: 'INVALID_BUCKET_SHAPE' | 'INVALID_PARTITION' | 'FORBIDDEN_CONTENT_FIELD';
      readonly reason: string;
    } {
  if (!isPlainStringKeyObject(raw)) {
    return { ok: false, code: 'INVALID_BUCKET_SHAPE', reason: 'bucket_must_be_plain_object' };
  }
  const allowedTopKeys = new Set(['partitionId', 'localDate', 'groupCoverage', 'counts']);
  for (const key of Object.keys(raw)) {
    if (!allowedTopKeys.has(key)) {
      const privacyCheck = inspectInsightsPayloadPrivacy({ [key]: raw[key] });
      if (!privacyCheck.ok) {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTENT_FIELD',
          reason: `forbidden_bucket_field:${privacyCheck.offendingKey}`,
        };
      }
      return { ok: false, code: 'INVALID_BUCKET_SHAPE', reason: `unexpected_bucket_field:${key}` };
    }
  }

  if (!isValidPartitionId(raw.partitionId)) {
    return { ok: false, code: 'INVALID_PARTITION', reason: 'invalid_bucket_partition_id' };
  }
  if (!isValidLocalDate(raw.localDate)) {
    return { ok: false, code: 'INVALID_BUCKET_SHAPE', reason: 'invalid_bucket_local_date' };
  }
  if (!isPlainStringKeyObject(raw.groupCoverage)) {
    return { ok: false, code: 'INVALID_BUCKET_SHAPE', reason: 'invalid_group_coverage_object' };
  }

  const normalizedCoverage: Partial<Record<InsightsMetricGroup, InsightsCoverageState>> = {};
  for (const key of Object.keys(raw.groupCoverage)) {
    if (!isValidInsightsMetricGroup(key)) {
      const privacyCheck = inspectInsightsPayloadPrivacy({ [key]: raw.groupCoverage[key] });
      if (!privacyCheck.ok) {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTENT_FIELD',
          reason: `forbidden_coverage_field:${privacyCheck.offendingKey}`,
        };
      }
      return { ok: false, code: 'INVALID_BUCKET_SHAPE', reason: `unknown_metric_group:${key}` };
    }
    const covVal = raw.groupCoverage[key];
    if (!isValidInsightsCoverageState(covVal)) {
      return { ok: false, code: 'INVALID_BUCKET_SHAPE', reason: `invalid_coverage_state:${key}` };
    }
    if (covVal !== 'unobserved') {
      normalizedCoverage[key] = covVal;
    }
  }

  const countsCheck = validateInsightsStoredCounts(raw.counts);
  if (!countsCheck.ok) {
    return {
      ok: false,
      code: countsCheck.code === 'FORBIDDEN_CONTENT_FIELD' ? 'FORBIDDEN_CONTENT_FIELD' : 'INVALID_BUCKET_SHAPE',
      reason: countsCheck.reason,
    };
  }

  for (const group of countsCheck.groupsWithCounts) {
    const cov = normalizedCoverage[group];
    if (cov !== 'observed' && cov !== 'partial') {
      return {
        ok: false,
        code: 'INVALID_BUCKET_SHAPE',
        reason: `counts_present_for_unobserved_group:${group}`,
      };
    }
  }

  return {
    ok: true,
    bucket: {
      partitionId: raw.partitionId,
      localDate: raw.localDate,
      groupCoverage: normalizedCoverage,
      counts: countsCheck.counts,
    },
  };
}

/**
 * Initializes partition-level insights settings with explicit `enabled` state and validated IANA `timeZone`
 * (`DATA-AND-CONTRACTS.md §5.1`, never falling back to host `TZ` and never silently auto-enabling).
 */
export function createInsightsPartitionState(params: {
  readonly partitionId: string;
  readonly timeZone: string;
  readonly enabled: boolean;
  readonly insightsRev?: number;
  readonly formatVersion?: number;
  readonly lastAdminReceipt?: InsightsAdminReceipt | null;
}):
  | { readonly ok: true; readonly state: InsightsPartitionState }
  | {
      readonly ok: false;
      readonly code:
        | 'INVALID_PARTITION'
        | 'INVALID_TIME_ZONE'
        | 'UNSUPPORTED_FORMAT_VERSION'
        | 'INVALID_INPUT'
        | 'FORBIDDEN_CONTENT_FIELD';
      readonly reason: string;
    } {
  if (!isValidPartitionId(params.partitionId)) {
    return { ok: false, code: 'INVALID_PARTITION', reason: 'invalid_partition_id' };
  }
  if (typeof params.enabled !== 'boolean') {
    return { ok: false, code: 'INVALID_INPUT', reason: 'explicit_boolean_enabled_required' };
  }
  const tzCheck = validateInsightsTimeZone(params.timeZone);
  if (!tzCheck.ok) {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: tzCheck.reason };
  }
  const formatVersion = params.formatVersion ?? INSIGHTS_FORMAT_VERSION;
  if (formatVersion !== INSIGHTS_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT_VERSION',
      reason: `unsupported_insights_format_version:${String(formatVersion)}`,
    };
  }
  const insightsRev = params.insightsRev ?? INSIGHTS_INITIAL_REV;
  if (!isNonNegativeSafeInteger(insightsRev) || insightsRev < INSIGHTS_INITIAL_REV) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid_insights_rev' };
  }
  let validatedReceipt: InsightsAdminReceipt | null = null;
  if (params.lastAdminReceipt !== undefined && params.lastAdminReceipt !== null) {
    const recRes = validateInsightsAdminReceipt(params.lastAdminReceipt);
    if (!recRes.ok) {
      return recRes;
    }
    if (recRes.receipt.resultingRev > insightsRev) {
      return { ok: false, code: 'INVALID_INPUT', reason: 'receipt_rev_exceeds_state_rev' };
    }
    validatedReceipt = recRes.receipt;
  }

  return {
    ok: true,
    state: {
      partitionId: params.partitionId,
      insightsEnabled: params.enabled,
      insightsRev,
      insightsTimeZone: tzCheck.timeZone,
      formatVersion,
      lastAdminReceipt: validatedReceipt,
    },
  };
}

const ALLOWED_BINDING_SNAPSHOT_KEYS: ReadonlySet<string> = new Set([
  'partitionId',
  'partitionDisplayHandle',
  'partitionStableAccountId',
  'userConfirmedBinding',
  'currentContextVersion',
  'handleSessionConfirmed',
  'confirmedSessionId',
  'confirmedTabId',
  'confirmedDocumentId',
]);

const ALLOWED_LIVE_IDENTITY_KEYS: ReadonlySet<string> = new Set([
  'requestedPartitionId',
  'contextVersion',
  'viewerHandle',
  'stableAccountId',
  'identityUncertain',
  'sessionId',
  'tabId',
  'documentId',
]);

const ALLOWED_SET_ENABLED_INPUT_KEYS: ReadonlySet<string> = new Set([
  'ledger',
  'expectedMode',
  'state',
  'buckets',
  'actor',
  'partitionId',
  'authorityEpoch',
  'expectedInsightsRev',
  'enabled',
  'mutationId',
  'nowMs',
]);

const ALLOWED_CLEAR_INPUT_KEYS: ReadonlySet<string> = new Set([
  'ledger',
  'expectedMode',
  'state',
  'buckets',
  'actor',
  'partitionId',
  'authorityEpoch',
  'expectedInsightsRev',
  'mutationId',
  'userConfirmed',
]);

/**
 * Verifies partition binding start-point, authoritative `ledger` identity cross-check,
 * `stableAccountId` vs ephemeral handle-session continuity, and `A -> B -> A` monotonic
 * `contextVersion` isolation (`F08-INSIGHTS.md §2.1`, `F08-01`, `AC-F08-04`).
 */
export function verifyInsightsPartitionBinding(
  binding: InsightsPartitionBindingSnapshot,
  live: InsightsLiveSourceIdentity,
  options?: {
    readonly ledger?: Pick<
      AuthorityLedgerRecord,
      'partitionId' | 'displayHandle' | 'stableAccountId'
    >;
    readonly batchContextVersion?: number;
  },
):
  | {
      readonly ok: true;
      readonly partitionId: string;
      readonly continuity: 'verified_stable_account_id' | 'ephemeral_handle_session';
    }
  | {
      readonly ok: false;
      readonly code:
        | 'INVALID_PAYLOAD_SHAPE'
        | 'FORBIDDEN_CONTENT_FIELD'
        | 'UNBOUND_PARTITION'
        | 'PARTITION_MISMATCH'
        | 'STALE_CONTEXT_VERSION'
        | 'IDENTITY_UNCERTAIN'
        | 'ACCOUNT_ID_CONFLICT'
        | 'HANDLE_SESSION_EXPIRED';
      readonly reason: string;
      readonly offendingKey?: string;
    } {
  const bindingKeyCheck = validateStrictObjectKeys(binding, ALLOWED_BINDING_SNAPSHOT_KEYS);
  if (!bindingKeyCheck.ok) {
    return bindingKeyCheck;
  }
  const liveKeyCheck = validateStrictObjectKeys(live, ALLOWED_LIVE_IDENTITY_KEYS);
  if (!liveKeyCheck.ok) {
    return liveKeyCheck;
  }

  if (!binding.partitionId || binding.userConfirmedBinding !== true) {
    return {
      ok: false,
      code: 'UNBOUND_PARTITION',
      reason: 'library_or_account_binding_not_confirmed',
    };
  }
  if (
    !isValidPartitionId(binding.partitionId) ||
    !live.requestedPartitionId ||
    live.requestedPartitionId !== binding.partitionId ||
    (options?.ledger !== undefined && options.ledger.partitionId !== binding.partitionId)
  ) {
    return {
      ok: false,
      code: 'PARTITION_MISMATCH',
      reason: 'requested_partition_mismatch',
    };
  }
  if (
    !isNonNegativeSafeInteger(binding.currentContextVersion) ||
    binding.currentContextVersion < 1 ||
    live.contextVersion !== binding.currentContextVersion ||
    (options?.batchContextVersion !== undefined &&
      (!isNonNegativeSafeInteger(options.batchContextVersion) ||
        options.batchContextVersion !== binding.currentContextVersion))
  ) {
    return {
      ok: false,
      code: 'STALE_CONTEXT_VERSION',
      reason: 'context_version_superseded',
    };
  }
  if (live.identityUncertain === true) {
    return {
      ok: false,
      code: 'IDENTITY_UNCERTAIN',
      reason: 'viewer_identity_uncertain',
    };
  }

  const partAcct = binding.partitionStableAccountId?.trim() || null;
  const liveAcct = live.stableAccountId?.trim() || null;

  if (options?.ledger !== undefined) {
    const ledgerAcct = options.ledger.stableAccountId?.trim() || null;
    if (ledgerAcct !== partAcct) {
      return {
        ok: false,
        code: 'ACCOUNT_ID_CONFLICT',
        reason: 'binding_snapshot_account_id_mismatch_with_ledger',
      };
    }
  }

  if (partAcct !== null && liveAcct !== null) {
    if (partAcct !== liveAcct) {
      return {
        ok: false,
        code: 'ACCOUNT_ID_CONFLICT',
        reason: 'stable_account_id_conflict',
      };
    }
    return {
      ok: true,
      partitionId: binding.partitionId,
      continuity: 'verified_stable_account_id',
    };
  }

  if (partAcct === null && liveAcct !== null && options?.ledger !== undefined) {
    // Partition ledger has no verified stableAccountId yet; still require explicit ephemeral handle-session confirmation below.
  }

  const expectedHandle = handleOf(binding.partitionDisplayHandle);
  const ledgerHandle =
    options?.ledger !== undefined ? handleOf(options.ledger.displayHandle) : expectedHandle;
  const liveHandle = handleOf(live.viewerHandle ?? '');
  if (
    binding.handleSessionConfirmed !== true ||
    !expectedHandle ||
    !ledgerHandle ||
    expectedHandle !== ledgerHandle ||
    !liveHandle ||
    expectedHandle !== liveHandle ||
    !binding.confirmedSessionId ||
    live.sessionId !== binding.confirmedSessionId ||
    typeof binding.confirmedTabId !== 'number' ||
    live.tabId !== binding.confirmedTabId ||
    !binding.confirmedDocumentId ||
    live.documentId !== binding.confirmedDocumentId
  ) {
    return {
      ok: false,
      code: 'HANDLE_SESSION_EXPIRED',
      reason: 'handle_only_session_requires_fresh_confirmation',
    };
  }

  return {
    ok: true,
    partitionId: binding.partitionId,
    continuity: 'ephemeral_handle_session',
  };
}

/**
 * Resolves effective cross-endpoint F08 insights scope (`DATA-AND-CONTRACTS.md §3.3`):
 * - Missing, legacy, unselected, revoked, unknown format version, or missing `'read_search'` all resolve to `'none'`.
 */
export function resolveEffectivePairingInsightsScope(
  record: InsightsPairingGrantRecord | undefined | null,
): InsightsSharingScope {
  if (!record || record.grant.revokedAtMs !== null) {
    return 'none';
  }
  if ((record.grantFormatVersion ?? 0) !== INSIGHTS_GRANT_FORMAT_VERSION) {
    return 'none';
  }
  if (!record.grant.capabilities.includes('read_search')) {
    return 'none';
  }
  if (record.insightsScope === 'view' || record.insightsScope === 'participate') {
    return record.insightsScope;
  }
  return 'none';
}

/**
 * Computes the approved F08 sharing scope from the trusted Desktop pairing confirmation UI (`DATA-AND-CONTRACTS.md §3.3`):
 * - Unchecked by default (`userCheckedShareOption === false` -> `'none'`).
 * - Send-ref-card-only profiles without `'read_search'` always resolve to `'none'`.
 * - Trusted UI may narrow `'participate'` down to `'view'` or `'none'`, never widen beyond requested or confirmed scope.
 */
export function resolveApprovedInsightsScope(params: {
  readonly capabilities: readonly PairingCapability[];
  readonly userCheckedShareOption: boolean;
  readonly requestedScope: InsightsSharingScope;
  readonly trustedUiConfirmedScope: InsightsSharingScope;
}): InsightsSharingScope {
  if (!params.userCheckedShareOption || !params.capabilities.includes('read_search')) {
    return 'none';
  }
  if (
    !isValidInsightsSharingScope(params.requestedScope) ||
    !isValidInsightsSharingScope(params.trustedUiConfirmedScope)
  ) {
    return 'none';
  }
  const approvedRank = Math.min(
    SCOPE_RANK[params.requestedScope],
    SCOPE_RANK[params.trustedUiConfirmedScope],
  );
  if (approvedRank === 2) return 'participate';
  if (approvedRank === 1) return 'view';
  return 'none';
}

/**
 * Updates business capabilities on an existing pairing grant WITHOUT ever auto-upgrading `insightsScope`
 * (`DATA-AND-CONTRACTS.md §3.3`, `AC-F08-04`: "旧授权不自动扩大").
 */
export function updatePairingCapabilitiesWithoutAutoUpgrade(
  record: InsightsPairingGrantRecord,
  nextCapabilities: readonly PairingCapability[],
  nextAuthRev: number,
): InsightsPairingGrantRecord {
  const currentScope = resolveEffectivePairingInsightsScope(record);
  const canKeepScope = nextCapabilities.includes('read_search');
  const nextScope: InsightsSharingScope = canKeepScope ? currentScope : 'none';
  const currentInsightsRev = record.insightsAuthRev ?? 1;
  return {
    grant: {
      ...record.grant,
      capabilities: [...nextCapabilities],
      authRev: nextAuthRev,
    },
    insightsScope: nextScope,
    insightsAuthRev: nextScope !== currentScope ? currentInsightsRev + 1 : currentInsightsRev,
    grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
  };
}

/**
 * Revokes or downgrades a single paired Chrome Profile's insights access without touching
 * partition insights history or any sibling Profile's grant (`DATA-AND-CONTRACTS.md §3.3`, `AC-F08-04`).
 */
export function revokeOrDowngradeProfileInsightsGrant(params: {
  readonly grants: readonly InsightsPairingGrantRecord[];
  readonly targetPairingId: string;
  readonly action:
    | { readonly type: 'downgrade_insights'; readonly nextScope: 'none' | 'view' }
    | { readonly type: 'revoke_pairing'; readonly revokedAtMs: number };
}): readonly InsightsPairingGrantRecord[] {
  return params.grants.map(entry => {
    if (entry.grant.pairingId !== params.targetPairingId) {
      return entry;
    }
    const nextInsightsRev = (entry.insightsAuthRev ?? 1) + 1;
    if (params.action.type === 'revoke_pairing') {
      return {
        ...entry,
        grant: {
          ...entry.grant,
          revokedAtMs: params.action.revokedAtMs,
          authRev: entry.grant.authRev + 1,
        },
        insightsScope: 'none',
        insightsAuthRev: nextInsightsRev,
      };
    }
    const currentEffective = resolveEffectivePairingInsightsScope(entry);
    const boundedScope: InsightsSharingScope =
      SCOPE_RANK[params.action.nextScope] <= SCOPE_RANK[currentEffective]
        ? params.action.nextScope
        : currentEffective;
    return {
      ...entry,
      insightsScope: boundedScope,
      insightsAuthRev: nextInsightsRev,
      grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
    };
  });
}

/**
 * Enforces the unified six-capability × F08 insights scope × host-role × surface-source × authority-mode
 * authorization matrix (`DATA-AND-CONTRACTS.md §3.3, §5.2`, `AC-F08-04`, `F08-04`).
 */
export function authorizeInsightsOperation(
  actor: InsightsActorContext,
  operation: InsightsProtectedOperation,
  options?: {
    readonly targetPartitionId?: string;
    readonly expectedMode?: AuthorityMode;
    readonly surfaceSource?: InsightsSurfaceSourceRole | unknown;
    readonly ledgerStableAccountId?: string | null;
    readonly userConfirmed?: boolean;
    readonly dualEndPreviewConfirmed?: boolean;
    readonly requiresSendRefCard?: boolean;
    readonly requiredBusinessCapability?: 'write_bookmarks' | 'write_footprints' | 'import_delete';
  },
):
  | { readonly ok: true; readonly effectiveScope: 'local' | 'view' | 'participate' }
  | {
      readonly ok: false;
      readonly code:
        | 'UNPAIRED'
        | 'FORBIDDEN'
        | 'CONFIRMATION_REQUIRED'
        | 'PARTITION_MISMATCH'
        | 'ACCOUNT_ID_CONFLICT';
      readonly reason: string;
    } {
  if (
    !isPlainStringKeyObject(actor) ||
    (actor.kind !== 'local_trusted' && actor.kind !== 'paired_profile')
  ) {
    return { ok: false, code: 'FORBIDDEN', reason: 'invalid_actor_context' };
  }

  // Cross-endpoint paired profiles only exist on SHARED_SQLITE Core and can never claim desktop-only host roles
  if (actor.kind === 'paired_profile') {
    if (options?.expectedMode === 'EXT_IDB') {
      return {
        ok: false,
        code: 'FORBIDDEN',
        reason: 'paired_profile_not_valid_on_standalone_ext_idb',
      };
    }
    if (
      actor.hostRole === 'palette' ||
      actor.hostRole === 'desktop_main_reference' ||
      actor.hostRole === 'device_settings'
    ) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        reason: 'paired_profile_cannot_claim_desktop_host_role',
      };
    }
  } else if (options?.expectedMode === 'EXT_IDB') {
    if (actor.hostRole === 'palette' || actor.hostRole === 'desktop_main_reference') {
      return {
        ok: false,
        code: 'FORBIDDEN',
        reason: 'desktop_host_role_not_valid_on_ext_idb',
      };
    }
  }

  // 1. Host-role & surface-source least-privilege boundaries
  switch (operation) {
    case 'view_summary':
      if (actor.hostRole !== 'workbench') {
        return { ok: false, code: 'FORBIDDEN', reason: 'summary_restricted_to_workbench' };
      }
      break;
    case 'view_device_storage':
      if (
        actor.kind !== 'local_trusted' ||
        (actor.hostRole !== 'device_settings' && actor.hostRole !== 'workbench') ||
        actor.hasDeviceAdminAccess !== true
      ) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          reason: 'device_storage_restricted_to_local_device_admin',
        };
      }
      return { ok: true, effectiveScope: 'local' };
    case 'accumulate_surface': {
      if (
        actor.hostRole !== 'extension_feed' &&
        actor.hostRole !== 'workbench' &&
        actor.hostRole !== 'palette' &&
        actor.hostRole !== 'reminder_host' &&
        actor.hostRole !== 'desktop_main_reference'
      ) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          reason: 'role_cannot_accumulate_surface_insights',
        };
      }
      if (options?.surfaceSource !== undefined) {
        if (!isValidInsightsSurfaceSourceRole(options.surfaceSource)) {
          return { ok: false, code: 'FORBIDDEN', reason: 'unrecognized_surface_source' };
        }
        const policy = INSIGHTS_SURFACE_SOURCE_POLICIES[options.surfaceSource];
        if (actor.hostRole !== policy.requiredHostRole) {
          return {
            ok: false,
            code: 'FORBIDDEN',
            reason: `host_role_source_mismatch:${actor.hostRole}!=${options.surfaceSource}`,
          };
        }
        if (
          options.expectedMode !== undefined &&
          !policy.allowedModes.includes(options.expectedMode)
        ) {
          return {
            ok: false,
            code: 'FORBIDDEN',
            reason: `surface_source_not_allowed_in_mode:${options.surfaceSource}@${options.expectedMode}`,
          };
        }
        if (policy.endpointOrigin === 'desktop') {
          if (actor.kind !== 'local_trusted') {
            return {
              ok: false,
              code: 'FORBIDDEN',
              reason: 'desktop_surface_source_requires_local_trusted_desktop_host',
            };
          }
        } else {
          // Extension-origin surface source ('extension_feed', 'extension_workbench', 'extension_reminder_host')
          if (options.surfaceSource === 'extension_reminder_host' && actor.kind !== 'local_trusted') {
            return {
              ok: false,
              code: 'FORBIDDEN',
              reason: 'extension_reminder_host_restricted_to_standalone_ext_idb',
            };
          }
          if (options.expectedMode === 'SHARED_SQLITE' && actor.kind !== 'paired_profile') {
            return {
              ok: false,
              code: 'FORBIDDEN',
              reason: 'extension_surface_on_shared_sqlite_requires_paired_profile_grant',
            };
          }
          if (options.expectedMode === 'EXT_IDB' && actor.kind !== 'local_trusted') {
            return {
              ok: false,
              code: 'FORBIDDEN',
              reason: 'extension_surface_on_ext_idb_requires_local_trusted_host',
            };
          }
        }
      } else if (
        options?.expectedMode === 'SHARED_SQLITE' &&
        actor.kind === 'local_trusted' &&
        actor.hostRole === 'extension_feed'
      ) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          reason: 'extension_feed_on_shared_sqlite_requires_paired_profile_grant',
        };
      }
      break;
    }
    case 'accumulate_business':
      if (actor.hostRole !== 'authority_tx') {
        return {
          ok: false,
          code: 'FORBIDDEN',
          reason: 'business_insights_restricted_to_authority_tx',
        };
      }
      break;
    case 'set_enabled':
      if (actor.hostRole !== 'workbench') {
        return { ok: false, code: 'FORBIDDEN', reason: 'set_enabled_restricted_to_workbench' };
      }
      break;
    case 'clear_history':
      if (actor.hostRole !== 'workbench') {
        return { ok: false, code: 'FORBIDDEN', reason: 'clear_restricted_to_workbench' };
      }
      if (options?.userConfirmed !== true) {
        return {
          ok: false,
          code: 'CONFIRMATION_REQUIRED',
          reason: 'explicit_user_clear_confirmation_required',
        };
      }
      break;
    case 'migrate_with_insights':
      if (actor.hostRole !== 'migration_coordinator') {
        return {
          ok: false,
          code: 'FORBIDDEN',
          reason: 'migration_restricted_to_coordinator',
        };
      }
      if (options?.dualEndPreviewConfirmed !== true) {
        return {
          ok: false,
          code: 'CONFIRMATION_REQUIRED',
          reason: 'dual_end_migration_preview_confirmation_required',
        };
      }
      break;
  }

  if (actor.kind === 'local_trusted') {
    return { ok: true, effectiveScope: 'local' };
  }

  // 2. Paired profile token, partition, account identity, capability, and F08 scope intersection
  if (
    options?.targetPartitionId !== undefined &&
    actor.token.partitionId !== options.targetPartitionId
  ) {
    return {
      ok: false,
      code: 'PARTITION_MISMATCH',
      reason: 'token_partition_mismatch',
    };
  }

  const baseGrants = actor.grants.map(g => g.grant);
  const readCheck = verifyPairingAccess(baseGrants, actor.token, 'read_search');
  if (!readCheck.ok) {
    const matchedGrant = actor.grants.find(g => g.grant.pairingId === actor.token.pairingId);
    if (!matchedGrant || matchedGrant.grant.revokedAtMs !== null) {
      return { ok: false, code: 'UNPAIRED', reason: readCheck.error };
    }
    return { ok: false, code: 'FORBIDDEN', reason: readCheck.error };
  }

  const record = actor.grants.find(g => g.grant.pairingId === actor.token.pairingId);
  if (!record || (record.insightsAuthRev ?? 0) !== actor.expectedInsightsAuthRev) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      reason: 'insights_auth_rev_mismatch',
    };
  }

  const ledgerAcct = options?.ledgerStableAccountId?.trim() || null;
  const grantAcct = record.grant.stableAccountId?.trim() || null;
  if (ledgerAcct !== null && grantAcct !== null && ledgerAcct !== grantAcct) {
    return {
      ok: false,
      code: 'ACCOUNT_ID_CONFLICT',
      reason: 'paired_grant_stable_account_id_conflict',
    };
  }

  const effectiveScope = resolveEffectivePairingInsightsScope(record);
  if (operation === 'view_summary') {
    if (effectiveScope !== 'view' && effectiveScope !== 'participate') {
      return { ok: false, code: 'FORBIDDEN', reason: 'insights_view_scope_not_granted' };
    }
    return { ok: true, effectiveScope };
  }

  if (effectiveScope !== 'participate') {
    return { ok: false, code: 'FORBIDDEN', reason: 'insights_participate_scope_required' };
  }

  const requiredCaps: PairingCapability[] = [];
  if (operation === 'accumulate_surface' && options?.requiresSendRefCard === true) {
    requiredCaps.push('send_ref_card');
  } else if (operation === 'accumulate_business') {
    if (!options?.requiredBusinessCapability) {
      return { ok: false, code: 'FORBIDDEN', reason: 'missing_required_business_capability' };
    }
    requiredCaps.push(options.requiredBusinessCapability);
  } else if (operation === 'set_enabled') {
    requiredCaps.push('manage_settings');
  } else if (operation === 'clear_history') {
    requiredCaps.push('manage_settings', 'import_delete');
  } else if (operation === 'migrate_with_insights') {
    requiredCaps.push('import_delete');
  }

  for (const cap of requiredCaps) {
    if (!record.grant.capabilities.includes(cap)) {
      return { ok: false, code: 'FORBIDDEN', reason: `missing_capability:${cap}` };
    }
  }

  return { ok: true, effectiveScope: 'participate' };
}

/**
 * Applies `store.insightsSetEnabled` (`F08-INSIGHTS.md §6.2`, `DATA-AND-CONTRACTS.md §5.2`, `AC-F08-05`, `F08-05`):
 * - Uses explicit boolean target (never toggle); same value is a no-op without bumping `insightsRev`.
 * - Conditional on `expectedInsightsRev` with single-slot `lastAdminReceipt` replay deduplication.
 * - Mid-day pause/resume preserves existing recorded counts on `todayDate` and marks recorded groups `'partial'`.
 */
export function applyInsightsSetEnabled(input: {
  readonly ledger: AuthorityLedgerRecord | null | undefined;
  readonly expectedMode: AuthorityMode;
  readonly state: InsightsPartitionState;
  readonly buckets: readonly InsightsPartitionDailyBucket[];
  readonly actor: InsightsActorContext;
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly expectedInsightsRev: number;
  readonly enabled: boolean;
  readonly mutationId: string;
  readonly nowMs: number;
}):
  | {
      readonly ok: true;
      readonly replayed: boolean;
      readonly unchanged: boolean;
      readonly state: InsightsPartitionState;
      readonly buckets: readonly InsightsPartitionDailyBucket[];
    }
  | {
      readonly ok: false;
      readonly code: InsightsGovernanceErrorCode;
      readonly reason: string;
      readonly outcomeUnconfirmed?: boolean;
      readonly currentInsightsEnabled?: boolean;
      readonly currentInsightsRev?: number;
      readonly actualAuthorityEpoch?: number;
      readonly offendingKey?: string;
    } {
  const envCheck = validateStrictObjectKeys(input, ALLOWED_SET_ENABLED_INPUT_KEYS);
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
  if (gate.ledger.partitionId !== input.partitionId || input.state.partitionId !== input.partitionId) {
    return { ok: false, code: 'PARTITION_MISMATCH', reason: 'state_or_ledger_partition_mismatch' };
  }
  if (input.state.formatVersion !== INSIGHTS_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT_VERSION',
      reason: 'unsupported_insights_format_version',
    };
  }

  const auth = authorizeInsightsOperation(input.actor, 'set_enabled', {
    targetPartitionId: input.partitionId,
    expectedMode: input.expectedMode,
    ledgerStableAccountId: gate.ledger.stableAccountId,
  });
  if (!auth.ok) {
    return auth;
  }

  if (typeof input.enabled !== 'boolean') {
    return { ok: false, code: 'INVALID_INPUT', reason: 'boolean_enabled_required' };
  }
  if (!isValidInsightsMutationId(input.mutationId)) {
    return { ok: false, code: 'INVALID_MUTATION_ID', reason: 'invalid_mutation_id' };
  }
  if (!isNonNegativeSafeInteger(input.expectedInsightsRev) || input.expectedInsightsRev < 1) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid_expected_insights_rev' };
  }

  const todayRes = resolveInsightsLocalDate(input.nowMs, input.state.insightsTimeZone);
  if (!todayRes.ok) {
    return { ok: false, code: todayRes.code, reason: todayRes.reason };
  }

  const lastReceipt = input.state.lastAdminReceipt;
  if (lastReceipt && lastReceipt.mutationId === input.mutationId) {
    if (
      lastReceipt.operation !== 'set_enabled' ||
      lastReceipt.targetEnabled !== input.enabled ||
      input.expectedInsightsRev !== lastReceipt.resultingRev - 1
    ) {
      return {
        ok: false,
        code: 'MUTATION_ID_CONFLICT',
        reason: 'same_mutation_id_with_different_parameters',
      };
    }
    if (
      input.state.insightsRev === lastReceipt.resultingRev &&
      input.state.insightsEnabled === input.enabled
    ) {
      return {
        ok: true,
        replayed: true,
        unchanged: false,
        state: input.state,
        buckets: input.buckets,
      };
    }
    return {
      ok: false,
      code: 'INSIGHTS_REV_CONFLICT',
      reason: 'request_superseded_by_newer_insights_rev',
      outcomeUnconfirmed: true,
      currentInsightsEnabled: input.state.insightsEnabled,
      currentInsightsRev: input.state.insightsRev,
    };
  }

  if (input.expectedInsightsRev !== input.state.insightsRev) {
    return {
      ok: false,
      code: 'INSIGHTS_REV_CONFLICT',
      reason: 'expected_insights_rev_mismatch',
      outcomeUnconfirmed: input.expectedInsightsRev < input.state.insightsRev,
      currentInsightsEnabled: input.state.insightsEnabled,
      currentInsightsRev: input.state.insightsRev,
    };
  }

  if (input.enabled === input.state.insightsEnabled) {
    return {
      ok: true,
      replayed: false,
      unchanged: true,
      state: input.state,
      buckets: input.buckets,
    };
  }

  const nextRev = input.state.insightsRev + 1;
  const updatedBuckets = input.buckets.map(bucket => {
    if (bucket.partitionId !== input.partitionId || bucket.localDate !== todayRes.localDate) {
      return bucket;
    }
    const degradedCoverage: Partial<Record<InsightsMetricGroup, InsightsCoverageState>> = {};
    for (const group of INSIGHTS_METRIC_GROUPS) {
      const existingCov = bucket.groupCoverage[group];
      if (existingCov === 'observed' || existingCov === 'partial') {
        degradedCoverage[group] = degradeDayCoverageOnGap(existingCov, true);
      }
    }
    return {
      ...bucket,
      groupCoverage: degradedCoverage,
    };
  });

  return {
    ok: true,
    replayed: false,
    unchanged: false,
    state: {
      ...input.state,
      insightsEnabled: input.enabled,
      insightsRev: nextRev,
      lastAdminReceipt: {
        mutationId: input.mutationId,
        operation: 'set_enabled',
        targetEnabled: input.enabled,
        resultingRev: nextRev,
      },
    },
    buckets: updatedBuckets,
  };
}

/**
 * Applies `store.insightsClear` (`F08-INSIGHTS.md §4.1, §6.2`, `DATA-AND-CONTRACTS.md §5.2, §5.3`, `AC-F08-05`):
 * - Deletes ONLY `targetPartitionId` daily buckets & coverage markers (leaves other partitions, `insightsEnabled`,
 *   bookmarks, footprints, and media untouched).
 * - Increments `insightsRev` so any pre-clear suspended batches are rejected on arrival.
 * - Replaying an already-committed `clear` with the same `mutationId` & `expectedInsightsRev` returns idempotently
 *   WITHOUT wiping buckets recorded after the clear at the new `insightsRev` (`AC-F08-05`).
 */
export function applyInsightsClear(input: {
  readonly ledger: AuthorityLedgerRecord | null | undefined;
  readonly expectedMode: AuthorityMode;
  readonly state: InsightsPartitionState;
  readonly buckets: readonly InsightsPartitionDailyBucket[];
  readonly actor: InsightsActorContext;
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly expectedInsightsRev: number;
  readonly mutationId: string;
  readonly userConfirmed: boolean;
}):
  | {
      readonly ok: true;
      readonly replayed: boolean;
      readonly removedBucketCount: number;
      readonly state: InsightsPartitionState;
      readonly buckets: readonly InsightsPartitionDailyBucket[];
    }
  | {
      readonly ok: false;
      readonly code: InsightsGovernanceErrorCode;
      readonly reason: string;
      readonly outcomeUnconfirmed?: boolean;
      readonly currentInsightsEnabled?: boolean;
      readonly currentInsightsRev?: number;
      readonly actualAuthorityEpoch?: number;
      readonly offendingKey?: string;
    } {
  const envCheck = validateStrictObjectKeys(input, ALLOWED_CLEAR_INPUT_KEYS);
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
  if (gate.ledger.partitionId !== input.partitionId || input.state.partitionId !== input.partitionId) {
    return { ok: false, code: 'PARTITION_MISMATCH', reason: 'state_or_ledger_partition_mismatch' };
  }
  if (input.state.formatVersion !== INSIGHTS_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT_VERSION',
      reason: 'unsupported_insights_format_version',
    };
  }

  const auth = authorizeInsightsOperation(input.actor, 'clear_history', {
    targetPartitionId: input.partitionId,
    expectedMode: input.expectedMode,
    ledgerStableAccountId: gate.ledger.stableAccountId,
    userConfirmed: input.userConfirmed,
  });
  if (!auth.ok) {
    return auth;
  }

  if (!isValidInsightsMutationId(input.mutationId)) {
    return { ok: false, code: 'INVALID_MUTATION_ID', reason: 'invalid_mutation_id' };
  }
  if (!isNonNegativeSafeInteger(input.expectedInsightsRev) || input.expectedInsightsRev < 1) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid_expected_insights_rev' };
  }

  const lastReceipt = input.state.lastAdminReceipt;
  if (lastReceipt && lastReceipt.mutationId === input.mutationId) {
    if (
      lastReceipt.operation !== 'clear' ||
      input.expectedInsightsRev !== lastReceipt.resultingRev - 1
    ) {
      return {
        ok: false,
        code: 'MUTATION_ID_CONFLICT',
        reason: 'same_mutation_id_with_different_parameters',
      };
    }
    if (input.state.insightsRev === lastReceipt.resultingRev) {
      return {
        ok: true,
        replayed: true,
        removedBucketCount: 0,
        state: input.state,
        buckets: input.buckets,
      };
    }
    return {
      ok: false,
      code: 'INSIGHTS_REV_CONFLICT',
      reason: 'request_superseded_by_newer_insights_rev',
      outcomeUnconfirmed: true,
      currentInsightsEnabled: input.state.insightsEnabled,
      currentInsightsRev: input.state.insightsRev,
    };
  }

  if (input.expectedInsightsRev !== input.state.insightsRev) {
    return {
      ok: false,
      code: 'INSIGHTS_REV_CONFLICT',
      reason: 'expected_insights_rev_mismatch',
      outcomeUnconfirmed: input.expectedInsightsRev < input.state.insightsRev,
      currentInsightsEnabled: input.state.insightsEnabled,
      currentInsightsRev: input.state.insightsRev,
    };
  }

  let removedBucketCount = 0;
  const remainingBuckets = input.buckets.filter(bucket => {
    if (bucket.partitionId === input.partitionId) {
      removedBucketCount++;
      return false;
    }
    return true;
  });

  const nextRev = input.state.insightsRev + 1;
  return {
    ok: true,
    replayed: false,
    removedBucketCount,
    state: {
      ...input.state,
      insightsRev: nextRev,
      lastAdminReceipt: {
        mutationId: input.mutationId,
        operation: 'clear',
        resultingRev: nextRev,
      },
    },
    buckets: remainingBuckets,
  };
}

/**
 * Read-only reconciliation after `TIMEOUT_UNCONFIRMED` on `setEnabled` or `clear` (`DATA-AND-CONTRACTS.md §5.2`, `AC-F08-05`).
 * Never mutates state or auto-replays stale mutations.
 */
export function reconcileInsightsAdminMutation(params: {
  readonly ledger: Pick<AuthorityLedgerRecord, 'partitionId' | 'authorityEpoch'>;
  readonly state: InsightsPartitionState;
  readonly query: {
    readonly partitionId: string;
    readonly expectedAuthorityEpoch: number;
    readonly expectedInsightsRev: number;
    readonly mutationId: string;
    readonly operation: 'set_enabled' | 'clear';
    readonly targetEnabled?: boolean;
  };
}): {
  readonly status:
    | 'confirmed_applied'
    | 'not_applied_at_expected_rev'
    | 'superseded_unconfirmed'
    | 'epoch_or_partition_changed'
    | 'parameter_conflict';
  readonly currentAuthorityEpoch: number;
  readonly currentInsightsRev: number;
  readonly currentInsightsEnabled: boolean;
} {
  if (
    params.ledger.partitionId !== params.query.partitionId ||
    params.state.partitionId !== params.query.partitionId ||
    params.ledger.authorityEpoch !== params.query.expectedAuthorityEpoch
  ) {
    return {
      status: 'epoch_or_partition_changed',
      currentAuthorityEpoch: params.ledger.authorityEpoch,
      currentInsightsRev: params.state.insightsRev,
      currentInsightsEnabled: params.state.insightsEnabled,
    };
  }

  const receipt = params.state.lastAdminReceipt;
  if (receipt && receipt.mutationId === params.query.mutationId) {
    const sameParams =
      receipt.operation === params.query.operation &&
      receipt.resultingRev === params.query.expectedInsightsRev + 1 &&
      (params.query.operation === 'clear' || receipt.targetEnabled === params.query.targetEnabled);
    if (!sameParams) {
      return {
        status: 'parameter_conflict',
        currentAuthorityEpoch: params.ledger.authorityEpoch,
        currentInsightsRev: params.state.insightsRev,
        currentInsightsEnabled: params.state.insightsEnabled,
      };
    }
    return {
      status:
        params.state.insightsRev === receipt.resultingRev
          ? 'confirmed_applied'
          : 'superseded_unconfirmed',
      currentAuthorityEpoch: params.ledger.authorityEpoch,
      currentInsightsRev: params.state.insightsRev,
      currentInsightsEnabled: params.state.insightsEnabled,
    };
  }

  if (params.state.insightsRev === params.query.expectedInsightsRev) {
    return {
      status: 'not_applied_at_expected_rev',
      currentAuthorityEpoch: params.ledger.authorityEpoch,
      currentInsightsRev: params.state.insightsRev,
      currentInsightsEnabled: params.state.insightsEnabled,
    };
  }

  return {
    status: 'superseded_unconfirmed',
    currentAuthorityEpoch: params.ledger.authorityEpoch,
    currentInsightsRev: params.state.insightsRev,
    currentInsightsEnabled: params.state.insightsEnabled,
  };
}

/**
 * Pre-freeze bidirectional migration capability negotiation (`DATA-AND-CONTRACTS.md §5.3.1–2`, `QUALITY-AND-RELEASE.md §5.2`).
 */
export function negotiateInsightsMigrationPreflight(params: {
  readonly direction: 'forward' | 'reverse';
  readonly includeInsights: boolean;
  readonly targetHasActiveAuthority: boolean;
  readonly initiatorProtocolVersions: readonly number[];
  readonly responderProtocolVersions: readonly number[] | null;
  readonly initiatorFormatVersions: readonly number[];
  readonly responderFormatVersions: readonly number[] | null;
  readonly actor: InsightsActorContext;
  readonly partitionId: string;
  readonly dualEndPreviewConfirmed: boolean;
  readonly sourceHasStoredInsights: boolean;
  readonly localSourceDisposalConfirmed: boolean;
  readonly sourceServesOtherActiveProfiles?: boolean;
}):
  | {
      readonly ok: true;
      readonly negotiatedProtocolVersion: number;
      readonly negotiatedFormatVersion: number;
      readonly effectiveIncludeInsights: boolean;
    }
  | {
      readonly ok: false;
      readonly code: 'PREFLIGHT_INCOMPATIBLE' | 'UNPAIRED' | 'FORBIDDEN' | 'CONFIRMATION_REQUIRED';
      readonly reason: string;
    } {
  if (!params.responderProtocolVersions || !params.responderFormatVersions) {
    return {
      ok: false,
      code: 'PREFLIGHT_INCOMPATIBLE',
      reason: 'peer_missing_explicit_insights_preflight_capability',
    };
  }
  if (
    !params.initiatorProtocolVersions.includes(INSIGHTS_MIGRATION_PROTOCOL_VERSION) ||
    !params.responderProtocolVersions.includes(INSIGHTS_MIGRATION_PROTOCOL_VERSION) ||
    !params.initiatorFormatVersions.includes(INSIGHTS_FORMAT_VERSION) ||
    !params.responderFormatVersions.includes(INSIGHTS_FORMAT_VERSION)
  ) {
    return {
      ok: false,
      code: 'PREFLIGHT_INCOMPATIBLE',
      reason: 'no_common_migration_protocol_or_insights_format_version',
    };
  }

  if (params.targetHasActiveAuthority && params.includeInsights) {
    return {
      ok: false,
      code: 'PREFLIGHT_INCOMPATIBLE',
      reason: 'active_shared_target_never_merges_source_insights',
    };
  }

  if (params.includeInsights) {
    const auth = authorizeInsightsOperation(params.actor, 'migrate_with_insights', {
      targetPartitionId: params.partitionId,
      dualEndPreviewConfirmed: params.dualEndPreviewConfirmed,
    });
    if (!auth.ok) {
      return {
        ok: false,
        code:
          auth.code === 'PARTITION_MISMATCH' || auth.code === 'ACCOUNT_ID_CONFLICT'
            ? 'FORBIDDEN'
            : auth.code,
        reason: auth.reason,
      };
    }
  } else if (params.sourceHasStoredInsights) {
    if (params.sourceServesOtherActiveProfiles === true) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        reason: 'cannot_dispose_active_shared_source_serving_other_profiles',
      };
    }
    if (!params.localSourceDisposalConfirmed) {
      return {
        ok: false,
        code: 'CONFIRMATION_REQUIRED',
        reason: 'business_only_migration_requires_local_source_disposal_confirmation',
      };
    }
  }

  return {
    ok: true,
    negotiatedProtocolVersion: INSIGHTS_MIGRATION_PROTOCOL_VERSION,
    negotiatedFormatVersion: INSIGHTS_FORMAT_VERSION,
    effectiveIncludeInsights: params.includeInsights,
  };
}

/**
 * Validates the F08 insights portion of a migration snapshot against the bound preflight session
 * (`DATA-AND-CONTRACTS.md §5.3.3`, `QUALITY-AND-RELEASE.md §5.2`).
 */
export function validateInsightsMigrationPayload(params: {
  readonly session: InsightsMigrationSessionDescriptor;
  readonly receivedSession: InsightsMigrationSessionDescriptor;
  readonly insightsPayload: unknown;
  readonly nowMs: number;
}):
  | {
      readonly ok: true;
      readonly payload: InsightsMigrationSnapshotPayload | null;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'MIGRATION_PAYLOAD_MISMATCH'
        | 'UNSUPPORTED_FORMAT_VERSION'
        | 'INVALID_TIME_ZONE'
        | 'INVALID_TIMESTAMP'
        | 'FORBIDDEN_CONTENT_FIELD'
        | 'INVALID_BUCKET_SHAPE';
      readonly reason: string;
    } {
  const { session, receivedSession } = params;
  if (
    session.migrationId !== receivedSession.migrationId ||
    session.protocolVersion !== receivedSession.protocolVersion ||
    session.direction !== receivedSession.direction ||
    session.formatVersion !== receivedSession.formatVersion ||
    session.includeInsights !== receivedSession.includeInsights ||
    session.targetHasActiveAuthority !== receivedSession.targetHasActiveAuthority ||
    session.pairingId !== receivedSession.pairingId ||
    session.partitionId !== receivedSession.partitionId ||
    session.authRev !== receivedSession.authRev ||
    session.insightsAuthRev !== receivedSession.insightsAuthRev ||
    session.fromEpoch !== receivedSession.fromEpoch
  ) {
    return {
      ok: false,
      code: 'MIGRATION_PAYLOAD_MISMATCH',
      reason: 'migration_session_descriptor_mismatch',
    };
  }

  if (!session.includeInsights || session.targetHasActiveAuthority) {
    if (params.insightsPayload !== undefined && params.insightsPayload !== null) {
      return {
        ok: false,
        code: 'MIGRATION_PAYLOAD_MISMATCH',
        reason: 'unexpected_insights_payload_when_excluded_or_joining_active_target',
      };
    }
    return { ok: true, payload: null };
  }

  if (!isPlainStringKeyObject(params.insightsPayload)) {
    return {
      ok: false,
      code: 'MIGRATION_PAYLOAD_MISMATCH',
      reason: 'missing_required_insights_payload',
    };
  }

  const allowedPayloadKeys = new Set(['formatVersion', 'settings', 'buckets']);
  for (const key of Object.keys(params.insightsPayload)) {
    if (!allowedPayloadKeys.has(key)) {
      if (key === 'lastAdminReceipt') {
        return {
          ok: false,
          code: 'MIGRATION_PAYLOAD_MISMATCH',
          reason: 'admin_receipt_must_not_be_transferred',
        };
      }
      const privacyCheck = inspectInsightsPayloadPrivacy({ [key]: params.insightsPayload[key] });
      if (!privacyCheck.ok) {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTENT_FIELD',
          reason: `forbidden_migration_field:${privacyCheck.offendingKey}`,
        };
      }
      return {
        ok: false,
        code: 'MIGRATION_PAYLOAD_MISMATCH',
        reason: `unexpected_migration_insights_field:${key}`,
      };
    }
  }

  if (params.insightsPayload.formatVersion !== INSIGHTS_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT_VERSION',
      reason: 'unsupported_migration_insights_format_version',
    };
  }

  if (!isPlainStringKeyObject(params.insightsPayload.settings)) {
    return {
      ok: false,
      code: 'MIGRATION_PAYLOAD_MISMATCH',
      reason: 'invalid_migration_insights_settings',
    };
  }
  const settingsObj = params.insightsPayload.settings;
  const allowedSettingsKeys = new Set(['insightsEnabled', 'insightsRev', 'insightsTimeZone']);
  for (const key of Object.keys(settingsObj)) {
    if (!allowedSettingsKeys.has(key)) {
      return {
        ok: false,
        code: 'MIGRATION_PAYLOAD_MISMATCH',
        reason: `unexpected_migration_settings_field:${key}`,
      };
    }
  }
  if (
    typeof settingsObj.insightsEnabled !== 'boolean' ||
    !isNonNegativeSafeInteger(settingsObj.insightsRev) ||
    settingsObj.insightsRev < 1 ||
    typeof settingsObj.insightsTimeZone !== 'string'
  ) {
    return {
      ok: false,
      code: 'MIGRATION_PAYLOAD_MISMATCH',
      reason: 'malformed_migration_settings_fields',
    };
  }

  const tzCheck = validateInsightsTimeZone(settingsObj.insightsTimeZone);
  if (!tzCheck.ok) {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: tzCheck.reason };
  }

  if (!Array.isArray(params.insightsPayload.buckets)) {
    return {
      ok: false,
      code: 'MIGRATION_PAYLOAD_MISMATCH',
      reason: 'migration_buckets_must_be_array',
    };
  }

  const seenDates = new Set<string>();
  const validatedBuckets: InsightsPartitionDailyBucket[] = [];
  for (const rawBucket of params.insightsPayload.buckets) {
    const bCheck = validateInsightsPartitionDailyBucket(rawBucket);
    if (!bCheck.ok) {
      return {
        ok: false,
        code: bCheck.code === 'FORBIDDEN_CONTENT_FIELD' ? 'FORBIDDEN_CONTENT_FIELD' : 'INVALID_BUCKET_SHAPE',
        reason: bCheck.reason,
      };
    }
    if (bCheck.bucket.partitionId !== session.partitionId) {
      return {
        ok: false,
        code: 'MIGRATION_PAYLOAD_MISMATCH',
        reason: 'cross_partition_bucket_in_migration_payload',
      };
    }
    if (seenDates.has(bCheck.bucket.localDate)) {
      return {
        ok: false,
        code: 'INVALID_BUCKET_SHAPE',
        reason: `duplicate_migration_bucket_date:${bCheck.bucket.localDate}`,
      };
    }
    seenDates.add(bCheck.bucket.localDate);
    validatedBuckets.push(bCheck.bucket);
  }

  const pruned = pruneInsightsDailyRecords({
    records: validatedBuckets,
    nowMs: params.nowMs,
    timeZone: tzCheck.timeZone,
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
      reason: 'migration_payload_contains_future_or_invalid_dates',
    };
  }

  return {
    ok: true,
    payload: {
      formatVersion: INSIGHTS_FORMAT_VERSION,
      settings: {
        insightsEnabled: settingsObj.insightsEnabled,
        insightsRev: settingsObj.insightsRev,
        insightsTimeZone: tzCheck.timeZone,
      },
      buckets: pruned.retained,
    },
  };
}

/**
 * Computes target partition insights state & buckets upon migration commit (`DATA-AND-CONTRACTS.md §5.3.4`, `AC-F08-06`):
 * - Joining an active shared partition preserves target state & buckets untouched (never adds source counts).
 * - New authority / reverse takeover with `includeInsights: true` replaces target with snapshot (preserving paused/enabled state, clearing `lastAdminReceipt`).
 * - Business-only takeover (`includeInsights: false`) initializes target with empty buckets and `insightsEnabled: false`.
 */
export function resolveInsightsMigrationCommit(params: {
  readonly session: InsightsMigrationSessionDescriptor;
  readonly validatedPayload: InsightsMigrationSnapshotPayload | null;
  readonly existingTargetState: InsightsPartitionState | null;
  readonly allTargetBuckets: readonly InsightsPartitionDailyBucket[];
  readonly targetLocalTimeZone: string;
}):
  | {
      readonly ok: true;
      readonly state: InsightsPartitionState;
      readonly buckets: readonly InsightsPartitionDailyBucket[];
    }
  | {
      readonly ok: false;
      readonly code: 'MIGRATION_PAYLOAD_MISMATCH' | 'INVALID_TIME_ZONE';
      readonly reason: string;
    } {
  const { session } = params;
  if (session.targetHasActiveAuthority) {
    if (!params.existingTargetState || params.validatedPayload !== null) {
      return {
        ok: false,
        code: 'MIGRATION_PAYLOAD_MISMATCH',
        reason: 'active_shared_target_requires_existing_state_and_null_insights_payload',
      };
    }
    return {
      ok: true,
      state: params.existingTargetState,
      buckets: params.allTargetBuckets,
    };
  }

  const otherPartitionBuckets = params.allTargetBuckets.filter(
    b => b.partitionId !== session.partitionId,
  );

  if (session.includeInsights) {
    if (!params.validatedPayload) {
      return {
        ok: false,
        code: 'MIGRATION_PAYLOAD_MISMATCH',
        reason: 'include_insights_commit_missing_validated_payload',
      };
    }
    return {
      ok: true,
      state: {
        partitionId: session.partitionId,
        insightsEnabled: params.validatedPayload.settings.insightsEnabled,
        insightsRev: params.validatedPayload.settings.insightsRev,
        insightsTimeZone: params.validatedPayload.settings.insightsTimeZone,
        formatVersion: INSIGHTS_FORMAT_VERSION,
        lastAdminReceipt: null,
      },
      buckets: [...otherPartitionBuckets, ...params.validatedPayload.buckets],
    };
  }

  const tzCheck = validateInsightsTimeZone(params.targetLocalTimeZone);
  if (!tzCheck.ok) {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: tzCheck.reason };
  }
  const nextRev = params.existingTargetState ? params.existingTargetState.insightsRev + 1 : INSIGHTS_INITIAL_REV;
  return {
    ok: true,
    state: {
      partitionId: session.partitionId,
      insightsEnabled: false,
      insightsRev: nextRev,
      insightsTimeZone: tzCheck.timeZone,
      formatVersion: INSIGHTS_FORMAT_VERSION,
      lastAdminReceipt: null,
    },
    buckets: otherPartitionBuckets,
  };
}

/**
 * Determines whether the former source store is allowed to delete its local insights & admin receipt
 * after migration commit (`DATA-AND-CONTRACTS.md §5.3.3–6`, `QUALITY-AND-RELEASE.md §5.2`).
 * Rejects generic legacy `{ ok: true }` responses that lack explicit session & mode confirmation.
 */
export function canCleanSourceInsightsAfterMigration(params: {
  readonly session: InsightsMigrationSessionDescriptor;
  readonly sourceServesOtherActiveProfiles: boolean;
  readonly localDisposalConfirmed: boolean;
  readonly commitReceipt: {
    readonly ok: boolean;
    readonly migrationId?: string;
    readonly direction?: 'forward' | 'reverse';
    readonly partitionId?: string;
    readonly fromEpoch?: number;
    readonly toEpoch?: number;
    readonly includeInsightsConfirmed?: boolean;
    readonly formatVersionConfirmed?: number;
    readonly insightsChecksumVerified?: boolean;
    readonly insightsWriteCommitted?: boolean;
    readonly businessOnlyTakeoverConfirmed?: boolean;
  } | null;
}): boolean {
  if (params.sourceServesOtherActiveProfiles) {
    return false;
  }
  const r = params.commitReceipt;
  if (
    !r ||
    r.ok !== true ||
    r.migrationId !== params.session.migrationId ||
    r.direction !== params.session.direction ||
    r.partitionId !== params.session.partitionId ||
    r.fromEpoch !== params.session.fromEpoch ||
    !isNonNegativeSafeInteger(r.toEpoch) ||
    r.toEpoch <= params.session.fromEpoch ||
    r.includeInsightsConfirmed !== params.session.includeInsights
  ) {
    return false;
  }
  if (params.session.includeInsights) {
    return (
      r.formatVersionConfirmed === params.session.formatVersion &&
      r.insightsChecksumVerified === true &&
      r.insightsWriteCommitted === true
    );
  }
  return params.localDisposalConfirmed && r.businessOnlyTakeoverConfirmed === true;
}
