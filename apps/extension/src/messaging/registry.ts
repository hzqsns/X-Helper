import {
  isRecallRequest,
  isValidDisplayedRefCardPost,
  isValidPartitionId,
  isValidPostId,
  isValidRecallAccountId,
  isValidRecallIsoDate,
  isValidRefCardReqId,
  isValidSafeHttpsUrl,
  recallUtf8ByteLength,
  type AuthorityMode,
  type DisplayedRefCardPost,
  type ExternalLink,
  type RecallPartition,
  type RecallRequest,
  type StoredTimelineRecord,
} from '@xh/contracts';
import type { Settings } from '@xh/domain/filtering';
import {
  isValidInsightsMutationId,
  isValidInsightsWindowDays,
  type HistoryCommand,
  type HistoryReply,
  type HistoryReport,
} from '@xh/domain';

export type SaveRequest = {
  type: 'filter.save';
  viewer: string;
  enabled: boolean;
  blocked: string;
  allowed: string;
  expectedRevision?: string;
  removeMute?: string;
  activateMutePartition?: boolean;
  toggleOnly?: boolean;
  sourceTabId?: number;
};
export type SaveResult = { ok: true; settings: Settings } | { ok: false; error: string };

export const personalOps = ['add_mute', 'remove_mute', 'add_block', 'remove_block', 'add_allow', 'remove_allow', 'restore_handle'] as const;
export type PatchPersonalOp = typeof personalOps[number];

export interface HandleMembershipSnapshot {
  undoId?: string;
  wasBlocked: boolean;
  wasAllowed: boolean;
  wasEnabled: boolean;
  autoEnabled: boolean;
}

export interface PatchPersonalRequest {
  type: 'filter.patchPersonal';
  viewer: string;
  op: PatchPersonalOp;
  handle: string;
  postId?: string;
  confirmed?: boolean;
  restore?: HandleMembershipSnapshot;
}

export type ProtectedFilterReason = 'following' | 'unknown' | 'ambiguous' | 'repost' | 'not_for_you' | null;

export type PatchPersonalResult =
  | {
      ok: true;
      settings: Settings;
      snapshot: HandleMembershipSnapshot;
      protectedReason: ProtectedFilterReason;
    }
  | {
      ok: false;
      code: 'STALE_CONTEXT' | 'INVALID_INPUT' | 'STORAGE_ERROR';
      error: string;
    };

export function validPatchPersonalMessage(value: unknown): value is PatchPersonalRequest {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<PatchPersonalRequest>;
  if (
    p.type !== 'filter.patchPersonal' ||
    typeof p.viewer !== 'string' ||
    p.viewer.length === 0 ||
    p.viewer.length > 15 ||
    typeof p.handle !== 'string' ||
    p.handle.length === 0 ||
    p.handle.length > 15 ||
    !p.op ||
    !personalOps.includes(p.op)
  ) {
    return false;
  }
  if (p.postId !== undefined && (typeof p.postId !== 'string' || !/^\d{1,32}$/.test(p.postId))) {
    return false;
  }
  if (p.op === 'add_mute' && p.confirmed !== true) return false;
  if ((p.op === 'add_block' || p.op === 'add_allow' || p.op === 'add_mute' || p.op === 'remove_mute') && !p.postId) {
    return false;
  }
  if (p.op === 'restore_handle') {
    const r = p.restore;
    if (
      !r ||
      typeof r !== 'object' ||
      typeof r.undoId !== 'string' || !r.undoId ||
      typeof r.wasBlocked !== 'boolean' ||
      typeof r.wasAllowed !== 'boolean' ||
      typeof r.wasEnabled !== 'boolean' ||
      typeof r.autoEnabled !== 'boolean'
    ) {
      return false;
    }
  }
  return true;
}

declare const __XH_LOCAL_HISTORY__: boolean;
declare const __XH_TEST__: boolean;

// Daily history in a regular WXT build starts paused. Synthetic fixtures
// retain their independent storage namespace and explicit test switch.
export const localHistoryBuild = typeof __XH_LOCAL_HISTORY__ !== 'undefined' && __XH_LOCAL_HISTORY__;
export const localHistoryAvailable = localHistoryBuild || (typeof __XH_TEST__ !== 'undefined' && __XH_TEST__);

export const actions = [
  'list',
  'create',
  'pair',
  'grantRecall',
  'previewMigrate',
  'migrate',
  'reverse',
  'search',
  'save',
  'markRead',
  'markUnread',
  'archive',
  'deleteBookmark',
  'restoreBookmark',
  'createVerified',
  'reconcile',
  'media',
  'cancelMigration',
] as const;

