import {
  isRecallHostState,
  isValidPartitionId,
  isValidPostId,
  isValidRecallAccountId,
  isValidRecallState,
  type AuthorityLedgerRecord,
  type RecallHostState,
  type StoredTimelineRecord,
} from '@xh/contracts';
import { parseGregorianDate } from '@xh/domain/timeline';
import { INSIGHTS_IDB_BROADCAST_CHANNEL, localHistoryBuild, localHistoryAvailable } from '../../../messaging/registry';
import type { ExtensionDbBackend, ExtensionStoreSnapshot, Scope } from './repositories';

export const IDB_SCHEMA_VERSION = 3;
export const RECALL_HOST_STORE = 'recallHost';
export const RECALL_HOST_SINGLETON_KEY = 'host';
export const INSIGHTS_ACCEPTANCE_TABLE = 'insightsAcceptance';
export const INSIGHTS_ACCEPTANCE_KEY_PREFIX = localHistoryBuild ? 'xh_local_history_v1:' : 'xh_f08_acc_v1:';
export const TIMELINE_MDY_INDEX = 'by_partition_month_day_year';
export const TIMELINE_MONTH_INDEX = 'by_partition_month';


export interface InsightsHistoryAcceptanceOptions {
  readonly acceptanceEnabled?: boolean;
  /** Background-only live evidence. Never persist or accept from a message. */
  readonly verifiedAccountId?: string;
}

// Unflagged bundles cannot add the logical table. Tests may narrow access.
export function isInsightsHistoryAcceptanceEnabled(
  options?: InsightsHistoryAcceptanceOptions,
): boolean {
  if (!localHistoryAvailable) {
    return false;
  }
  return options?.acceptanceEnabled !== false;
}

const partitionTables = [
  'ledgers',
  'bookmarks',
  'tombstones',
  'reminders',
  'footprints',
  'timelines',
  'appliedMutations',
  'reverseStaging',
] as const;

const allTables = [...partitionTables, RECALL_HOST_STORE] as const;

type PartitionTable = (typeof partitionTables)[number];
type Table = (typeof allTables)[number];
type LogicalTable = Table | typeof INSIGHTS_ACCEPTANCE_TABLE;

export type IndexedDbBackend = ExtensionDbBackend;

