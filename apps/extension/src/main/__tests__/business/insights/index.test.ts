import { describe, expect, it, vi } from 'vitest';
import type { AuthorityMode } from '@xh/contracts';
import { createMemoryExtensionDbBackend } from '../../../../../../../tests/fixtures/memory';
import {
  createExtensionIdbProvider,
  type ExtensionDbBackend,
  type ExtensionStoreSnapshot,
  type Scope,
} from '../../../core/storage/repositories';
import type {
  InsightsBookmarkRatesRequest,
  InsightsListPartitionsRequest,
} from '../../../../messaging/registry';
import { createExtensionInsightsService } from '../../../business/insights';

function createScopedSpyBackend(options?: {
  onAfterRead?: (scope: Scope | undefined, callIndex: number) => Promise<void> | void;
}) {
  const base = createMemoryExtensionDbBackend();
  const readScopes: (Scope | undefined)[] = [];
  const transactScopes: (Scope | undefined)[] = [];
  let readCallIndex = 0;
  const backend: ExtensionDbBackend = {
    async read<T>(fn: (state: ExtensionStoreSnapshot) => T, scope?: Scope): Promise<T> {
      const idx = ++readCallIndex;
      readScopes.push(scope);
      const out = await base.read(fn, scope);
      await options?.onAfterRead?.(scope, idx);
      return out;
    },
    transact(fn, scope) {
      transactScopes.push(scope);
      return base.transact(fn, scope);
    },
  };
  return { backend, readScopes, transactScopes };
}

