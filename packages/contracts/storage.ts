import { cloneRecallState, isValidRecallState, type RecallState } from './recall';
import type {
  EmptyStateReason,
  ExternalLink,
  MatchedCommand,
  PartitionSummary,
  SearchResultRow,
} from './search';

export const FOOTPRINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const FOOTPRINT_MAX_ITEMS = 1000;

export type AuthorityMode = 'EXT_IDB' | 'SHARED_SQLITE';

export type MigrationPhase =
  | 'IDLE'
  | 'FWD_FREEZING'
  | 'FWD_COPY_VERIFY'
  | 'FWD_COMMITTING'
  | 'REV_FREEZING'
  | 'REV_COPY_VERIFY'
  | 'REV_COMMITTING';

export type PairingCapability =
  | 'send_ref_card'
  | 'read_search'
  | 'write_bookmarks'
  | 'write_footprints'
  | 'manage_settings'
  | 'import_delete';

export const ALL_PAIRING_CAPABILITIES: readonly PairingCapability[] = [
  'send_ref_card',
  'read_search',
  'write_bookmarks',
  'write_footprints',
  'manage_settings',
  'import_delete',
];

export interface PairingGrant {
  pairingId: string;
  profileLabel: string;
  partitionId: string;
  stableAccountId: string | null;
  displayHandle: string;
  sessionEpoch: number;
  authRev: number;
  capabilities: readonly PairingCapability[];
  recallManagementGranted?: boolean;
  createdAtMs: number;
  revokedAtMs: number | null;
}

export interface AuthRequestToken {
  pairingId: string;
  partitionId: string;
  sessionEpoch: number;
  authRev: number;
}

export interface AuthorityLedgerRecord {
  partitionId: string;
  displayHandle: string;
  displayName: string;
  stableAccountId: string | null;
  mode: AuthorityMode;
  authorityEpoch: number;
  activeMigrationId: string | null;
  migrationPhase: MigrationPhase;
  footprintState: 'off' | 'active' | 'paused';
  dailyDigestEnabled: boolean;
  clearEpoch: number;
  footprintMutationRev: number;
  recall?: RecallState;
  updatedAtMs: number;
}

export interface StoredBookmarkRecord {
  saveId: string;
  partitionId: string;
  postId: string;
  authorHandle: string;
  authorName: string;
  publishedDate: string; // YYYY-MM-DD
  text: string;
  isExcerpt: boolean;
  codeSnippet?: string;
  externalLinks: readonly ExternalLink[];
  mediaSha256s: readonly string[];
  /** Local verification only. Never trust this field from a migration bundle. */
  verifiedMedia?: readonly string[];
  savedDate: string; // YYYY-MM-DD
  savedAtMs: number;
  status: 'unread' | 'read' | 'archived';
  statusUpdatedAtMs: number;
  updatedRev: number;
  lastMutationId: string;
}

export interface StoredTombstoneRecord {
  deletedSaveId: string;
  partitionId: string;
  postId: string;
  deletedAtMs: number;
  mutationId: string;
}

export interface StoredReminderRecord {
  saveId: string;
  reminderId: string;
  partitionId: string;
  postId: string;
  dueAtMs: number;
  state: 'due' | 'delivering' | 'accepted' | 'completed' | 'cancelled';
  reminderRev: number;
  updatedAtMs: number;
}

export interface StoredFootprintRecord {
  partitionId: string;
  postId: string;
  authorHandle: string;
  authorName: string;
  publishedDate: string;
  text: string;
  isExcerpt: boolean;
  externalLinks: readonly ExternalLink[];
  seenAtMs: number;
  expiresAtMs: number;
  clearEpoch: number;
}

export interface StoredTimelineRecord {
  partitionId: string;
  postId: string;
  authorHandle: string;
  authorName: string;
  publishedDate: string; // YYYY-MM-DD
  publishedMonth: string; // YYYY-MM
  text: string;
  isExcerpt: boolean;
  codeSnippet?: string;
  externalLinks: readonly ExternalLink[];
  source: 'official_archive' | 'web_passive';
  updatedAtMs: number;
  publishedAtMs?: number | null;
  authorAccountId?: string | null;
  isPreviewTruncated?: boolean;
  postKind?: 'self_original' | 'self_thread' | 'self_quote';
  isRepost?: boolean;
  isQuote?: boolean;
  isReply?: boolean;
  inReplyToPostId?: string | null;
  inReplyToAccountId?: string | null;
  isConfirmedSelfThread?: boolean;
}

export interface MutationReceipt {
  operation?: 'upsert' | 'state' | 'delete';
  partitionId: string;
  mutationId: string;
  postId: string;
  saveId: string;
  updatedRev: number;
  status?: StoredBookmarkRecord['status'];
  deletedAtMs?: number;
}

