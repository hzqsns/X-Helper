import {
  isValidDisplayedRefCardPost,
  isValidPartitionId,
  isValidRefCardReqId,
  type AuthorityMode,
  type DisplayedRefCardPost,
} from '@xh/contracts';
import type { Settings } from '@xh/domain/filtering';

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

export const actions = ['list', 'create', 'pair', 'previewMigrate', 'migrate', 'reverse', 'search', 'save', 'reconcile', 'media', 'cancelMigration'] as const;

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

export interface LibraryRequest {
  type: 'library';
  action: typeof actions[number];
  viewer: string;
  partitionId?: string;
  profileLabel?: string;
  query?: string;
  expectedPostId?: string;
  confirmMigration?: boolean;
  sourceTabId?: number;
}
export interface LibraryReply {
  ok: boolean;
  message: string;
  createdPartitionId?: string;
  saveOutcome?: LibrarySaveOutcome;
  savedPostId?: string;
  reconciledPostId?: string;
  requiresMigrationConfirm?: boolean;
  migrationPreview?: ForwardMigrationPreview;
  partitionRevision?: number;
  pendingMedia?: number; failedMedia?: string[]; canCancel?: boolean;
  partitions?: { partitionId: string; displayHandle: string; mode: string; pendingMedia?: number; failedMedia?: string[]; canCancel?: boolean }[];
  items?: {
    text: string;
    postId: string;
    read: boolean;
    bookmarkStatus?: 'unread' | 'read' | 'archived';
    authorHandle?: string;
    publishedDate?: string;
    postUrl?: string;
  }[];
}

export function isValidOptionalTabId(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

export function validLibraryMessage(value: unknown): value is LibraryRequest {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<LibraryRequest>;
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
