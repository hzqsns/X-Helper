import { isValidPartitionId } from '@xh/contracts';
import { INSIGHTS_IDB_BROADCAST_CHANNEL } from '../../../messaging/registry';
import type { ExtensionDbBackend, ExtensionStoreSnapshot, Scope } from './repositories';

const tables = ['ledgers', 'bookmarks', 'tombstones', 'reminders', 'footprints', 'timelines',
  'appliedMutations', 'reverseStaging'] as const;
type Table = typeof tables[number];

function openDatabase(name: string) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, 2);
    req.onupgradeneeded = event => {
      if (blocked) { req.transaction?.abort(); return; }
      const db = req.result;
      for (const table of tables) db.createObjectStore(table);
      if (event.oldVersion !== 1) return;
      const tx = req.transaction!;
      const old = tx.objectStore('snapshot_kv').get('state_v1');
      old.onsuccess = () => {
        // Any malformed legacy row or failed put aborts this entire versionchange, retaining v1.
        try {
          const snapshot: ExtensionStoreSnapshot | undefined = old.result;
          if (snapshot !== undefined) {
            for (const table of tables) {
              if (snapshot[table] === undefined && table !== 'bookmarks' && table !== 'ledgers') {
                snapshot[table] = new Map();
              }
              if (!(snapshot[table] instanceof Map)) throw Error('INVALID_LEGACY_STORE');
              for (const [key, row] of snapshot[table]) {
                if (typeof key !== 'string' || !row || typeof row !== 'object') throw Error('INVALID_LEGACY_ROW');
                const id = 'partitionId' in row ? row.partitionId : key;
                if (!isValidPartitionId(id)) throw Error('INVALID_LEGACY_ID');
                const bareReminder = table === 'reminders' && 'reminderId' in row && key === row.reminderId;
                if (table === 'ledgers' || table === 'reverseStaging') {
                  if (id !== key) throw Error('INVALID_LEGACY_KEY');
                } else if (!bareReminder && !key.startsWith(id + ':')) throw Error('INVALID_LEGACY_KEY');
                if (table !== 'appliedMutations' && table !== 'reminders' && 'postId' in row &&
                    key !== id + ':' + row.postId) throw Error('INVALID_LEGACY_POST');
              }
            }
            for (const bm of snapshot.bookmarks.values()) {
              bm.saveId ??= crypto.randomUUID();
              bm.mediaSha256s ??= [];
              bm.verifiedMedia = [];
            }
            for (const tb of snapshot.tombstones.values()) {
              tb.deletedSaveId ??= crypto.randomUUID();
              snapshot.appliedMutations.set(tb.partitionId + ':' + tb.mutationId, { ...tb,
                saveId: tb.deletedSaveId, updatedRev: 0, operation: 'delete' });
            }
            for (const row of [...snapshot.reminders.values(), ...snapshot.appliedMutations.values()]) {
              const key = row.partitionId + ':' + row.postId;
              row.saveId ??= snapshot.bookmarks.get(key)?.saveId ??
                snapshot.tombstones.get(key)?.deletedSaveId ?? crypto.randomUUID();
              if ('state' in row && !snapshot.bookmarks.has(key)) row.state = 'cancelled';
            }
            for (const table of tables) {
              for (const [key, row] of snapshot[table]) {
                const id = 'reminderId' in row ? row.partitionId + ':' + row.reminderId : key;
                tx.objectStore(table).add(row, id);
              }
            }
          }
          db.deleteObjectStore('snapshot_kv');
        } catch { tx.abort(); }
      };
    };
    req.onerror = () => reject(new Error('IDB_OPEN_FAILED', { cause: req.error }));
    let blocked = false;
    req.onblocked = () => { blocked = true; reject(new Error('IDB_UPGRADE_BLOCKED')); };
    req.onsuccess = () => {
      if (blocked) req.result.close();
      else resolve(req.result);
    };
  });
}

function range(table: Table, scope?: Scope) {
  const id = scope?.partitionId;
  if (!id) return;
  if (table === 'ledgers' || table === 'reverseStaging') return IDBKeyRange.only(id);
  if (scope.postId && (table === 'bookmarks' || table === 'tombstones')) return IDBKeyRange.only(id + ':' + scope.postId);
  if (table === 'appliedMutations' && scope.mutationId) return IDBKeyRange.only(id + ':' + scope.mutationId);
  return IDBKeyRange.bound(id + ':', id + ':\uffff');
}

export function createIndexedDbExtensionBackend(name = 'xhelper_ext_v1'): ExtensionDbBackend {
  async function run<T>(mode: 'readonly' | 'readwrite', fn: (state: ExtensionStoreSnapshot) => T, scope?: Scope) {
    const db = await openDatabase(name);
    try {
      return await new Promise<T>((resolve, reject) => {
        const names = scope?.tables ?? [...tables];
        const tx = db.transaction(names, mode);
        const state: ExtensionStoreSnapshot = {
          ledgers: new Map(), bookmarks: new Map(), tombstones: new Map(), reminders: new Map(),
          footprints: new Map(), timelines: new Map(), appliedMutations: new Map(), reverseStaging: new Map(),
        };
        let result: T;
        let pending = names.length;
        tx.oncomplete = () => {
          if (mode === 'readwrite' && typeof BroadcastChannel !== 'undefined') {
            try {
              const ch = new BroadcastChannel(INSIGHTS_IDB_BROADCAST_CHANNEL);
              ch.postMessage({ type: 'insights.changed' });
              ch.close();
            } catch {
              /* Ignore in environments without BroadcastChannel support */
            }
          }
          resolve(result);
        };
        tx.onabort = () => reject(tx.error ?? new Error('IDB_ABORTED'));
        const changes: (() => void)[] = [];
        for (const table of names) {
          const store = tx.objectStore(table);
          const rows: Map<string, unknown> = state[table];
          function loaded() {
            try {
              if (mode === 'readwrite') {
                const original = new Map(rows);
                changes.push(() => {
                  for (const key of original.keys()) if (!rows.has(key)) store.delete(key);
                  for (const [key, row] of rows) if (original.get(key) !== row) store.put(row, key);
                });
              }
              if (--pending === 0) {
                result = fn(state);
                for (const flush of changes) flush();
              }
            } catch (error) { tx.abort(); reject(error); }
          }
          // Schedule all gets before yielding so read and write share one live transaction.
          const points = table === 'timelines' && scope?.postIds
            ? [...new Set(scope.postIds.map(post => scope.partitionId + ':' + post))]
            : table === 'ledgers' && scope?.destination && scope.partitionId
              ? [scope.partitionId, scope.destination] : undefined;
          if (points) {
            let remaining = points.length;
            if (!remaining) loaded();
            for (const key of points) {
              const point = store.get(key);
              point.onsuccess = () => {
                if (point.result !== undefined) rows.set(key, point.result);
                if (!--remaining) loaded();
              };
            }
          } else {
            const query = range(table, scope);
            const keys = store.getAllKeys(query);
            const values = store.getAll(query);
            values.onsuccess = () => {
              keys.result.forEach((key, i) => rows.set(String(key), values.result[i]));
              loaded();
            };
          }
        }
      });
    } finally { db.close(); }
  }
  return {
    read: (fn, scope) => run('readonly', fn, scope),
    transact: (fn, scope) => run('readwrite', fn, scope),
  };
}
