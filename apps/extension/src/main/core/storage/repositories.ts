import { removeArchivedFile, verifiedHashes, withArchiveLock } from './archive';
import {
  INSIGHTS_ACCEPTANCE_TABLE,
  hasCorruptRecallField,
  isInsightsHistoryAcceptanceEnabled,
  isStrictValidRecallHostState,
  type InsightsHistoryAcceptanceOptions,
} from './idb-backend';
import {
  checkLedgerAndViewerGate,
  expireLocalHistoryInTx,
  recordBookmarkCreatedInsightsInTx,
  recordBookmarkMarkedReadInsightsInTx,
  resolveDefaultLocalTimeZone,
  sealAndPurgePartitionInsightsOnReverseCommitInTx,
  sealPartitionInsightsOnForwardCommitInTx,
} from './insights-history';
import { cancelReminder, mutationConflict, planDelete, planStatus } from '@xh/domain/bookmarks';
import { writeGate } from '@xh/domain/partition';
import {
  cloneRecallState,
  isValidRecallState,
  migrationSettings,
  validMigrationSettings,
} from '@xh/contracts';
import { checkSampling, planFootprintChange } from '@xh/domain/footprints';
import {
  resolveMigratedRecallState,
  verifyMigrationRecallIntegrity,
} from '@xh/domain/migration';
import { invalidateRecallHost, mergeTimelineContent } from '@xh/domain/timeline';
import { sameSave, planSave } from '@xh/domain/bookmarks';
// Pure Chrome Extension storage adapter (`EXT_IDB` mode) implementing `StorageProvider`,
// symmetric migration freeze/export/import hooks, immediate footprint purge on forward commit,
// and permanent anti-split-brain write sealing once switched to `SHARED_SQLITE`.
// Zero Node / Electron / React / DOM imports.

import { handleOf } from '@xh/domain';
import { FOOTPRINT_MAX_ITEMS, FOOTPRINT_TTL_MS, isValidPartitionId, isValidPostId } from '@xh/contracts';
import { evaluateUnifiedPartitionSearch } from '@xh/domain';
import type {
  AuthorityLedgerRecord,
  BookmarkDeleteInput,
  BookmarkUpdateStateInput,
  BookmarkUpsertInput,
  FootprintControlInput,
  FootprintRecordInput,
  PartitionMigrationBundle,
  RecallHostState,
  SearchPartitionInput,
  SearchPartitionResult,
  StorageProvider,
  StorageResult,
  StoredBookmarkRecord,
  StoredFootprintRecord,
  StoredReminderRecord,
  StoredTimelineRecord,
  StoredTombstoneRecord,
  TimelineImportBatchInput,
} from '@xh/contracts';

export type { PartitionMigrationBundle };

export interface ExtensionStoreSnapshot {
  ledgers: Map<string, AuthorityLedgerRecord>;
  bookmarks: Map<string, StoredBookmarkRecord>; // `${partitionId}:${postId}`
  tombstones: Map<string, StoredTombstoneRecord>;
  reminders: Map<string, StoredReminderRecord>; // `${reminderId}`
  footprints: Map<string, StoredFootprintRecord>;
  timelines: Map<string, StoredTimelineRecord>;
  appliedMutations: Map<string, { operation?: 'upsert' | 'state' | 'delete'; partitionId: string; saveId: string; postId: string; deletedAtMs?: number; status?: StoredBookmarkRecord['status']; updatedRev: number }>;
  reverseStaging: Map<
    string,
    {
      migrationId: string;
      bookmarks: StoredBookmarkRecord[];
      footprints: StoredFootprintRecord[];
      timelines: StoredTimelineRecord[];
      reminders: StoredReminderRecord[];
      tombstones: StoredTombstoneRecord[];
      settings: PartitionMigrationBundle['settings'];
      receipts?: PartitionMigrationBundle['receipts'];
    }
  >;
  /** Host-local reminder singleton (`key = 'host'`), never exported in partition snapshots or bundles. */
  recallHost?: Map<string, RecallHostState>;
  /** Partition-scoped daily aggregates, never exported or broadcast. */
  insightsAcceptance?: Map<string, unknown>;
}

export interface Scope {
  /** Read the ledger first and omit hidden sources from this single search transaction. */
  searchSources?: boolean;
  postIds?: readonly string[];
  destination?: string;
  partitionId?: string | null;
  allLedgers?: boolean;
  tables: (keyof ExtensionStoreSnapshot)[];
  postId?: string;
  mutationId?: string;
}

export interface ExtensionDbBackend {
  transact<T>(fn: (state: ExtensionStoreSnapshot) => T, scope?: Scope): Promise<T>;
  read<T>(fn: (state: Readonly<ExtensionStoreSnapshot>) => T, scope?: Scope): Promise<T>;
  readonly openNativeDatabase?: () => Promise<IDBDatabase>;
}

export type IndexedDbBackend = ExtensionDbBackend;

export interface ForwardMigrationSummary {
  partitionId: string;
  displayHandle: string;
  mode: AuthorityLedgerRecord['mode'];
  migrationPhase: AuthorityLedgerRecord['migrationPhase'];
  authorityEpoch: number;
  bookmarkCount: number;
  timelineCount: number;
  footprintState: AuthorityLedgerRecord['footprintState'];
  validFootprintCount: number;
  archivedMediaCount: number;
}

export interface ExtensionIdbProvider extends StorageProvider {
  addReminder(record: StoredReminderRecord & { authorityEpoch: number }): Promise<StorageResult<{ reminderId: string }>>;
  listReminders(partitionId: string): Promise<readonly StoredReminderRecord[]>;
  countRawFootprintsInStore(partitionId: string): Promise<number>;
  /** Read-only summary for first-migration user disclosure (zero freeze, zero session creation, zero text exposure). */
  summarizeForwardMigration(params: {
    partitionId: string;
    nowMs?: number;
  }): Promise<StorageResult<ForwardMigrationSummary>>;
  /** Step 1 of Forward Migration (`EXT_IDB -> SHARED_SQLITE`): freeze source writes & persist migrationId. */
  freezeForForwardMigration(params: {
    partitionId: string;
    migrationId: string;
    nowMs?: number;
  }): Promise<StorageResult<{ ledger: AuthorityLedgerRecord; bundle: PartitionMigrationBundle }>>;
  /** Step 2a: Abort / rollback forward migration if copy or SHA-256 verification fails before commit. */
  abortForwardMigration(params: {
    partitionId: string;
    migrationId: string;
    nowMs?: number;
  }): Promise<StorageResult<{ ledger: AuthorityLedgerRecord }>>;
  /** Step 2b: Persist `FWD_COMMITTING` BEFORE sending commit RPC to Core (stays frozen if receipt is lost!). */
  markForwardCommitting(params: {
    partitionId: string;
    migrationId: string;
    nowMs?: number;
  }): Promise<StorageResult<{ ledger: AuthorityLedgerRecord }>>;
  /** Step 3: Confirm Core committed `SHARED_SQLITE` -> seal IDB backup & IMMEDIATELY physically delete all footprints! */
  confirmForwardMigrationCommitted(params: {
    partitionId: string;
    migrationId: string;
    newAuthorityEpoch: number;
    nowMs?: number;
  }): Promise<StorageResult<{ ledger: AuthorityLedgerRecord; purgedFootprintCount: number }>>;
  /** Reverse Migration (`SHARED_SQLITE -> EXT_IDB`): stage batch exported from Core while sealed. */
  stageReverseMigrationBundle(params: {
    bundle: PartitionMigrationBundle;
    nowMs?: number;
  }): Promise<StorageResult<{ stagedBookmarks: number; stagedFootprints: number }>>;
  abortReverseMigration(params: {
    partitionId: string;
    migrationId: string;
    nowMs?: number;
  }): Promise<StorageResult<{ cleared: true }>>;
  commitReverseMigration(params: {
    partitionId: string;
    migrationId: string;
    newAuthorityEpoch: number;
    nowMs?: number;
  }): Promise<StorageResult<{ ledger: AuthorityLedgerRecord }>>;
  /** Disaster recovery when desktop `core.sqlite` was trashed: requires explicit confirmation & mints a brand-new `partitionId`! */
  recoverFromSealedBackupToNewPartition(params: {
    sealedPartitionId: string;
    newPartitionId: string;
    acknowledgePointInTimeLossWarning: boolean;
    nowMs?: number;
  }): Promise<
    StorageResult<{
      newLedger: AuthorityLedgerRecord;
      recoveredBookmarks: number;
      recoveredFootprints: 0;
    }>
  >;
}