export type LibrarySaveOutcome =
  | 'saved_current'
  | 'superseded'
  | 'reconciled_applied'
  | 'reconciled_not_found'
  | 'reconciled_superseded'
  | 'reconcile_none'
  | 'pending_unconfirmed'
  | 'failed';

export interface ForwardMigrationPreview {
  partitionId: string;
  displayHandle: string;
  bookmarkCount: number;
  timelineCount: number;
  footprintState: 'off' | 'active' | 'paused';
  validFootprintCount: number;
  archivedMediaCount: number;
  inFlight: boolean;
}

export type BookmarkEdit = 'markRead' | 'markUnread' | 'archive' | 'deleteBookmark';
export type ReadingAction = BookmarkEdit | 'restoreBookmark' | 'createVerified';

export function isReadingAction(action: LibraryRequest['action']): action is ReadingAction {
  return action === 'markRead' || action === 'markUnread' || action === 'archive' ||
    action === 'deleteBookmark' || action === 'restoreBookmark' || action === 'createVerified';
}

export type LibraryRequest = {
  type: 'library';
  viewer: string;
  partitionId?: string;
  profileLabel?: string;
  query?: string;
  expectedPostId?: string;
  confirmMigration?: boolean;
  sourceTabId?: number;
} & (
  | { action: Exclude<typeof actions[number], ReadingAction> }
  | { action: 'createVerified'; sourceTabId: number }
  | {
      action: 'restoreBookmark';
      sourceTabId: number;
      partitionId: string;
      authorityEpoch: number;
      postId: string;
      deletedSaveId: string;
    }
  | {
      action: BookmarkEdit;
      sourceTabId: number;
      partitionId: string;
      authorityEpoch: number;
      postId: string;
      saveId: string;
      expectedStatus: 'unread' | 'read' | 'archived';
    }
);
export interface LibraryReply {
  code?: 'STALE_CONTEXT' | 'CORE_UNAVAILABLE';
  ok: boolean;
  message: string;
  createdPartitionId?: string;
  requiresExplicitSelection?: boolean;
  saveOutcome?: LibrarySaveOutcome;
  dailyDigest?: NonNullable<LibraryReply['items']>;
  savedPostId?: string;
  restoreTarget?: { postId: string; deletedSaveId: string; authorityEpoch: number };
  reconciledPostId?: string;
  requiresMigrationConfirm?: boolean;
  requiresRecallGrant?: boolean;
  missingRecallBaseCapability?: boolean;
  migrationPreview?: ForwardMigrationPreview;
  partitionRevision?: number;
  authorityEpoch?: number;
  pendingMedia?: number; failedMedia?: string[]; canCancel?: boolean;
  partitions?: {
    partitionId: string;
    displayHandle: string;
    mode: string;
    verified?: boolean;
    paired?: boolean;
    pendingMedia?: number;
    failedMedia?: string[];
    canCancel?: boolean;
  }[];
  items?: {
    text: string;
    isExcerpt?: boolean;
    postId: string;
    saveId?: string;
    read: boolean;
    bookmarkStatus?: 'unread' | 'read' | 'archived';
    authorHandle?: string;
    authorName?: string;
    externalLinks?: readonly ExternalLink[];
    hasImageSnapshot?: boolean;
    publishedDate?: string;
    postUrl?: string;
  }[];
}

export function isValidOptionalTabId(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

const EDIT_KEYS = new Set([
  'type', 'action', 'viewer', 'sourceTabId', 'partitionId', 'authorityEpoch', 'postId', 'saveId', 'expectedStatus',
]);
const RESTORE_KEYS = new Set([
  'type', 'action', 'viewer', 'sourceTabId', 'partitionId', 'authorityEpoch', 'postId', 'deletedSaveId',
]);
const VERIFIED_KEYS = new Set(['type', 'action', 'viewer', 'sourceTabId']);
const validGeneration = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);