export interface IndexedTimelineRow extends StoredTimelineRecord {
  readonly __xhRecallMd?: string;
  readonly __xhRecallYear?: number;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePublishedAtMsField(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function toIndexedTimelineRow(row: StoredTimelineRecord): IndexedTimelineRow {
  const raw: IndexedTimelineRow = row;
  const { __xhRecallMd: _ignoredMd, __xhRecallYear: _ignoredYear, ...clean } = raw;
  void _ignoredMd;
  void _ignoredYear;

  const parsedDate = parseGregorianDate(clean.publishedDate);
  const publishedAtMs = normalizePublishedAtMsField(clean.publishedAtMs);
  const publishedMonth =
    typeof clean.publishedMonth === 'string' && clean.publishedMonth.length > 0
      ? clean.publishedMonth
      : (parsedDate?.publishedMonth ?? '');

  if (parsedDate !== null) {
    return {
      ...clean,
      publishedMonth,
      publishedAtMs,
      __xhRecallMd: parsedDate.monthDay,
      __xhRecallYear: parsedDate.year,
    };
  }
  return {
    ...clean,
    publishedMonth,
    publishedAtMs,
  };
}

export function fromIndexedTimelineRow(raw: IndexedTimelineRow): StoredTimelineRecord {
  const { __xhRecallMd: _ignoredMd, __xhRecallYear: _ignoredYear, ...clean } = raw;
  void _ignoredMd;
  void _ignoredYear;
  return {
    ...clean,
    publishedAtMs: normalizePublishedAtMsField(clean.publishedAtMs),
  };
}

const RECALL_HOST_ALLOWED_KEYS: ReadonlySet<string> = new Set<string>([
  'planPartitionId',
  'planEpoch',
  'enabled',
  'time',
  'planVersion',
  'effectiveFromDate',
  'lastTimeZone',
  'nextAtMs',
  'occupiedDay',
  'lastCheckedDay',
  'checkedPartitionIds',
  'clockCorrectedDay',
  'delivery',
  'clickToken',
  'pendingWithdrawToken',
]);

function isNullableValidCivilDate(value: unknown): boolean {
  return value === undefined || value === null || parseGregorianDate(value) !== null;
}

export function isStrictValidRecallHostState(value: unknown): value is RecallHostState {
  if (!isObjectRecord(value) || !isRecallHostState(value)) return false;
  for (const key of Object.keys(value)) {
    if (!RECALL_HOST_ALLOWED_KEYS.has(key)) return false;
  }
  if (value.planPartitionId !== null && !isValidPartitionId(value.planPartitionId)) {
    return false;
  }
  if (
    !isNullableValidCivilDate(value.effectiveFromDate) ||
    !isNullableValidCivilDate(value.occupiedDay) ||
    !isNullableValidCivilDate(value.lastCheckedDay) ||
    !isNullableValidCivilDate(value.clockCorrectedDay)
  ) {
    return false;
  }
  if (value.delivery !== undefined && value.delivery !== null) {
    if (
      !isValidPartitionId(value.delivery.partitionId) ||
      parseGregorianDate(value.delivery.localDate) === null
    ) {
      return false;
    }
  }
  if (value.clickToken !== undefined && value.clickToken !== null) {
    if (
      !isValidPartitionId(value.clickToken.partitionId) ||
      parseGregorianDate(value.clickToken.localDate) === null
    ) {
      return false;
    }
  }
  return true;
}

export function hasCorruptRecallField(record: unknown): boolean {
  return (
    isObjectRecord(record) &&
    Object.prototype.hasOwnProperty.call(record, 'recall') &&
    record.recall !== undefined &&
    !isValidRecallState(record.recall)
  );
}

function isValidV2LedgerRecord(key: unknown, value: unknown): value is AuthorityLedgerRecord {
  if (typeof key !== 'string' || !isObjectRecord(value)) return false;
  if (!isValidPartitionId(value.partitionId) || value.partitionId !== key) return false;
  if (value.mode !== 'EXT_IDB' && value.mode !== 'SHARED_SQLITE') return false;
  if (
    typeof value.authorityEpoch !== 'number' ||
    !Number.isSafeInteger(value.authorityEpoch) ||
    value.authorityEpoch < 1
  ) {
    return false;
  }
  if (typeof value.displayHandle !== 'string' || value.displayHandle.length === 0) return false;
  if (
    value.stableAccountId !== undefined &&
    value.stableAccountId !== null &&
    !isValidRecallAccountId(value.stableAccountId)
  ) {
    return false;
  }
  if (value.recall !== undefined && !isValidRecallState(value.recall)) return false;
  if (
    isValidRecallAccountId(value.stableAccountId) &&
    value.recall?.ownerAccountId !== undefined &&
    value.recall.ownerAccountId !== null &&
    value.stableAccountId !== value.recall.ownerAccountId
  ) {
    return false;
  }
  return true;
}

function isValidV2TimelineRecord(key: unknown, value: unknown): value is StoredTimelineRecord {
  if (typeof key !== 'string' || !isObjectRecord(value)) return false;
  if (!isValidPartitionId(value.partitionId) || !isValidPostId(value.postId)) return false;
  if (key !== `${value.partitionId}:${value.postId}`) return false;
  if (typeof value.authorHandle !== 'string' || typeof value.authorName !== 'string') return false;
  if (typeof value.publishedDate !== 'string' || typeof value.publishedMonth !== 'string') {
    return false;
  }
  if (typeof value.text !== 'string' || typeof value.isExcerpt !== 'boolean') return false;
  if (!Array.isArray(value.externalLinks)) return false;
  if (value.source !== 'official_archive' && value.source !== 'web_passive') return false;
  if (typeof value.updatedAtMs !== 'number' || !Number.isSafeInteger(value.updatedAtMs)) {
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
  if (
    value.authorAccountId !== undefined &&
    value.authorAccountId !== null &&
    !isValidRecallAccountId(value.authorAccountId)
  ) {
    return false;
  }
  return true;
}

export function notifyLocalIdbChanged(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const ch = new BroadcastChannel(INSIGHTS_IDB_BROADCAST_CHANNEL);
    ch.postMessage({ type: 'insights.changed' });
    ch.close();
  } catch {
    /* Ignore in environments without BroadcastChannel support */
  }
}

function ensureV3SchemaAndIndexes(db: IDBDatabase, tx: IDBTransaction): IDBObjectStore {
  for (const table of allTables) {
    if (!db.objectStoreNames.contains(table)) {
      db.createObjectStore(table);
    }
  }
  const tmStore = tx.objectStore('timelines');
  if (!tmStore.indexNames.contains(TIMELINE_MDY_INDEX)) {
    tmStore.createIndex(
      TIMELINE_MDY_INDEX,
      ['partitionId', '__xhRecallMd', '__xhRecallYear'],
      { unique: false },
    );
  }
  if (!tmStore.indexNames.contains(TIMELINE_MONTH_INDEX)) {
    tmStore.createIndex(TIMELINE_MONTH_INDEX, ['partitionId', 'publishedMonth'], {
      unique: false,
    });
  }
  return tmStore;
}

function recordPartitionOwnerBinding(
  ownersByPartition: Map<string, string>,
  partitionId: string,
  accountId: string | null | undefined,
): void {
  if (accountId === null || accountId === undefined) return;
  if (!isValidRecallAccountId(accountId)) {
    throw Error('INVALID_ACCOUNT_ID');
  }
  const existing = ownersByPartition.get(partitionId);
  if (existing !== undefined && existing !== accountId) {
    throw Error('ACCOUNT_MISMATCH');
  }
  ownersByPartition.set(partitionId, accountId);
}

function upgradeFromV1Snapshot(db: IDBDatabase, tx: IDBTransaction): void {
  if (!db.objectStoreNames.contains('snapshot_kv')) {
    tx.abort();
    return;
  }
  const old = tx.objectStore('snapshot_kv').get('state_v1');
  old.onsuccess = () => {
    // Any malformed legacy row or failed put aborts this entire versionchange, retaining v1.
    try {
      const snapshot: ExtensionStoreSnapshot | undefined = old.result;
      if (snapshot !== undefined) {
        if (!isObjectRecord(snapshot)) throw Error('INVALID_LEGACY_SNAPSHOT');
        const ownersByPartition = new Map<string, string>();
        for (const table of partitionTables) {
          if (snapshot[table] === undefined && table !== 'bookmarks' && table !== 'ledgers') {
            snapshot[table] = new Map();
          }
          if (!(snapshot[table] instanceof Map)) throw Error('INVALID_LEGACY_STORE');
          for (const [key, row] of snapshot[table]) {
            if (typeof key !== 'string' || !isObjectRecord(row)) throw Error('INVALID_LEGACY_ROW');
            const id = 'partitionId' in row ? row.partitionId : key;
            if (!isValidPartitionId(id)) throw Error('INVALID_LEGACY_ID');
            const bareReminder = table === 'reminders' && 'reminderId' in row && key === row.reminderId;
            if (table === 'ledgers' || table === 'reverseStaging') {
              if (id !== key) throw Error('INVALID_LEGACY_KEY');
            } else if (!bareReminder && !key.startsWith(id + ':')) {
              throw Error('INVALID_LEGACY_KEY');
            }
            if (
              table !== 'appliedMutations' &&
              table !== 'reminders' &&
              'postId' in row &&
              key !== `${id}:${String(row.postId)}`
            ) {
              throw Error('INVALID_LEGACY_POST');
            }
            if (table === 'ledgers') {
              if ('recall' in row && row.recall !== undefined && !isValidRecallState(row.recall)) {
                throw Error('INVALID_LEGACY_RECALL');
              }
              if (
                'stableAccountId' in row &&
                row.stableAccountId !== null &&
                row.stableAccountId !== undefined &&
                !isValidRecallAccountId(row.stableAccountId)
              ) {
                throw Error('INVALID_LEGACY_STABLE_ACCOUNT');
              }
              if ('stableAccountId' in row && isValidRecallAccountId(row.stableAccountId)) {
                recordPartitionOwnerBinding(ownersByPartition, id, row.stableAccountId);
              }
              if ('recall' in row && isValidRecallState(row.recall)) {
                recordPartitionOwnerBinding(ownersByPartition, id, row.recall.ownerAccountId);
              }
            }
            if (table === 'timelines') {
              if (!isValidV2TimelineRecord(key, row)) {
                throw Error('INVALID_LEGACY_TIMELINE');
              }
              recordPartitionOwnerBinding(ownersByPartition, row.partitionId, row.authorAccountId);
            }
          }
        }
        for (const bm of snapshot.bookmarks.values()) {
          bm.saveId ??= crypto.randomUUID();
          bm.mediaSha256s ??= [];
          bm.verifiedMedia = [];
        }
        for (const tb of snapshot.tombstones.values()) {
          tb.deletedSaveId ??= crypto.randomUUID();
          snapshot.appliedMutations.set(tb.partitionId + ':' + tb.mutationId, {
            ...tb,
            saveId: tb.deletedSaveId,
            updatedRev: 0,
            operation: 'delete',
          });
        }
        for (const row of [...snapshot.reminders.values(), ...snapshot.appliedMutations.values()]) {
          const key = row.partitionId + ':' + row.postId;
          row.saveId ??=
            snapshot.bookmarks.get(key)?.saveId ??
            snapshot.tombstones.get(key)?.deletedSaveId ??
            crypto.randomUUID();
          if ('state' in row && !snapshot.bookmarks.has(key)) row.state = 'cancelled';
        }
        for (const table of partitionTables) {
          const store = tx.objectStore(table);
          if (table === 'timelines') {
            for (const [key, row] of snapshot.timelines) {
              store.add(toIndexedTimelineRow(row), key);
            }
          } else {
            for (const [key, row] of snapshot[table]) {
              const id = 'reminderId' in row ? row.partitionId + ':' + row.reminderId : key;
              store.add(row, id);
            }
          }
        }
      }
      db.deleteObjectStore('snapshot_kv');
    } catch {
      tx.abort();
    }
  };
  old.onerror = () => {
    tx.abort();
  };
}

function upgradeFromV2Stores(tx: IDBTransaction, tmStore: IDBObjectStore): void {
  // Validate existing v2 ledgers and rebuild v3 timeline index keys + default publishedAtMs = null.
  // Any corrupt v2 row or cross-account owner conflict aborts versionchange so v2 stays completely intact.
  const ownersByPartition = new Map<string, string>();
  const ledgersStore = tx.objectStore('ledgers');
  const ledgerCursorReq = ledgersStore.openCursor();
  ledgerCursorReq.onsuccess = () => {
    try {
      const cursor = ledgerCursorReq.result;
      if (cursor) {
        const rawLedger: unknown = cursor.value;
        if (!isValidV2LedgerRecord(cursor.key, rawLedger)) {
          throw Error('INVALID_V2_LEDGER');
        }
        recordPartitionOwnerBinding(
          ownersByPartition,
          rawLedger.partitionId,
          rawLedger.stableAccountId,
        );
        recordPartitionOwnerBinding(
          ownersByPartition,
          rawLedger.partitionId,
          rawLedger.recall?.ownerAccountId,
        );
        cursor.continue();
        return;
      }
      const tmCursorReq = tmStore.openCursor();
      tmCursorReq.onsuccess = () => {
        try {
          const tmCursor = tmCursorReq.result;
          if (!tmCursor) return;
          const rawValue: unknown = tmCursor.value;
          if (!isValidV2TimelineRecord(tmCursor.key, rawValue)) {
            throw Error('INVALID_V2_TIMELINE');
          }
          recordPartitionOwnerBinding(
            ownersByPartition,
            rawValue.partitionId,
            rawValue.authorAccountId,
          );
          tmCursor.update(toIndexedTimelineRow(rawValue));
          tmCursor.continue();
        } catch {
          tx.abort();
        }
      };
      tmCursorReq.onerror = () => {
        tx.abort();
      };
    } catch {
      tx.abort();
    }
  };
  ledgerCursorReq.onerror = () => {
    tx.abort();
  };
}

export function openExtensionDatabase(name: string): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let blocked = false;
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(name, IDB_SCHEMA_VERSION);
    } catch (err) {
      reject(new Error('IDB_OPEN_FAILED', { cause: err }));
      return;
    }
    req.onupgradeneeded = event => {
      if (blocked) {
        req.transaction?.abort();
        return;
      }
      if (event.oldVersion > IDB_SCHEMA_VERSION || event.oldVersion < 0) {
        req.transaction?.abort();
        return;
      }
      const db = req.result;
      const tx = req.transaction;
      if (!tx) return;
      try {
        const tmStore = ensureV3SchemaAndIndexes(db, tx);
        if (event.oldVersion === 0) return;
        if (event.oldVersion === 1) {
          upgradeFromV1Snapshot(db, tx);
          return;
        }
        if (event.oldVersion === 2) {
          upgradeFromV2Stores(tx, tmStore);
          return;
        }
        tx.abort();
      } catch {
        tx.abort();
      }
    };
    req.onerror = () => reject(new Error('IDB_OPEN_FAILED', { cause: req.error }));
    req.onblocked = () => {
      blocked = true;
      reject(new Error('IDB_UPGRADE_BLOCKED'));
    };
    req.onsuccess = () => {
      if (blocked) req.result.close();
      else resolve(req.result);
    };
  });
}