export interface ExtensionIdbProviderOptions extends InsightsHistoryAcceptanceOptions {
  readonly timeZone?: () => string;
  /** Ephemeral live proof for a single action, never shared across tabs. */
  readonly verifiedViewer?: string;
}

function createLedger(input: Parameters<StorageProvider['ensurePartition']>[0]): AuthorityLedgerRecord {
  if (!isValidPartitionId(input.partitionId)) {
    throw new Error(`Invalid partitionId: ${input.partitionId}`);
  }
  const cleanHandle = handleOf(input.displayHandle);
  if (!cleanHandle) {
    throw new Error(`Invalid displayHandle: ${input.displayHandle}`);
  }
  const nowMs = input.nowMs ?? Date.now();
  return {
    partitionId: input.partitionId,
    displayHandle: cleanHandle,
    displayName: input.displayName ?? `@${cleanHandle}`,
    stableAccountId: input.stableAccountId ?? null,
    mode: 'EXT_IDB',
    authorityEpoch: 1,
    activeMigrationId: null,
    migrationPhase: 'IDLE',
    footprintState: input.footprintState ?? 'off',
    dailyDigestEnabled: input.dailyDigestEnabled ?? true,
    clearEpoch: 1,
    footprintMutationRev: 0,
    updatedAtMs: nowMs,
  };
}

// Explicit confirmation only. Never adopt an unbound namesake. Recheck uniqueness
// inside the transaction because another tab may have confirmed the same ID.
export function confirmVerifiedLibrary(backend: ExtensionDbBackend, owner: string, viewer: string,
    partitionId: string, original: AuthorityLedgerRecord | undefined, nowMs: number) {
  return backend.transact(s => {
    const same = [...s.ledgers.values()].filter(p =>
      p.stableAccountId === owner || p.recall?.ownerAccountId === owner);
    const current = s.ledgers.get(partitionId);
    if (!original) {
      if (current || same.length) return false;
      s.ledgers.set(partitionId, createLedger({ partitionId, displayHandle: viewer, stableAccountId: owner, nowMs }));
      return true;
    }
    if (!current || same.length !== 1 || same[0]?.partitionId !== original.partitionId ||
        current.displayHandle !== original.displayHandle || current.authorityEpoch !== original.authorityEpoch ||
        current.migrationPhase !== 'IDLE' || hasCorruptRecallField(current) ||
        (current.stableAccountId != null && current.stableAccountId !== owner) ||
        (current.recall?.ownerAccountId && current.recall.ownerAccountId !== owner)) return false;
    // Only the browser's label and verified binding change. Never merge or move records.
    s.ledgers.set(partitionId, { ...current, displayHandle: viewer, stableAccountId: owner, updatedAtMs: nowMs,
      displayName: current.displayName === '@' + current.displayHandle ? '@' + viewer : current.displayName });
    return true;
  }, { tables: ['ledgers'], allLedgers: true });
}