export type MigrationSettings = Pick<AuthorityLedgerRecord,
  'footprintState' | 'dailyDigestEnabled' | 'clearEpoch' | 'footprintMutationRev' | 'recall'>;

export function migrationSettings(source: MigrationSettings): MigrationSettings {
  const { footprintState, dailyDigestEnabled, clearEpoch, footprintMutationRev, recall } = source;
  return recall === undefined
    ? { footprintState, dailyDigestEnabled, clearEpoch, footprintMutationRev }
    : {
        footprintState,
        dailyDigestEnabled,
        clearEpoch,
        footprintMutationRev,
        recall: cloneRecallState(recall),
      };
}

export function validMigrationSettings(settings: MigrationSettings | undefined): settings is MigrationSettings {
  return !!settings && ['active', 'paused', 'off'].includes(settings.footprintState) &&
    typeof settings.dailyDigestEnabled === 'boolean' && Number.isSafeInteger(settings.clearEpoch) &&
    settings.clearEpoch >= 1 && Number.isSafeInteger(settings.footprintMutationRev) &&
    settings.footprintMutationRev >= 0 &&
    (settings.recall === undefined || isValidRecallState(settings.recall));
}

export interface PartitionMigrationBundle {
  settings: MigrationSettings;
  receipts?: MutationReceipt[];
  partitionId: string;
  migrationId: string;
  fromEpoch: number;
  bookmarks: StoredBookmarkRecord[];
  footprints: StoredFootprintRecord[];
  timelines: StoredTimelineRecord[];
  reminders: StoredReminderRecord[];
  tombstones: StoredTombstoneRecord[];
}

export interface PostTabContext {
  tabId: number;
  viewerHandle: string;
  postId: string;
  authorHandle: string;
  routePathname: string;
}

export type StorageErrorCode =
  | 'PARTITION_REQUIRED'
  | 'INVALID_PARTITION'
  | 'INVALID_INPUT'
  | 'FORBIDDEN'
  | 'UNPAIRED'
  | 'EPOCH_MISMATCH'
  | 'MIGRATION_FROZEN'
  | 'FROZEN_SEALED_BACKUP'
  | 'TOMBSTONE_SUPPRESSED'
  | 'STALE_CONTEXT'
  | 'CORE_UNAVAILABLE'
  | 'TIMEOUT_UNCONFIRMED'
  | 'LOCK_CONFLICT';

export type StorageResult<T> =
  | ({ ok: true } & T)
  | {
      ok: false;
      code: StorageErrorCode;
      error: string;
      userMessage?: string;
      actualAuthorityEpoch?: number;
      /** Only the rejected manual save may request explicit restoration of this generation. */
      deletedSaveId?: string;
    };

export interface BookmarkUpsertInput {
  partitionId: string;
  authorityEpoch: number;
  mutationId: string;
  requestCreatedAtMs: number;
  trigger: 'manual' | 'x_native_sync';
  clearTombstone?: boolean;
  deletedSaveId?: string;
  post: {
    postId: string;
    authorHandle: string;
    authorName: string;
    publishedDate: string;
    text: string;
    isExcerpt?: boolean;
    codeSnippet?: string;
    externalLinks: readonly ExternalLink[];
    mediaSha256s?: readonly string[];
  };
  nowMs?: number;
}

export interface BookmarkUpdateStateInput {
  /** Reject a stale action when the user saw a different state for this generation. */
  expectedStatus?: StoredBookmarkRecord['status'];
  saveId: string;
  partitionId: string;
  authorityEpoch: number;
  mutationId: string;
  requestCreatedAtMs: number;
  postId: string;
  status: 'unread' | 'read' | 'archived';
  nowMs?: number;
}

export interface BookmarkDeleteInput {
  expectedStatus?: StoredBookmarkRecord['status'];
  saveId: string;
  partitionId: string;
  authorityEpoch: number;
  mutationId: string;
  postId: string;
  nowMs?: number;
}

export interface FootprintRecordInput {
  partitionId: string;
  authorityEpoch: number;
  clearEpoch: number;
  post: {
    postId: string;
    authorHandle: string;
    authorName: string;
    publishedDate: string;
    text: string;
    isExcerpt?: boolean;
    externalLinks: readonly ExternalLink[];
  };
  nowMs?: number;
}

export interface FootprintControlInput {
  partitionId: string;
  authorityEpoch: number;
  action: 'pause' | 'resume' | 'disable' | 'delete_one' | 'clear_partition';
  postId?: string;
  nowMs?: number;
}

