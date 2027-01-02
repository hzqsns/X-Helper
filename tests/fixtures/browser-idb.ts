import { createExtensionIdbProvider } from '@extension/main/core/storage/repositories';
import { createIndexedDbExtensionBackend, openExtensionDatabase, TIMELINE_MDY_INDEX,
  TIMELINE_MONTH_INDEX } from '@extension/main/core/storage/idb-backend';
import { sha256 } from '@extension/main/core/storage/digest';
import { generationContract, scopedCategorySearchContract, verifiedMediaContract } from '../contracts/generation';

function seed(name: string, corrupt: boolean) {
  return new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const partitionId = 'part_legacy';
      const post = { partitionId, postId: '1', text: 'old', externalLinks: [], authorHandle: 'mori', authorName: 'Mori',
        publishedDate: '2026-12-22', isExcerpt: false };
      const snapshot = {
        bookmarks: new Map([[name === 'cross' ? 'part_other:1' : 'part_legacy:1',
          { ...post, status: 'unread', updatedRev: 1, savedAtMs: 1, savedDate: '2026-12-22', statusUpdatedAtMs: 1, lastMutationId: 'old' }]]),
        ledgers: new Map([[partitionId, { partitionId, displayHandle: 'mori', displayName: 'Mori', mode: 'EXT_IDB',
          authorityEpoch: 1, migrationPhase: 'IDLE', activeMigrationId: null, footprintState: 'off', dailyDigestEnabled: false,
          footprintMutationRev: 0, clearEpoch: 1, stableAccountId: null, updatedAtMs: 1 }]]),
        tombstones: new Map([['part_legacy:2', { partitionId, postId: '2', mutationId: 'delete', deletedAtMs: 1 }]]),
        reminders: new Map([['due', { partitionId, postId: '1', reminderId: 'due', dueAtMs: 2, state: 'due', reminderRev: 1, updatedAtMs: 1 }]]),
        footprints: new Map([['part_legacy:1', { ...post, seenAtMs: 1, expiresAtMs: 2, clearEpoch: 1 }]]),
        timelines: new Map([['part_legacy:1', { ...post, publishedMonth: '2026-12', source: 'official_archive', updatedAtMs: 1 }]]),
        ...name === 'early' ? {} : { appliedMutations: new Map([['part_legacy:old',
          { partitionId, postId: '1', updatedRev: 1, status: 'unread' }]]), reverseStaging: corrupt ? null : new Map() },
      };
      req.result.createObjectStore('snapshot_kv').put(snapshot, 'state_v1');
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
}

// A late failure after the first row was reindexed must roll back both data and schema.
async function verifyTimelineUpgrade(corrupt: boolean) {
  const name = corrupt ? 'v2_conflict' : 'v2_upgrade';
  const id = 'part_legacy';
  const first = { partitionId: id, postId: '101', authorHandle: 'mori', authorName: 'Mori',
    text: 'legacy', publishedDate: '2024-02-29', publishedMonth: '2024-02', isExcerpt: false,
    source: 'official_archive', externalLinks: [], updatedAtMs: 1 };
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(name, 2);
    req.onupgradeneeded = () => {
      for (const store of ['bookmarks', 'tombstones', 'reminders', 'footprints', 'appliedMutations', 'reverseStaging']) {
        req.result.createObjectStore(store);
      }
      req.result.createObjectStore('ledgers').put({ partitionId: id, displayHandle: 'mori', displayName: 'Mori',
        stableAccountId: '12345', mode: 'EXT_IDB', authorityEpoch: 1, migrationPhase: 'IDLE',
        activeMigrationId: null, footprintState: 'off', dailyDigestEnabled: false, clearEpoch: 1,
        footprintMutationRev: 0, updatedAtMs: 1 }, id);
      const posts = req.result.createObjectStore('timelines');
      posts.put(first, id + ':101');
      posts.put({ ...first, postId: '102', authorAccountId: corrupt ? '54321' : '12345' }, id + ':102');
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
  const upgraded = await openExtensionDatabase(name).catch(error => {
    if (!corrupt || error.message !== 'IDB_OPEN_FAILED') throw error;
    return null;
  });
  if (corrupt && upgraded) throw Error('v2 conflicting owner accepted');
  const db = upgraded ?? await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    const posts = db.transaction('timelines').objectStore('timelines');
    if (db.version !== (corrupt ? 2 : 3)) throw Error('wrong IndexedDB version');
    if (corrupt && posts.indexNames.length) throw Error('partial schema upgrade');
    if (!corrupt && !posts.indexNames.contains(TIMELINE_MONTH_INDEX)) throw Error('missing month index');
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      const req = corrupt ? posts.getAll() : posts.index(TIMELINE_MDY_INDEX).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const row = rows[0];
    if (rows.length !== 2 || !row || typeof row !== 'object' || !('text' in row) ||
        row.text !== first.text || ('authorAccountId' in row && row.authorAccountId != null)) {
      throw Error('lost or misattributed v2 timeline');
    }
    if (corrupt && JSON.stringify(row) !== JSON.stringify(first)) throw Error('partial v2 row rewrite');
  } finally {
    db.close();
  }
}