export function validLibraryMessage(value: unknown): value is LibraryRequest {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<LibraryRequest>;
  if (p.action === 'markRead' || p.action === 'markUnread' || p.action === 'archive' ||
      p.action === 'deleteBookmark' || p.action === 'restoreBookmark' || p.action === 'createVerified') {
    if (p.type !== 'library' || typeof p.viewer !== 'string' || !/^[a-z0-9_]{1,15}$/.test(p.viewer) ||
        p.sourceTabId === undefined || !isValidOptionalTabId(p.sourceTabId)) return false;
    if (p.action === 'createVerified') return hasOnlyAllowedPlainKeys(value, VERIFIED_KEYS);
    if (!('authorityEpoch' in p) || !isValidPartitionId(p.partitionId) || !isPositiveSafeInteger(p.authorityEpoch) ||
        !isValidPostId(p.postId)) return false;
    if (p.action === 'restoreBookmark') {
      return hasOnlyAllowedPlainKeys(value, RESTORE_KEYS) && validGeneration(p.deletedSaveId);
    }
    return 'saveId' in p && hasOnlyAllowedPlainKeys(value, EDIT_KEYS) && validGeneration(p.saveId) &&
      ((p.expectedStatus === 'unread' && p.action !== 'markUnread') ||
       (p.expectedStatus === 'archived' && p.action !== 'archive') ||
       (p.expectedStatus === 'read' && p.action !== 'markRead'));
  }
  return p.type === 'library' && typeof p.viewer === 'string' && p.viewer.length <= 15 &&
    !!p.action && actions.includes(p.action) &&
    (p.partitionId === undefined || typeof p.partitionId === 'string' && p.partitionId.length <= 45) &&
    (p.profileLabel === undefined || typeof p.profileLabel === 'string' && p.profileLabel.length <= 64) &&
    (p.query === undefined || typeof p.query === 'string' && p.query.length <= 1024) &&
    (p.expectedPostId === undefined || typeof p.expectedPostId === 'string' && /^\d{1,32}$/.test(p.expectedPostId)) &&
    (p.confirmMigration === undefined || typeof p.confirmMigration === 'boolean') &&
    isValidOptionalTabId(p.sourceTabId);
}

export interface RefCardPartitionCandidate {
  partitionId: string;
  displayHandle: string;
  paired: boolean;
}

export interface SendRefCardRequest {
  type: 'ref.sendToDesktop';
  reqId: string;
  viewer: string;
  routePathname: string;
  partitionId?: string;
  post: DisplayedRefCardPost;
}

export type SendRefCardErrorCode =
  | 'STALE_CONTEXT'
  | 'INVALID_INPUT'
  | 'INVALID_RECEIPT'
  | 'INVALID_PARTITION'
  | 'PARTITION_REQUIRED'
  | 'UNPAIRED'
  | 'FORBIDDEN'
  | 'DESKTOP_GUI_OFFLINE'
  | 'SUPERSEDED'
  | 'TIMEOUT_UNCONFIRMED';

export type SendRefCardResult =
  | {
      ok: true;
      reqId: string;
      cardId: string;
      uiReady: true;
      deduplicated: boolean;
    }
  | {
      ok: false;
      code: SendRefCardErrorCode;
      error: string;
      candidates?: readonly RefCardPartitionCandidate[];
    };

function hasUnsafeRouteChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validSendRefCardMessage(value: unknown): value is SendRefCardRequest {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<SendRefCardRequest>;
  if (p.type !== 'ref.sendToDesktop') return false;
  if (!isValidRefCardReqId(p.reqId)) return false;
  if (typeof p.viewer !== 'string' || !/^[a-z0-9_]{1,15}$/.test(p.viewer)) return false;
  if (
    typeof p.routePathname !== 'string' ||
    !p.routePathname.startsWith('/') ||
    p.routePathname.length > 256 ||
    hasUnsafeRouteChars(p.routePathname)
  ) {
    return false;
  }
  if (p.partitionId !== undefined && !isValidPartitionId(p.partitionId)) {
    return false;
  }
  return isValidDisplayedRefCardPost(p.post);
}

export const LIBRARY_WATCH_PORT_NAME = 'xh.library.watch' as const;

export type LibraryWatchClientMessage =
  | {
      type: 'watch';
      viewer: string;
      partitionId: string;
      sourceTabId?: number;
    }
  | {
      type: 'unwatch';
    };

export type LibraryWatchServerEvent =
  | {
      type: 'library.watchReady';
      partitionId: string;
      revision: number;
    }
  | {
      type: 'library.partitionInvalidated';
      partitionId: string;
      revision: number;
    };

export function validLibraryWatchMessage(value: unknown): value is LibraryWatchClientMessage {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<LibraryWatchClientMessage>;
  if (p.type === 'unwatch') return true;
  if (p.type !== 'watch') return false;
  return (
    typeof p.viewer === 'string' &&
    /^[a-z0-9_]{1,15}$/.test(p.viewer) &&
    isValidPartitionId(p.partitionId) &&
    isValidOptionalTabId(p.sourceTabId)
  );
}