describe('extension usage insights single-snapshot service (F08 · AC-F08-04/07/11)', () => {
  it('computes fixed 30 local calendar days of active non-deleted bookmarks (3/8 & 5/8) and returns only minimal required fields', async () => {
    const { backend, readScopes, transactScopes } = createScopedSpyBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partAlice = 'part_577b2eb2a1c4';
    // 2026-12-28 15:30:00+08:00 -> fixed 30 local days in Asia/Shanghai: [2026-11-29, 2026-12-28]
    const fixedNowMs = Date.parse('2026-12-28T15:30:00+08:00');

    await extIdb.ensurePartition({
      partitionId: partAlice,
      displayHandle: 'alice',
      nowMs: Date.parse('2026-11-01T00:00:00+08:00'),
    });

    const savePost = async (postId: string, savedAtMs: number) => {
      const res = await extIdb.bookmarkUpsert({
        partitionId: partAlice,
        authorityEpoch: 1,
        mutationId: `mut_save_${postId}`,
        trigger: 'manual',
        requestCreatedAtMs: savedAtMs,
        nowMs: savedAtMs,
        post: {
          postId,
          authorHandle: 'mori',
          authorName: 'Mori Example',
          publishedDate: '2026-12-01',
          text: `SECRET_BOOKMARK_TEXT_${postId}`,
          isExcerpt: false,
          externalLinks: [{ url: `https://example.com/secret/${postId}`, label: 'secret' }],
        },
      });
      if (!res.ok) throw new Error(`Unexpected upsert failure for ${postId}`);
      return res;
    };

    // Out-of-window D-30 23:59:59+08:00
    await savePost('1000', Date.parse('2026-11-28T23:59:59+08:00'));

    // 10 bookmarks inside [2026-11-29 00:00+08:00, fixedNowMs]
    const savedInWindow = [];
    savedInWindow.push(await savePost('1001', Date.parse('2026-11-29T00:00:00+08:00')));
    for (let i = 2; i <= 10; i++) {
      const day = String(10 + i).padStart(2, '0');
      savedInWindow.push(await savePost(`100${i}`, Date.parse(`2026-12-${day}T12:00:00+08:00`)));
    }

    // Future timestamp > fixedNowMs (excluded)
    await savePost('1099', Date.parse('2026-12-28T18:00:00+08:00'));

    // Delete 2 of the 10 in-window bookmarks (leaving 8 active)
    for (const delTarget of savedInWindow.slice(8, 10)) {
      const del = await extIdb.bookmarkDelete({
        partitionId: partAlice,
        authorityEpoch: 1,
        mutationId: `mut_del_${delTarget.postId}`,
        postId: delTarget.postId,
        saveId: delTarget.saveId,
        nowMs: fixedNowMs - 1_000,
      });
      expect(del.ok).toBe(true);
    }

    // Mark 3 as 'read', 2 as 'archived', leaving 3 'unread'
    for (const readTarget of savedInWindow.slice(0, 3)) {
      const upd = await extIdb.bookmarkUpdateState({
        partitionId: partAlice,
        authorityEpoch: 1,
        mutationId: `mut_read_${readTarget.postId}`,
        postId: readTarget.postId,
        saveId: readTarget.saveId,
        status: 'read',
        requestCreatedAtMs: fixedNowMs - 500,
        nowMs: fixedNowMs - 500,
      });
      expect(upd.ok).toBe(true);
    }
    for (const archTarget of savedInWindow.slice(3, 5)) {
      const upd = await extIdb.bookmarkUpdateState({
        partitionId: partAlice,
        authorityEpoch: 1,
        mutationId: `mut_arch_${archTarget.postId}`,
        postId: archTarget.postId,
        saveId: archTarget.saveId,
        status: 'archived',
        requestCreatedAtMs: fixedNowMs - 400,
        nowMs: fixedNowMs - 400,
      });
      expect(upd.ok).toBe(true);
    }

    readScopes.length = 0;
    transactScopes.length = 0;
    const tabCalls: [string, number | undefined][] = [];

    const service = createExtensionInsightsService({
      backend,
      activeTabFn: async (viewer, tabId) => {
        tabCalls.push([viewer, tabId]);
        return 12;
      },
      now: () => fixedNowMs,
      timeZone: () => 'Asia/Shanghai',
    });

    const listed = await service.listPartitions({
      type: 'insights.listPartitions',
      viewer: 'alice',
      sourceTabId: 12,
    });
    expect(listed).toEqual({
      ok: true,
      partitions: [
        {
          partitionId: partAlice,
          mode: 'EXT_IDB',
          authorityEpoch: 1,
        },
      ],
    });
    if (listed.ok) {
      expect(Object.keys(listed.partitions[0]!).sort()).toEqual([
        'authorityEpoch',
        'mode',
        'partitionId',
      ]);
    }

    const out = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partAlice,
      querySeq: 7,
      expectedAuthorityEpoch: 1,
      sourceTabId: 12,
    });

    expect(out).toEqual({
      ok: true,
      querySeq: 7,
      authorityEpoch: 1,
      summary: {
        timeZone: 'Asia/Shanghai',
        startDate: '2026-11-29',
        endDate: '2026-12-28',
        totalActiveCount: 8,
        readCount: 3,
        archivedCount: 2,
        unreadCount: 3,
        processedCount: 5,
        readingCompletionRate: {
          fractionText: '3/8',
          percentageText: '37.5%',
        },
        processedRate: {
          fractionText: '5/8',
          percentageText: '62.5%',
        },
      },
    });

    // Both listPartitions and readBookmarkRates verify activeTab BEFORE and AFTER IDB reads
    expect(tabCalls).toEqual([
      ['alice', 12],
      ['alice', 12],
      ['alice', 12],
      ['alice', 12],
    ]);

    // Scoped read sequence: list(ledgers) -> preLedger -> snapshot(ledgers+bookmarks) -> postLedger
    expect(transactScopes).toHaveLength(0);
    expect(readScopes).toEqual([
      { tables: ['ledgers'] },
      { partitionId: partAlice, tables: ['ledgers'] },
      { partitionId: partAlice, tables: ['ledgers', 'bookmarks'] },
      { partitionId: partAlice, tables: ['ledgers'] },
    ]);

    const serialized = JSON.stringify({ listed, out });
    expect(serialized).not.toContain('SECRET_BOOKMARK_TEXT');
    expect(serialized).not.toContain('example.com');
    expect(serialized).not.toContain('mori');
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('1001');
    expect(serialized).not.toContain('migrationPhase');
  });

  it('respects injected local timeZones, returns 0/0 with null percentageText on empty denominator, and rejects extra clock/timeZone parameters', async () => {
    const { backend, readScopes } = createScopedSpyBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partId = 'part_01tz_alice';
    const nowMs = Date.parse('2026-12-28T02:30:00Z');
    await extIdb.ensurePartition({ partitionId: partId, displayHandle: 'alice', nowMs: 1_000 });

    const boundarySavedAtMs = Date.parse('2026-11-28T15:00:00Z');
    await extIdb.bookmarkUpsert({
      partitionId: partId,
      authorityEpoch: 1,
      mutationId: 'mut_tz_1',
      trigger: 'manual',
      requestCreatedAtMs: boundarySavedAtMs,
      nowMs: boundarySavedAtMs,
      post: {
        postId: '5001',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-11-28',
        text: 'Boundary sample',
        isExcerpt: false,
        externalLinks: [],
      },
    });

    let currentTz = 'America/New_York';
    const service = createExtensionInsightsService({
      backend,
      activeTabFn: async (_v, tabId) => tabId ?? 1,
      now: () => nowMs,
      timeZone: () => currentTz,
    });

    const nyReply = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partId,
      querySeq: 1,
    });
    expect(nyReply.ok).toBe(true);
    if (nyReply.ok) {
      expect(nyReply.summary.startDate).toBe('2026-11-28');
      expect(nyReply.summary.endDate).toBe('2026-12-27');
      expect(nyReply.summary.totalActiveCount).toBe(1);
      expect(nyReply.summary.readingCompletionRate).toEqual({
        fractionText: '0/1',
        percentageText: '0.0%',
      });
    }

    currentTz = 'Asia/Shanghai';
    const shReply = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partId,
      querySeq: 2,
    });
    expect(shReply.ok).toBe(true);
    if (shReply.ok) {
      expect(shReply.summary.startDate).toBe('2026-11-29');
      expect(shReply.summary.endDate).toBe('2026-12-28');
      expect(shReply.summary.totalActiveCount).toBe(0);
      expect(shReply.summary.readingCompletionRate).toEqual({
        fractionText: '0/0',
        percentageText: null,
      });
      expect(shReply.summary.processedRate).toEqual({
        fractionText: '0/0',
        percentageText: null,
      });
    }

    // Extra timeZone / nowMs fields on request are strictly rejected before touching DB
    readScopes.length = 0;
    const spoofTz = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partId,
      querySeq: 3,
      timeZone: 'UTC',
    } as unknown as InsightsBookmarkRatesRequest);
    expect(spoofTz).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
      message: '请求参数无效',
      querySeq: 3,
    });
    const spoofList = await service.listPartitions({
      type: 'insights.listPartitions',
      viewer: 'alice',
      nowMs: 123,
    } as unknown as InsightsListPartitionsRequest);
    expect(spoofList).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
      message: '请求参数无效',
    });
    expect(readScopes).toHaveLength(0);

    currentTz = '+08:00';
    const invalidOffsetReply = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partId,
      querySeq: 4,
    });
    expect(invalidOffsetReply).toMatchObject({
      ok: false,
      code: 'INVALID_TIME_ZONE',
      querySeq: 4,
    });
  });

  it('rejects mid-query tab/account switch, post-read ledger freeze/epoch/mode drift, and unknown storage modes without leaking read data', async () => {
    let afterSnapshotMutation: (() => Promise<void>) | null = null;
    const { backend, readScopes } = createScopedSpyBackend({
      async onAfterRead(scope) {
        if (scope?.tables?.includes('bookmarks') && afterSnapshotMutation) {
          const fn = afterSnapshotMutation;
          afterSnapshotMutation = null;
          await fn();
        }
      },
    });
    const extIdb = createExtensionIdbProvider(backend);
    const nowMs = Date.parse('2026-12-28T12:00:00Z');
    const partAlice = 'part_alice_race_01';

    await extIdb.ensurePartition({ partitionId: partAlice, displayHandle: 'alice', nowMs });
    await extIdb.bookmarkUpsert({
      partitionId: partAlice,
      authorityEpoch: 1,
      mutationId: 'mut_race_1',
      trigger: 'manual',
      requestCreatedAtMs: nowMs,
      nowMs,
      post: {
        postId: '3101',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-12-28',
        text: 'Sensitive post',
        isExcerpt: false,
        externalLinks: [],
      },
    });

    // 1. Mid-IDB account switch on resolved tab 42 during listPartitions -> STALE_CONTEXT, no partitions returned
    let tabCallCount = 0;
    let failSecondTabCheck = true;
    const service = createExtensionInsightsService({
      backend,
      activeTabFn: async (viewer, explicitTabId) => {
        tabCallCount += 1;
        if (viewer !== 'alice') throw new Error('STALE_CONTEXT');
        if (failSecondTabCheck && tabCallCount % 2 === 0) {
          expect(explicitTabId).toBe(42);
          throw new Error('STALE_CONTEXT');
        }
        return 42;
      },
      now: () => nowMs,
      timeZone: () => 'UTC',
    });

    const staleList = await service.listPartitions({
      type: 'insights.listPartitions',
      viewer: 'alice',
    });
    expect(staleList).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
    expect('partitions' in staleList).toBe(false);

    // 2. Mid-IDB account switch on resolved tab 42 during readBookmarkRates -> STALE_CONTEXT, no summary returned
    tabCallCount = 0;
    const staleRates = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partAlice,
      querySeq: 10,
    });
    expect(staleRates).toMatchObject({ ok: false, code: 'STALE_CONTEXT', querySeq: 10 });
    expect('summary' in staleRates).toBe(false);

    failSecondTabCheck = false;

    // 3. Post-snapshot ledger epoch jump before returning -> EPOCH_MISMATCH, no summary returned
    afterSnapshotMutation = async () => {
      await backend.transact(s => {
        const cur = s.ledgers.get(partAlice)!;
        s.ledgers.set(partAlice, { ...cur, authorityEpoch: 2 });
      }, { partitionId: partAlice, tables: ['ledgers'] });
    };
    const midEpoch = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partAlice,
      querySeq: 11,
    });
    expect(midEpoch).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH', querySeq: 11 });
    expect('summary' in midEpoch).toBe(false);

    // 4. Post-snapshot ledger freeze before returning -> MIGRATION_FROZEN, no summary returned
    afterSnapshotMutation = async () => {
      await backend.transact(s => {
        const cur = s.ledgers.get(partAlice)!;
        s.ledgers.set(partAlice, {
          ...cur,
          activeMigrationId: 'mig_mid',
          migrationPhase: 'FWD_COPY_VERIFY',
        });
      }, { partitionId: partAlice, tables: ['ledgers'] });
    };
    const midFreeze = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partAlice,
      querySeq: 12,
    });
    expect(midFreeze).toMatchObject({ ok: false, code: 'MIGRATION_FROZEN', querySeq: 12 });
    expect('summary' in midFreeze).toBe(false);

    // 5. Post-snapshot switch to SHARED_SQLITE -> SHARED_DESKTOP_ONLY, no summary returned
    await backend.transact(s => {
      const cur = s.ledgers.get(partAlice)!;
      s.ledgers.set(partAlice, { ...cur, activeMigrationId: null, migrationPhase: 'IDLE' });
    }, { partitionId: partAlice, tables: ['ledgers'] });
    afterSnapshotMutation = async () => {
      await backend.transact(s => {
        const cur = s.ledgers.get(partAlice)!;
        s.ledgers.set(partAlice, { ...cur, mode: 'SHARED_SQLITE', authorityEpoch: 3 });
      }, { partitionId: partAlice, tables: ['ledgers'] });
    };
    const midShared = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partAlice,
      querySeq: 13,
    });
    expect(midShared).toEqual({
      ok: false,
      code: 'SHARED_DESKTOP_ONLY',
      message: '请在桌面工作台查看',
      querySeq: 13,
    });

    // 6. Unknown storage mode -> STORAGE_ERROR on both listPartitions and readBookmarkRates (0 bookmark reads)
    await backend.transact(s => {
      const cur = s.ledgers.get(partAlice)!;
      s.ledgers.set(partAlice, {
        ...cur,
        mode: 'UNKNOWN_STORAGE' as unknown as AuthorityMode,
        migrationPhase: 'IDLE',
      });
    }, { partitionId: partAlice, tables: ['ledgers'] });

    readScopes.length = 0;
    const unknownList = await service.listPartitions({
      type: 'insights.listPartitions',
      viewer: 'alice',
    });
    expect(unknownList).toMatchObject({ ok: false, code: 'STORAGE_ERROR' });

    readScopes.length = 0;
    const unknownRead = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partAlice,
      querySeq: 14,
    });
    expect(unknownRead).toMatchObject({ ok: false, code: 'STORAGE_ERROR', querySeq: 14 });
    expect(readScopes).toEqual([{ partitionId: partAlice, tables: ['ledgers'] }]);
  });

  it('isolates multi-account & multi-partition data, requires explicit partitionId, and blocks SHARED_SQLITE or cross-partition reads before touching bookmarks', async () => {
    const { backend, readScopes } = createScopedSpyBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const nowMs = Date.parse('2026-12-28T12:00:00Z');

    const alicePartA = 'part_alice_0001';
    const aliceShared = 'part_alice_0002';
    const moriPart = 'part_mori_9999';

    await extIdb.ensurePartition({ partitionId: alicePartA, displayHandle: 'alice', nowMs });
    await extIdb.ensurePartition({ partitionId: aliceShared, displayHandle: 'alice', nowMs });
    await extIdb.ensurePartition({ partitionId: moriPart, displayHandle: 'mori', nowMs });

    await extIdb.bookmarkUpsert({
      partitionId: aliceShared,
      authorityEpoch: 1,
      mutationId: 'mut_s1',
      trigger: 'manual',
      requestCreatedAtMs: nowMs,
      nowMs,
      post: {
        postId: '7001',
        authorHandle: 'example',
        authorName: '@example',
        publishedDate: '2026-12-28',
        text: 'Sealed backup bookmark',
        isExcerpt: false,
        externalLinks: [],
      },
    });
    await extIdb.freezeForForwardMigration({
      partitionId: aliceShared,
      migrationId: 'mig_s1',
      nowMs: nowMs + 1,
    });
    await extIdb.confirmForwardMigrationCommitted({
      partitionId: aliceShared,
      migrationId: 'mig_s1',
      newAuthorityEpoch: 2,
      nowMs: nowMs + 2,
    });

    const activeTabFn = vi.fn(async (viewer: string, tabId?: number) => {
      if (viewer !== 'alice') throw new Error('Account mismatch');
      return tabId ?? 5;
    });
    const service = createExtensionInsightsService({
      backend,
      activeTabFn,
      now: () => nowMs + 10,
      timeZone: () => 'UTC',
    });

    readScopes.length = 0;
    const missingPart = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: '   ',
      querySeq: 1,
    });
    expect(missingPart).toMatchObject({ ok: false, code: 'PARTITION_REQUIRED', querySeq: 1 });
    expect(readScopes).toHaveLength(0);

    const crossRead = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: moriPart,
      querySeq: 2,
    });
    expect(crossRead).toMatchObject({ ok: false, code: 'FORBIDDEN', querySeq: 2 });
    expect(readScopes).toEqual([{ partitionId: moriPart, tables: ['ledgers'] }]);

    readScopes.length = 0;
    const sharedReply = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: aliceShared,
      querySeq: 3,
    });
    expect(sharedReply).toEqual({
      ok: false,
      code: 'SHARED_DESKTOP_ONLY',
      message: '请在桌面工作台查看',
      querySeq: 3,
    });
    expect(readScopes).toEqual([{ partitionId: aliceShared, tables: ['ledgers'] }]);
  });
});