function physicalTableOf(table: LogicalTable): Table {
  return table === INSIGHTS_ACCEPTANCE_TABLE ? RECALL_HOST_STORE : table;
}

function range(table: LogicalTable, scope?: Scope): IDBKeyRange | undefined {
  if (table === INSIGHTS_ACCEPTANCE_TABLE) {
    const id = scope?.partitionId;
    if (id) {
      return IDBKeyRange.bound(
        `${INSIGHTS_ACCEPTANCE_KEY_PREFIX}${id}:`,
        `${INSIGHTS_ACCEPTANCE_KEY_PREFIX}${id}:\uffff`,
      );
    }
    return IDBKeyRange.bound(
      INSIGHTS_ACCEPTANCE_KEY_PREFIX,
      `${INSIGHTS_ACCEPTANCE_KEY_PREFIX}\uffff`,
    );
  }
  if (table === RECALL_HOST_STORE) return IDBKeyRange.only(RECALL_HOST_SINGLETON_KEY);
  if (table === 'ledgers' && scope?.allLedgers) return undefined;
  const id = scope?.partitionId;
  if (!id) return undefined;
  if (table === 'ledgers' || table === 'reverseStaging') return IDBKeyRange.only(id);
  if (scope.postId && (table === 'bookmarks' || table === 'tombstones')) {
    return IDBKeyRange.only(id + ':' + scope.postId);
  }
  if (table === 'appliedMutations' && scope.mutationId) {
    return IDBKeyRange.only(id + ':' + scope.mutationId);
  }
  return IDBKeyRange.bound(id + ':', id + ':\uffff');
}