export const INSIGHTS_WATCH_PORT_NAME = 'xh.insights.watch' as const;
export const INSIGHTS_IDB_BROADCAST_CHANNEL = 'xh.ext.idb.v1' as const;

export interface InsightsLocalInvalidationEvent {
  readonly type: 'insights.changed';
}

export interface InsightsPartitionOption {
  readonly partitionId: string;
  readonly mode: AuthorityMode;
  readonly authorityEpoch: number;
}

export type InsightsErrorCode =
  | 'INVALID_INPUT'
  | 'PARTITION_REQUIRED'
  | 'INVALID_PARTITION'
  | 'STALE_CONTEXT'
  | 'FORBIDDEN'
  | 'EPOCH_MISMATCH'
  | 'MIGRATION_FROZEN'
  | 'SHARED_DESKTOP_ONLY'
  | 'INVALID_TIME_ZONE'
  | 'STORAGE_ERROR';

export const INSIGHTS_HISTORY_ERROR_CODES = [
  'INVALID_INPUT',
  'PARTITION_REQUIRED',
  'INVALID_PARTITION',
  'STALE_CONTEXT',
  'FORBIDDEN',
  'EPOCH_MISMATCH',
  'MIGRATION_FROZEN',
  'SHARED_DESKTOP_ONLY',
  'INVALID_TIME_ZONE',
  'STORAGE_ERROR',
  'REV_CONFLICT',
  'UNAVAILABLE',
] as const;

export type InsightsHistoryErrorCode = (typeof INSIGHTS_HISTORY_ERROR_CODES)[number];

export interface InsightsHistoryRequest {
  readonly type: 'insights.history';
  readonly viewer: string;
  readonly sourceTabId?: number;
  readonly command: HistoryCommand;
}

export type InsightsHistoryReply =
  | {
      readonly ok: true;
      readonly report: HistoryReport;
    }
  | {
      readonly ok: false;
      readonly code: InsightsHistoryErrorCode;
    };

export interface InsightsListPartitionsRequest {
  readonly type: 'insights.listPartitions';
  readonly viewer: string;
  readonly sourceTabId?: number;
}

export type InsightsListPartitionsReply =
  | {
      readonly ok: true;
      readonly partitions: readonly InsightsPartitionOption[];
    }
  | {
      readonly ok: false;
      readonly code: InsightsErrorCode;
      readonly message: string;
    };

export interface InsightsBookmarkRatesRequest {
  readonly type: 'insights.readBookmarkRates';
  readonly viewer: string;
  readonly partitionId: string;
  readonly querySeq: number;
  readonly expectedAuthorityEpoch?: number;
  readonly sourceTabId?: number;
}

export interface InsightsRatePayload {
  readonly fractionText: string;
  readonly percentageText: string | null;
}

export interface InsightsFixed30DaySummaryPayload {
  readonly timeZone: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly totalActiveCount: number;
  readonly readCount: number;
  readonly archivedCount: number;
  readonly unreadCount: number;
  readonly processedCount: number;
  readonly readingCompletionRate: InsightsRatePayload;
  readonly processedRate: InsightsRatePayload;
}

export type InsightsBookmarkRatesReply =
  | {
      readonly ok: true;
      readonly querySeq: number;
      readonly authorityEpoch: number;
      readonly historyEligible?: boolean;
      readonly summary: InsightsFixed30DaySummaryPayload;
    }
  | {
      readonly ok: false;
      readonly code: InsightsErrorCode;
      readonly message: string;
      readonly querySeq?: number;
    };

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

const ALLOWED_LIST_PARTITIONS_KEYS = new Set(['type', 'viewer', 'sourceTabId']);
const ALLOWED_READ_RATES_KEYS = new Set([
  'type',
  'viewer',
  'partitionId',
  'querySeq',
  'expectedAuthorityEpoch',
  'sourceTabId',
]);
const ALLOWED_INSIGHTS_HISTORY_KEYS = new Set(['type', 'viewer', 'sourceTabId', 'command']);
const ALLOWED_HISTORY_COMMAND_KEYS = new Set([
  'partitionId',
  'authorityEpoch',
  'querySeq',
  'windowDays',
  'op',
  'expectedRev',
  'enabled',
  'mutationId',
]);
const ALLOWED_HISTORY_REPORT_KEYS = new Set([
  'partitionId',
  'authorityEpoch',
  'querySeq',
  'insightsEnabled',
  'insightsRev',
  'insightsTimeZone',
  'windowDays',
  'metrics',
  'searchZeroResultRate',
]);
const ALLOWED_HISTORY_SLICE_METRICS = new Set([
  'bookmarks_added_count',
  'rereads_completed_count',
]);
const INSIGHTS_HISTORY_ERROR_CODE_SET: ReadonlySet<string> = new Set(
  INSIGHTS_HISTORY_ERROR_CODES,
);

