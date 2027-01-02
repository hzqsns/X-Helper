import { localHistoryBuild } from '../../../messaging/registry';
import {
  isValidPartitionId,
  isValidRecallAccountId,
  type AuthorityLedgerRecord,
  type AuthorityMode,
  type StoredBookmarkRecord,
} from '@xh/contracts';
import {
  INSIGHTS_FORMAT_VERSION,
  INSIGHTS_INITIAL_REV,
  accumulateInsightsAuthorityDeltaIsolated,
  applyInsightsClear,
  applyInsightsSetEnabled,
  createInsightsPartitionState,
  deriveBookmarkCreatedInsightsDelta,
  deriveBookmarkMarkedReadInsightsDelta,
  handleOf,
  isPlainStringKeyObject,
  isValidInsightsMutationId,
  isValidInsightsTimestamp,
  isValidInsightsWindowDays,
  pruneInsightsDailyRecords,
  queryPartitionInsightsHistory,
  validateInsightsPartitionDailyBucket,
  validateInsightsTimeZone,
  validateStrictObjectKeys,
  type HistoryCommand,
  type HistoryReply,
  type HistoryReport,
  type InsightsAdminReceipt,
  type InsightsAggregationErrorCode,
  type InsightsAuthorityDeltas,
  type InsightsGovernanceErrorCode,
  type InsightsMetricCode,
  type InsightsPartitionDailyBucket,
  type InsightsPartitionHistoryQueryReport,
  type InsightsPartitionState,
} from '@xh/domain';
import type { InsightsErrorCode } from '../../../messaging/registry';
import {
  INSIGHTS_ACCEPTANCE_KEY_PREFIX,
  INSIGHTS_ACCEPTANCE_TABLE,
  hasCorruptRecallField,
  isInsightsHistoryAcceptanceEnabled,
  type InsightsHistoryAcceptanceOptions,
} from './idb-backend';
import type { ExtensionDbBackend, ExtensionStoreSnapshot } from './repositories';

export type InsightsHistoryReplyCode = InsightsErrorCode | 'REV_CONFLICT' | 'UNAVAILABLE';

export interface InsightsHistoryContext {
  readonly viewer: string;
  readonly verifiedAccountId?: string;
  readonly nowMs: number;
  readonly timeZone: string;
}

interface StoredAcceptanceInsightsMeta {
  readonly partitionId: string;
  readonly boundAuthorityEpoch: number;
  readonly insightsEnabled: boolean;
  readonly insightsRev: number;
  readonly insightsTimeZone: string;
  readonly formatVersion: number;
  readonly lastAdminReceipt: InsightsAdminReceipt | null;
}

interface StoredAcceptanceInsightsSeal {
  readonly partitionId: string;
  readonly sealedAtEpoch: number;
}

const ACCEPTANCE_HISTORY_METRICS: readonly InsightsMetricCode[] = [
  'bookmarks_added_count',
  'rereads_completed_count',
];

const ALLOWED_HISTORY_COMMAND_KEYS: ReadonlySet<string> = new Set([
  'partitionId',
  'authorityEpoch',
  'querySeq',
  'windowDays',
  'op',
  'expectedRev',
  'enabled',
  'mutationId',
]);

const ALLOWED_HISTORY_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  'viewer',
  'verifiedAccountId',
  'nowMs',
  'timeZone',
]);

const ALLOWED_STORED_META_KEYS: ReadonlySet<string> = new Set([
  'partitionId',
  'boundAuthorityEpoch',
  'insightsEnabled',
  'insightsRev',
  'insightsTimeZone',
  'formatVersion',
  'lastAdminReceipt',
]);

const ALLOWED_STORED_SEAL_KEYS: ReadonlySet<string> = new Set([
  'partitionId',
  'sealedAtEpoch',
]);

const DAY_KEY_SUFFIX_PATTERN = /^(\d+):(\d{4}-\d{2}-\d{2})$/;

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isKnownAuthorityMode(value: unknown): value is AuthorityMode {
  return value === 'EXT_IDB' || value === 'SHARED_SQLITE';
}

function partitionPrefix(partitionId: string): string {
  return `${INSIGHTS_ACCEPTANCE_KEY_PREFIX}${partitionId}:`;
}

function partitionSealKey(partitionId: string): string {
  return `${partitionPrefix(partitionId)}sealed`;
}

function partitionMetaKey(partitionId: string): string {
  return `${partitionPrefix(partitionId)}meta`;
}

function partitionDayPrefix(partitionId: string): string {
  return `${partitionPrefix(partitionId)}day:`;
}