function getStateTableMap(
  state: ExtensionStoreSnapshot,
  table: LogicalTable,
): Map<string, unknown> {
  if (table === INSIGHTS_ACCEPTANCE_TABLE) {
    state.insightsAcceptance ??= new Map<string, unknown>();
    return state.insightsAcceptance;
  }
  if (table === RECALL_HOST_STORE) {
    state.recallHost ??= new Map<string, RecallHostState>();
    return state.recallHost;
  }
  const partTable: PartitionTable = table;
  return state[partTable];
}

function isIndexedTimelineCandidate(value: unknown): value is IndexedTimelineRow {
  return (
    isObjectRecord(value) &&
    typeof value.partitionId === 'string' &&
    typeof value.postId === 'string' &&
    typeof value.authorHandle === 'string' &&
    typeof value.authorName === 'string' &&
    typeof value.publishedDate === 'string' &&
    typeof value.publishedMonth === 'string' &&
    typeof value.text === 'string' &&
    typeof value.isExcerpt === 'boolean' &&
    Array.isArray(value.externalLinks) &&
    (value.source === 'official_archive' || value.source === 'web_passive') &&
    typeof value.updatedAtMs === 'number'
  );
}

function deserializeRowForSnapshot(table: LogicalTable, raw: unknown): unknown {
  if (table === 'timelines' && isIndexedTimelineCandidate(raw)) {
    return fromIndexedTimelineRow(raw);
  }
  // Keep raw value in `recallHost` / `insightsAcceptance` even when malformed so corrupt rows fail closed!
  return raw;
}