function hasOnlyAllowedPlainKeys(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  return Object.keys(value).every(key => allowedKeys.has(key));
}

export function validInsightsListPartitionsMessage(
  value: unknown,
): value is InsightsListPartitionsRequest {
  if (!hasOnlyAllowedPlainKeys(value, ALLOWED_LIST_PARTITIONS_KEYS)) return false;
  const p = value as Partial<InsightsListPartitionsRequest>;
  return (
    p.type === 'insights.listPartitions' &&
    typeof p.viewer === 'string' &&
    /^[a-z0-9_]{1,15}$/.test(p.viewer) &&
    isValidOptionalTabId(p.sourceTabId)
  );
}

export function validInsightsBookmarkRatesMessage(
  value: unknown,
): value is InsightsBookmarkRatesRequest {
  if (!hasOnlyAllowedPlainKeys(value, ALLOWED_READ_RATES_KEYS)) return false;
  const p = value as Partial<InsightsBookmarkRatesRequest>;
  return (
    p.type === 'insights.readBookmarkRates' &&
    typeof p.viewer === 'string' &&
    /^[a-z0-9_]{1,15}$/.test(p.viewer) &&
    (p.partitionId === undefined || (typeof p.partitionId === 'string' && p.partitionId.length <= 64)) &&
    isPositiveSafeInteger(p.querySeq) &&
    (p.expectedAuthorityEpoch === undefined || isPositiveSafeInteger(p.expectedAuthorityEpoch)) &&
    isValidOptionalTabId(p.sourceTabId)
  );
}

export function isInsightsHistoryErrorCode(value: unknown): value is InsightsHistoryErrorCode {
  return typeof value === 'string' && INSIGHTS_HISTORY_ERROR_CODE_SET.has(value);
}

export function validHistoryCommand(value: unknown): value is HistoryCommand {
  if (!hasOnlyAllowedPlainKeys(value, ALLOWED_HISTORY_COMMAND_KEYS)) return false;
  const p = value as Partial<HistoryCommand>;
  if (
    typeof p.partitionId !== 'string' ||
    p.partitionId.length > 64 ||
    hasControlCharsInString(p.partitionId)
  ) {
    return false;
  }
  if (!isPositiveSafeInteger(p.authorityEpoch) || !isPositiveSafeInteger(p.querySeq)) {
    return false;
  }
  if (!isValidInsightsWindowDays(p.windowDays)) {
    return false;
  }
  if (p.op === 'read') {
    return p.expectedRev === undefined && p.enabled === undefined && p.mutationId === undefined;
  }
  if (p.op === 'setEnabled') {
    return (
      isPositiveSafeInteger(p.expectedRev) &&
      typeof p.enabled === 'boolean' &&
      isValidInsightsMutationId(p.mutationId)
    );
  }
  if (p.op === 'clear') {
    return (
      isPositiveSafeInteger(p.expectedRev) &&
      p.enabled === undefined &&
      isValidInsightsMutationId(p.mutationId)
    );
  }
  return false;
}

export function validInsightsHistoryMessage(value: unknown): value is InsightsHistoryRequest {
  if (!hasOnlyAllowedPlainKeys(value, ALLOWED_INSIGHTS_HISTORY_KEYS)) return false;
  const p = value as Partial<InsightsHistoryRequest>;
  return (
    p.type === 'insights.history' &&
    typeof p.viewer === 'string' &&
    /^[a-z0-9_]{1,15}$/.test(p.viewer) &&
    isValidOptionalTabId(p.sourceTabId) &&
    validHistoryCommand(p.command)
  );
}