function partitionDayKey(
  partitionId: string,
  authorityEpoch: number,
  localDate: string,
): string {
  return `${partitionDayPrefix(partitionId)}${String(authorityEpoch)}:${localDate}`;
}

export function resolveDefaultLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
  } catch {
    return '';
  }
}

function mapDomainErrorToReplyCode(
  code: InsightsAggregationErrorCode | InsightsGovernanceErrorCode,
): InsightsHistoryReplyCode {
  switch (code) {
    case 'INSIGHTS_REV_CONFLICT':
    case 'STALE_INSIGHTS_REV':
      return 'REV_CONFLICT';
    case 'PARTITION_REQUIRED':
      return 'PARTITION_REQUIRED';
    case 'INVALID_PARTITION':
      return 'INVALID_PARTITION';
    case 'EPOCH_MISMATCH':
      return 'EPOCH_MISMATCH';
    case 'MIGRATION_FROZEN':
      return 'MIGRATION_FROZEN';
    case 'FROZEN_SEALED_BACKUP':
      return 'SHARED_DESKTOP_ONLY';
    case 'UNMIGRATED_PARTITION':
      return 'UNAVAILABLE';
    case 'INVALID_TIME_ZONE':
      return 'INVALID_TIME_ZONE';
    case 'FORBIDDEN':
    case 'UNPAIRED':
    case 'ACCOUNT_ID_CONFLICT':
    case 'PARTITION_MISMATCH':
    case 'UNBOUND_PARTITION':
    case 'HANDLE_SESSION_EXPIRED':
      return 'FORBIDDEN';
    case 'STALE_CONTEXT_VERSION':
    case 'IDENTITY_UNCERTAIN':
      return 'STALE_CONTEXT';
    case 'INVALID_INPUT':
    case 'INVALID_WINDOW_DAYS':
    case 'INVALID_MUTATION_ID':
    case 'MUTATION_ID_CONFLICT':
    case 'CONFIRMATION_REQUIRED':
    case 'INVALID_PAYLOAD_SHAPE':
    case 'FORBIDDEN_CONTENT_FIELD':
    case 'INVALID_GRANULARITY':
      return 'INVALID_INPUT';
    default:
      return 'STORAGE_ERROR';
  }
}

function failReply(code: InsightsHistoryReplyCode): HistoryReply {
  return { ok: false, code };
}

function toHistoryReport(raw: InsightsPartitionHistoryQueryReport): HistoryReport {
  return {
    partitionId: raw.partitionId,
    authorityEpoch: raw.authorityEpoch,
    querySeq: raw.querySeq,
    insightsEnabled: raw.insightsEnabled,
    insightsRev: raw.insightsRev,
    insightsTimeZone: raw.insightsTimeZone,
    windowDays: raw.windowDays,
    metrics: raw.metrics,
    searchZeroResultRate: raw.searchZeroResultRate,
  };
}

function isValidStoredSeal(
  raw: unknown,
  expectedPartitionId: string,
): raw is StoredAcceptanceInsightsSeal {
  if (!validateStrictObjectKeys(raw, ALLOWED_STORED_SEAL_KEYS).ok) {
    return false;
  }
  if (!isPlainStringKeyObject(raw)) {
    return false;
  }
  return raw.partitionId === expectedPartitionId && isPositiveSafeInt(raw.sealedAtEpoch);
}

type ParsedMetaResult =
  | { readonly status: 'ok'; readonly state: InsightsPartitionState }
  | { readonly status: 'error'; readonly code: 'INVALID_TIME_ZONE' | 'STORAGE_ERROR' };

