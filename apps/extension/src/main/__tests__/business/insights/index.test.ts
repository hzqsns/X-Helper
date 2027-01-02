import { describe, expect, it, vi } from 'vitest';
import type { AuthorityMode } from '@xh/contracts';
import {
  applyInsightsClear,
  applyInsightsSetEnabled,
  createInsightsPartitionState,
  queryPartitionInsightsHistory,
  type InsightsPartitionDailyBucket,
  type InsightsPartitionState,
} from '@xh/domain';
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
import {
  createExtensionInsightsService,
  type RunInsightsHistoryFn,
} from '../../../business/insights';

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
      historyEligible: false,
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

  it('runs F08 EXT_IDB history commands with pre/post tab & ledger checks, disables SHARED_SQLITE & production mode, normalizes error codes, and keeps fixed 30-day live card intact on clear (AC-F08-01/04/05/07/11)', async () => {
    let afterHistoryRunHook: (() => Promise<void>) | null = null;
    const { backend } = createScopedSpyBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const fixedNowMs = Date.parse('2026-12-28T15:30:00+08:00');
    const partAlice = 'part_alice_hist_01';
    const partShared = 'part_alice_hist_sh';
    const partMori = 'part_mori_hist_99';

    await extIdb.ensurePartition({ partitionId: partAlice, displayHandle: 'alice', stableAccountId: '10001', nowMs: fixedNowMs });
    await extIdb.ensurePartition({ partitionId: partShared, displayHandle: 'alice', nowMs: fixedNowMs });
    await extIdb.ensurePartition({ partitionId: partMori, displayHandle: 'mori', nowMs: fixedNowMs });

    await extIdb.freezeForForwardMigration({
      partitionId: partShared,
      migrationId: 'mig_sh_1',
      nowMs: fixedNowMs + 1,
    });
    await extIdb.confirmForwardMigrationCommitted({
      partitionId: partShared,
      migrationId: 'mig_sh_1',
      newAuthorityEpoch: 2,
      nowMs: fixedNowMs + 2,
    });

    // Seed 2 bookmarks (1 read, 1 unread) in partAlice for fixed 30-day live card preservation check
    const bm1 = await extIdb.bookmarkUpsert({
      partitionId: partAlice,
      authorityEpoch: 1,
      mutationId: 'mut_bm_h1',
      trigger: 'manual',
      requestCreatedAtMs: fixedNowMs - 10_000,
      nowMs: fixedNowMs - 10_000,
      post: {
        postId: '8101',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-12-28',
        text: 'Bookmark 1',
        isExcerpt: false,
        externalLinks: [],
      },
    });
    expect(bm1.ok).toBe(true);
    if (bm1.ok) {
      await extIdb.bookmarkUpdateState({
        partitionId: partAlice,
        authorityEpoch: 1,
        mutationId: 'mut_bm_h1_read',
        postId: '8101',
        saveId: bm1.saveId,
        status: 'read',
        requestCreatedAtMs: fixedNowMs - 5_000,
        nowMs: fixedNowMs - 5_000,
      });
    }
    await extIdb.bookmarkUpsert({
      partitionId: partAlice,
      authorityEpoch: 1,
      mutationId: 'mut_bm_h2',
      trigger: 'manual',
      requestCreatedAtMs: fixedNowMs - 8_000,
      nowMs: fixedNowMs - 8_000,
      post: {
        postId: '8102',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-12-28',
        text: 'Bookmark 2',
        isExcerpt: false,
        externalLinks: [],
      },
    });

    // Deterministic domain-backed in-memory insights store to verify `connect` wiring
    const initRes = createInsightsPartitionState({
      partitionId: partAlice,
      timeZone: 'Asia/Shanghai',
      enabled: true,
    });
    if (!initRes.ok) throw new Error('Expected valid initial state');
    let partitionState: InsightsPartitionState = initRes.state;
    let buckets: readonly InsightsPartitionDailyBucket[] = [
      {
        partitionId: partAlice,
        localDate: '2026-12-28',
        groupCoverage: { bookmarks: 'observed' },
        counts: {
          'bookmarks_added_count.manual_only': 2,
          rereads_completed_count: 1,
        },
      },
    ];

    let storageCalls = 0;
    let forceDomainErrorCode: string | null = null;
    const mutatedNotifications: string[] = [];

    const runInsightsHistoryFn: RunInsightsHistoryFn = async (db, command, ctx) => {
      storageCalls += 1;
      expect(ctx).toEqual({
        viewer: 'alice', verifiedAccountId: '10001',
        nowMs: fixedNowMs,
        timeZone: 'Asia/Shanghai',
      });
      if (forceDomainErrorCode) {
        const code = forceDomainErrorCode;
        forceDomainErrorCode = null;
        return { ok: false, code };
      }
      const ledger = await db.read(s => s.ledgers.get(command.partitionId) ?? null, {
        partitionId: command.partitionId,
        tables: ['ledgers'],
      });
      const actor = { kind: 'local_trusted' as const, hostRole: 'workbench' as const };

      if (command.op === 'setEnabled') {
        const setRes = applyInsightsSetEnabled({
          ledger,
          expectedMode: 'EXT_IDB',
          state: partitionState,
          buckets,
          actor,
          partitionId: command.partitionId,
          authorityEpoch: command.authorityEpoch,
          expectedInsightsRev: command.expectedRev!,
          enabled: command.enabled!,
          mutationId: command.mutationId!,
          nowMs: ctx.nowMs,
        });
        if (!setRes.ok) return { ok: false, code: setRes.code };
        partitionState = setRes.state;
        buckets = setRes.buckets;
      } else if (command.op === 'clear') {
        const clrRes = applyInsightsClear({
          ledger,
          expectedMode: 'EXT_IDB',
          state: partitionState,
          buckets,
          actor,
          partitionId: command.partitionId,
          authorityEpoch: command.authorityEpoch,
          expectedInsightsRev: command.expectedRev!,
          mutationId: command.mutationId!,
          userConfirmed: true,
        });
        if (!clrRes.ok) return { ok: false, code: clrRes.code };
        partitionState = clrRes.state;
        buckets = clrRes.buckets;
      }

      // Deliberately query without `metrics` restriction so `queryPartitionInsightsHistory` produces all 17 metrics + internal fields,
      // verifying `connect` strictly strips unhooked metrics & internal retention fields!
      const q = queryPartitionInsightsHistory({
        ledger,
        expectedMode: 'EXT_IDB',
        state: partitionState,
        buckets,
        actor,
        partitionId: command.partitionId,
        authorityEpoch: command.authorityEpoch,
        querySeq: command.querySeq,
        windowDays: command.windowDays,
        nowMs: ctx.nowMs,
      });
      if (!q.ok) return { ok: false, code: q.code };
      if (afterHistoryRunHook) {
        const fn = afterHistoryRunHook;
        afterHistoryRunHook = null;
        await fn();
      }
      return { ok: true, report: q.report };
    };

    const liveViewer = 'alice';
    let currentTz = 'Asia/Shanghai';
    let failOnTabCallNumber: number | null = null;
    let tabCallCount = 0;

    const service = createExtensionInsightsService({
      backend,
      verifyOwner: async () => '10001',
      activeTabFn: async (viewer, explicitTabId) => {
        tabCallCount += 1;
        if (viewer !== liveViewer) throw new Error('STALE_CONTEXT');
        if (failOnTabCallNumber !== null && tabCallCount === failOnTabCallNumber) {
          throw new Error('STALE_CONTEXT');
        }
        return explicitTabId ?? 15;
      },
      now: () => fixedNowMs,
      timeZone: () => currentTz,
      runInsightsHistoryFn,
      onHistoryMutated: pid => mutatedNotifications.push(pid),
    });

    // 1. Read 30d history: returns ONLY allowlisted HistoryReport fields and ONLY bookmarks_added_count & rereads_completed_count
    const readRes = await service.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 15,
      command: {
        partitionId: partAlice,
        authorityEpoch: 1,
        querySeq: 1,
        windowDays: 30,
        op: 'read',
      },
    });
    expect(readRes.ok).toBe(true);
    if (readRes.ok) {
      expect(Object.keys(readRes.report).sort()).toEqual([
        'authorityEpoch',
        'insightsEnabled',
        'insightsRev',
        'insightsTimeZone',
        'metrics',
        'partitionId',
        'querySeq',
        'searchZeroResultRate',
        'windowDays',
      ]);
      expect(Object.keys(readRes.report.metrics).sort()).toEqual([
        'bookmarks_added_count',
        'rereads_completed_count',
      ]);
      expect(readRes.report.metrics.bookmarks_added_count?.summary.total).toBe(2);
      expect(readRes.report.metrics.rereads_completed_count?.summary.total).toBe(1);
      expect(readRes.report.searchZeroResultRate).toBeNull();
    }
    expect(mutatedNotifications).toEqual([]);

    // 2. Pause recording (`setEnabled: false`) -> increments insightsRev to 2, keeps existing counts (marked partial), broadcasts invalidation
    const pauseRes = await service.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 15,
      command: {
        partitionId: partAlice,
        authorityEpoch: 1,
        querySeq: 2,
        windowDays: 30,
        op: 'setEnabled',
        expectedRev: 1,
        enabled: false,
        mutationId: 'ihm-pause-1',
      },
    });
    expect(pauseRes.ok).toBe(true);
    if (pauseRes.ok) {
      expect(pauseRes.report.insightsEnabled).toBe(false);
      expect(pauseRes.report.insightsRev).toBe(2);
      expect(pauseRes.report.metrics.bookmarks_added_count?.summary.total).toBe(2);
    }
    expect(mutatedNotifications).toEqual([partAlice]);

    // 3. Stale expectedRev on clear -> normalized from domain `INSIGHTS_REV_CONFLICT` to `REV_CONFLICT`
    const staleRevRes = await service.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 15,
      command: {
        partitionId: partAlice,
        authorityEpoch: 1,
        querySeq: 3,
        windowDays: 30,
        op: 'clear',
        expectedRev: 1,
        mutationId: 'ihm-clear-stale',
      },
    });
    expect(staleRevRes).toEqual({ ok: false, code: 'REV_CONFLICT' });

    // 4. Valid clear at expectedRev: 2 -> wipes history counts to unobserved (null), preserves insightsEnabled: false,
    //    increments insightsRev to 3, broadcasts invalidation, AND leaves fixed 30-day live bookmark rates 1/2 (50.0%) intact!
    const clearRes = await service.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 15,
      command: {
        partitionId: partAlice,
        authorityEpoch: 1,
        querySeq: 4,
        windowDays: 30,
        op: 'clear',
        expectedRev: 2,
        mutationId: 'ihm-clear-ok',
      },
    });
    expect(clearRes.ok).toBe(true);
    if (clearRes.ok) {
      expect(clearRes.report.insightsEnabled).toBe(false);
      expect(clearRes.report.insightsRev).toBe(3);
      expect(clearRes.report.metrics.bookmarks_added_count?.summary.total).toBeNull();
      expect(clearRes.report.metrics.rereads_completed_count?.summary.total).toBeNull();
    }
    expect(mutatedNotifications).toEqual([partAlice, partAlice]);

    const liveAfterClear = await service.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partAlice,
      querySeq: 5,
      sourceTabId: 15,
    });
    expect(liveAfterClear.ok).toBe(true);
    if (liveAfterClear.ok) {
      expect(liveAfterClear.summary.totalActiveCount).toBe(2);
      expect(liveAfterClear.summary.readingCompletionRate).toEqual({
        fractionText: '1/2',
        percentageText: '50.0%',
      });
    }

    // 5. Gate checks: SHARED_SQLITE, cross-account, empty/bad partition, stale epoch, invalid timezone, and extra fields
    const beforeGateCalls = storageCalls;
    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 15,
        command: {
          partitionId: partShared,
          authorityEpoch: 2,
          querySeq: 6,
          windowDays: 30,
          op: 'read',
        },
      }),
    ).toEqual({ ok: false, code: 'SHARED_DESKTOP_ONLY' });

    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 15,
        command: {
          partitionId: partMori,
          authorityEpoch: 1,
          querySeq: 7,
          windowDays: 30,
          op: 'read',
        },
      }),
    ).toEqual({ ok: false, code: 'FORBIDDEN' });

    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 15,
        command: {
          partitionId: '   ',
          authorityEpoch: 1,
          querySeq: 8,
          windowDays: 30,
          op: 'read',
        },
      }),
    ).toEqual({ ok: false, code: 'PARTITION_REQUIRED' });

    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 15,
        command: {
          partitionId: 'bad id',
          authorityEpoch: 1,
          querySeq: 9,
          windowDays: 30,
          op: 'read',
        },
      }),
    ).toEqual({ ok: false, code: 'INVALID_PARTITION' });

    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 15,
        command: {
          partitionId: partAlice,
          authorityEpoch: 99,
          querySeq: 10,
          windowDays: 30,
          op: 'read',
        },
      }),
    ).toEqual({ ok: false, code: 'EPOCH_MISMATCH' });

    currentTz = '+08:00';
    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 15,
        command: {
          partitionId: partAlice,
          authorityEpoch: 1,
          querySeq: 11,
          windowDays: 30,
          op: 'read',
        },
      }),
    ).toEqual({ ok: false, code: 'INVALID_TIME_ZONE' });
    currentTz = 'Asia/Shanghai';

    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 15,
        command: {
          partitionId: partAlice,
          authorityEpoch: 1,
          querySeq: 12,
          windowDays: 30,
          op: 'accumulate',
        },
      }),
    ).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(storageCalls).toBe(beforeGateCalls);

    // 6. Mid-flight account switch BEFORE mutation (`tabCallCount === 2`) prevents storage write;
    //    mid-flight account switch AFTER read (`tabCallCount === 2`) or mid-flight SHARED_SQLITE switch prevents report leak
    tabCallCount = 0;
    failOnTabCallNumber = 2;
    const preMutStale = await service.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 15,
      command: {
        partitionId: partAlice,
        authorityEpoch: 1,
        querySeq: 13,
        windowDays: 30,
        op: 'setEnabled',
        expectedRev: 3,
        enabled: true,
        mutationId: 'ihm-aborted-switch',
      },
    });
    expect(preMutStale).toEqual({ ok: false, code: 'STALE_CONTEXT' });
    expect(storageCalls).toBe(beforeGateCalls);

    tabCallCount = 0;
    failOnTabCallNumber = 2;
    const postReadStale = await service.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 15,
      command: {
        partitionId: partAlice,
        authorityEpoch: 1,
        querySeq: 14,
        windowDays: 30,
        op: 'read',
      },
    });
    expect(postReadStale).toEqual({ ok: false, code: 'STALE_CONTEXT' });
    failOnTabCallNumber = null;

    afterHistoryRunHook = async () => {
      await backend.transact(
        s => {
          const cur = s.ledgers.get(partAlice)!;
          s.ledgers.set(partAlice, { ...cur, mode: 'SHARED_SQLITE', authorityEpoch: 2 });
        },
        { partitionId: partAlice, tables: ['ledgers'] },
      );
    };
    const midMigrated = await service.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 15,
      command: {
        partitionId: partAlice,
        authorityEpoch: 1,
        querySeq: 15,
        windowDays: 30,
        op: 'read',
      },
    });
    expect(midMigrated).toEqual({ ok: false, code: 'SHARED_DESKTOP_ONLY' });

    // Restore EXT_IDB and verify domain error mapping (`FROZEN_SEALED_BACKUP` -> `SHARED_DESKTOP_ONLY`, `CORE_UNAVAILABLE` -> `UNAVAILABLE`)
    await backend.transact(
      s => {
        const cur = s.ledgers.get(partAlice)!;
        s.ledgers.set(partAlice, { ...cur, mode: 'EXT_IDB', authorityEpoch: 1 });
      },
      { partitionId: partAlice, tables: ['ledgers'] },
    );
    forceDomainErrorCode = 'FROZEN_SEALED_BACKUP';
    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 15,
        command: {
          partitionId: partAlice,
          authorityEpoch: 1,
          querySeq: 16,
          windowDays: 30,
          op: 'read',
        },
      }),
    ).toEqual({ ok: false, code: 'SHARED_DESKTOP_ONLY' });

    forceDomainErrorCode = 'CORE_UNAVAILABLE';
    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 15,
        command: {
          partitionId: partAlice,
          authorityEpoch: 1,
          querySeq: 17,
          windowDays: 30,
          op: 'read',
        },
      }),
    ).toEqual({ ok: false, code: 'UNAVAILABLE' });

    // 7. Production gate (`historyExperimentEnabled: false`) disables `runHistory` with 0 tab/DB touches while preserving live 30-day card
    let prodTabCalls = 0;
    const prodService = createExtensionInsightsService({
      backend,
      activeTabFn: async () => {
        prodTabCalls += 1;
        return 15;
      },
      now: () => fixedNowMs,
      timeZone: () => 'Asia/Shanghai',
      runInsightsHistoryFn,
      verifyOwner: async () => '10001',
      historyExperimentEnabled: false,
    });
    const prodHistory = await prodService.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 15,
      command: {
        partitionId: partAlice,
        authorityEpoch: 1,
        querySeq: 18,
        windowDays: 30,
        op: 'read',
      },
    });
    expect(prodHistory).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(prodTabCalls).toBe(0);

    const prodLive = await prodService.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partAlice,
      querySeq: 19,
      sourceTabId: 15,
    });
    expect(prodLive.ok).toBe(true);
  });

  it.each([
    ['UTC', '2026-01-01T08:00:00Z', '2026-01-30T17:00:00Z', '2026-01-01', '2026-01-30'],
    // The first day starts at UTC-05:00 and the last ends at UTC-04:00 after DST.
    ['America/New_York', '2026-03-01T05:00:00Z', '2026-03-31T03:59:59Z', '2026-03-01', '2026-03-30'],
  ])('uses the saved %s day boundary for both cards after travel, even while paused', async (
    timeZone, savedAt, viewedAt, startDate, endDate,
  ) => {
    const { backend } = createScopedSpyBackend();
    const partitionId = 'part_travel_alice';
    const nowMs = Date.parse(savedAt);
    const db = createExtensionIdbProvider(backend, { verifiedAccountId: '10001', timeZone: () => timeZone });
    await db.ensurePartition({ partitionId, displayHandle: 'alice', stableAccountId: '10001', nowMs });
    const saved = await db.bookmarkUpsert({
      partitionId, authorityEpoch: 1, mutationId: 'save_before_travel', requestCreatedAtMs: nowMs,
      nowMs, trigger: 'manual', post: {
        postId: '9101', authorHandle: 'mori', authorName: 'Mori', publishedDate: startDate,
        text: 'Synthetic note', isExcerpt: false, externalLinks: [],
      },
    });
    expect(saved.ok).toBe(true);
    const service = createExtensionInsightsService({
      backend, activeTabFn: async () => 21, verifyOwner: async () => '10001',
      now: () => Date.parse(viewedAt), timeZone: () => 'Asia/Shanghai',
    });
    const tab = { viewer: 'alice', sourceTabId: 21 };
    const command = { partitionId, authorityEpoch: 1, querySeq: 1, windowDays: 30 } as const;
    const paused = await service.runHistory({
      ...tab, type: 'insights.history', command: {
        ...command, op: 'setEnabled', expectedRev: 1, enabled: false, mutationId: 'pause_after_travel',
      },
    });
    expect(paused).toMatchObject({ ok: true, report: { insightsEnabled: false, insightsTimeZone: timeZone } });
    const history = await service.runHistory({
      ...tab, type: 'insights.history', command: { ...command, op: 'read', querySeq: 2 },
    });
    expect(history).toMatchObject({ ok: true, report: { metrics: {
      bookmarks_added_count: { summary: { startDate, endDate, total: 1 } },
    } } });
    const rates = { ...tab, type: 'insights.readBookmarkRates', partitionId, querySeq: 3 } as const;
    expect(await service.readBookmarkRates(rates)).toMatchObject({
      ok: true, summary: { timeZone, startDate, endDate, totalActiveCount: 1 },
    });
    // Invalid stored zones must never silently switch the day boundary to the current host.
    await backend.transact(s => {
      for (const [key, row] of s.insightsAcceptance ?? []) {
        if (key.endsWith(':meta') && row && typeof row === 'object') {
          s.insightsAcceptance?.set(key, { ...row, insightsTimeZone: '+08:00' });
        }
      }
    });
    expect(await service.readBookmarkRates(rates)).toMatchObject({ ok: false, code: 'INVALID_TIME_ZONE' });
  });

  it('requires live stable ownership before and after reading the fixed 30-day summary', async () => {
    const { backend } = createScopedSpyBackend();
    const partitionId = 'part_bound_owners';
    await createExtensionIdbProvider(backend).ensurePartition({
      partitionId, displayHandle: 'alice', stableAccountId: '10001',
    });
    const input = { type: 'insights.readBookmarkRates', viewer: 'alice', sourceTabId: 5,
      partitionId, querySeq: 3 } as const;
    for (const ids of [['20002'], ['10001', '20002'], ['10001', null], ['10001', '10001']]) {
      const allowed = ids.every(id => id === '10001');
      const service = createExtensionInsightsService({
        backend, activeTabFn: async () => 5, now: () => Date.parse('2026-12-28T00:00:00Z'),
        timeZone: () => 'UTC', verifyOwner: async () => ids.shift() ?? null,
      });
      const result = await service.readBookmarkRates(input);
      if (allowed) expect(result).toMatchObject({ ok: true, historyEligible: true });
      else {
        expect(result).toMatchObject({ ok: false, code: 'FORBIDDEN' });
        expect(result).not.toHaveProperty('summary');
      }
    }
  });

  it('withholds a result when the stable owner changes under the same handle and rejects stale management', async () => {
    const { backend } = createScopedSpyBackend();
    const partitionId = 'part_same_handle_late';
    const nowMs = Date.parse('2026-12-28T12:00:00Z');
    await createExtensionIdbProvider(backend).ensurePartition({
      partitionId, displayHandle: 'alice', stableAccountId: '10001', nowMs,
    });
    let checks = 0;
    const service = createExtensionInsightsService({
      backend, activeTabFn: async () => 21, now: () => nowMs, timeZone: () => 'UTC',
      verifyOwner: async () => ++checks === 1 ? '10001' : '20002',
    });
    const query = {
      type: 'insights.history' as const, viewer: 'alice', sourceTabId: 21,
      command: { partitionId, authorityEpoch: 1, querySeq: 1, windowDays: 7 as const, op: 'read' as const },
    };
    expect(await service.runHistory(query)).toEqual({ ok: false, code: 'STALE_CONTEXT' });
    expect(checks).toBe(2);
    expect(await service.runHistory({
      ...query,
      command: { ...query.command, op: 'clear', mutationId: 'untrusted_clear', expectedRev: 1 },
    })).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await backend.read(s => s.insightsAcceptance?.size ?? 0)).toBe(0);
  });

  it('integrates directly with real storage runInsightsHistory across bookmark create, mark-read, pause, clear, and post-migration seal without mocks (F08 vertical slice)', async () => {
    const { backend } = createScopedSpyBackend();
    const extIdb = createExtensionIdbProvider(backend, { verifiedAccountId: '10001', timeZone: () => 'Asia/Shanghai' });
    const nowMs = Date.parse('2026-12-28T15:30:00+08:00');
    const partAlice = 'part_alice_real_slice';

    await extIdb.ensurePartition({
      partitionId: partAlice,
      displayHandle: 'alice', stableAccountId: '10001',
      nowMs,
    });

    const service = createExtensionInsightsService({
      backend,
      activeTabFn: async (_viewer, tabId) => tabId ?? 21,
      verifyOwner: async () => '10001',
      now: () => nowMs,
      timeZone: () => 'Asia/Shanghai',
    });

    // Initialize partition insights settings in Asia/Shanghai via initial workbench read
    const initRead = await service.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 21,
      command: {
        partitionId: partAlice,
        authorityEpoch: 1,
        querySeq: 1,
        windowDays: 7,
        op: 'read',
      },
    });
    expect(initRead.ok).toBe(true);
    if (initRead.ok) {
      expect(initRead.report.insightsTimeZone).toBe('Asia/Shanghai');
      expect(initRead.report.metrics.bookmarks_added_count?.summary.total).toBeNull();
    }

    // Save 2 bookmarks and mark 1 as read via real EXT_IDB provider
    const b1 = await extIdb.bookmarkUpsert({
      partitionId: partAlice,
      authorityEpoch: 1,
      mutationId: 'mut_real_b1',
      trigger: 'manual',
      requestCreatedAtMs: nowMs,
      nowMs,
      post: {
        postId: '9101',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-12-28',
        text: 'Real slice post 1',
        isExcerpt: false,
        externalLinks: [],
      },
    });
    const b2 = await extIdb.bookmarkUpsert({
      partitionId: partAlice,
      authorityEpoch: 1,
      mutationId: 'mut_real_b2',
      trigger: 'manual',
      requestCreatedAtMs: nowMs,
      nowMs,
      post: {
        postId: '9102',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-12-28',
        text: 'Real slice post 2',
        isExcerpt: false,
        externalLinks: [],
      },
    });
    expect(b1.ok && b2.ok).toBe(true);
    if (b1.ok) {
      await extIdb.bookmarkUpdateState({
        partitionId: partAlice,
        authorityEpoch: 1,
        mutationId: 'mut_real_r1',
        postId: '9101',
        saveId: b1.saveId,
        status: 'read',
        requestCreatedAtMs: nowMs,
        nowMs,
      });
    }

    const afterWrites = await service.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 21,
      command: {
        partitionId: partAlice,
        authorityEpoch: 1,
        querySeq: 2,
        windowDays: 7,
        op: 'read',
      },
    });
    expect(afterWrites.ok).toBe(true);
    if (afterWrites.ok) {
      expect(afterWrites.report.metrics.bookmarks_added_count?.summary.total).toBe(2);
      expect(afterWrites.report.metrics.rereads_completed_count?.summary.total).toBe(1);
    }

    // Forward migration -> SHARED_SQLITE returns SHARED_DESKTOP_ONLY
    const frozen = await extIdb.freezeForForwardMigration({
      partitionId: partAlice,
      migrationId: 'mig_real_1',
      nowMs: nowMs + 1,
    });
    expect(frozen.ok).toBe(true);
    await extIdb.confirmForwardMigrationCommitted({
      partitionId: partAlice,
      migrationId: 'mig_real_1',
      newAuthorityEpoch: 2,
      nowMs: nowMs + 2,
    });
    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 21,
        command: {
          partitionId: partAlice,
          authorityEpoch: 2,
          querySeq: 3,
          windowDays: 7,
          op: 'read',
        },
      }),
    ).toEqual({ ok: false, code: 'SHARED_DESKTOP_ONLY' });

    // Reverse migration back to EXT_IDB (epoch 3): acceptance history remains sealed (`UNAVAILABLE`), never re-enabled after migration!
    if (frozen.ok) {
      await extIdb.stageReverseMigrationBundle({
        bundle: { ...frozen.bundle, migrationId: 'mig_real_rev_1' },
        nowMs: nowMs + 3,
      });
      await extIdb.commitReverseMigration({
        partitionId: partAlice,
        migrationId: 'mig_real_rev_1',
        newAuthorityEpoch: 3,
        nowMs: nowMs + 4,
      });
    }
    expect(
      await service.runHistory({
        type: 'insights.history',
        viewer: 'alice',
        sourceTabId: 21,
        command: {
          partitionId: partAlice,
          authorityEpoch: 3,
          querySeq: 4,
          windowDays: 7,
          op: 'read',
        },
      }),
    ).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });
});