export function createExtensionIdbProvider(
  backend: ExtensionDbBackend,
  options?: ExtensionIdbProviderOptions,
): ExtensionIdbProvider {
  const acceptanceEnabled = isInsightsHistoryAcceptanceEnabled(options);
  const resolveTimeZone = options?.timeZone ?? resolveDefaultLocalTimeZone;
  const bookmarkUpsertTables: (keyof ExtensionStoreSnapshot)[] = acceptanceEnabled
    ? ['appliedMutations', 'bookmarks', 'ledgers', 'tombstones', INSIGHTS_ACCEPTANCE_TABLE]
    : ['appliedMutations', 'bookmarks', 'ledgers', 'tombstones'];
  const bookmarkStateTables: (keyof ExtensionStoreSnapshot)[] = acceptanceEnabled
    ? ['appliedMutations', 'bookmarks', 'ledgers', 'reminders', 'tombstones', INSIGHTS_ACCEPTANCE_TABLE]
    : ['appliedMutations', 'bookmarks', 'ledgers', 'reminders', 'tombstones'];
  const forwardCommitTables: (keyof ExtensionStoreSnapshot)[] = acceptanceEnabled
    ? ['footprints', 'ledgers', 'recallHost', INSIGHTS_ACCEPTANCE_TABLE]
    : ['footprints', 'ledgers', 'recallHost'];
  const reverseCommitTables: (keyof ExtensionStoreSnapshot)[] = acceptanceEnabled
    ? [
        'appliedMutations',
        'bookmarks',
        'footprints',
        'ledgers',
        'recallHost',
        'reminders',
        'reverseStaging',
        'timelines',
        'tombstones',
        INSIGHTS_ACCEPTANCE_TABLE,
      ]
    : [
        'appliedMutations',
        'bookmarks',
        'footprints',
        'ledgers',
        'recallHost',
        'reminders',
        'reverseStaging',
        'timelines',
        'tombstones',
      ];
  function cancelRelated(s: ExtensionStoreSnapshot, input: BookmarkDeleteInput | BookmarkUpdateStateInput, nowMs: number) {
    let count = 0;
    for (const [key, rem] of s.reminders) {
      const cancelled = cancelReminder(rem, input, nowMs);
      if (cancelled) { s.reminders.set(key, cancelled); count++; }
    }
    return count;
  }

  function checkWritableInExtMode(ledger: AuthorityLedgerRecord | undefined, epoch: number) {
    return writeGate(ledger, epoch, 'EXT_IDB');
  }

  function ownerChanged(ledger: AuthorityLedgerRecord, partitionId: string, epoch: number) {
    return options?.verifiedViewer !== undefined &&
      checkLedgerAndViewerGate(ledger, partitionId, epoch, options.verifiedViewer, options.verifiedAccountId) !== null;
  }

  function hasRecallMutationConflict(ledger: AuthorityLedgerRecord | undefined, mutationId: string): boolean {
    if (!ledger || !isValidRecallState(ledger.recall)) return false;
    return ledger.recall.receipts.some(r => r.mutationId === mutationId);
  }

  function hasOtherActiveExtPartitionForOwner(
    ledgers: Iterable<AuthorityLedgerRecord>,
    currentPartitionId: string,
    ownerAccountId: string | null,
  ): boolean {
    if (!ownerAccountId) return false;
    for (const other of ledgers) {
      if (other.partitionId === currentPartitionId || other.mode !== 'EXT_IDB') continue;
      if (other.stableAccountId === ownerAccountId) return true;
      if (isValidRecallState(other.recall) && other.recall.ownerAccountId === ownerAccountId) {
        return true;
      }
    }
    return false;
  }

  function hasValidBundlePartitionRows(bundle: PartitionMigrationBundle): boolean {
    const groups: readonly (readonly { partitionId?: unknown }[])[] = [
      bundle.bookmarks,
      bundle.footprints,
      bundle.timelines,
      bundle.reminders,
      bundle.tombstones,
      bundle.receipts ?? [],
    ];
    return groups.every(
      rows => Array.isArray(rows) && rows.every(row => Boolean(row) && row.partitionId === bundle.partitionId),
    );
  }

  function applyRecallHostInvalidation(
    s: ExtensionStoreSnapshot,
    partitionId: string,
    disable: boolean,
  ): void {
    const hostStore = (s.recallHost ??= new Map<string, RecallHostState>());
    const currentHost: unknown = hostStore.get('host');
    // Never overwrite a corrupted `recallHost` entry with a reset/fresh host state!
    if (currentHost !== undefined && !isStrictValidRecallHostState(currentHost)) {
      return;
    }
    const nextHost = invalidateRecallHost(currentHost, partitionId, disable);
    if (nextHost !== undefined && nextHost !== currentHost) {
      hostStore.set('host', nextHost);
    }
  }

  return {
    getAuthorityState(partitionId: string) {
      return backend.read(s => s.ledgers.get(partitionId) ?? null, { partitionId, tables: ['ledgers'] });
    },

    listPartitions() {
      return backend.read(s => [...s.ledgers.values()], { tables: ['ledgers'] });
    },

    ensurePartition(input) {
      const created = createLedger(input);
      return backend.transact(s => {
        const existing = s.ledgers.get(input.partitionId);
        if (existing) return existing;
        s.ledgers.set(created.partitionId, created);
        return created;
      }, { partitionId: input.partitionId, tables: ['ledgers'] });
    },

    updatePartitionDisplayHandle(input) {
      const clean = handleOf(input.newDisplayHandle);
      if (!clean) {
        return Promise.resolve({ ok: false, code: 'INVALID_INPUT', error: '无效的 @handle 格式' });
      }
      const nowMs = input.nowMs ?? Date.now();
      return backend.transact(s => {
        const ledger = s.ledgers.get(input.partitionId);
        if (!ledger) {
          return { ok: false, code: 'INVALID_PARTITION', error: '分区不存在' };
        }
        const gate = checkWritableInExtMode(ledger, ledger.authorityEpoch);
        if (!gate.ok) return gate;
        const updated: AuthorityLedgerRecord = {
          ...ledger,
          displayHandle: clean,
          displayName: input.newDisplayName ?? ledger.displayName,
          updatedAtMs: nowMs,
        };
        s.ledgers.set(input.partitionId, updated);
        return { ok: true, ledger: updated };
      }, { partitionId: input.partitionId, tables: ['ledgers'] });
    },

    bookmarkUpsert(input: BookmarkUpsertInput) {
      const nowMs = input.nowMs ?? Date.now();
      const author = handleOf(input.post.authorHandle);
      if (!isValidPartitionId(input.partitionId) || !isValidPostId(input.post.postId) || !author) {
        return Promise.resolve({ ok: false, code: 'INVALID_INPUT', error: '收藏参数校验失败' });
      }

      return withArchiveLock(async () => {
        const verified = await verifiedHashes(input.post.mediaSha256s ?? []);
        return backend.transact(s => {
          const gate = checkWritableInExtMode(s.ledgers.get(input.partitionId), input.authorityEpoch);
          if (!gate.ok) return gate;
          if (hasRecallMutationConflict(gate.ledger, input.mutationId)) return mutationConflict;

          if (ownerChanged(gate.ledger, input.partitionId, input.authorityEpoch)) {
            return { ok: false, code: 'STALE_CONTEXT', error: '账号已变化，请重新打开工作台' };
          }
          const mutKey = `${input.partitionId}:${input.mutationId}`;
          const prevMut = s.appliedMutations.get(mutKey);
          if (prevMut && (prevMut.deletedAtMs !== undefined || prevMut.operation === 'state' ||
              prevMut.postId !== input.post.postId)) return mutationConflict;
          if (prevMut) {
            return {
              ok: true,
              saveId: prevMut.saveId,
              superseded: !sameSave(s.bookmarks.get(input.partitionId + ':' + prevMut.postId), prevMut.saveId),
              postId: prevMut.postId,
              status: prevMut.status ?? 'unread',
              updatedRev: prevMut.updatedRev,
            };
          }

          const itemKey = `${input.partitionId}:${input.post.postId}`;
          const existingBookmark = s.bookmarks.get(itemKey);
          const previousSaveId = existingBookmark?.saveId ?? null;
          const tomb = s.tombstones.get(itemKey);
          const decision = planSave(input, existingBookmark, tomb, author, nowMs, crypto.randomUUID());
          if (!decision.ok) return decision;
          const merged = decision.bookmark;
          const supplied = new Set(input.post.mediaSha256s);
          merged.verifiedMedia = [...new Set([...(merged.verifiedMedia ?? []).filter(hash => !supplied.has(hash)), ...verified])];
          if (tomb) s.tombstones.delete(itemKey);
          s.bookmarks.set(itemKey, merged);
          s.appliedMutations.set(mutKey, {
            operation: 'upsert',
            partitionId: input.partitionId,
            saveId: merged.saveId,
            postId: merged.postId,
            status: merged.status,
            updatedRev: merged.updatedRev,
          });
          if (acceptanceEnabled) {
            recordBookmarkCreatedInsightsInTx({
              snapshot: s,
              ledger: gate.ledger,
              authorityEpoch: input.authorityEpoch,
              commitNowMs: nowMs,
              previousSaveId,
              committedSaveId: merged.saveId,
              trigger: input.trigger,
              defaultTimeZone: resolveTimeZone,
              options,
            });
          }
          return {
            ok: true,
            saveId: merged.saveId,
            postId: merged.postId,
            status: merged.status,
            updatedRev: merged.updatedRev,
          };
        }, { partitionId: input.partitionId, mutationId: input.mutationId, postId: input.post.postId, tables: bookmarkUpsertTables });
      });
    },

    bookmarkUpdateState(input: BookmarkUpdateStateInput) {
      const nowMs = input.nowMs ?? Date.now();
      return backend.transact(s => {
        const gate = checkWritableInExtMode(s.ledgers.get(input.partitionId), input.authorityEpoch);
        if (!gate.ok) return gate;
        if (hasRecallMutationConflict(gate.ledger, input.mutationId)) return mutationConflict;

        const itemKey = `${input.partitionId}:${input.postId}`;
        const mutationKey = input.partitionId + ':' + input.mutationId;
        const existingBookmark = s.bookmarks.get(itemKey);
        if (ownerChanged(gate.ledger, input.partitionId, input.authorityEpoch) ||
            (options?.verifiedViewer && (existingBookmark?.partitionId !== input.partitionId ||
              existingBookmark.postId !== input.postId || s.tombstones.has(itemKey)))) {
          return { ok: false, code: 'STALE_CONTEXT', error: '收藏状态或账号已变化，请重新搜索核对' };
        }
        const previous = s.appliedMutations.get(mutationKey);
        if (previous && (previous.operation !== 'state' || previous.postId !== input.postId ||
            previous.saveId !== input.saveId)) return mutationConflict;
        if (previous) return { ok: true, ...previous, status: previous.status ?? 'unread', cancelledReminders: 0,
          superseded: !sameSave(s.bookmarks.get(itemKey), previous.saveId) };
        const plan = planStatus(input, existingBookmark, s.tombstones.get(itemKey)?.deletedAtMs, nowMs);
        if (!plan.ok) return plan;
        const { updated } = plan;
        const nextRev = updated.updatedRev;
        s.bookmarks.set(itemKey, updated);
        s.appliedMutations.set(mutationKey, { partitionId: input.partitionId, saveId: updated.saveId,
          operation: 'state', postId: updated.postId, status: updated.status, updatedRev: nextRev });
        const cancelledReminders = plan.cancelReminders ? cancelRelated(s, input, nowMs) : 0;
        if (acceptanceEnabled && existingBookmark) {
          recordBookmarkMarkedReadInsightsInTx({
            snapshot: s,
            ledger: gate.ledger,
            authorityEpoch: input.authorityEpoch,
            commitNowMs: nowMs,
            previousStatus: existingBookmark.status,
            nextStatus: updated.status,
            sameSaveGeneration: sameSave(existingBookmark, updated.saveId),
            defaultTimeZone: resolveTimeZone,
            options,
          });
        }

        return {
          ok: true,
          saveId: updated.saveId,
          postId: updated.postId,
          status: updated.status,
          updatedRev: nextRev,
          cancelledReminders,
        };
      }, { partitionId: input.partitionId, mutationId: input.mutationId, postId: input.postId, tables: bookmarkStateTables });
    },

    bookmarkDelete(input: BookmarkDeleteInput) {
      const nowMs = input.nowMs ?? Date.now();
      return withArchiveLock(async () => {
        const removed: string[] = [];
        const result = await backend.transact<Awaited<ReturnType<StorageProvider['bookmarkDelete']>>>(s => {
          const gate = checkWritableInExtMode(s.ledgers.get(input.partitionId), input.authorityEpoch);
          if (!gate.ok) return gate;
          if (hasRecallMutationConflict(gate.ledger, input.mutationId)) return mutationConflict;

          const itemKey = `${input.partitionId}:${input.postId}`;
          const mutationKey = input.partitionId + ':' + input.mutationId;
          const previous = s.appliedMutations.get(mutationKey);
          if (previous && (previous.deletedAtMs === undefined || previous.postId !== input.postId ||
              previous.saveId !== input.saveId)) return mutationConflict;
          if (previous?.deletedAtMs !== undefined) return {
            ok: true, deletedSaveId: previous.saveId, postId: previous.postId, deletedAtMs: previous.deletedAtMs,
            superseded: s.tombstones.get(itemKey)?.deletedSaveId !== previous.saveId,
          };
          const target = s.bookmarks.get(itemKey);
          if (ownerChanged(gate.ledger, input.partitionId, input.authorityEpoch) ||
              (options?.verifiedViewer && (target?.partitionId !== input.partitionId || target.postId !== input.postId))) {
            return { ok: false, code: 'STALE_CONTEXT', error: '收藏状态或账号已变化，请重新搜索核对' };
          }
          const prior = s.tombstones.get(itemKey);
          if (prior?.mutationId === input.mutationId) return { ok: true, ...prior };
          const plan = planDelete(input, s.bookmarks.get(itemKey), nowMs);
          if (!plan.ok) return plan;
          s.appliedMutations.set(mutationKey, { partitionId: input.partitionId, postId: input.postId,
            operation: 'delete', saveId: input.saveId, updatedRev: 0, deletedAtMs: nowMs });
          removed.push(...(s.bookmarks.get(itemKey)?.mediaSha256s ?? []));
          s.bookmarks.delete(itemKey);
          s.tombstones.set(itemKey, plan.tombstone);
          cancelRelated(s, input, nowMs);
          if (acceptanceEnabled) expireLocalHistoryInTx(s, gate.ledger, nowMs);
          return { ok: true, postId: input.postId, deletedSaveId: input.saveId, deletedAtMs: nowMs };
        }, { partitionId: input.partitionId, mutationId: input.mutationId, postId: input.postId, tables: bookmarkStateTables });
        if (result.ok && removed.length) {
          // OPFS uses content hashes across partitions. Count sealed copies and staged restores too.
          try {
            const unused = await backend.read(state => {
              const remaining = new Set(removed);
              for (const bm of state.bookmarks.values()) for (const hash of bm.mediaSha256s) remaining.delete(hash);
              for (const staged of state.reverseStaging.values()) {
                for (const bm of staged.bookmarks) for (const hash of bm.mediaSha256s) remaining.delete(hash);
              }
              return [...remaining];
            }, { tables: ['bookmarks', 'reverseStaging'] });
            for (const hash of unused) await removeArchivedFile(hash).catch(() => {});
          } catch { /* Prefer an orphan to deleting a file with uncertain ownership. */ }
        }
        return result;
      });
    },

    getBookmark(partitionId: string, postId: string) {
      return backend.read(s => s.bookmarks.get(`${partitionId}:${postId}`) ?? null, { partitionId, postId, tables: ['bookmarks'] });
    },

    addReminder(record: StoredReminderRecord & { authorityEpoch: number }) {
      return backend.transact(s => {
        const ledger = s.ledgers.get(record.partitionId);
        const gate = checkWritableInExtMode(ledger, record.authorityEpoch);
        if (!gate.ok) return gate;
        if (!sameSave(s.bookmarks.get(record.partitionId + ':' + record.postId), record.saveId)) {
          return { ok: false, code: 'STALE_CONTEXT', error: '提醒所属收藏已删除' };
        }
        const { authorityEpoch, ...reminder } = record;
        void authorityEpoch;
        s.reminders.set(record.partitionId + ':' + record.reminderId, reminder);
        return { ok: true, reminderId: record.reminderId };
      }, { partitionId: record.partitionId, tables: ['bookmarks', 'ledgers', 'reminders'] });
    },

    listReminders(partitionId: string) {
      return backend.read(s =>
        [...s.reminders.values()].filter(r => r.partitionId === partitionId), { partitionId, tables: ['reminders'] });
    },

    countRawFootprintsInStore(partitionId: string) {
      return backend.read(
        s => [...s.footprints.values()].filter(f => f.partitionId === partitionId).length, { partitionId, tables: ['footprints'] });
    },

    footprintRecord(input: FootprintRecordInput) {
      const nowMs = input.nowMs ?? Date.now();
      const author = handleOf(input.post.authorHandle);
      if (!author || !isValidPostId(input.post.postId)) {
        return Promise.resolve({ ok: false, code: 'INVALID_INPUT', error: '无效的足迹记录' });
      }

      return backend.transact(s => {
        const gate = checkWritableInExtMode(s.ledgers.get(input.partitionId), input.authorityEpoch);
        if (!gate.ok) return gate;
        const ledger = gate.ledger;

        const allowed = checkSampling(ledger, input.clearEpoch);
        if (!allowed.ok) return allowed;

        // 1st-point expiry purge + 1000-item cap within transaction
        for (const [k, fp] of s.footprints.entries()) {
          if (fp.partitionId === input.partitionId && fp.expiresAtMs <= nowMs) {
            s.footprints.delete(k);
          }
        }

        const key = `${input.partitionId}:${input.post.postId}`;
        s.footprints.set(key, {
          partitionId: input.partitionId,
          postId: input.post.postId,
          authorHandle: author,
          authorName: input.post.authorName.trim() || `@${author}`,
          publishedDate: input.post.publishedDate,
          text: input.post.text,
          isExcerpt: Boolean(input.post.isExcerpt),
          externalLinks: [...input.post.externalLinks],
          seenAtMs: nowMs,
          expiresAtMs: nowMs + FOOTPRINT_TTL_MS,
          clearEpoch: ledger.clearEpoch,
        });

        const partFootprints = [...s.footprints.entries()]
          .filter(([, f]) => f.partitionId === input.partitionId)
          .sort((a, b) => b[1].seenAtMs - a[1].seenAtMs || (a[0] < b[0] ? 1 : -1));

        for (const [k] of partFootprints.slice(FOOTPRINT_MAX_ITEMS)) {
          s.footprints.delete(k);
        }

        return {
          ok: true,
          countAfterWrite: Math.min(partFootprints.length, FOOTPRINT_MAX_ITEMS),
        };
      }, { partitionId: input.partitionId, tables: ['footprints', 'ledgers'] });
    },

    footprintControl(input: FootprintControlInput) {
      const nowMs = input.nowMs ?? Date.now();
      return backend.transact(s => {
        const gate = checkWritableInExtMode(s.ledgers.get(input.partitionId), input.authorityEpoch);
        if (!gate.ok) return gate;
        const plan = planFootprintChange(gate.ledger, input);
        if (!plan.ok) return plan;
        const ledger = { ...gate.ledger, ...plan.settings, updatedAtMs: nowMs };
        if (input.action === 'delete_one') s.footprints.delete(input.partitionId + ':' + input.postId);
        if (input.action === 'clear_partition') {
          for (const [key, fp] of s.footprints) if (fp.partitionId === input.partitionId) s.footprints.delete(key);
        }

        s.ledgers.set(input.partitionId, ledger);
        return {
          ok: true,
          footprintState: ledger.footprintState,
          clearEpoch: ledger.clearEpoch,
          footprintMutationRev: ledger.footprintMutationRev,
        };
      }, { partitionId: input.partitionId, tables: ['footprints', 'ledgers'] });
    },

    timelineImportBatch(input: TimelineImportBatchInput) {
      const nowMs = input.nowMs ?? Date.now();
      if (input.posts.length > 200) {
        return Promise.resolve({
          ok: false,
          code: 'INVALID_INPUT',
          error: '单批导入上限为 200 条',
        });
      }
      return backend.transact(s => {
        const gate = checkWritableInExtMode(s.ledgers.get(input.partitionId), input.authorityEpoch);
        if (!gate.ok) return gate;
        const expectedSelf = handleOf(gate.ledger.displayHandle);

        let added = 0;
        let updated = 0;
        let skipped = 0;

        for (const p of input.posts) {
          const author = handleOf(p.authorHandle);
          if (!author || !isValidPostId(p.postId) || (expectedSelf && author !== expectedSelf)) {
            skipped += 1;
            continue;
          }
          const key = `${input.partitionId}:${p.postId}`;
          const existing = s.timelines.get(key);
          const publishedMonth = p.publishedDate.slice(0, 7);

          if (!existing) {
            s.timelines.set(key, {
              partitionId: input.partitionId,
              postId: p.postId,
              authorHandle: author,
              authorName: p.authorName.trim() || `@${author}`,
              publishedDate: p.publishedDate,
              publishedMonth,
              publishedAtMs: null,
              authorAccountId: null,
              text: p.text,
              isExcerpt: Boolean(p.isExcerpt),
              codeSnippet: p.codeSnippet,
              externalLinks: [...p.externalLinks],
              source: p.source,
              updatedAtMs: nowMs,
            });
            added += 1;
          } else {
            // Never allow legacy @handle-only `timelineImportBatch` to overwrite or pollute a record with `authorAccountId`!
            if (existing.authorAccountId !== null && existing.authorAccountId !== undefined) {
              skipped += 1;
              continue;
            }
            // Short excerpt NEVER overwrites full text (`ADR-002` / `T-P4-01`)!
            const merged = mergeTimelineContent(existing, p);
            if (!merged) { skipped += 1; continue; }
            s.timelines.set(key, { ...existing, ...merged, updatedAtMs: nowMs });
            updated += 1;
          }
        }

        // Note: re-importing an older archive NEVER deletes existing local posts!
        return { ok: true, added, updated, skipped };
      }, { partitionId: input.partitionId, postIds: input.posts.map(post => post.postId), tables: ['ledgers', 'timelines'] });
    },

    searchPartition(input: SearchPartitionInput): Promise<StorageResult<SearchPartitionResult>> {
      const nowMs = input.nowMs ?? Date.now();
      const { partitionId } = input;
      if (!partitionId) {
        return Promise.resolve({
          ok: false, code: 'PARTITION_REQUIRED', error: '必须明确选定单个分区后才能检索（禁止默认偷读上一活跃账号）',
        });
      }
      return backend.read(s => {
        const ledger = s.ledgers.get(partitionId);
        if (!ledger) {
          return { ok: false, code: 'INVALID_PARTITION', error: '分区不存在' };
        }
        if (ledger.mode === 'SHARED_SQLITE') {
          return {
            ok: false,
            code: 'FROZEN_SEALED_BACKUP',
            error: '该分区权威数据位于本地共享 SQLite，日常检索不得读取已封存的旧扩展备份',
          };
        }

        const result = evaluateUnifiedPartitionSearch({
          ledger,
          bookmarks: [...s.bookmarks.values()],
          footprints: [...s.footprints.values()],
          timelines: ledger.recall?.timelineEnabled === false ? [] : [...s.timelines.values()],
          querySeq: input.querySeq,
          query: input.query,
          scope: input.scope,
          bookmarkFilter: input.bookmarkFilter,
          nowMs,
          currentYear: input.currentYear,
        });
        return { ok: true, ...result };
      }, { partitionId, searchSources: true, tables: ['bookmarks', 'footprints', 'ledgers', 'timelines'] });
    },

    summarizeForwardMigration({ partitionId, nowMs = Date.now() }) {
      return backend.read(s => {
        const ledger = s.ledgers.get(partitionId);
        if (!ledger) return { ok: false, code: 'INVALID_PARTITION', error: '分区不存在' };
        if (hasCorruptRecallField(ledger)) {
          return { ok: false, code: 'INVALID_INPUT', error: 'CORRUPT_RECALL_STATE' };
        }
        const partitionTimelines = [...s.timelines.values()].filter(
          tm => tm.partitionId === partitionId,
        );
        const integrity = verifyMigrationRecallIntegrity({
          partitionId,
          targetStableAccountId: ledger.stableAccountId,
          targetRecall: ledger.recall,
          existingTimelines: partitionTimelines,
        });
        if (!integrity.ok) {
          return { ok: false, code: integrity.code, error: integrity.error };
        }
        let bookmarkCount = 0;
        let archivedMediaCount = 0;
        for (const bm of s.bookmarks.values()) {
          if (bm.partitionId === partitionId) {
            bookmarkCount += 1;
            archivedMediaCount += bm.mediaSha256s.length;
          }
        }
        const timelineCount = partitionTimelines.length;
        let validFootprintCount = 0;
        for (const fp of s.footprints.values()) {
          if (fp.partitionId === partitionId && fp.clearEpoch === ledger.clearEpoch && fp.expiresAtMs > nowMs) {
            validFootprintCount += 1;
          }
        }
        return {
          ok: true,
          partitionId: ledger.partitionId,
          displayHandle: ledger.displayHandle,
          mode: ledger.mode,
          migrationPhase: ledger.migrationPhase,
          authorityEpoch: ledger.authorityEpoch,
          bookmarkCount,
          timelineCount,
          footprintState: ledger.footprintState,
          validFootprintCount,
          archivedMediaCount,
        };
      }, { partitionId, tables: ['bookmarks', 'footprints', 'ledgers', 'timelines'] });
    },

    freezeForForwardMigration({ partitionId, migrationId, nowMs = Date.now() }) {
      return backend.transact(s => {
        const ledger = s.ledgers.get(partitionId);
        if (!ledger) return { ok: false, code: 'INVALID_PARTITION', error: '分区不存在' };
        if (ledger.mode === 'SHARED_SQLITE') {
          return { ok: false, code: 'FROZEN_SEALED_BACKUP', error: '分区已处于 SHARED_SQLITE 模式' };
        }
        if (ledger.migrationPhase !== 'IDLE' && ledger.activeMigrationId !== migrationId) {
          return { ok: false, code: 'MIGRATION_FROZEN', error: '已有另一场迁移正在进行' };
        }

        if (ledger.migrationPhase === 'FWD_COMMITTING') {
          return { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '请先对账' };
        }
        if (hasCorruptRecallField(ledger)) {
          return { ok: false, code: 'INVALID_INPUT', error: 'CORRUPT_RECALL_STATE' };
        }
        const partitionTimelines = [...s.timelines.values()].filter(
          t => t.partitionId === partitionId,
        );
        const integrity = verifyMigrationRecallIntegrity({
          partitionId,
          targetStableAccountId: ledger.stableAccountId,
          targetRecall: ledger.recall,
          existingTimelines: partitionTimelines,
        });
        if (!integrity.ok) {
          return { ok: false, code: integrity.code, error: integrity.error };
        }

        if (acceptanceEnabled) expireLocalHistoryInTx(s, ledger, nowMs);
        const frozenAt = ledger.activeMigrationId === migrationId ? ledger.updatedAtMs : nowMs;
        const nextLedger: AuthorityLedgerRecord = {
          ...ledger,
          activeMigrationId: migrationId,
          migrationPhase: 'FWD_COPY_VERIFY',
          updatedAtMs: frozenAt,
        };
        s.ledgers.set(partitionId, nextLedger);
        // Invalidate active delivery/click tokens while frozen; plan stays recoverable if copy is aborted.
        applyRecallHostInvalidation(s, partitionId, false);

        // Strip expired footprints at migration export boundary (5th-point expiry rule!)
        const validFootprints = [...s.footprints.values()].filter(
          f => f.partitionId === partitionId && f.clearEpoch === ledger.clearEpoch && f.expiresAtMs > frozenAt,
        );
        const bundle: PartitionMigrationBundle = {
          partitionId,
          migrationId,
          fromEpoch: ledger.authorityEpoch,
          settings: migrationSettings(ledger),
          receipts: [...s.appliedMutations.entries()].filter(([, value]) => value.partitionId === partitionId)
            .map(([key, value]) => ({ ...value, mutationId: key.slice(partitionId.length + 1) })),
          bookmarks: [...s.bookmarks.values()].filter(b => b.partitionId === partitionId),
          footprints: validFootprints,
          timelines: partitionTimelines,
          reminders: [...s.reminders.values()].filter(r => r.partitionId === partitionId),
          tombstones: [...s.tombstones.values()].filter(t => t.partitionId === partitionId),
        };

        return { ok: true, ledger: nextLedger, bundle };
      }, { partitionId, tables: [
        'appliedMutations', 'bookmarks', 'footprints', 'ledgers', 'recallHost', 'reminders', 'timelines', 'tombstones',
        ...(acceptanceEnabled ? [INSIGHTS_ACCEPTANCE_TABLE] as const : []),
      ] });
    },

    abortForwardMigration({ partitionId, migrationId, nowMs = Date.now() }) {
      return backend.transact(s => {
        const ledger = s.ledgers.get(partitionId);
        if (!ledger) return { ok: false, code: 'INVALID_PARTITION', error: '分区不存在' };
        if (ledger.mode === 'SHARED_SQLITE') {
          return { ok: false, code: 'FROZEN_SEALED_BACKUP', error: '已提交切换，不可按取消解冻旧库' };
        }
        if (ledger.activeMigrationId !== migrationId || ledger.migrationPhase !== 'FWD_COPY_VERIFY') {
          return { ok: false, code: 'INVALID_INPUT', error: '仅复制阶段可取消，提交中须先对账' };
        }
        const restored: AuthorityLedgerRecord = {
          ...ledger,
          activeMigrationId: null,
          migrationPhase: 'IDLE',
          updatedAtMs: nowMs,
        };
        s.ledgers.set(partitionId, restored);
        return { ok: true, ledger: restored };
      }, { partitionId, tables: ['ledgers'] });
    },

    markForwardCommitting({ partitionId, migrationId, nowMs = Date.now() }) {
      return backend.transact(s => {
        const ledger = s.ledgers.get(partitionId);
        if (!ledger || ledger.activeMigrationId !== migrationId) {
          return { ok: false, code: 'INVALID_INPUT', error: '无效的迁移上下文' };
        }
        const next: AuthorityLedgerRecord = {
          ...ledger,
          migrationPhase: 'FWD_COMMITTING',
          updatedAtMs: nowMs,
        };
        s.ledgers.set(partitionId, next);
        return { ok: true, ledger: next };
      }, { partitionId, tables: ['ledgers'] });
    },

    confirmForwardMigrationCommitted({ partitionId, migrationId, newAuthorityEpoch, nowMs = Date.now() }) {
      return backend.transact(s => {
        const ledger = s.ledgers.get(partitionId);
        if (!ledger) return { ok: false, code: 'INVALID_PARTITION', error: '分区不存在' };
        if (
          ledger.mode === 'SHARED_SQLITE' &&
          ledger.authorityEpoch === newAuthorityEpoch
        ) {
          if (acceptanceEnabled) {
            sealPartitionInsightsOnForwardCommitInTx(s, partitionId, newAuthorityEpoch, options);
          }
          return { ok: true, ledger, purgedFootprintCount: 0 };
        }
        if (ledger.activeMigrationId && ledger.activeMigrationId !== migrationId) {
          return { ok: false, code: 'INVALID_INPUT', error: 'migrationId 不匹配' };
        }

        // CRITICAL PRIVACY RULE (`DATA-AND-CONTRACTS.md §2.2`):
        // Immediately physically delete ALL footprint copies from old IDB so day-8 backup/export has 0 footprints!
        let purgedFootprintCount = 0;
        for (const [k, fp] of s.footprints.entries()) {
          if (fp.partitionId === partitionId) {
            s.footprints.delete(k);
            purgedFootprintCount += 1;
          }
        }

        const committed: AuthorityLedgerRecord = {
          ...ledger,
          mode: 'SHARED_SQLITE',
          authorityEpoch: newAuthorityEpoch,
          activeMigrationId: null,
          migrationPhase: 'IDLE',
          updatedAtMs: nowMs,
        };
        s.ledgers.set(partitionId, committed);
        // Disable extension host schedule on authority handoff while retaining host occupiedDay limit.
        applyRecallHostInvalidation(s, partitionId, true);
        if (acceptanceEnabled) {
          sealPartitionInsightsOnForwardCommitInTx(s, partitionId, newAuthorityEpoch, options);
        }
        return { ok: true, ledger: committed, purgedFootprintCount };
      }, { partitionId, tables: forwardCommitTables });
    },

    stageReverseMigrationBundle({ bundle, nowMs = Date.now() }) {
      return backend.transact(s => {
        const ledger = s.ledgers.get(bundle.partitionId);
        if (!ledger) return { ok: false, code: 'INVALID_PARTITION', error: '分区不存在' };
        if (hasCorruptRecallField(ledger) || hasCorruptRecallField(bundle.settings)) {
          return { ok: false, code: 'INVALID_INPUT', error: 'CORRUPT_RECALL_STATE' };
        }
        if (
          !validMigrationSettings(bundle.settings) ||
          !hasValidBundlePartitionRows(bundle) ||
          ledger.mode !== 'SHARED_SQLITE' ||
          (ledger.activeMigrationId && ledger.activeMigrationId !== bundle.migrationId)
        ) {
          return { ok: false, code: 'INVALID_INPUT', error: '回迁设置或会话无效' };
        }
        const existingTimelines = [...s.timelines.values()].filter(
          t => t.partitionId === bundle.partitionId,
        );
        const integrity = verifyMigrationRecallIntegrity({
          partitionId: bundle.partitionId,
          targetStableAccountId: ledger.stableAccountId,
          targetRecall: ledger.recall,
          existingTimelines,
          sourceRecall: bundle.settings.recall,
          incomingTimelines: bundle.timelines,
        });
        if (!integrity.ok) {
          return { ok: false, code: integrity.code, error: integrity.error };
        }
        if (
          hasOtherActiveExtPartitionForOwner(
            s.ledgers.values(),
            bundle.partitionId,
            integrity.resolvedOwnerAccountId,
          )
        ) {
          return { ok: false, code: 'FORBIDDEN', error: 'ACCOUNT_MISMATCH' };
        }

        const validFps = bundle.footprints.filter(
          f => f.expiresAtMs > nowMs && f.clearEpoch === bundle.settings.clearEpoch,
        );
        s.reverseStaging.set(bundle.partitionId, {
          migrationId: bundle.migrationId,
          bookmarks: [...bundle.bookmarks],
          receipts: bundle.receipts,
          settings: migrationSettings(bundle.settings),
          footprints: validFps,
          timelines: [...bundle.timelines],
          reminders: [...bundle.reminders],
          tombstones: [...bundle.tombstones],
        });
        s.ledgers.set(bundle.partitionId, {
          ...ledger,
          activeMigrationId: bundle.migrationId,
          migrationPhase: 'REV_COMMITTING',
          updatedAtMs: nowMs,
        });
        return {
          ok: true,
          stagedBookmarks: bundle.bookmarks.length,
          stagedFootprints: validFps.length,
        };
      }, { partitionId: bundle.partitionId, allLedgers: true, tables: ['ledgers', 'reverseStaging', 'timelines'] });
    },

    abortReverseMigration({ partitionId, migrationId, nowMs = Date.now() }) {
      return backend.transact(s => {
        const ledger = s.ledgers.get(partitionId);
        if (ledger?.migrationPhase.endsWith('COMMITTING') ||
            ledger?.activeMigrationId && ledger.activeMigrationId !== migrationId) {
          return { ok: false, code: 'MIGRATION_FROZEN', error: '提交期间或迁移编号不符，不能本地解冻' };
        }
        s.reverseStaging.delete(partitionId);
        if (ledger && ledger.activeMigrationId === migrationId) {
          s.ledgers.set(partitionId, {
            ...ledger,
            activeMigrationId: null,
            migrationPhase: 'IDLE',
            updatedAtMs: nowMs,
          });
        }
        return { ok: true, cleared: true };
      }, { partitionId, tables: ['ledgers', 'reverseStaging'] });
    },

    commitReverseMigration({ partitionId, migrationId, newAuthorityEpoch, nowMs = Date.now() }) {
      return backend.transact(s => {
        const ledger = s.ledgers.get(partitionId);
        if (!ledger) return { ok: false, code: 'INVALID_PARTITION', error: '分区不存在' };
        if (hasCorruptRecallField(ledger)) {
          return { ok: false, code: 'INVALID_INPUT', error: 'CORRUPT_RECALL_STATE' };
        }
        if (ledger.mode === 'EXT_IDB' && ledger.authorityEpoch === newAuthorityEpoch) {
          return { ok: true, ledger };
        }
        const staged = s.reverseStaging.get(partitionId);
        if (!staged || staged.migrationId !== migrationId) {
          return { ok: false, code: 'INVALID_INPUT', error: '未找到匹配的回迁暂存批次' };
        }
        if (hasCorruptRecallField(staged.settings)) {
          return { ok: false, code: 'INVALID_INPUT', error: 'CORRUPT_RECALL_STATE' };
        }
        if (
          !validMigrationSettings(staged.settings) ||
          ledger.activeMigrationId !== migrationId ||
          ledger.migrationPhase !== 'REV_COMMITTING'
        ) {
          return { ok: false, code: 'INVALID_INPUT', error: '回迁设置或会话不匹配，请保持冻结' };
        }
        const existingTimelines = [...s.timelines.values()].filter(
          t => t.partitionId === partitionId,
        );
        const integrity = verifyMigrationRecallIntegrity({
          partitionId,
          targetStableAccountId: ledger.stableAccountId,
          targetRecall: ledger.recall,
          existingTimelines,
          sourceRecall: staged.settings.recall,
          incomingTimelines: staged.timelines,
        });
        if (!integrity.ok) {
          return { ok: false, code: integrity.code, error: integrity.error };
        }
        if (
          hasOtherActiveExtPartitionForOwner(
            s.ledgers.values(),
            partitionId,
            integrity.resolvedOwnerAccountId,
          )
        ) {
          return { ok: false, code: 'FORBIDDEN', error: 'ACCOUNT_MISMATCH' };
        }

        const resolvedRecall = resolveMigratedRecallState({
          replacingSealedTarget: true,
          target: ledger.recall,
          source: staged.settings.recall,
          localDate: '2026-01-01',
          targetStableAccountId: ledger.stableAccountId,
          sourceStableAccountId: staged.settings.recall?.ownerAccountId ?? null,
        });

        for (const [key, entry] of s.appliedMutations) if (entry.partitionId === partitionId) s.appliedMutations.delete(key);
        // Replace partition tables atomically from verified reverse staging
        for (const [k, v] of s.bookmarks.entries()) if (v.partitionId === partitionId) s.bookmarks.delete(k);
        for (const [k, v] of s.tombstones.entries()) if (v.partitionId === partitionId) s.tombstones.delete(k);
        for (const [k, v] of s.footprints.entries()) if (v.partitionId === partitionId) s.footprints.delete(k);
        for (const [k, v] of s.timelines.entries()) if (v.partitionId === partitionId) s.timelines.delete(k);
        for (const [k, v] of s.reminders.entries()) if (v.partitionId === partitionId) s.reminders.delete(k);

        for (const receipt of staged.receipts ?? []) {
          const { mutationId, ...value } = receipt;
          s.appliedMutations.set(partitionId + ':' + mutationId, value);
        }
        for (const b of staged.bookmarks) s.bookmarks.set(`${partitionId}:${b.postId}`, { ...b, verifiedMedia: [] });
        for (const t of staged.tombstones) s.tombstones.set(`${partitionId}:${t.postId}`, t);
        for (const f of staged.footprints) {
          if (f.expiresAtMs > nowMs) s.footprints.set(`${partitionId}:${f.postId}`, f);
        }
        for (const tm of staged.timelines) {
          s.timelines.set(`${partitionId}:${tm.postId}`, {
            ...tm,
            partitionId,
            publishedAtMs: tm.publishedAtMs ?? null,
            authorAccountId: tm.authorAccountId ?? null,
          });
        }
        for (const r of staged.reminders) s.reminders.set(partitionId + ':' + r.reminderId, r);

        s.reverseStaging.delete(partitionId);
        // Old host plan bound to previous epoch cannot auto-resume on reverse switch without re-confirmation.
        applyRecallHostInvalidation(s, partitionId, true);
        if (acceptanceEnabled) {
          sealAndPurgePartitionInsightsOnReverseCommitInTx(
            s,
            partitionId,
            newAuthorityEpoch,
            options,
          );
        }

        const { recall: _staleSealedRecall, ...ledgerWithoutStaleRecall } = ledger;
        void _staleSealedRecall;
        const cleanSettings = migrationSettings(staged.settings);
        delete cleanSettings.recall;
        const nextLedger: AuthorityLedgerRecord = {
          ...ledgerWithoutStaleRecall,
          ...cleanSettings,
          stableAccountId: ledger.stableAccountId ?? integrity.resolvedOwnerAccountId,
          ...(resolvedRecall !== undefined ? { recall: resolvedRecall } : {}),
          mode: 'EXT_IDB',
          authorityEpoch: newAuthorityEpoch,
          activeMigrationId: null,
          migrationPhase: 'IDLE',
          updatedAtMs: nowMs,
        };
        s.ledgers.set(partitionId, nextLedger);
        return { ok: true, ledger: nextLedger };
      }, { partitionId, allLedgers: true, tables: reverseCommitTables });
    },

    recoverFromSealedBackupToNewPartition({
      sealedPartitionId,
      newPartitionId,
      acknowledgePointInTimeLossWarning,
      nowMs = Date.now(),
    }) {
      if (!acknowledgePointInTimeLossWarning) {
        return Promise.resolve({
          ok: false,
          code: 'FORBIDDEN',
          error: '从旧封存备份恢复前必须由用户显式确认时间点有损风险提示',
        });
      }
      if (!isValidPartitionId(newPartitionId) || newPartitionId === sealedPartitionId) {
        return Promise.resolve({
          ok: false,
          code: 'INVALID_INPUT',
          error: '灾后恢复必须分配全新的独立 partitionId（防重装旧桌面后同名自动合并）',
        });
      }
      return backend.transact(s => {
        if (s.ledgers.has(newPartitionId)) return { ok: false, code: 'INVALID_INPUT', error: '目标分区已存在' };
        const oldLedger = s.ledgers.get(sealedPartitionId);
        if (oldLedger && oldLedger.mode !== 'SHARED_SQLITE') return { ok: false, code: 'INVALID_INPUT', error: '仅可恢复封存备份' };
        if (!oldLedger) return { ok: false, code: 'INVALID_PARTITION', error: '旧封存分区不存在' };
        if (hasCorruptRecallField(oldLedger)) {
          return { ok: false, code: 'INVALID_INPUT', error: 'CORRUPT_RECALL_STATE' };
        }
        const sealedTimelines = [...s.timelines.values()].filter(
          tm => tm.partitionId === sealedPartitionId,
        );
        const integrity = verifyMigrationRecallIntegrity({
          partitionId: sealedPartitionId,
          targetStableAccountId: oldLedger.stableAccountId,
          targetRecall: oldLedger.recall,
          existingTimelines: sealedTimelines,
        });
        if (!integrity.ok) {
          return { ok: false, code: integrity.code, error: integrity.error };
        }
        if (
          hasOtherActiveExtPartitionForOwner(
            s.ledgers.values(),
            newPartitionId,
            integrity.resolvedOwnerAccountId,
          )
        ) {
          return { ok: false, code: 'FORBIDDEN', error: 'ACCOUNT_MISMATCH' };
        }

        const { recall: oldRecall, ...oldLedgerRest } = oldLedger;
        const newLedger: AuthorityLedgerRecord = {
          ...oldLedgerRest,
          stableAccountId: oldLedger.stableAccountId ?? integrity.resolvedOwnerAccountId,
          ...(oldRecall ? { recall: { ...cloneRecallState(oldRecall), receipts: [] } } : {}),
          partitionId: newPartitionId,
          mode: 'EXT_IDB',
          authorityEpoch: 1,
          activeMigrationId: null,
          migrationPhase: 'IDLE',
          clearEpoch: 1,
          footprintMutationRev: 0,
          updatedAtMs: nowMs,
        };
        s.ledgers.set(newPartitionId, newLedger);

        let recoveredBookmarks = 0;
        for (const bm of s.bookmarks.values()) {
          if (bm.partitionId === sealedPartitionId) {
            s.bookmarks.set(`${newPartitionId}:${bm.postId}`, {
              ...bm,
              partitionId: newPartitionId,
            });
            recoveredBookmarks += 1;
          }
        }
        for (const tm of sealedTimelines) {
          s.timelines.set(`${newPartitionId}:${tm.postId}`, {
            ...tm,
            partitionId: newPartitionId,
            publishedAtMs: tm.publishedAtMs ?? null,
            authorAccountId: tm.authorAccountId ?? null,
          });
        }
        for (const tb of s.tombstones.values()) {
          if (tb.partitionId === sealedPartitionId) {
            s.tombstones.set(`${newPartitionId}:${tb.postId}`, {
              ...tb,
              partitionId: newPartitionId,
            });
          }
        }
        // Footprints were already wiped at forward commit and are NEVER copied in disaster recovery!
        return {
          ok: true,
          newLedger,
          recoveredBookmarks,
          recoveredFootprints: 0,
        };
      }, { partitionId: sealedPartitionId, destination: newPartitionId, allLedgers: true, tables: ['ledgers', 'bookmarks', 'timelines', 'tombstones'] });
    },
  };
}