function parseStoredMeta(
  raw: unknown,
  expectedPartitionId: string,
  expectedAuthorityEpoch: number,
): ParsedMetaResult {
  if (!validateStrictObjectKeys(raw, ALLOWED_STORED_META_KEYS).ok || !isPlainStringKeyObject(raw)) {
    return { status: 'error', code: 'STORAGE_ERROR' };
  }
  if (
    raw.partitionId !== expectedPartitionId ||
    !isPositiveSafeInt(raw.boundAuthorityEpoch) ||
    raw.boundAuthorityEpoch !== expectedAuthorityEpoch ||
    typeof raw.insightsEnabled !== 'boolean' ||
    !isPositiveSafeInt(raw.insightsRev) ||
    typeof raw.formatVersion !== 'number' ||
    !Number.isSafeInteger(raw.formatVersion) ||
    typeof raw.insightsTimeZone !== 'string'
  ) {
    return { status: 'error', code: 'STORAGE_ERROR' };
  }
  if (!validateInsightsTimeZone(raw.insightsTimeZone).ok) {
    return { status: 'error', code: 'INVALID_TIME_ZONE' };
  }
  if (raw.formatVersion !== INSIGHTS_FORMAT_VERSION) {
    return { status: 'error', code: 'STORAGE_ERROR' };
  }
  const rawReceipt = raw.lastAdminReceipt;
  if (rawReceipt !== null && !isPlainStringKeyObject(rawReceipt)) {
    return { status: 'error', code: 'STORAGE_ERROR' };
  }
  const created = createInsightsPartitionState({
    partitionId: expectedPartitionId,
    timeZone: raw.insightsTimeZone,
    enabled: raw.insightsEnabled,
    insightsRev: raw.insightsRev,
    formatVersion: raw.formatVersion,
    lastAdminReceipt: rawReceipt as InsightsAdminReceipt | null,
  });
  if (!created.ok) {
    return {
      status: 'error',
      code: created.code === 'INVALID_TIME_ZONE' ? 'INVALID_TIME_ZONE' : 'STORAGE_ERROR',
    };
  }
  return { status: 'ok', state: created.state };
}

/** The live card shares the bound partition's calendar, independent of the recording switch. */
export function readInsightsTimeZone(
  snapshot: Readonly<ExtensionStoreSnapshot>,
  partitionId: string,
  authorityEpoch: number,
  initialTimeZone: string,
): { ok: true; timeZone: string } | { ok: false; code: 'INVALID_TIME_ZONE' | 'STORAGE_ERROR' } {
  const kv = snapshot.insightsAcceptance;
  const key = partitionMetaKey(partitionId);
  if (kv?.has(partitionSealKey(partitionId))) return { ok: false, code: 'STORAGE_ERROR' };
  // No settings yet (including a pre-history library): reading the live card never opts in.
  if (!kv?.has(key)) return { ok: true, timeZone: initialTimeZone };
  const result = parseStoredMeta(kv.get(key), partitionId, authorityEpoch);
  return result.status === 'ok'
    ? { ok: true, timeZone: result.state.insightsTimeZone }
    : { ok: false, code: result.code };
}

type InspectedPartitionAcceptance =
  | {
      readonly status: 'ready';
      readonly state: InsightsPartitionState | null;
      readonly buckets: readonly InsightsPartitionDailyBucket[];
      readonly corruptBucketsPresent: boolean;
    }
  | { readonly status: 'sealed' }
  | { readonly status: 'error'; readonly code: 'INVALID_TIME_ZONE' | 'STORAGE_ERROR' };

function inspectPartitionAcceptanceStorage(
  kv: ReadonlyMap<string, unknown> | undefined,
  partitionId: string,
  expectedAuthorityEpoch: number,
  options?: { readonly tolerateCorruptBuckets?: boolean },
): InspectedPartitionAcceptance {
  if (!kv || kv.size === 0) {
    return {
      status: 'ready',
      state: null,
      buckets: [],
      corruptBucketsPresent: false,
    };
  }

  const prefix = partitionPrefix(partitionId);
  const sealKey = partitionSealKey(partitionId);
  const metaKey = partitionMetaKey(partitionId);
  const dayPrefix = partitionDayPrefix(partitionId);

  if (kv.has(sealKey)) {
    const rawSeal = kv.get(sealKey);
    if (!isValidStoredSeal(rawSeal, partitionId)) {
      return { status: 'error', code: 'STORAGE_ERROR' };
    }
    return { status: 'sealed' };
  }

  let parsedState: InsightsPartitionState | null = null;
  if (kv.has(metaKey)) {
    const metaRes = parseStoredMeta(kv.get(metaKey), partitionId, expectedAuthorityEpoch);
    if (metaRes.status === 'error') {
      return metaRes;
    }
    parsedState = metaRes.state;
  }

  const buckets: InsightsPartitionDailyBucket[] = [];
  const seenDates = new Set<string>();
  let corruptBucketsPresent = false;

  for (const [key, rawVal] of kv.entries()) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    if (key === metaKey) {
      continue;
    }
    if (!key.startsWith(dayPrefix)) {
      return { status: 'error', code: 'STORAGE_ERROR' };
    }
    if (parsedState === null) {
      return { status: 'error', code: 'STORAGE_ERROR' };
    }
    const suffix = key.slice(dayPrefix.length);
    const match = DAY_KEY_SUFFIX_PATTERN.exec(suffix);
    if (!match) {
      if (options?.tolerateCorruptBuckets === true) {
        corruptBucketsPresent = true;
        continue;
      }
      return { status: 'error', code: 'STORAGE_ERROR' };
    }
    const keyEpoch = Number(match[1]);
    const keyDate = match[2]!;
    if (keyEpoch !== expectedAuthorityEpoch || seenDates.has(keyDate)) {
      if (options?.tolerateCorruptBuckets === true) {
        corruptBucketsPresent = true;
        continue;
      }
      return { status: 'error', code: 'STORAGE_ERROR' };
    }
    const validated = validateInsightsPartitionDailyBucket(rawVal);
    if (
      !validated.ok ||
      validated.bucket.partitionId !== partitionId ||
      validated.bucket.localDate !== keyDate
    ) {
      if (options?.tolerateCorruptBuckets === true) {
        corruptBucketsPresent = true;
        continue;
      }
      return { status: 'error', code: 'STORAGE_ERROR' };
    }
    seenDates.add(keyDate);
    buckets.push(validated.bucket);
  }

  buckets.sort((a, b) =>
    a.localDate < b.localDate ? -1 : a.localDate > b.localDate ? 1 : 0,
  );

  return {
    status: 'ready',
    state: parsedState,
    buckets,
    corruptBucketsPresent,
  };
}