export interface TimelineImportBatchInput {
  partitionId: string;
  authorityEpoch: number;
  expectedSelfHandle?: string;
  posts: readonly {
    postId: string;
    authorHandle: string;
    authorName: string;
    publishedDate: string;
    text: string;
    isExcerpt?: boolean;
    codeSnippet?: string;
    externalLinks: readonly ExternalLink[];
    source: 'official_archive' | 'web_passive';
  }[];
  nowMs?: number;
}

export const SEARCH_SCOPES = ['all', 'bookmarks', 'footprints', 'timeline'] as const;
export type SearchScope = typeof SEARCH_SCOPES[number];

export const SEARCH_BOOKMARK_FILTERS = ['all', 'unread', 'links'] as const;
export type SearchBookmarkFilter = typeof SEARCH_BOOKMARK_FILTERS[number];

export function isValidSearchScope(value: unknown): value is SearchScope | undefined {
  return value === undefined || (typeof value === 'string' && (SEARCH_SCOPES as readonly string[]).includes(value));
}

export function isValidSearchBookmarkFilter(value: unknown): value is SearchBookmarkFilter | undefined {
  return (
    value === undefined ||
    (typeof value === 'string' && (SEARCH_BOOKMARK_FILTERS as readonly string[]).includes(value))
  );
}

export interface SearchPartitionInput {
  partitionId: string | null;
  querySeq: number;
  query: string;
  scope?: SearchScope;
  bookmarkFilter?: SearchBookmarkFilter;
  nowMs?: number;
  currentYear?: number;
}

export interface SourceEpochSnapshot {
  authorityEpoch: number;
  clearEpoch: number;
  footprintMutationRev: number;
}

export interface SearchPartitionResult {
  partitionId: string;
  selectedPartition: PartitionSummary;
  querySeq: number;
  partitionRevision?: number;
  sourceEpochSnapshot: SourceEpochSnapshot;
  normalizedRepoQuery: string | null;
  commands: MatchedCommand[];
  dailyDigest: SearchResultRow[];
  items: SearchResultRow[];
  emptyReason: EmptyStateReason | null;
}

export interface StorageProvider {
  getAuthorityState(partitionId: string): Promise<AuthorityLedgerRecord | null>;
  listPartitions(): Promise<readonly AuthorityLedgerRecord[]>;
  ensurePartition(input: {
    partitionId: string;
    displayHandle: string;
    displayName?: string;
    stableAccountId?: string | null;
    footprintState?: 'off' | 'active' | 'paused';
    dailyDigestEnabled?: boolean;
    nowMs?: number;
  }): Promise<AuthorityLedgerRecord>;
  updatePartitionDisplayHandle(input: {
    partitionId: string;
    newDisplayHandle: string;
    newDisplayName?: string;
    nowMs?: number;
  }): Promise<StorageResult<{ ledger: AuthorityLedgerRecord }>>;
  bookmarkUpsert(
    input: BookmarkUpsertInput,
  ): Promise<StorageResult<{ saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number }>>;
  bookmarkUpdateState(
    input: BookmarkUpdateStateInput,
  ): Promise<StorageResult<{ saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number; cancelledReminders: number }>>;
  bookmarkDelete(
    input: BookmarkDeleteInput,
  ): Promise<StorageResult<{ deletedSaveId: string; superseded?: boolean; postId: string; deletedAtMs: number }>>;
  getBookmark(partitionId: string, postId: string): Promise<StoredBookmarkRecord | null>;
  footprintRecord(
    input: FootprintRecordInput,
  ): Promise<StorageResult<{ countAfterWrite: number }>>;
  footprintControl(
    input: FootprintControlInput,
  ): Promise<StorageResult<{ footprintState: AuthorityLedgerRecord['footprintState']; clearEpoch: number; footprintMutationRev: number }>>;
  timelineImportBatch(
    input: TimelineImportBatchInput,
  ): Promise<StorageResult<{ added: number; updated: number; skipped: number }>>;
  searchPartition(
    input: SearchPartitionInput,
  ): Promise<StorageResult<SearchPartitionResult>>;
}

export function isValidPartitionId(id: unknown): id is string {
  return typeof id === 'string' && /^part_[A-Za-z0-9_]{3,40}$/.test(id);
}

export function isValidPostId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(id);
}

declare const URL: new (input: string) => { protocol: string; hostname: string };

export const MAX_REF_CARD_PAYLOAD_BYTES = 64 * 1024;
export const MAX_REF_CARD_TEXT_CHARS = 16_000;
export const MAX_REF_CARD_CODE_CHARS = 8_000;
export const MAX_REF_CARD_LINKS = 32;

