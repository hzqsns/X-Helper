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
  'footprintState' | 'dailyDigestEnabled' | 'clearEpoch' | 'footprintMutationRev'>;

export function migrationSettings(source: MigrationSettings): MigrationSettings {
  const { footprintState, dailyDigestEnabled, clearEpoch, footprintMutationRev } = source;
  return { footprintState, dailyDigestEnabled, clearEpoch, footprintMutationRev };
}

export function validMigrationSettings(settings: MigrationSettings | undefined): settings is MigrationSettings {
  return !!settings && ['active', 'paused', 'off'].includes(settings.footprintState) &&
    typeof settings.dailyDigestEnabled === 'boolean' && Number.isSafeInteger(settings.clearEpoch) &&
    settings.clearEpoch >= 1 && Number.isSafeInteger(settings.footprintMutationRev) && settings.footprintMutationRev >= 0;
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