function writePartitionStateAndBuckets(
  kv: Map<string, unknown>,
  partitionId: string,
  authorityEpoch: number,
  state: InsightsPartitionState,
  retainedBuckets: readonly InsightsPartitionDailyBucket[],
): void {
  const metaRecord: StoredAcceptanceInsightsMeta = {
    partitionId,
    boundAuthorityEpoch: authorityEpoch,
    insightsEnabled: state.insightsEnabled,
    insightsRev: state.insightsRev,
    insightsTimeZone: state.insightsTimeZone,
    formatVersion: state.formatVersion,
    lastAdminReceipt: state.lastAdminReceipt,
  };
  kv.set(partitionMetaKey(partitionId), metaRecord);

  const dayPrefix = partitionDayPrefix(partitionId);
  const targetKeys = new Map<string, InsightsPartitionDailyBucket>();
  for (const bucket of retainedBuckets) {
    if (bucket.partitionId !== partitionId) {
      continue;
    }
    targetKeys.set(partitionDayKey(partitionId, authorityEpoch, bucket.localDate), bucket);
  }

  for (const existingKey of [...kv.keys()]) {
    if (existingKey.startsWith(dayPrefix) && !targetKeys.has(existingKey)) {
      kv.delete(existingKey);
    }
  }
  for (const [dayKey, bucket] of targetKeys.entries()) {
    kv.set(dayKey, bucket);
  }
}

function matchesBoundOwner(ledger: AuthorityLedgerRecord, accountId?: string): boolean {
  return !!accountId && isValidRecallAccountId(accountId) &&
    ledger.stableAccountId === accountId &&
    (!ledger.recall?.ownerAccountId || ledger.recall.ownerAccountId === accountId);
}

export function checkLedgerAndViewerGate(
  ledger: AuthorityLedgerRecord | null | undefined,
  partitionId: string,
  expectedAuthorityEpoch: number,
  cleanViewer: string,
  verifiedAccountId: string | undefined,
): InsightsHistoryReplyCode | null {
  if (!ledger) {
    return 'INVALID_PARTITION';
  }
  if (
    !isValidPartitionId(ledger.partitionId) ||
    ledger.partitionId !== partitionId ||
    !isKnownAuthorityMode(ledger.mode) ||
    !isPositiveSafeInt(ledger.authorityEpoch) ||
    hasCorruptRecallField(ledger) ||
    (ledger.stableAccountId !== null &&
      ledger.stableAccountId !== undefined &&
      !isValidRecallAccountId(ledger.stableAccountId))
  ) {
    return 'STORAGE_ERROR';
  }
  // This isolated build only accepts a pre-bound stable owner. Never synthesize
  // an ephemeral handle confirmation from the selected partition or tab.
  if (!matchesBoundOwner(ledger, verifiedAccountId) || ledger.displayHandle !== cleanViewer) {
    return 'FORBIDDEN';
  }
  if (ledger.migrationPhase !== 'IDLE') {
    return 'MIGRATION_FROZEN';
  }
  if (ledger.mode === 'SHARED_SQLITE') {
    return 'SHARED_DESKTOP_ONLY';
  }
  if (ledger.authorityEpoch !== expectedAuthorityEpoch) {
    return 'EPOCH_MISMATCH';
  }
  return null;
}

