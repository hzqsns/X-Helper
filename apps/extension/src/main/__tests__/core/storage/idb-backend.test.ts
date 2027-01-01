import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  IDB_SCHEMA_VERSION,
  RECALL_HOST_STORE,
  TIMELINE_MDY_INDEX,
  TIMELINE_MONTH_INDEX,
  createIndexedDbExtensionBackend,
} from '../../../core/storage/idb-backend';
import { createExtensionIdbProvider } from '../../../core/storage/repositories';
import { runIdbRecall } from '../../../core/storage/recall';
import { installIdbHarness, type IdbHarnessController } from './idb-harness';

let harness: IdbHarnessController;

beforeEach(() => {
  harness = installIdbHarness();
});

afterEach(() => {
  harness.uninstall();
});

function openRawDb(
  name: string,
  version: number,
  onUpgrade?: (db: IDBDatabase, tx: IDBTransaction) => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      if (onUpgrade && req.transaction) {
        onUpgrade(req.result, req.transaction);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function seedLegacyV1Database(
  name: string,
  mode: 'valid' | 'corrupt_store' | 'cross_partition',
): Promise<void> {
  const db = await openRawDb(name, 1, rawDb => {
    const partitionId = 'part_legacy';
    const post = {
      partitionId,
      postId: '1',
      text: 'legacy v1 post text',
      externalLinks: [],
      authorHandle: 'mori',
      authorName: 'Mori',
      publishedDate: '2025-12-31',
      isExcerpt: false,
    };
    const snapshot = {
      bookmarks: new Map([
        [
          mode === 'cross_partition' ? 'part_other:1' : 'part_legacy:1',
          {
            ...post,
            status: 'unread',
            updatedRev: 1,
            savedAtMs: 10,
            savedDate: '2025-12-31',
            statusUpdatedAtMs: 10,
            lastMutationId: 'mut_old',
          },
        ],
      ]),
      ledgers: new Map([
        [
          partitionId,
          {
            partitionId,
            displayHandle: 'mori',
            displayName: 'Mori',
            stableAccountId: 'uid_mori_1',
            mode: 'EXT_IDB',
            authorityEpoch: 1,
            migrationPhase: 'IDLE',
            activeMigrationId: null,
            footprintState: 'off',
            dailyDigestEnabled: false,
            footprintMutationRev: 0,
            clearEpoch: 1,
            updatedAtMs: 10,
          },
        ],
      ]),
      tombstones: new Map([
        ['part_legacy:2', { partitionId, postId: '2', mutationId: 'mut_del', deletedAtMs: 12 }],
      ]),
      reminders: new Map([
        [
          'rem_due',
          {
            partitionId,
            postId: '1',
            reminderId: 'rem_due',
            dueAtMs: 100,
            state: 'due',
            reminderRev: 1,
            updatedAtMs: 10,
          },
        ],
      ]),
      footprints: new Map([
        ['part_legacy:1', { ...post, seenAtMs: 10, expiresAtMs: 20, clearEpoch: 1 }],
      ]),
      timelines: new Map([
        [
          'part_legacy:1',
          {
            ...post,
            authorAccountId: 'uid_mori_1',
            publishedMonth: '2025-12',
            source: 'official_archive',
            updatedAtMs: 10,
          },
        ],
      ]),
      appliedMutations: new Map([
        ['part_legacy:mut_old', { partitionId, postId: '1', updatedRev: 1, status: 'unread' }],
      ]),
      reverseStaging: mode === 'corrupt_store' ? null : new Map(),
    };
    rawDb.createObjectStore('snapshot_kv').put(snapshot, 'state_v1');
  });
  db.close();
}

async function seedV2Database(
  name: string,
  corruption?: 'bad_timeline_key' | 'bad_ledger_recall' | 'conflicting_timeline_owner',
): Promise<void> {
  const v2Tables = [
    'ledgers',
    'bookmarks',
    'tombstones',
    'reminders',
    'footprints',
    'timelines',
    'appliedMutations',
    'reverseStaging',
  ] as const;

  const db = await openRawDb(name, 2, (rawDb, tx) => {
    for (const table of v2Tables) {
      rawDb.createObjectStore(table);
    }
    tx.objectStore('ledgers').put(
      {
        partitionId: 'part_v2_mori',
        displayHandle: 'mori',
        displayName: '@mori',
        stableAccountId: 'uid_mori_v2',
        mode: 'EXT_IDB',
        authorityEpoch: 1,
        activeMigrationId: null,
        migrationPhase: 'IDLE',
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 1,
        footprintMutationRev: 0,
        updatedAtMs: 100,
        ...(corruption === 'bad_ledger_recall' ? { recall: { broken: true } } : {}),
      },
      'part_v2_mori',
    );

    tx.objectStore('timelines').put(
      {
        partitionId: 'part_v2_mori',
        postId: 'v2_2024',
        authorHandle: 'mori',
        authorName: 'Mori',
        authorAccountId:
          corruption === 'conflicting_timeline_owner' ? 'uid_foreign_999' : 'uid_mori_v2',
        publishedDate: '2024-12-31',
        publishedMonth: '2024-12',
        text: 'Upgraded v2 timeline note without publishedAtMs',
        isExcerpt: false,
        externalLinks: [],
        source: 'official_archive',
        updatedAtMs: 100,
      },
      corruption === 'bad_timeline_key' ? 'part_v2_mori:wrong_key' : 'part_v2_mori:v2_2024',
    );

    if (!corruption) {
      tx.objectStore('timelines').put(
        {
          partitionId: 'part_v2_mori',
          postId: 'v2_unverified_legacy',
          authorHandle: 'mori',
          authorName: 'Mori',
          publishedDate: '2023-12-31',
          publishedMonth: '2023-12',
          text: 'Legacy unverified v2 row without authorAccountId stays unverified after v3 upgrade',
          isExcerpt: false,
          externalLinks: [],
          source: 'official_archive',
          updatedAtMs: 101,
        },
        'part_v2_mori:v2_unverified_legacy',
      );
      tx.objectStore('timelines').put(
        {
          partitionId: 'part_v2_mori',
          postId: 'v2_bad_date',
          authorHandle: 'mori',
          authorName: 'Mori',
          authorAccountId: 'uid_mori_v2',
          publishedDate: 'invalid-date-format',
          publishedMonth: '',
          text: 'Legacy row with invalid date remains stored safely outside recall index',
          isExcerpt: false,
          externalLinks: [],
          source: 'web_passive',
          updatedAtMs: 102,
        },
        'part_v2_mori:v2_bad_date',
      );
    }
  });
  db.close();
}

describe('IndexedDB v3 schema upgrade, index rebuild, and atomic version rollback', () => {
  it('initializes fresh v3 schema with recallHost store and timeline compound indexes without duplicating post text', async () => {
    const backend = createIndexedDbExtensionBackend('fresh_v3_db');
    const provider = createExtensionIdbProvider(backend);

    await provider.ensurePartition({
      partitionId: 'part_fresh',
      displayHandle: 'alice',
      stableAccountId: 'uid_alice_1',
      nowMs: 1_000,
    });
    await provider.timelineImportBatch({
      partitionId: 'part_fresh',
      authorityEpoch: 1,
      nowMs: 2_000,
      posts: [
        {
          postId: 'p1',
          authorHandle: 'alice',
          authorName: 'Alice',
          publishedDate: '2025-12-31',
          text: 'Unique timeline body stored once',
          externalLinks: [],
          source: 'official_archive',
        },
      ],
    });

    expect(harness.inspectDatabaseVersion('fresh_v3_db')).toBe(IDB_SCHEMA_VERSION);
    expect(harness.inspectStoreNames('fresh_v3_db')).toContain(RECALL_HOST_STORE);
    expect(harness.inspectIndexNames('fresh_v3_db', 'timelines')).toEqual([
      TIMELINE_MONTH_INDEX,
      TIMELINE_MDY_INDEX,
    ]);

    // Clean snapshot read strips internal compound index properties and sets publishedAtMs: null
    const readBack = await backend.read(s => s.timelines.get('part_fresh:p1'), {
      partitionId: 'part_fresh',
      tables: ['timelines'],
    });
    expect(readBack).toBeDefined();
    expect(readBack?.publishedAtMs).toBeNull();
    expect(Object.keys(readBack ?? {})).not.toContain('__xhRecallMd');
    expect(Object.keys(readBack ?? {})).not.toContain('__xhRecallYear');

    // Text exists only in the single `timelines` store (0 copies in any other store)
    for (const storeName of harness.inspectStoreNames('fresh_v3_db')) {
      const serialized = JSON.stringify(harness.inspectRawStoreValues('fresh_v3_db', storeName));
      if (storeName === 'timelines') {
        expect(serialized).toContain('Unique timeline body stored once');
      } else {
        expect(serialized).not.toContain('Unique timeline body stored once');
      }
    }
  });

  it('upgrades legacy v1 snapshot_kv directly to v3, populates null publishedAtMs & recall indexes, and rolls back corrupt v1 retaining version 1', async () => {
    await seedLegacyV1Database('v1_good', 'valid');
    const backend = createIndexedDbExtensionBackend('v1_good');
    const provider = createExtensionIdbProvider(backend);

    expect(await provider.getBookmark('part_legacy', '1')).toMatchObject({
      postId: '1',
      saveId: expect.any(String),
    });
    expect(harness.inspectDatabaseVersion('v1_good')).toBe(3);
    expect(harness.inspectStoreNames('v1_good')).not.toContain('snapshot_kv');
    expect(harness.inspectStoreNames('v1_good')).toContain(RECALL_HOST_STORE);

    harness.stats.reset();
    const recallSummary = await runIdbRecall(
      backend,
      {
        partitionId: 'part_legacy',
        authorityEpoch: 1,
        querySeq: 1,
        op: 'list',
      },
      {
        nowMs: Date.UTC(2026, 11, 31, 4, 0, 0),
        timeZone: 'UTC',
        canManage: true,
        canImport: true,
        canNotify: true,
        actorId: 'ext-workbench',
        authRev: 1,
      },
    );
    expect(recallSummary.ok).toBe(true);
    if (recallSummary.ok) {
      expect(recallSummary.totalCount).toBe(1);
      expect(recallSummary.items[0]?.postId).toBe('1');
      expect(recallSummary.items[0]?.publishedAtMs).toBeNull();
    }
    expect(harness.stats.getAllCallsByStore.get('timelines') ?? 0).toBe(0);

    // Corrupt and cross-partition v1 databases MUST abort versionchange and remain at version 1!
    for (const badMode of ['corrupt_store', 'cross_partition'] as const) {
      const dbName = `v1_${badMode}`;
      await seedLegacyV1Database(dbName, badMode);
      await expect(
        createIndexedDbExtensionBackend(dbName).read(() => true, { tables: ['ledgers'] }),
      ).rejects.toThrow('IDB_OPEN_FAILED');
      expect(harness.inspectDatabaseVersion(dbName)).toBe(1);
      expect(harness.inspectStoreNames(dbName)).toEqual(['snapshot_kv']);
    }
  });

  it('upgrades v2 stores in-place to v3 with rebuilt timeline indexes, and aborts back to v2 on corrupt v2 rows (AC-F05-12)', async () => {
    await seedV2Database('v2_valid');
    const backend = createIndexedDbExtensionBackend('v2_valid');

    harness.stats.reset();
    const listReply = await runIdbRecall(
      backend,
      {
        partitionId: 'part_v2_mori',
        authorityEpoch: 1,
        querySeq: 1,
        op: 'list',
      },
      {
        nowMs: Date.UTC(2026, 11, 31, 1, 0, 0),
        timeZone: 'UTC',
        canManage: true,
        canImport: true,
        canNotify: true,
        actorId: 'ext-workbench',
        authRev: 1,
      },
    );
    expect(harness.inspectDatabaseVersion('v2_valid')).toBe(3);
    expect(listReply.ok).toBe(true);
    if (listReply.ok) {
      expect(listReply.yearCount).toBe(1);
      expect(listReply.totalCount).toBe(1);
      expect(listReply.items.map(i => i.postId)).toEqual(['v2_2024']);
      expect(listReply.items[0]?.publishedAtMs).toBeNull();
    }
    expect(harness.stats.getAllCallsByStore.get('timelines') ?? 0).toBe(0);

    // Unverified v2 row (`v2_unverified_legacy`) and invalid-date row were preserved without forging `authorAccountId`
    const unverifiedRow = await backend.read(s => s.timelines.get('part_v2_mori:v2_unverified_legacy'), {
      partitionId: 'part_v2_mori',
      tables: ['timelines'],
    });
    expect(unverifiedRow).toBeDefined();
    expect(unverifiedRow?.authorAccountId).toBeUndefined();
    const totalStoredTimelines = await backend.read(s => s.timelines.size, {
      partitionId: 'part_v2_mori',
      tables: ['timelines'],
    });
    expect(totalStoredTimelines).toBe(3);

    // Corrupt v2 timeline key, corrupt v2 ledger recall, or conflicting v2 timeline owner MUST roll back cleanly to version 2!
    for (const corruption of [
      'bad_timeline_key',
      'bad_ledger_recall',
      'conflicting_timeline_owner',
    ] as const) {
      const dbName = `v2_${corruption}`;
      await seedV2Database(dbName, corruption);
      await expect(
        createIndexedDbExtensionBackend(dbName).read(() => true, { tables: ['ledgers'] }),
      ).rejects.toThrow('IDB_OPEN_FAILED');
      expect(harness.inspectDatabaseVersion(dbName)).toBe(2);
      expect(harness.inspectStoreNames(dbName)).not.toContain(RECALL_HOST_STORE);

      // Original v2 database remains 100% readable by a v2 reader!
      const rawV2 = await openRawDb(dbName, 2);
      const preservedLedger = await new Promise<unknown>((resolve, reject) => {
        const tx = rawV2.transaction('ledgers', 'readonly');
        const req = tx.objectStore('ledgers').get('part_v2_mori');
        tx.oncomplete = () => resolve(req.result);
        tx.onabort = () => reject(tx.error);
      });
      rawV2.close();
      expect(preservedLedger).toMatchObject({ partitionId: 'part_v2_mori' });
    }
  });

  it('rejects unknown higher database versions (v4) and blocked upgrades without corrupting existing data, and rolls back runtime transact throws', async () => {
    const v4 = await openRawDb('future_v4', 4, rawDb => {
      rawDb.createObjectStore('future_only').put({ ok: true }, 'k1');
    });
    v4.close();

    await expect(
      createIndexedDbExtensionBackend('future_v4').read(() => true, { tables: ['ledgers'] }),
    ).rejects.toThrow('IDB_OPEN_FAILED');
    expect(harness.inspectDatabaseVersion('future_v4')).toBe(4);
    expect(harness.inspectStoreNames('future_v4')).toEqual(['future_only']);

    // Hold an unclosed v2 connection to trigger `onblocked`
    await seedV2Database('blocked_v2');
    const heldV2 = await openRawDb('blocked_v2', 2);
    await expect(
      createIndexedDbExtensionBackend('blocked_v2').read(() => true, { tables: ['ledgers'] }),
    ).rejects.toThrow('IDB_UPGRADE_BLOCKED');
    expect(harness.inspectDatabaseVersion('blocked_v2')).toBe(2);
    heldV2.close();

    // Runtime `transact` throw rolls back partial mutations
    const liveBackend = createIndexedDbExtensionBackend('tx_rollback_db');
    const provider = createExtensionIdbProvider(liveBackend);
    await provider.ensurePartition({ partitionId: 'part_rollback', displayHandle: 'mori' });
    await expect(
      liveBackend.transact(
        s => {
          s.ledgers.clear();
          throw new Error('BOOM');
        },
        { tables: ['ledgers'] },
      ),
    ).rejects.toThrow('BOOM');
    expect(await provider.getAuthorityState('part_rollback')).toMatchObject({
      partitionId: 'part_rollback',
    });
  });
});