export interface DisplayedRefCardPost {
  postId: string;
  authorHandle: string;
  authorName: string;
  publishedDate: string;
  text: string;
  isExcerpt: boolean;
  codeSnippet?: string;
  externalLinks: readonly ExternalLink[];
}

export interface OpenRefCardPayload {
  partitionId: string;
  reqId: string;
  sourceViewer: string;
  displayedPost: DisplayedRefCardPost;
}

export interface OpenRefCardReceipt {
  reqId: string;
  cardId: string;
  uiReady: true;
  deduplicated: boolean;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function isValidRefCardReqId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id);
}

export function isValidNumericPostId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9]{1,32}$/.test(id);
}

export function isValidSafeHttpsUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) return false;
  if (hasControlChars(rawUrl) || /\s/.test(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isValidDisplayedRefCardPost(value: unknown): value is DisplayedRefCardPost {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  if (!isValidNumericPostId(p.postId)) return false;
  if (typeof p.authorHandle !== 'string' || !/^[a-z0-9_]{1,15}$/.test(p.authorHandle)) return false;
  if (
    typeof p.authorName !== 'string' ||
    p.authorName.trim().length === 0 ||
    p.authorName.length > 80 ||
    hasControlChars(p.authorName)
  ) {
    return false;
  }
  if (
    typeof p.publishedDate !== 'string' ||
    p.publishedDate.trim().length === 0 ||
    p.publishedDate.length > 40 ||
    hasControlChars(p.publishedDate)
  ) {
    return false;
  }
  if (
    typeof p.text !== 'string' ||
    p.text.length > MAX_REF_CARD_TEXT_CHARS ||
    p.text.includes('\u0000')
  ) {
    return false;
  }
  if (typeof p.isExcerpt !== 'boolean') return false;
  if (
    p.codeSnippet !== undefined &&
    (typeof p.codeSnippet !== 'string' ||
      p.codeSnippet.length > MAX_REF_CARD_CODE_CHARS ||
      p.codeSnippet.includes('\u0000'))
  ) {
    return false;
  }
  if (!Array.isArray(p.externalLinks) || p.externalLinks.length > MAX_REF_CARD_LINKS) {
    return false;
  }
  for (const item of p.externalLinks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const link = item as Record<string, unknown>;
    if (!isValidSafeHttpsUrl(link.url)) return false;
    if (
      typeof link.label !== 'string' ||
      link.label.trim().length === 0 ||
      link.label.length > 512 ||
      hasControlChars(link.label)
    ) {
      return false;
    }
    if (link.isShortLink !== undefined && typeof link.isShortLink !== 'boolean') {
      return false;
    }
  }
  if (p.text.trim().length === 0 && p.externalLinks.length === 0) {
    return false;
  }
  return true;
}

export function isValidOpenRefCardPayload(value: unknown): value is OpenRefCardPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  if ('bundle' in p && p.bundle !== undefined) return false;
  if (!isValidPartitionId(p.partitionId)) return false;
  if (!isValidRefCardReqId(p.reqId)) return false;
  if (typeof p.sourceViewer !== 'string' || !/^@?[A-Za-z0-9_]{1,15}$/.test(p.sourceViewer)) {
    return false;
  }
  if (!isValidDisplayedRefCardPost(p.displayedPost)) return false;
  try {
    if (utf8ByteLength(JSON.stringify(value)) > MAX_REF_CARD_PAYLOAD_BYTES) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

export interface PartitionInvalidationEvent {
  readonly event: true;
  readonly type: 'core.partitionInvalidated';
  readonly partitionId: string;
  readonly revision: number;
}

export interface WatchPartitionResult {
  readonly watching: boolean;
  readonly partitionId: string;
  readonly revision?: number;
}

export function sameDisplayedRefCardPost(a: DisplayedRefCardPost, b: DisplayedRefCardPost): boolean {
  if (
    a.postId !== b.postId ||
    a.authorHandle !== b.authorHandle ||
    a.authorName !== b.authorName ||
    a.publishedDate !== b.publishedDate ||
    a.text !== b.text ||
    a.isExcerpt !== b.isExcerpt ||
    (a.codeSnippet ?? undefined) !== (b.codeSnippet ?? undefined) ||
    a.externalLinks.length !== b.externalLinks.length
  ) {
    return false;
  }
  for (let i = 0; i < a.externalLinks.length; i += 1) {
    const la = a.externalLinks[i]!;
    const lb = b.externalLinks[i]!;
    if (la.url !== lb.url || la.label !== lb.label || Boolean(la.isShortLink) !== Boolean(lb.isShortLink)) {
      return false;
    }
  }
  return true;
}