/** Housekeeping within an already authorized local write. Never copy stats into a migration. */
export function expireLocalHistoryInTx(
  snapshot: ExtensionStoreSnapshot,
  ledger: AuthorityLedgerRecord,
  nowMs: number,
): void {
  const kv = snapshot.insightsAcceptance;
  if (!kv?.size || ledger.mode !== 'EXT_IDB' || ledger.migrationPhase !== 'IDLE') return;
  try {
    const inspected = inspectPartitionAcceptanceStorage(kv, ledger.partitionId, ledger.authorityEpoch);
    if (inspected.status !== 'ready' || !inspected.state) return;
    expireDailyBuckets(kv, ledger, inspected.buckets, nowMs, inspected.state.insightsTimeZone);
  } catch {
    // Unreadable local history cannot veto a business write or migration.
  }
}

function expireDailyBuckets(
  kv: Map<string, unknown>,
  ledger: AuthorityLedgerRecord,
  records: readonly InsightsPartitionDailyBucket[],
  nowMs: number,
  timeZone: string,
): void {
  if (records.length === 0) return;
  const pruned = pruneInsightsDailyRecords({ records, nowMs, timeZone });
  if (!pruned.ok || pruned.future.length || pruned.invalid.length) return;
  for (const bucket of pruned.expired) {
    kv.delete(partitionDayKey(ledger.partitionId, ledger.authorityEpoch, bucket.localDate));
  }
}

function applyAuthorityDeltaInBookmarkTx(params: {
  readonly snapshot: ExtensionStoreSnapshot;
  readonly ledger: AuthorityLedgerRecord;
  readonly authorityEpoch: number;
  readonly commitNowMs: number;
  readonly deltas: Readonly<InsightsAuthorityDeltas>;
  readonly defaultTimeZone: () => string;
  readonly options?: InsightsHistoryAcceptanceOptions;
}): void {
  if (!isInsightsHistoryAcceptanceEnabled(params.options)) {
    return;
  }
  if (!matchesBoundOwner(params.ledger, params.options?.verifiedAccountId)) return;
  if (params.ledger.mode !== 'EXT_IDB' || params.ledger.migrationPhase !== 'IDLE' ||
      params.ledger.authorityEpoch !== params.authorityEpoch) return;

  try {
    const kv = (params.snapshot.insightsAcceptance ??= new Map<string, unknown>());
    const inspected = inspectPartitionAcceptanceStorage(
      kv,
      params.ledger.partitionId,
      params.ledger.authorityEpoch,
    );
    if (inspected.status !== 'ready') {
      // Sealed after migration or corrupt meta/bucket: skip stats cleanly without breaking business commit.
      return;
    }

    let activeState = inspected.state;
    const hasDelta = Object.keys(params.deltas).length > 0;
    if (activeState === null) {
      if (localHistoryBuild || !hasDelta) return;
      const tz = params.defaultTimeZone();
      const created = createInsightsPartitionState({
        partitionId: params.ledger.partitionId,
        timeZone: tz,
        enabled: !localHistoryBuild,
        insightsRev: INSIGHTS_INITIAL_REV,
        formatVersion: INSIGHTS_FORMAT_VERSION,
        lastAdminReceipt: null,
      });
      if (!created.ok) {
        // Invalid/unparseable host timezone pauses stats without failing bookmark persistence (`F08-INSIGHTS.md §3`).
        return;
      }
      activeState = created.state;
    }

    if (!activeState.insightsEnabled || !hasDelta) {
      expireDailyBuckets(kv, params.ledger, inspected.buckets, params.commitNowMs, activeState.insightsTimeZone);
      return;
    }

    const isolated = accumulateInsightsAuthorityDeltaIsolated({
      ledger: params.ledger,
      expectedMode: 'EXT_IDB',
      state: activeState,
      buckets: inspected.buckets,
      actor: { kind: 'local_trusted', hostRole: 'authority_tx' },
      requiredBusinessCapability: 'write_bookmarks',
      partitionId: params.ledger.partitionId,
      authorityEpoch: params.authorityEpoch,
      commitNowMs: params.commitNowMs,
      deltas: params.deltas,
      fallbackGroups: ['bookmarks'],
    });
    if (!isolated.businessMayCommit) {
      return;
    }
    if (!isolated.statsApplied && !isolated.degradedToPartial) {
      return;
    }

    writePartitionStateAndBuckets(
      kv,
      params.ledger.partitionId,
      params.ledger.authorityEpoch,
      activeState,
      isolated.buckets,
    );
  } catch {
    // Stats failures NEVER abort or corrupt authoritative bookmark transactions.
  }
}