export function sanitizeHistoryReportPayload(
  rawReport: unknown,
  expected: Pick<HistoryCommand, 'partitionId' | 'authorityEpoch' | 'querySeq' | 'windowDays'>,
): HistoryReport | null {
  if (!rawReport || typeof rawReport !== 'object' || Array.isArray(rawReport)) {
    return null;
  }
  const proto = Object.getPrototypeOf(rawReport);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  const record = rawReport as Record<string, unknown>;
  for (const key of ALLOWED_HISTORY_REPORT_KEYS) {
    if (!(key in record)) {
      // Allow omitted optional-like fields only if explicitly validated below
      if (key !== 'searchZeroResultRate') {
        return null;
      }
    }
  }
  if (
    record.partitionId !== expected.partitionId ||
    record.authorityEpoch !== expected.authorityEpoch ||
    record.querySeq !== expected.querySeq ||
    record.windowDays !== expected.windowDays ||
    typeof record.insightsEnabled !== 'boolean' ||
    !isPositiveSafeInteger(record.insightsRev) ||
    typeof record.insightsTimeZone !== 'string' ||
    record.insightsTimeZone.trim().length === 0 ||
    record.insightsTimeZone.length > 64 ||
    hasControlCharsInString(record.insightsTimeZone)
  ) {
    return null;
  }
  const rawMetrics = record.metrics;
  if (!rawMetrics || typeof rawMetrics !== 'object' || Array.isArray(rawMetrics)) {
    return null;
  }
  const metricsProto = Object.getPrototypeOf(rawMetrics);
  if (metricsProto !== Object.prototype && metricsProto !== null) {
    return null;
  }
  const cleanMetrics: Record<string, unknown> = {};
  for (const [metricKey, metricVal] of Object.entries(rawMetrics as Record<string, unknown>)) {
    if (!ALLOWED_HISTORY_SLICE_METRICS.has(metricKey)) {
      continue;
    }
    if (!metricVal || typeof metricVal !== 'object' || Array.isArray(metricVal)) {
      return null;
    }
    cleanMetrics[metricKey] = metricVal;
  }
  return {
    partitionId: expected.partitionId,
    authorityEpoch: expected.authorityEpoch,
    querySeq: expected.querySeq,
    insightsEnabled: record.insightsEnabled,
    insightsRev: record.insightsRev,
    insightsTimeZone: record.insightsTimeZone,
    windowDays: expected.windowDays,
    metrics: cleanMetrics as HistoryReport['metrics'],
    searchZeroResultRate: null,
  };
}

export function normalizeHistoryWireReply(
  rawReply: unknown,
  expected: Pick<HistoryCommand, 'partitionId' | 'authorityEpoch' | 'querySeq' | 'windowDays'>,
): HistoryReply {
  if (!rawReply || typeof rawReply !== 'object' || Array.isArray(rawReply)) {
    return { ok: false, code: 'UNAVAILABLE' };
  }
  const candidate = rawReply as Record<string, unknown>;
  if (candidate.ok === false) {
    const code = isInsightsHistoryErrorCode(candidate.code) ? candidate.code : 'STORAGE_ERROR';
    return { ok: false, code };
  }
  if (candidate.ok === true) {
    const cleanReport = sanitizeHistoryReportPayload(candidate.report, expected);
    if (!cleanReport) {
      return { ok: false, code: 'UNAVAILABLE' };
    }
    return { ok: true, report: cleanReport };
  }
  return { ok: false, code: 'UNAVAILABLE' };
}

export const PASSIVE_WATCH_PORT_NAME = 'xh.passive.watch' as const;
export const RECALL_WATCH_PORT_NAME = 'xh.recall.watch' as const;
export const MAX_PASSIVE_TIMELINE_FRAME_BYTES = 256 * 1024;
export const MAX_PASSIVE_TIMELINE_POSTS = 50;
export const MAX_PASSIVE_POST_TEXT_CHARS = 32_000;

export interface RecallInvalidationEvent {
  readonly type: 'recall.changed';
}

export interface RecallPartitionsMessage {
  readonly type: 'recall.partitions';
}

export interface RecallPartitionWireItem extends RecallPartition {
  readonly paired?: boolean;
  readonly recallManagementGranted?: boolean;
  readonly needsRecallGrant?: boolean;
  readonly hasManageSettings?: boolean;
  readonly canRequestRecallGrant?: boolean;
}