export async function run() {
  await verifyTimelineUpgrade(false);
  await verifyTimelineUpgrade(true);
  await seed('upgrade', false);
  const backend = createIndexedDbExtensionBackend('upgrade');
  const db = createExtensionIdbProvider(backend);
  if (!(await db.getBookmark('part_legacy', '1'))?.saveId) throw Error('upgrade failed');
  const legacyId = (await db.getBookmark('part_legacy', '1'))?.saveId;
  if (!await backend.read(s => s.reminders.get('part_legacy:due')?.saveId === legacyId &&
      s.appliedMutations.get('part_legacy:old')?.saveId === legacyId &&
      s.appliedMutations.get('part_legacy:delete')?.saveId === s.tombstones.get('part_legacy:2')?.deletedSaveId)) {
    throw Error('inconsistent legacy ids');
  }
  await seed('early', false);
  const early = createExtensionIdbProvider(createIndexedDbExtensionBackend('early'));
  if (!(await early.getBookmark('part_legacy', '1'))?.saveId) throw Error('missing optional legacy tables');
  await generationContract(db);
  await scopedCategorySearchContract(createExtensionIdbProvider(createIndexedDbExtensionBackend('scoped_category')));
  const bytes = new TextEncoder().encode('synthetic');
  const hash = await sha256(bytes);
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('media', { create: true });
  const writer = await (await dir.getFileHandle(hash, { create: true })).createWritable();
  await writer.write(bytes);
  await writer.close();
  await verifiedMediaContract(db, hash, undefined, () => dir.getFileHandle(hash).then(() => true, () => false));
  // Assert the point-read path even on a fast browser.
  const getAll = IDBObjectStore.prototype.getAll;
  let fullReads = 0;
  IDBObjectStore.prototype.getAll = function (...args) {
    if (this.name === 'timelines') fullReads++;
    return getAll.apply(this, args);
  };
  try {
    for (let n = 0; n < 100; n++) {
      const imported = await db.timelineImportBatch({ partitionId: 'part_legacy', authorityEpoch: 1,
        posts: Array.from({ length: 200 }, (_, i) => ({ postId: String(1000 + i + 200 * n), authorHandle: 'mori',
          authorName: 'Mori', publishedDate: '2026-12-22', text: 'timeline', externalLinks: [], source: 'official_archive' })) });
      if (!imported.ok || imported.added !== 200) throw Error('timeline batch failed');
    }
    if (fullReads) throw Error('full timeline read');
  } finally { IDBObjectStore.prototype.getAll = getAll; }
  if (await backend.read(s => s.timelines.size, { tables: ['timelines'] }) !== 20001) throw Error('timeline rows lost');
  const failed = await backend.transact(state => { state.bookmarks.clear(); throw Error('rollback'); }).catch(() => true);
  if (!failed || !await db.getBookmark('part_contract', '101')) throw Error('rollback failed');
  for (const name of ['corrupt', 'cross']) {
    await seed(name, name === 'corrupt');
    const rejected = await createIndexedDbExtensionBackend(name).read(() => false)
      .catch(error => error.message === 'IDB_OPEN_FAILED');
    if (!rejected || (await indexedDB.databases()).find(d => d.name === name)?.version !== 1) throw Error('upgrade rollback failed');
  }
  return true;
}