export function recordBookmarkCreatedInsightsInTx(params: {
  readonly snapshot: ExtensionStoreSnapshot;
  readonly ledger: AuthorityLedgerRecord;
  readonly authorityEpoch: number;
  readonly commitNowMs: number;
  readonly previousSaveId: string | null;
  readonly committedSaveId: string;
  readonly trigger: 'manual' | 'x_native_sync';
  readonly defaultTimeZone: () => string;
  readonly options?: InsightsHistoryAcceptanceOptions;
}): void {
  if (!isInsightsHistoryAcceptanceEnabled(params.options)) {
    return;
  }
  const deltas = deriveBookmarkCreatedInsightsDelta({
    previousSaveId: params.previousSaveId,
    committedSaveId: params.committedSaveId,
    trigger: params.trigger,
  });
  applyAuthorityDeltaInBookmarkTx({
    snapshot: params.snapshot,
    ledger: params.ledger,
    authorityEpoch: params.authorityEpoch,
    commitNowMs: params.commitNowMs,
    deltas,
    defaultTimeZone: params.defaultTimeZone,
    options: params.options,
  });
}

export function recordBookmarkMarkedReadInsightsInTx(params: {
  readonly snapshot: ExtensionStoreSnapshot;
  readonly ledger: AuthorityLedgerRecord;
  readonly authorityEpoch: number;
  readonly commitNowMs: number;
  readonly previousStatus: StoredBookmarkRecord['status'];
  readonly nextStatus: StoredBookmarkRecord['status'];
  readonly sameSaveGeneration: boolean;
  readonly defaultTimeZone: () => string;
  readonly options?: InsightsHistoryAcceptanceOptions;
}): void {
  if (!isInsightsHistoryAcceptanceEnabled(params.options)) {
    return;
  }
  const deltas = deriveBookmarkMarkedReadInsightsDelta({
    previousStatus: params.previousStatus,
    nextStatus: params.nextStatus,
    sameSaveGeneration: params.sameSaveGeneration,
    isUserInitiated: true,
  });
  applyAuthorityDeltaInBookmarkTx({
    snapshot: params.snapshot,
    ledger: params.ledger,
    authorityEpoch: params.authorityEpoch,
    commitNowMs: params.commitNowMs,
    deltas,
    defaultTimeZone: params.defaultTimeZone,
    options: params.options,
  });
}

/**
 * Seals isolated acceptance insights atomically upon `EXT_IDB -> SHARED_SQLITE` commit.
 * Local-only history is discarded on confirmed handoff. The acceptance build preserves its sealed fixture.
 */
export function sealPartitionInsightsOnForwardCommitInTx(
  snapshot: ExtensionStoreSnapshot,
  partitionId: string,
  newAuthorityEpoch: number,
  options?: InsightsHistoryAcceptanceOptions,
): void {
  if (!isInsightsHistoryAcceptanceEnabled(options) || !isValidPartitionId(partitionId)) {
    return;
  }
  const kv = (snapshot.insightsAcceptance ??= new Map<string, unknown>());
  if (localHistoryBuild) {
    const prefix = partitionPrefix(partitionId);
    for (const key of kv.keys()) if (key.startsWith(prefix)) kv.delete(key);
  }
  const seal: StoredAcceptanceInsightsSeal = { partitionId, sealedAtEpoch: newAuthorityEpoch };
  kv.set(partitionSealKey(partitionId), seal);
}

/**
 * A confirmed reverse commit starts local history paused, with no buckets from the previous epoch.
 * Keep the permanent seal only for the separate acceptance-only keyspace.
 */
export function sealAndPurgePartitionInsightsOnReverseCommitInTx(
  snapshot: ExtensionStoreSnapshot,
  partitionId: string,
  newAuthorityEpoch: number,
  options?: InsightsHistoryAcceptanceOptions,
): void {
  if (!isInsightsHistoryAcceptanceEnabled(options) || !isValidPartitionId(partitionId)) {
    return;
  }
  const kv = (snapshot.insightsAcceptance ??= new Map<string, unknown>());
  const prefix = partitionPrefix(partitionId);
  const sealKey = partitionSealKey(partitionId);
  for (const key of [...kv.keys()]) {
    if (key.startsWith(prefix) && key !== sealKey) {
      kv.delete(key);
    }
  }
  if (localHistoryBuild) {
    kv.delete(sealKey);
    return;
  }
  const seal: StoredAcceptanceInsightsSeal = {
    partitionId,
    sealedAtEpoch: newAuthorityEpoch,
  };
  kv.set(sealKey, seal);
}