export type RecallPartitionsReply =
  | {
      readonly ok: true;
      readonly partitions: RecallPartitionWireItem[];
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface RecallRunMessage {
  readonly type: 'recall.run';
  readonly request: RecallRequest;
}

export interface RecallGrantMessage {
  readonly type: 'recall.grant';
  readonly partitionId: string;
}

export interface RecallGrantReply {
  readonly ok: boolean;
  readonly granted: boolean;
  readonly error?: string;
}

export interface RecallWakeMessage {
  readonly type: 'recall.wake';
}

export interface RecallPermissionStateMessage {
  readonly type: 'recall.permissionState';
}

export interface RecallPermissionStateReply {
  readonly ok: boolean;
  readonly deliveryEnabled: boolean;
  readonly granted: boolean;
}

export interface PassiveTimelineMessage {
  readonly type: 'xh:passiveTimeline';
  readonly posts: StoredTimelineRecord[];
}

export interface PassiveTimelineWireReply {
  readonly ok: boolean;
  readonly accepted: number;
}

const ALLOWED_RECALL_PARTITIONS_KEYS = new Set(['type']);
const ALLOWED_RECALL_RUN_KEYS = new Set(['type', 'request']);
const ALLOWED_RECALL_GRANT_KEYS = new Set(['type', 'partitionId']);
const ALLOWED_RECALL_WAKE_KEYS = new Set(['type']);
const ALLOWED_RECALL_PERM_STATE_KEYS = new Set(['type']);
const ALLOWED_PASSIVE_PERMISSION_KEYS = new Set(['type', 'viewer']);
const ALLOWED_PASSIVE_TIMELINE_KEYS = new Set(['type', 'posts']);
const DISALLOWED_PAGE_RECALL_OPS = new Set(['tick', 'verify', 'settle', 'click']);

const ALLOWED_PASSIVE_POST_KEYS = new Set([
  'partitionId',
  'postId',
  'authorHandle',
  'authorName',
  'publishedDate',
  'publishedMonth',
  'text',
  'isExcerpt',
  'codeSnippet',
  'externalLinks',
  'source',
  'updatedAtMs',
  'publishedAtMs',
  'authorAccountId',
  'isPreviewTruncated',
  'postKind',
  'isRepost',
  'isQuote',
  'isReply',
  'inReplyToPostId',
  'inReplyToAccountId',
  'isConfirmedSelfThread',
]);

function hasControlCharsInString(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validRecallPartitionsMessage(value: unknown): value is RecallPartitionsMessage {
  return (
    hasOnlyAllowedPlainKeys(value, ALLOWED_RECALL_PARTITIONS_KEYS) &&
    value.type === 'recall.partitions'
  );
}

export function validRecallWakeMessage(value: unknown): value is RecallWakeMessage {
  return (
    hasOnlyAllowedPlainKeys(value, ALLOWED_RECALL_WAKE_KEYS) &&
    value.type === 'recall.wake'
  );
}

export function validRecallPermissionStateMessage(
  value: unknown,
): value is RecallPermissionStateMessage {
  return (
    hasOnlyAllowedPlainKeys(value, ALLOWED_RECALL_PERM_STATE_KEYS) &&
    value.type === 'recall.permissionState'
  );
}

export function validRecallRunMessage(value: unknown): value is RecallRunMessage {
  if (!hasOnlyAllowedPlainKeys(value, ALLOWED_RECALL_RUN_KEYS)) return false;
  if (value.type !== 'recall.run') return false;
  if (!isRecallRequest(value.request)) return false;
  if (DISALLOWED_PAGE_RECALL_OPS.has(value.request.op)) return false;
  return true;
}

export function validRecallGrantMessage(value: unknown): value is RecallGrantMessage {
  if (!hasOnlyAllowedPlainKeys(value, ALLOWED_RECALL_GRANT_KEYS)) return false;
  return value.type === 'recall.grant' && isValidPartitionId(value.partitionId);
}

function isValidPassivePostEntry(value: unknown): value is StoredTimelineRecord {
  if (!hasOnlyAllowedPlainKeys(value, ALLOWED_PASSIVE_POST_KEYS)) return false;
  if (
    value.partitionId !== undefined &&
    (typeof value.partitionId !== 'string' ||
      value.partitionId.length > 64 ||
      hasControlCharsInString(value.partitionId))
  ) {
    return false;
  }
  if (!isValidPostId(value.postId)) return false;
  if (typeof value.authorHandle !== 'string' || !/^[a-z0-9_]{1,15}$/.test(value.authorHandle)) {
    return false;
  }
  if (
    typeof value.authorName !== 'string' ||
    value.authorName.length > 200 ||
    value.authorName.includes('\u0000')
  ) {
    return false;
  }
  if (!isValidRecallAccountId(value.authorAccountId)) {
    return false;
  }
  if (!isValidRecallIsoDate(value.publishedDate)) return false;
  if (
    typeof value.publishedMonth !== 'string' ||
    value.publishedMonth !== value.publishedDate.slice(0, 7)
  ) {
    return false;
  }
  if (
    typeof value.text !== 'string' ||
    value.text.length > MAX_PASSIVE_POST_TEXT_CHARS ||
    value.text.includes('\u0000')
  ) {
    return false;
  }
  if (typeof value.isExcerpt !== 'boolean') return false;
  if (
    value.codeSnippet !== undefined &&
    (typeof value.codeSnippet !== 'string' ||
      value.codeSnippet.length > MAX_PASSIVE_POST_TEXT_CHARS ||
      value.codeSnippet.includes('\u0000'))
  ) {
    return false;
  }
  if (!Array.isArray(value.externalLinks) || value.externalLinks.length > 64) {
    return false;
  }
  for (const rawLink of value.externalLinks) {
    if (!rawLink || typeof rawLink !== 'object' || Array.isArray(rawLink)) return false;
    const link = rawLink as Record<string, unknown>;
    if (!isValidSafeHttpsUrl(link.url)) return false;
    if (
      typeof link.label !== 'string' ||
      link.label.trim().length === 0 ||
      link.label.length > 512 ||
      hasControlCharsInString(link.label)
    ) {
      return false;
    }
    if (link.isShortLink !== undefined && typeof link.isShortLink !== 'boolean') {
      return false;
    }
  }
  if (value.source !== 'web_passive') return false;
  if (
    typeof value.updatedAtMs !== 'number' ||
    !Number.isSafeInteger(value.updatedAtMs) ||
    value.updatedAtMs < 0
  ) {
    return false;
  }
  if (
    value.publishedAtMs !== undefined &&
    value.publishedAtMs !== null &&
    (typeof value.publishedAtMs !== 'number' ||
      !Number.isSafeInteger(value.publishedAtMs) ||
      value.publishedAtMs < 0)
  ) {
    return false;
  }
  if (value.isPreviewTruncated !== undefined && typeof value.isPreviewTruncated !== 'boolean') {
    return false;
  }
  if (
    value.postKind !== undefined &&
    value.postKind !== 'self_original' &&
    value.postKind !== 'self_thread' &&
    value.postKind !== 'self_quote'
  ) {
    return false;
  }
  if (value.isRepost !== undefined && typeof value.isRepost !== 'boolean') return false;
  if (value.isQuote !== undefined && typeof value.isQuote !== 'boolean') return false;
  if (value.isReply !== undefined && typeof value.isReply !== 'boolean') return false;
  if (
    value.inReplyToPostId !== undefined &&
    value.inReplyToPostId !== null &&
    !isValidPostId(value.inReplyToPostId)
  ) {
    return false;
  }
  if (
    value.inReplyToAccountId !== undefined &&
    value.inReplyToAccountId !== null &&
    !isValidRecallAccountId(value.inReplyToAccountId)
  ) {
    return false;
  }
  if (
    value.isConfirmedSelfThread !== undefined &&
    typeof value.isConfirmedSelfThread !== 'boolean'
  ) {
    return false;
  }
  if (
    value.text.trim().length === 0 &&
    value.externalLinks.length === 0 &&
    !(typeof value.codeSnippet === 'string' && value.codeSnippet.trim().length > 0)
  ) {
    return false;
  }
  return true;
}

export function validPassivePermissionMessage(
  value: unknown,
): value is { type: 'xh:passivePermission'; viewer: string } {
  return hasOnlyAllowedPlainKeys(value, ALLOWED_PASSIVE_PERMISSION_KEYS) &&
    value.type === 'xh:passivePermission' &&
    typeof value.viewer === 'string' && /^[a-z0-9_]{1,15}$/.test(value.viewer);
}

export function validPassiveTimelineMessage(value: unknown): value is PassiveTimelineMessage {
  if (!hasOnlyAllowedPlainKeys(value, ALLOWED_PASSIVE_TIMELINE_KEYS)) return false;
  if (value.type !== 'xh:passiveTimeline') return false;
  if (
    !Array.isArray(value.posts) ||
    value.posts.length === 0 ||
    value.posts.length > MAX_PASSIVE_TIMELINE_POSTS
  ) {
    return false;
  }
  if (!value.posts.every(isValidPassivePostEntry)) return false;
  try {
    return recallUtf8ByteLength(JSON.stringify(value)) <= MAX_PASSIVE_TIMELINE_FRAME_BYTES;
  } catch {
    return false;
  }
}