function serializeRowForStore(table: LogicalTable, row: unknown): unknown {
  if (table === 'timelines' && isIndexedTimelineCandidate(row)) {
    return toIndexedTimelineRow(row);
  }
  return row;
}

export function createIndexedDbExtensionBackend(
  name = 'xhelper_ext_v1',
  options?: InsightsHistoryAcceptanceOptions,
): ExtensionDbBackend {
  const acceptanceEnabled = isInsightsHistoryAcceptanceEnabled(options);

  async function run<T>(
    mode: 'readonly' | 'readwrite',
    fn: (state: ExtensionStoreSnapshot) => T,
    scope?: Scope,
  ): Promise<T> {
    const db = await openExtensionDatabase(name);
    try {
      return await new Promise<T>((resolve, reject) => {
        const requestedLogical: LogicalTable[] = scope?.tables
          ? scope.tables.filter(
              (t): t is LogicalTable => acceptanceEnabled || t !== INSIGHTS_ACCEPTANCE_TABLE,
            )
          : [...allTables];
        const logicalNames: LogicalTable[] =
          requestedLogical.length > 0 ? [...new Set(requestedLogical)] : ['ledgers'];
        const physicalNames: Table[] = [...new Set(logicalNames.map(physicalTableOf))];
        const tx = db.transaction(physicalNames, mode);
        const state: ExtensionStoreSnapshot = {
          ledgers: new Map(),
          bookmarks: new Map(),
          tombstones: new Map(),
          reminders: new Map(),
          footprints: new Map(),
          timelines: new Map(),
          appliedMutations: new Map(),
          reverseStaging: new Map(),
          recallHost: new Map(),
          ...(acceptanceEnabled ? { insightsAcceptance: new Map<string, unknown>() } : {}),
        };
        let result: T;
        let pending = logicalNames.length;
        // A history query can use a write transaction for expiry without changing any rows.
        let changed = false;
        tx.oncomplete = () => {
          if (changed) {
            notifyLocalIdbChanged();
          }
          resolve(result);
        };
        tx.onabort = () => reject(tx.error ?? new Error('IDB_ABORTED'));
        const changes: (() => void)[] = [];
        const searchId = mode === 'readonly' && scope?.searchSources ? scope.partitionId : null;
        function loadTable(table: LogicalTable) {
          const store = tx.objectStore(physicalTableOf(table));
          const rows = getStateTableMap(state, table);
          const loaded = () => {
            try {
              if (mode === 'readwrite') {
                const original = new Map(rows);
                changes.push(() => {
                  if (table === INSIGHTS_ACCEPTANCE_TABLE) {
                    for (const key of [...original.keys(), ...rows.keys()]) {
                      if (!key.startsWith(INSIGHTS_ACCEPTANCE_KEY_PREFIX)) {
                        throw new Error('IDB_INVALID_ACCEPTANCE_KEY');
                      }
                    }
                  } else if (table === RECALL_HOST_STORE) {
                    for (const key of [...original.keys(), ...rows.keys()]) {
                      if (key.startsWith(INSIGHTS_ACCEPTANCE_KEY_PREFIX)) {
                        throw new Error('IDB_KEY_NAMESPACE_COLLISION');
                      }
                    }
                  }
                  for (const key of original.keys()) {
                    if (!rows.has(key)) {
                      store.delete(key);
                      changed = true;
                    }
                  }
                  for (const [key, row] of rows) {
                    if (original.get(key) !== row) {
                      store.put(serializeRowForStore(table, row), key);
                      changed = true;
                    }
                  }
                });
              }
              if (searchId && table === 'ledgers') {
                // Queue dependent reads in this success callback so the source gate and rows
                // share one snapshot, even if another page is changing a setting.
                const ledger = state.ledgers.get(searchId);
                for (const source of logicalNames) {
                  if (source === 'ledgers') continue;
                  if (ledger?.mode !== 'EXT_IDB' ||
                      (source === 'timelines' && ledger.recall?.timelineEnabled === false) ||
                      (source === 'footprints' && ledger.footprintState === 'off')) {
                    pending--;
                  } else loadTable(source);
                }
              }
              if (--pending === 0) {
                result = fn(state);
                for (const flush of changes) flush();
              }
            } catch (error) {
              tx.abort();
              reject(error);
            }
          };
          // Schedule requests synchronously to keep the IDB transaction alive.
          const points =
            table === 'timelines' && scope?.postIds
              ? [...new Set(scope.postIds.map(post => scope.partitionId + ':' + post))]
              : table === 'ledgers' && scope?.destination && scope.partitionId
                ? [scope.partitionId, scope.destination]
                : undefined;
          if (points) {
            let remaining = points.length;
            if (!remaining) loaded();
            for (const key of points) {
              const point = store.get(key);
              point.onsuccess = () => {
                if (point.result !== undefined) {
                  const clean = deserializeRowForSnapshot(table, point.result);
                  if (clean !== undefined) rows.set(key, clean);
                }
                if (!--remaining) loaded();
              };
            }
          } else {
            const query = range(table, scope);
            const keys = store.getAllKeys(query);
            const values = store.getAll(query);
            values.onsuccess = () => {
              keys.result.forEach((key, i) => {
                const clean = deserializeRowForSnapshot(table, values.result[i]);
                if (clean !== undefined) rows.set(String(key), clean);
              });
              loaded();
            };
          }
        }
        if (searchId) loadTable('ledgers');
        else logicalNames.forEach(loadTable);
      });
    } finally {
      db.close();
    }
  }
  return {
    read: (fn, scope) => run('readonly', fn, scope),
    transact: (fn, scope) => run('readwrite', fn, scope),
    openNativeDatabase: () => openExtensionDatabase(name),
  };
}