export async function runInsightsHistory(
  backend: ExtensionDbBackend,
  command: HistoryCommand,
  context: InsightsHistoryContext,
  options?: InsightsHistoryAcceptanceOptions,
): Promise<HistoryReply> {
  if (!isInsightsHistoryAcceptanceEnabled(options)) {
    return failReply('UNAVAILABLE');
  }

  if (
    !validateStrictObjectKeys(command, ALLOWED_HISTORY_COMMAND_KEYS).ok ||
    !validateStrictObjectKeys(context, ALLOWED_HISTORY_CONTEXT_KEYS).ok
  ) {
    return failReply('INVALID_INPUT');
  }

  if (command.partitionId === undefined || command.partitionId === null) {
    return failReply('PARTITION_REQUIRED');
  }
  if (typeof command.partitionId !== 'string') {
    return failReply('INVALID_PARTITION');
  }
  if (command.partitionId.trim().length === 0) {
    return failReply('PARTITION_REQUIRED');
  }
  if (!isValidPartitionId(command.partitionId)) {
    return failReply('INVALID_PARTITION');
  }

  if (
    !isPositiveSafeInt(command.authorityEpoch) ||
    !isPositiveSafeInt(command.querySeq) ||
    !isValidInsightsWindowDays(command.windowDays)
  ) {
    return failReply('INVALID_INPUT');
  }

  if (command.op !== 'read' && command.op !== 'setEnabled' && command.op !== 'clear') {
    return failReply('INVALID_INPUT');
  }

  if (command.op === 'read') {
    if (
      command.expectedRev !== undefined ||
      command.enabled !== undefined ||
      command.mutationId !== undefined
    ) {
      return failReply('INVALID_INPUT');
    }
  } else if (command.op === 'setEnabled') {
    if (
      typeof command.enabled !== 'boolean' ||
      !isPositiveSafeInt(command.expectedRev) ||
      !isValidInsightsMutationId(command.mutationId)
    ) {
      return failReply('INVALID_INPUT');
    }
  } else {
    if (
      command.enabled !== undefined ||
      !isPositiveSafeInt(command.expectedRev) ||
      !isValidInsightsMutationId(command.mutationId)
    ) {
      return failReply('INVALID_INPUT');
    }
  }

  if (typeof context.viewer !== 'string') {
    return failReply('INVALID_INPUT');
  }
  const cleanViewer = handleOf(context.viewer);
  if (!cleanViewer || cleanViewer !== context.viewer) {
    return failReply('INVALID_INPUT');
  }
  if (!isValidInsightsTimestamp(context.nowMs)) {
    return failReply('INVALID_INPUT');
  }
  const contextTzCheck = validateInsightsTimeZone(context.timeZone);
  if (!contextTzCheck.ok) {
    return failReply('INVALID_TIME_ZONE');
  }

  const partitionId = command.partitionId;

  try {
    // 1. Pre-verify scoped ledger before reading or mutating any partition insights rows.
    const preLedger = await backend.read(
      s => s.ledgers.get(partitionId) ?? null,
      { partitionId, tables: ['ledgers'] },
    );
    const preGateError = checkLedgerAndViewerGate(
      preLedger,
      partitionId,
      command.authorityEpoch,
      cleanViewer,
      context.verifiedAccountId,
    );
    if (preGateError !== null) {
      return failReply(preGateError);
    }

    const workbenchActor = {
      kind: 'local_trusted' as const,
      hostRole: 'workbench' as const,
    };

    // Query and expiry share one transaction. Verify the live owner, epoch and migration
    // gate again there so a concurrent save, settings change or freeze cannot be overwritten.
    return await backend.transact<HistoryReply>(
      s => {
        const ledger = s.ledgers.get(partitionId);
        const gateError = checkLedgerAndViewerGate(
          ledger,
          partitionId,
          command.authorityEpoch,
          cleanViewer,
          context.verifiedAccountId,
        );
        if (gateError !== null) {
          return failReply(gateError);
        }

        const kv = (s.insightsAcceptance ??= new Map<string, unknown>());
        let inspected = inspectPartitionAcceptanceStorage(
          kv,
          partitionId,
          ledger!.authorityEpoch,
        );
        if (
          inspected.status === 'error' &&
          inspected.code === 'STORAGE_ERROR' &&
          command.op === 'clear'
        ) {
          // Allow an explicit confirmed `clear` at matching `expectedRev` to recover from corrupt day buckets,
          // while still failing closed if `meta` / `sealed` itself is corrupt.
          const tolerant = inspectPartitionAcceptanceStorage(
            kv,
            partitionId,
            ledger!.authorityEpoch,
            { tolerateCorruptBuckets: true },
          );
          if (
            tolerant.status === 'ready' &&
            tolerant.corruptBucketsPresent &&
            tolerant.state !== null &&
            tolerant.state.insightsRev === command.expectedRev
          ) {
            inspected = tolerant;
          }
        }

        if (inspected.status === 'sealed') {
          return failReply('UNAVAILABLE');
        }
        if (inspected.status === 'error') {
          return failReply(inspected.code);
        }

        let currentState = inspected.state;
        if (currentState === null) {
          const initRes = createInsightsPartitionState({
            partitionId,
            timeZone: contextTzCheck.timeZone,
            enabled: !localHistoryBuild,
            insightsRev: INSIGHTS_INITIAL_REV,
            formatVersion: INSIGHTS_FORMAT_VERSION,
            lastAdminReceipt: null,
          });
          if (!initRes.ok) {
            return failReply(mapDomainErrorToReplyCode(initRes.code));
          }
          currentState = initRes.state;
        }

        let nextState: InsightsPartitionState;
        let nextBuckets: readonly InsightsPartitionDailyBucket[];

        if (command.op === 'read') {
          nextState = currentState;
          nextBuckets = inspected.buckets;
        } else if (command.op === 'setEnabled') {
          const pruned = pruneInsightsDailyRecords({
            records: inspected.buckets,
            nowMs: context.nowMs,
            timeZone: currentState.insightsTimeZone,
          });
          if (!pruned.ok) {
            return failReply(mapDomainErrorToReplyCode(pruned.code));
          }
          if (pruned.future.length > 0 || pruned.invalid.length > 0) {
            return failReply('STORAGE_ERROR');
          }

          const setRes = applyInsightsSetEnabled({
            ledger,
            expectedMode: 'EXT_IDB',
            state: currentState,
            buckets: pruned.retained,
            actor: workbenchActor,
            partitionId,
            authorityEpoch: command.authorityEpoch,
            expectedInsightsRev: command.expectedRev!,
            enabled: command.enabled!,
            mutationId: command.mutationId!,
            nowMs: context.nowMs,
          });
          if (!setRes.ok) {
            return failReply(mapDomainErrorToReplyCode(setRes.code));
          }
          nextState = setRes.state;
          nextBuckets = setRes.buckets;
        } else {
          const clearRes = applyInsightsClear({
            ledger,
            expectedMode: 'EXT_IDB',
            state: currentState,
            buckets: inspected.buckets,
            actor: workbenchActor,
            partitionId,
            authorityEpoch: command.authorityEpoch,
            expectedInsightsRev: command.expectedRev!,
            mutationId: command.mutationId!,
            userConfirmed: true,
          });
          if (!clearRes.ok) {
            return failReply(mapDomainErrorToReplyCode(clearRes.code));
          }
          nextState = clearRes.state;
          nextBuckets = clearRes.buckets;
        }

        const queryRes = queryPartitionInsightsHistory({
          ledger,
          expectedMode: 'EXT_IDB',
          state: nextState,
          buckets: nextBuckets,
          actor: workbenchActor,
          partitionId,
          authorityEpoch: command.authorityEpoch,
          querySeq: command.querySeq,
          windowDays: command.windowDays,
          nowMs: context.nowMs,
          metrics: ACCEPTANCE_HISTORY_METRICS,
        });
        if (!queryRes.ok) {
          return failReply(mapDomainErrorToReplyCode(queryRes.code));
        }

        if (command.op === 'read') {
          // No metadata or day writes on a first visit, and never remove the 8..90-day
          // history when a short chart is selected.
          if (queryRes.report.expiredBucketCount > 0) {
            expireDailyBuckets(kv, ledger!, inspected.buckets, context.nowMs, currentState.insightsTimeZone);
          }
        } else {
          writePartitionStateAndBuckets(
            kv,
            partitionId,
            ledger!.authorityEpoch,
            nextState,
            queryRes.report.prunedPartitionBuckets,
          );
        }

        return {
          ok: true,
          report: toHistoryReport(queryRes.report),
        };
      },
      { partitionId, tables: ['ledgers', INSIGHTS_ACCEPTANCE_TABLE] },
    );
  } catch {
    return failReply('STORAGE_ERROR');
  }
}
