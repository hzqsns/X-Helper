import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PartitionMigrationBundle } from '@xh/contracts';
import { createMemoryExtensionDbBackend } from '../../../../../../../tests/fixtures/memory';
import { INSIGHTS_IDB_BROADCAST_CHANNEL } from '../../../../messaging/registry';
import {
  IDB_SCHEMA_VERSION,
  INSIGHTS_ACCEPTANCE_KEY_PREFIX,
  RECALL_HOST_SINGLETON_KEY,
  RECALL_HOST_STORE,
  createIndexedDbExtensionBackend,
} from '../../../core/storage/idb-backend';
import { runInsightsHistory } from '../../../core/storage/insights-history';
import {
  createExtensionIdbProvider,
  type ExtensionDbBackend,
  type Scope,
} from '../../../core/storage/repositories';
import { installIdbHarness, type IdbHarnessController } from './idb-harness';

let harness: IdbHarnessController;

beforeEach(() => {
  harness = installIdbHarness();
});

afterEach(() => {
  vi.restoreAllMocks();
  harness.uninstall();
});

interface BackendFactoryEntry {
  readonly label: 'real-idb' | 'memory';
  readonly create: (
    dbName: string,
    acceptanceEnabled?: boolean,
  ) => ExtensionDbBackend;
}

const BACKEND_ADAPTERS: readonly BackendFactoryEntry[] = [
  {
    label: 'real-idb',
    create: (dbName, acceptanceEnabled) =>
      createIndexedDbExtensionBackend(
        dbName,
        acceptanceEnabled === undefined ? undefined : { acceptanceEnabled },
      ),
  },
  {
    label: 'memory',
    create: () => createMemoryExtensionDbBackend(),
  },
];

function makePost(postId: string, text = `Synthetic note ${postId}`) {
  return {
    postId,
    authorHandle: 'mori',
    authorName: 'Mori Synthetic',
    publishedDate: '2026-12-20',
    text,
    isExcerpt: false,
    externalLinks: [{ url: `https://example.test/item/${postId}`, label: 'example' }],
  };
}

describe('F08 isolated EXT_IDB daily insights history (insights-history.ts & repositories.ts)', () => {
  it('stays completely disabled when acceptance gate is off and preserves production v3 IDB schema & recallHost singleton', async () => {
    const dbName = 'prod_gate_off_v3';
    const backend = createIndexedDbExtensionBackend(dbName, { acceptanceEnabled: false });
    const provider = createExtensionIdbProvider(backend, {
      acceptanceEnabled: false,
      timeZone: () => 'Asia/Shanghai',
    });
    const partId = 'part_gate_off_alice';
    const nowMs = Date.parse('2026-12-28T10:00:00+08:00');

    await provider.ensurePartition({
      partitionId: partId,
      displayHandle: 'alice',
      nowMs,
    });

    const saved = await provider.bookmarkUpsert({
      partitionId: partId,
      authorityEpoch: 1,
      mutationId: 'mut_off_1',
      requestCreatedAtMs: nowMs,
      nowMs,
      trigger: 'manual',
      post: makePost('901'),
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const markedRead = await provider.bookmarkUpdateState({
      partitionId: partId,
      authorityEpoch: 1,
      saveId: saved.saveId,
      mutationId: 'mut_off_read_1',
      requestCreatedAtMs: nowMs + 100,
      nowMs: nowMs + 100,
      postId: '901',
      status: 'read',
    });
    expect(markedRead.ok).toBe(true);

    // Schema stays strictly v3 with the exact 9 production object stores
    expect(harness.inspectDatabaseVersion(dbName)).toBe(IDB_SCHEMA_VERSION);
    expect([...harness.inspectStoreNames(dbName)].sort()).toEqual([
      'appliedMutations',
      'bookmarks',
      'footprints',
      'ledgers',
      'recallHost',
      'reminders',
      'reverseStaging',
      'timelines',
      'tombstones',
    ]);
    expect(harness.inspectRawStoreValues(dbName, RECALL_HOST_STORE)).toEqual([]);

    for (const op of ['read', 'setEnabled', 'clear'] as const) {
      const reply = await runInsightsHistory(
        backend,
        {
          partitionId: partId,
          authorityEpoch: 1,
          querySeq: 1,
          windowDays: 30,
          op,
          ...(op === 'setEnabled'
            ? { expectedRev: 1, enabled: false, mutationId: 'mut_adm_off' }
            : op === 'clear'
              ? { expectedRev: 1, mutationId: 'mut_clr_off' }
              : {}),
        },
        { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 200, timeZone: 'Asia/Shanghai' },
        { acceptanceEnabled: false },
      );
      expect(reply).toEqual({ ok: false, code: 'UNAVAILABLE' });
    }
    expect(harness.inspectRawStoreValues(dbName, RECALL_HOST_STORE)).toEqual([]);
  });

  describe.each(BACKEND_ADAPTERS)(
    'shared contract across $label adapter',
    ({ label, create }) => {
      it('counts only confirmed net-new bookmark generations and active transitions to read, with zero legacy backfill or duplicate/metadata inflation (AC-F08-03)', async () => {
        const dbName = `dedup_${label}`;
        const backend = create(dbName);
        const tz = 'Asia/Shanghai';
        const provider = createExtensionIdbProvider(backend, { timeZone: () => tz, verifiedAccountId: '10001' });
        const partId = 'part_dedup_alice';
        const baseNowMs = Date.parse('2026-12-28T14:00:00+08:00');

        await provider.ensurePartition({
          partitionId: partId,
          displayHandle: 'alice',
          stableAccountId: '10001',
          nowMs: baseNowMs - 86_400_000,
        });

        // Pre-seed a legacy bookmark directly in storage before insights runs: MUST NOT backfill history!
        await backend.transact(
          s => {
            s.bookmarks.set(`${partId}:legacy_0`, {
              saveId: 'save_legacy_0',
              partitionId: partId,
              postId: 'legacy_0',
              authorHandle: 'mori',
              authorName: 'Mori',
              publishedDate: '2026-12-25',
              text: 'Pre-existing bookmark before F08',
              isExcerpt: false,
              externalLinks: [],
              mediaSha256s: [],
              savedDate: '2026-12-25',
              savedAtMs: baseNowMs - 2 * 86_400_000,
              status: 'read',
              statusUpdatedAtMs: baseNowMs - 86_400_000,
              updatedRev: 2,
              lastMutationId: 'mut_legacy',
            });
          },
          { partitionId: partId, tables: ['bookmarks'] },
        );

        let seq = 0;
        const readHistory = (windowDays: 7 | 30 | 90 = 30, nowMs = baseNowMs) =>
          runInsightsHistory(
            backend,
            { partitionId: partId, authorityEpoch: 1, querySeq: ++seq, windowDays, op: 'read' },
            { verifiedAccountId: '10001', viewer: 'alice', nowMs, timeZone: tz },
          );

        const initialRead = await readHistory(30);
        expect(initialRead.ok).toBe(true);
        if (!initialRead.ok) return;
        expect(Object.keys(initialRead.report).sort()).toEqual([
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
        expect(Object.keys(initialRead.report.metrics).sort()).toEqual([
          'bookmarks_added_count',
          'rereads_completed_count',
        ]);
        expect(initialRead.report.metrics.bookmarks_added_count?.summary.total).toBeNull();
        expect(initialRead.report.metrics.bookmarks_added_count?.summary.coverage).toBe('unobserved');
        expect(initialRead.report.metrics.rereads_completed_count?.summary.total).toBeNull();
        expect(initialRead.report.searchZeroResultRate).toBeNull();

        // 1. Fresh manual bookmark -> bookmarks_added_count = 1
        const s1 = await provider.bookmarkUpsert({
          partitionId: partId,
          authorityEpoch: 1,
          mutationId: 'mut_create_1',
          requestCreatedAtMs: baseNowMs + 10,
          nowMs: baseNowMs + 10,
          trigger: 'manual',
          post: { ...makePost('101', 'Short excerpt'), isExcerpt: true },
        });
        expect(s1.ok).toBe(true);
        if (!s1.ok) return;

        // 2. Lost-receipt replay of identical `mut_create_1` -> still 1
        const s1Replay = await provider.bookmarkUpsert({
          partitionId: partId,
          authorityEpoch: 1,
          mutationId: 'mut_create_1',
          requestCreatedAtMs: baseNowMs + 10,
          nowMs: baseNowMs + 20,
          trigger: 'manual',
          post: { ...makePost('101', 'Short excerpt'), isExcerpt: true },
        });
        expect(s1Replay.ok).toBe(true);

        // 3. Metadata / full-text expansion on existing `saveId` with new `mutationId` -> still 1
        const s1MetaEdit = await provider.bookmarkUpsert({
          partitionId: partId,
          authorityEpoch: 1,
          mutationId: 'mut_meta_expand_1',
          requestCreatedAtMs: baseNowMs + 30,
          nowMs: baseNowMs + 30,
          trigger: 'manual',
          post: makePost('101', 'Expanded full bookmark body with extra link'),
        });
        expect(s1MetaEdit.ok).toBe(true);

        // 4. Native bookmark link enrichment (`x_native_sync`) on existing manual bookmark -> still 1
        const s1NativeEnrich = await provider.bookmarkUpsert({
          partitionId: partId,
          authorityEpoch: 1,
          mutationId: 'mut_native_enrich_1',
          requestCreatedAtMs: baseNowMs + 40,
          nowMs: baseNowMs + 40,
          trigger: 'x_native_sync',
          post: makePost('101', 'Expanded full bookmark body with extra link'),
        });
        expect(s1NativeEnrich.ok).toBe(true);

        // 5. Delete `101`, reject tombstone-suppressed save, then explicit manual re-save (`clearTombstone: true`) -> +1 (total 2)
        const del1 = await provider.bookmarkDelete({
          partitionId: partId,
          authorityEpoch: 1,
          saveId: s1.saveId,
          mutationId: 'mut_del_1',
          postId: '101',
          nowMs: baseNowMs + 50,
        });
        expect(del1.ok).toBe(true);

        const suppressed = await provider.bookmarkUpsert({
          partitionId: partId,
          authorityEpoch: 1,
          mutationId: 'mut_suppressed_1',
          requestCreatedAtMs: baseNowMs + 60,
          nowMs: baseNowMs + 60,
          trigger: 'x_native_sync',
          post: makePost('101'),
        });
        expect(suppressed).toMatchObject({ ok: false, code: 'TOMBSTONE_SUPPRESSED' });

        const reSaved = await provider.bookmarkUpsert({
          partitionId: partId,
          authorityEpoch: 1,
          mutationId: 'mut_resave_1',
          requestCreatedAtMs: baseNowMs + 70,
          nowMs: baseNowMs + 70,
          trigger: 'manual',
          clearTombstone: true,
          deletedSaveId: s1.saveId,
          post: makePost('101', 'Re-saved new generation after delete'),
        });
        expect(reSaved.ok).toBe(true);
        if (!reSaved.ok) return;
        expect(reSaved.saveId).not.toBe(s1.saveId);

        // 6. Brand-new native bookmark `102` -> +1 (total 3: manual 2 + native 1)
        const s2Native = await provider.bookmarkUpsert({
          partitionId: partId,
          authorityEpoch: 1,
          mutationId: 'mut_native_new_2',
          requestCreatedAtMs: baseNowMs + 80,
          nowMs: baseNowMs + 80,
          trigger: 'x_native_sync',
          post: makePost('102', 'Fresh native synced post'),
        });
        expect(s2Native.ok).toBe(true);
        if (!s2Native.ok) return;

        // 7. Reading transitions:
        // - `101`: unread -> read (+1 => 1)
        // - `101`: replay same mutationId (+0 => 1)
        // - `101`: read -> read repeat with new mutationId (+0 => 1)
        // - `102`: unread -> archived directly (+0 => 1)
        // - `102`: archived -> read (+1 => 2)
        // - `101`: read -> unread (+0 => 2), then unread -> read again (+1 => 3)
        expect(
          (
            await provider.bookmarkUpdateState({
              partitionId: partId,
              authorityEpoch: 1,
              saveId: reSaved.saveId,
              mutationId: 'mut_read_101_a',
              requestCreatedAtMs: baseNowMs + 100,
              nowMs: baseNowMs + 100,
              postId: '101',
              status: 'read',
            })
          ).ok,
        ).toBe(true);
        expect(
          (
            await provider.bookmarkUpdateState({
              partitionId: partId,
              authorityEpoch: 1,
              saveId: reSaved.saveId,
              mutationId: 'mut_read_101_a',
              requestCreatedAtMs: baseNowMs + 100,
              nowMs: baseNowMs + 105,
              postId: '101',
              status: 'read',
            })
          ).ok,
        ).toBe(true);
        expect(
          (
            await provider.bookmarkUpdateState({
              partitionId: partId,
              authorityEpoch: 1,
              saveId: reSaved.saveId,
              mutationId: 'mut_read_101_dup',
              requestCreatedAtMs: baseNowMs + 110,
              nowMs: baseNowMs + 110,
              postId: '101',
              status: 'read',
            })
          ).ok,
        ).toBe(true);
        expect(
          (
            await provider.bookmarkUpdateState({
              partitionId: partId,
              authorityEpoch: 1,
              saveId: s2Native.saveId,
              mutationId: 'mut_arch_102',
              requestCreatedAtMs: baseNowMs + 120,
              nowMs: baseNowMs + 120,
              postId: '102',
              status: 'archived',
            })
          ).ok,
        ).toBe(true);
        expect(
          (
            await provider.bookmarkUpdateState({
              partitionId: partId,
              authorityEpoch: 1,
              saveId: s2Native.saveId,
              mutationId: 'mut_read_from_arch_102',
              requestCreatedAtMs: baseNowMs + 130,
              nowMs: baseNowMs + 130,
              postId: '102',
              status: 'read',
            })
          ).ok,
        ).toBe(true);
        expect(
          (
            await provider.bookmarkUpdateState({
              partitionId: partId,
              authorityEpoch: 1,
              saveId: reSaved.saveId,
              mutationId: 'mut_back_unread_101',
              requestCreatedAtMs: baseNowMs + 140,
              nowMs: baseNowMs + 140,
              postId: '101',
              status: 'unread',
            })
          ).ok,
        ).toBe(true);
        expect(
          (
            await provider.bookmarkUpdateState({
              partitionId: partId,
              authorityEpoch: 1,
              saveId: reSaved.saveId,
              mutationId: 'mut_second_read_101',
              requestCreatedAtMs: baseNowMs + 150,
              nowMs: baseNowMs + 150,
              postId: '101',
              status: 'read',
            })
          ).ok,
        ).toBe(true);

        const afterOps = await readHistory(7, baseNowMs + 200);
        expect(afterOps.ok).toBe(true);
        if (!afterOps.ok) return;

        expect(afterOps.report.metrics.bookmarks_added_count?.summary.total).toBe(3);
        expect(afterOps.report.metrics.rereads_completed_count?.summary.total).toBe(3);
        const todayAddedPoint = afterOps.report.metrics.bookmarks_added_count?.dailyPoints.find(
          p => p.localDate === '2026-12-28',
        );
        const todayRereadPoint = afterOps.report.metrics.rereads_completed_count?.dailyPoints.find(
          p => p.localDate === '2026-12-28',
        );
        expect(todayAddedPoint).toMatchObject({
          localDate: '2026-12-28',
          coverage: 'observed',
          value: 3,
          isToday: true,
        });
        expect(todayRereadPoint).toMatchObject({
          localDate: '2026-12-28',
          coverage: 'observed',
          value: 3,
          isToday: true,
        });
        // Earlier days without observation stay `unobserved` (`null`), never fabricated as `0`
        const priorPoint = afterOps.report.metrics.bookmarks_added_count?.dailyPoints.find(
          p => p.localDate === '2026-12-25',
        );
        expect(priorPoint).toMatchObject({
          localDate: '2026-12-25',
          coverage: 'unobserved',
          value: null,
        });
      });

      it('enforces setEnabled pause/resume sticky partial coverage, clear with expectedRev & idempotent replay, and preserves business bookmarks (AC-F08-05)', async () => {
        const dbName = `switch_clear_${label}`;
        const backend = create(dbName);
        const tz = 'Asia/Shanghai';
        const provider = createExtensionIdbProvider(backend, { timeZone: () => tz, verifiedAccountId: '10001' });
        const partId = 'part_ctrl_alice';
        const nowMs = Date.parse('2026-12-28T11:00:00+08:00');

        await provider.ensurePartition({
          partitionId: partId,
          stableAccountId: '10001', displayHandle: 'alice',
          nowMs: nowMs - 10_000,
        });

        let postCounter = 0;
        const saveOne = async (atMs: number) => {
          const id = String(++postCounter);
          const res = await provider.bookmarkUpsert({
            partitionId: partId,
            authorityEpoch: 1,
            mutationId: `mut_bm_${id}`,
            requestCreatedAtMs: atMs,
            nowMs: atMs,
            trigger: 'manual',
            post: makePost(id),
          });
          expect(res.ok).toBe(true);
          return res;
        };

        // 1. Record 5 bookmarks while enabled (`rev = 1`): observed bookmarks = 5, observed untouched rereads = 0
        for (let i = 0; i < 5; i += 1) {
          await saveOne(nowMs + i * 10);
        }
        const observedBeforePause = await runInsightsHistory(
          backend,
          {
            partitionId: partId,
            authorityEpoch: 1,
            querySeq: 1,
            windowDays: 30,
            op: 'read',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 80, timeZone: tz },
        );
        expect(
          observedBeforePause.ok &&
            observedBeforePause.report.metrics.rereads_completed_count?.summary.total,
        ).toBe(0);

        // 2. Pause insights (`rev: 1 -> 2`): preserves 5 and degrades today's coverage to `partial`
        const paused = await runInsightsHistory(
          backend,
          {
            partitionId: partId,
            authorityEpoch: 1,
            querySeq: 1,
            windowDays: 30,
            op: 'setEnabled',
            expectedRev: 1,
            enabled: false,
            mutationId: 'mut_pause_1',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 100, timeZone: tz },
        );
        expect(paused.ok).toBe(true);
        if (!paused.ok) return;
        expect(paused.report.insightsEnabled).toBe(false);
        expect(paused.report.insightsRev).toBe(2);
        expect(paused.report.metrics.bookmarks_added_count?.summary.total).toBe(5);
        expect(
          paused.report.metrics.bookmarks_added_count?.dailyPoints.find(
            p => p.localDate === '2026-12-28',
          ),
        ).toMatchObject({ coverage: 'partial', value: 5 });

        // Same-value `setEnabled(false)` at `expectedRev: 2` does NOT bump `insightsRev`
        const noopPause = await runInsightsHistory(
          backend,
          {
            partitionId: partId,
            authorityEpoch: 1,
            querySeq: 2,
            windowDays: 30,
            op: 'setEnabled',
            expectedRev: 2,
            enabled: false,
            mutationId: 'mut_pause_noop',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 110, timeZone: tz },
        );
        expect(noopPause.ok && noopPause.report.insightsRev).toBe(2);

        // Stale `expectedRev: 1` with a different `mutationId` is rejected with `REV_CONFLICT`
        const staleToggle = await runInsightsHistory(
          backend,
          {
            partitionId: partId,
            authorityEpoch: 1,
            querySeq: 3,
            windowDays: 30,
            op: 'setEnabled',
            expectedRev: 1,
            enabled: true,
            mutationId: 'mut_stale_toggle',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 120, timeZone: tz },
        );
        expect(staleToggle).toEqual({ ok: false, code: 'REV_CONFLICT' });

        // 3. Trigger 3 new bookmarks + 1 mark-read while paused -> business writes succeed, stats stay 5 / null!
        for (let i = 0; i < 3; i += 1) {
          const savedWhilePaused = await saveOne(nowMs + 200 + i * 10);
          if (i === 0 && savedWhilePaused.ok) {
            const readWhilePaused = await provider.bookmarkUpdateState({
              partitionId: partId,
              authorityEpoch: 1,
              saveId: savedWhilePaused.saveId,
              mutationId: 'mut_read_paused',
              requestCreatedAtMs: nowMs + 250,
              nowMs: nowMs + 250,
              postId: savedWhilePaused.postId,
              status: 'read',
            });
            expect(readWhilePaused.ok).toBe(true);
          }
        }

        // 4. Resume insights (`rev: 2 -> 3`) and add 2 more bookmarks -> total 7, today remains sticky `partial`
        const resumed = await runInsightsHistory(
          backend,
          {
            partitionId: partId,
            authorityEpoch: 1,
            querySeq: 4,
            windowDays: 30,
            op: 'setEnabled',
            expectedRev: 2,
            enabled: true,
            mutationId: 'mut_resume_1',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 300, timeZone: tz },
        );
        expect(resumed.ok && resumed.report.insightsRev).toBe(3);

        await saveOne(nowMs + 310);
        await saveOne(nowMs + 320);

        const beforeClear = await runInsightsHistory(
          backend,
          {
            partitionId: partId,
            authorityEpoch: 1,
            querySeq: 5,
            windowDays: 30,
            op: 'read',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 350, timeZone: tz },
        );
        expect(beforeClear.ok).toBe(true);
        if (!beforeClear.ok) return;
        expect(beforeClear.report.metrics.bookmarks_added_count?.summary.total).toBe(7);
        // Because today is `partial` and 0 rereads were observed while enabled, domain preserves `null` (never fabricates 0 over a pause gap!)
        expect(beforeClear.report.metrics.rereads_completed_count?.summary.total).toBeNull();
        expect(
          beforeClear.report.metrics.bookmarks_added_count?.dailyPoints.find(
            p => p.localDate === '2026-12-28',
          ),
        ).toMatchObject({ coverage: 'partial', value: 7 });

        // 5. Clear history (`rev: 3 -> 4`): wipes buckets, keeps switch ON, keeps all 10 business bookmarks intact!
        const cleared = await runInsightsHistory(
          backend,
          {
            partitionId: partId,
            authorityEpoch: 1,
            querySeq: 6,
            windowDays: 30,
            op: 'clear',
            expectedRev: 3,
            mutationId: 'mut_clear_main',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 400, timeZone: tz },
        );
        expect(cleared.ok).toBe(true);
        if (!cleared.ok) return;
        expect(cleared.report.insightsEnabled).toBe(true);
        expect(cleared.report.insightsRev).toBe(4);
        expect(cleared.report.metrics.bookmarks_added_count?.summary.total).toBeNull();
        expect(cleared.report.metrics.bookmarks_added_count?.summary.coverage).toBe('unobserved');

        const businessSearch = await provider.searchPartition({
          partitionId: partId,
          querySeq: 1,
          query: '',
          scope: 'bookmarks',
          nowMs: nowMs + 405,
        });
        expect(businessSearch.ok && businessSearch.items).toHaveLength(10);

        // 6. Add 1 new bookmark after clear (`rev = 4`), then replay the lost-receipt `clear(expectedRev: 3, mutationId: 'mut_clear_main')`
        await saveOne(nowMs + 450);

        const replayedClear = await runInsightsHistory(
          backend,
          {
            partitionId: partId,
            authorityEpoch: 1,
            querySeq: 7,
            windowDays: 30,
            op: 'clear',
            expectedRev: 3,
            mutationId: 'mut_clear_main',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 500, timeZone: tz },
        );
        expect(replayedClear.ok).toBe(true);
        if (!replayedClear.ok) return;
        // Replay MUST NOT wipe the post-clear count (`1`)!
        expect(replayedClear.report.insightsRev).toBe(4);
        expect(replayedClear.report.metrics.bookmarks_added_count?.summary.total).toBe(1);

        // Reusing `mut_clear_main` with conflicting parameters is rejected (`INVALID_INPUT`)
        const paramConflict = await runInsightsHistory(
          backend,
          {
            partitionId: partId,
            authorityEpoch: 1,
            querySeq: 8,
            windowDays: 30,
            op: 'setEnabled',
            expectedRev: 3,
            enabled: false,
            mutationId: 'mut_clear_main',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 510, timeZone: tz },
        );
        expect(paramConflict).toEqual({ ok: false, code: 'INVALID_INPUT' });
      });

      it('strictly isolates same-handle sibling partitions, cross-account viewers, and handle renames by immutable partitionId (AC-F08-04)', async () => {
        const dbName = `isolation_${label}`;
        const rawBackend = create(dbName);
        const readScopes: (Scope | undefined)[] = [];
        const backend: ExtensionDbBackend = {
          read: (fn, scope) => {
            readScopes.push(scope);
            return rawBackend.read(fn, scope);
          },
          transact: (fn, scope) => rawBackend.transact(fn, scope),
          ...(rawBackend.openNativeDatabase
            ? { openNativeDatabase: rawBackend.openNativeDatabase }
            : {}),
        };
        const tz = 'UTC';
        const provider = createExtensionIdbProvider(backend, { timeZone: () => tz, verifiedAccountId: '10001' });
        const nowMs = Date.parse('2026-12-28T12:00:00Z');

        const partAliceA = 'part_alice_alpha';
        const partAliceB = 'part_alice_beta';
        const partMori = 'part_mori_only';

        await provider.ensurePartition({ partitionId: partAliceA, stableAccountId: '10001', displayHandle: 'alice', nowMs });
        await provider.ensurePartition({ partitionId: partAliceB, stableAccountId: '20002', displayHandle: 'alice', nowMs });
        await provider.ensurePartition({ partitionId: partMori, stableAccountId: '30003', displayHandle: 'mori', nowMs });

        await provider.bookmarkUpsert({
          partitionId: partAliceA,
          authorityEpoch: 1,
          mutationId: 'm_a1',
          requestCreatedAtMs: nowMs,
          nowMs,
          trigger: 'manual',
          post: makePost('a1'),
        });
        await provider.bookmarkUpsert({
          partitionId: partAliceA,
          authorityEpoch: 1,
          mutationId: 'm_a2',
          requestCreatedAtMs: nowMs + 1,
          nowMs: nowMs + 1,
          trigger: 'manual',
          post: makePost('a2'),
        });
        await createExtensionIdbProvider(backend, { timeZone: () => tz, verifiedAccountId: '20002' }).bookmarkUpsert({
          partitionId: partAliceB,
          authorityEpoch: 1,
          mutationId: 'm_b1',
          requestCreatedAtMs: nowMs + 2,
          nowMs: nowMs + 2,
          trigger: 'manual',
          post: makePost('b1'),
        });
        await createExtensionIdbProvider(backend, { timeZone: () => tz, verifiedAccountId: '30003' }).bookmarkUpsert({
          partitionId: partMori,
          authorityEpoch: 1,
          mutationId: 'm_m1',
          requestCreatedAtMs: nowMs + 3,
          nowMs: nowMs + 3,
          trigger: 'manual',
          post: makePost('m1'),
        });

        // Same handle, wrong stable identity: deny even if the caller guesses a valid epoch.
        for (const verifiedAccountId of [undefined, '20002']) {
          const cross = await runInsightsHistory(backend, {
            partitionId: partAliceA, authorityEpoch: 1, querySeq: 1, windowDays: 7, op: 'read',
          }, { viewer: 'alice', verifiedAccountId, nowMs, timeZone: tz });
          expect(cross).toEqual({ ok: false, code: 'FORBIDDEN' });
        }

        // Clearing `partAliceA` leaves same-handle `partAliceB` and `@mori`'s `partMori` untouched!
        const clearA = await runInsightsHistory(
          backend,
          {
            partitionId: partAliceA,
            authorityEpoch: 1,
            querySeq: 1,
            windowDays: 30,
            op: 'clear',
            expectedRev: 1,
            mutationId: 'clr_alice_a',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 10, timeZone: tz },
        );
        expect(clearA.ok && clearA.report.metrics.bookmarks_added_count?.summary.total).toBeNull();

        const readB = await runInsightsHistory(
          backend,
          {
            partitionId: partAliceB,
            authorityEpoch: 1,
            querySeq: 2,
            windowDays: 30,
            op: 'read',
          },
          { verifiedAccountId: '20002', viewer: 'alice', nowMs: nowMs + 11, timeZone: tz },
        );
        expect(readB.ok && readB.report.metrics.bookmarks_added_count?.summary.total).toBe(1);

        // Cross-viewer `alice` -> `partMori` rejected BEFORE reading `insightsAcceptance`!
        readScopes.length = 0;
        const crossRead = await runInsightsHistory(
          backend,
          {
            partitionId: partMori,
            authorityEpoch: 1,
            querySeq: 3,
            windowDays: 30,
            op: 'read',
          },
          { verifiedAccountId: '20002', viewer: 'alice', nowMs: nowMs + 12, timeZone: tz },
        );
        expect(crossRead).toEqual({ ok: false, code: 'FORBIDDEN' });
        expect(readScopes).toEqual([{ partitionId: partMori, tables: ['ledgers'] }]);

        const crossClear = await runInsightsHistory(
          backend,
          {
            partitionId: partMori,
            authorityEpoch: 1,
            querySeq: 4,
            windowDays: 30,
            op: 'clear',
            expectedRev: 1,
            mutationId: 'illegal_clear',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 13, timeZone: tz },
        );
        expect(crossClear).toEqual({ ok: false, code: 'FORBIDDEN' });

        // `@mori`'s bucket is still intact (`1`)
        const moriRead = await runInsightsHistory(
          backend,
          {
            partitionId: partMori,
            authorityEpoch: 1,
            querySeq: 5,
            windowDays: 30,
            op: 'read',
          },
          { verifiedAccountId: '30003', viewer: 'mori', nowMs: nowMs + 14, timeZone: tz },
        );
        expect(moriRead.ok && moriRead.report.metrics.bookmarks_added_count?.summary.total).toBe(1);

        // Handle rename: `partAliceB` renames `@alice` -> `@alice_dev`, another user creates `part_alice_new` as `@alice`
        expect(
          (
            await provider.updatePartitionDisplayHandle({
              partitionId: partAliceB,
              newDisplayHandle: 'alice_dev',
              nowMs: nowMs + 20,
            })
          ).ok,
        ).toBe(true);
        const partNewAlice = 'part_alice_new';
        await provider.ensurePartition({
          partitionId: partNewAlice,
          stableAccountId: '10001', displayHandle: 'alice',
          nowMs: nowMs + 21,
        });

        expect(
          await runInsightsHistory(
            backend,
            {
              partitionId: partAliceB,
              authorityEpoch: 1,
              querySeq: 6,
              windowDays: 30,
              op: 'read',
            },
            { verifiedAccountId: '20002', viewer: 'alice', nowMs: nowMs + 22, timeZone: tz },
          ),
        ).toEqual({ ok: false, code: 'FORBIDDEN' });

        const renamedOwnerRead = await runInsightsHistory(
          backend,
          {
            partitionId: partAliceB,
            authorityEpoch: 1,
            querySeq: 7,
            windowDays: 30,
            op: 'read',
          },
          { verifiedAccountId: '20002', viewer: 'alice_dev', nowMs: nowMs + 23, timeZone: tz },
        );
        expect(
          renamedOwnerRead.ok &&
            renamedOwnerRead.report.metrics.bookmarks_added_count?.summary.total,
        ).toBe(1);

        const newAliceRead = await runInsightsHistory(
          backend,
          {
            partitionId: partNewAlice,
            authorityEpoch: 1,
            querySeq: 8,
            windowDays: 30,
            op: 'read',
          },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: nowMs + 24, timeZone: tz },
        );
        expect(
          newAliceRead.ok && newAliceRead.report.metrics.bookmarks_added_count?.summary.total,
        ).toBeNull();

        // Parameter & epoch guard checks
        expect(
          await runInsightsHistory(
            backend,
            {
              partitionId: '   ',
              authorityEpoch: 1,
              querySeq: 9,
              windowDays: 30,
              op: 'read',
            },
            { verifiedAccountId: '10001', viewer: 'alice', nowMs, timeZone: tz },
          ),
        ).toEqual({ ok: false, code: 'PARTITION_REQUIRED' });
        expect(
          await runInsightsHistory(
            backend,
            {
              partitionId: 'bad_id!',
              authorityEpoch: 1,
              querySeq: 9,
              windowDays: 30,
              op: 'read',
            },
            { verifiedAccountId: '10001', viewer: 'alice', nowMs, timeZone: tz },
          ),
        ).toEqual({ ok: false, code: 'INVALID_PARTITION' });
        expect(
          await runInsightsHistory(
            backend,
            {
              partitionId: partNewAlice,
              authorityEpoch: 99,
              querySeq: 9,
              windowDays: 30,
              op: 'read',
            },
            { verifiedAccountId: '10001', viewer: 'alice', nowMs, timeZone: tz },
          ),
        ).toEqual({ ok: false, code: 'EPOCH_MISMATCH' });
        expect(
          await runInsightsHistory(
            backend,
            {
              partitionId: partNewAlice,
              authorityEpoch: 1,
              querySeq: 9,
              windowDays: 30,
              op: 'read',
            },
            { verifiedAccountId: '10001', viewer: 'alice', nowMs, timeZone: '+08:00' },
          ),
        ).toEqual({ ok: false, code: 'INVALID_TIME_ZONE' });
      });

      it('computes 7/30/90 natural-day windows, prunes >=90-day expired buckets, and locks partition insightsTimeZone across OS timezone travel (AC-F08-07)', async () => {
        const dbName = `windows_retention_${label}`;
        const backend = create(dbName);
        const tz = 'America/New_York';
        const provider = createExtensionIdbProvider(backend, { timeZone: () => tz, verifiedAccountId: '10001' });
        const partId = 'part_win_alice';
        const day0Noon = Date.parse('2026-12-28T17:00:00Z'); // 2026-12-28 12:00 EST

        await provider.ensurePartition({
          partitionId: partId,
          stableAccountId: '10001', displayHandle: 'alice',
          nowMs: day0Noon - 100 * 86_400_000,
        });

        // Offsets in calendar days before 2026-12-28: 90 (expired), 89, 30, 29, 7, 6, 0
        const offsetsDesc = [90, 89, 30, 29, 7, 6, 0] as const;
        for (const daysAgo of offsetsDesc) {
          const ts = day0Noon - daysAgo * 86_400_000;
          const res = await provider.bookmarkUpsert({
            partitionId: partId,
            authorityEpoch: 1,
            mutationId: `mut_d_${String(daysAgo)}`,
            requestCreatedAtMs: ts,
            nowMs: ts,
            trigger: 'manual',
            post: makePost(`p_${String(daysAgo)}`),
          });
          expect(res.ok).toBe(true);
        }

        const r7 = await runInsightsHistory(
          backend,
          { partitionId: partId, authorityEpoch: 1, querySeq: 1, windowDays: 7, op: 'read' },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: day0Noon + 1_000, timeZone: tz },
        );
        const r30 = await runInsightsHistory(
          backend,
          { partitionId: partId, authorityEpoch: 1, querySeq: 2, windowDays: 30, op: 'read' },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: day0Noon + 1_000, timeZone: tz },
        );
        // Query 90-day window while system context timezone changed to `Asia/Tokyo` -> partition stays locked to `America/New_York`!
        const r90Travel = await runInsightsHistory(
          backend,
          { partitionId: partId, authorityEpoch: 1, querySeq: 3, windowDays: 90, op: 'read' },
          { verifiedAccountId: '10001', viewer: 'alice', nowMs: day0Noon + 1_000, timeZone: 'Asia/Tokyo' },
        );

        expect(r7.ok && r7.report.metrics.bookmarks_added_count?.summary.total).toBe(2);
        expect(r30.ok && r30.report.metrics.bookmarks_added_count?.summary.total).toBe(4);
        expect(r90Travel.ok).toBe(true);
        if (!r90Travel.ok) return;
        expect(r90Travel.report.insightsTimeZone).toBe('America/New_York');
        expect(r90Travel.report.metrics.bookmarks_added_count?.summary.total).toBe(6);
        expect(r90Travel.report.metrics.bookmarks_added_count?.granularity).toBe('week');
      });

      it('physically expires paused days only in the active partition, on read, bookmark write or freeze', async () => {
        const dbName = `retention_paused_${label}`;
        const backend = create(dbName);
        const db = createExtensionIdbProvider(backend, { verifiedAccountId: '10001', timeZone: () => 'UTC' });
        const savedAt = Date.parse('2026-01-01T08:00:00Z');
        const nowMs = savedAt + 100 * 86_400_000;
        const context = { verifiedAccountId: '10001', viewer: 'alice', nowMs, timeZone: 'Asia/Shanghai' };
        const commands = { authorityEpoch: 1, querySeq: 1, windowDays: 7 } as const;
        const dayKeys = (partitionId: string) => backend.read(
          state => [...(state.insightsAcceptance?.keys() ?? [])].filter(key =>
            key.startsWith(`${INSIGHTS_ACCEPTANCE_KEY_PREFIX}${partitionId}:day:`)),
          { partitionId, tables: ['insightsAcceptance'] },
        );
        const save = (partitionId: string, ts: number) => db.bookmarkUpsert({
          partitionId, authorityEpoch: 1, mutationId: `mut_save_${ts}`, requestCreatedAtMs: ts, nowMs: ts,
          trigger: 'manual', post: makePost('9101'),
        });
        const seed = async (partitionId: string) => {
          await db.ensurePartition({ partitionId, displayHandle: 'alice', stableAccountId: '10001', nowMs: savedAt });
          const result = await save(partitionId, savedAt);
          if (!result.ok) throw new Error('Expected seed to succeed');
          const paused = await runInsightsHistory(backend, {
            ...commands, partitionId, op: 'setEnabled', enabled: false, expectedRev: 1, mutationId: 'mut_pause',
          }, { ...context, nowMs: savedAt });
          expect(paused).toMatchObject({ ok: true, report: { insightsEnabled: false } });
          expect(await dayKeys(partitionId)).toHaveLength(1);
          return result.saveId;
        };

        const partitionId = 'part_read';
        await seed(partitionId);
        await seed('part_edit');
        await seed('part_freeze');
        const saveId = await seed('part_delete');
        const read = { ...commands, partitionId, op: 'read' } as const;
        expect(await runInsightsHistory(backend, read, { ...context, verifiedAccountId: '20002' }))
          .toMatchObject({ ok: false, code: 'FORBIDDEN' });
        // The requested 7-day view must not purge the full 90-day retention window.
        const lastValid = Date.parse('2026-03-31T23:59:59Z');
        expect(await runInsightsHistory(backend, read, { ...context, nowMs: lastValid })).toMatchObject({ ok: true });
        expect(await dayKeys(partitionId)).toHaveLength(1);
        const history = await runInsightsHistory(backend, read, context);
        expect(history).toMatchObject({ ok: true, report: { insightsEnabled: false, insightsRev: 2 } });
        expect(JSON.stringify(history)).not.toContain('2026-01-01');
        expect(await dayKeys(partitionId)).toEqual([]);
        expect(await dayKeys('part_edit')).toHaveLength(1);
        // A metadata refresh has no counter delta but is still a retention opportunity.
        expect((await save('part_edit', nowMs)).ok).toBe(true);
        expect(await dayKeys('part_edit')).toEqual([]);
        expect((await db.bookmarkDelete({
          partitionId: 'part_delete', authorityEpoch: 1, postId: '9101', mutationId: 'mut_delete',
          saveId, nowMs,
        })).ok).toBe(true);
        expect(await dayKeys('part_delete')).toEqual([]);
        const frozen = await db.freezeForForwardMigration({ partitionId: 'part_freeze', migrationId: 'mig_freeze', nowMs });
        expect(frozen.ok).toBe(true);
        expect(await dayKeys('part_freeze')).toEqual([]);
        expect(JSON.stringify(frozen)).not.toContain('insights');
      });

      it('rechecks the ledger in the expiry transaction and leaves unreadable settings isolated', async () => {
        const backend = create(`expiry_race_${label}`);
        const timezone = 'UTC';
        const db = createExtensionIdbProvider(backend, { verifiedAccountId: '10001', timeZone: () => timezone });
        const partitionId = 'part_race';
        const start = Date.parse('2026-01-01T00:00:00Z');
        const nowMs = start + 100 * 86_400_000;
        const context = { verifiedAccountId: '10001', viewer: 'alice', nowMs, timeZone: timezone };
        const read = { partitionId, authorityEpoch: 1, querySeq: 1, windowDays: 30, op: 'read' } as const;
        const prefix = `${INSIGHTS_ACCEPTANCE_KEY_PREFIX}${partitionId}:`;
        const scope: Scope = { partitionId, tables: ['ledgers', 'insightsAcceptance'] };
        const save = (ts: number) => db.bookmarkUpsert({
          partitionId, authorityEpoch: 1, mutationId: `mut_save_${ts}`, requestCreatedAtMs: ts, nowMs: ts,
          trigger: 'manual', post: makePost(String(ts)),
        });
        await db.ensurePartition({ partitionId, stableAccountId: '10001', displayHandle: 'alice', nowMs: start });
        expect((await save(start)).ok).toBe(true);
        const racing: ExtensionDbBackend = {
          read: backend.read,
          async transact(fn, requestedScope) {
            await backend.transact(s => {
              const ledger = s.ledgers.get(partitionId)!;
              s.ledgers.set(partitionId, { ...ledger, stableAccountId: '20002' });
            }, scope);
            return backend.transact(fn, requestedScope);
          },
        };
        expect(await runInsightsHistory(racing, read, context)).toEqual({ ok: false, code: 'FORBIDDEN' });
        const expired = prefix + 'day:1:2026-01-01';
        expect(await backend.read(s => s.insightsAcceptance?.has(expired), scope)).toBe(true);
        await backend.transact(s => {
          const ledger = s.ledgers.get(partitionId)!;
          s.ledgers.set(partitionId, { ...ledger, stableAccountId: '10001' });
          s.insightsAcceptance?.set(prefix + 'meta', { corrupt: true });
        }, scope);
        expect(await runInsightsHistory(backend, read, context)).toEqual({ ok: false, code: 'STORAGE_ERROR' });
        expect((await save(nowMs)).ok).toBe(true);
        expect(await backend.read(s => s.insightsAcceptance?.has(expired), scope)).toBe(true);
      });

      it('excludes insights from migration bundles, freezes during copy, seals on forward commit, and never pollutes reverse-migrated or disaster-recovered partitions', async () => {
        const dbName = `mig_seal_${label}`;
        const backend = create(dbName);
        const tz = 'Asia/Shanghai';
        const provider = createExtensionIdbProvider(backend, { timeZone: () => tz, verifiedAccountId: '88801' });
        const partId = 'part_mig_seal';
        const nowMs = Date.parse('2026-12-28T15:00:00+08:00');

        await provider.ensurePartition({
          partitionId: partId,
          displayHandle: 'alice',
          stableAccountId: '88801',
          nowMs,
        });

        await provider.bookmarkUpsert({
          partitionId: partId,
          authorityEpoch: 1,
          mutationId: 'mut_pre_mig_1',
          requestCreatedAtMs: nowMs + 10,
          nowMs: nowMs + 10,
          trigger: 'manual',
          post: makePost('pre_1'),
        });

        // 1. Freeze for forward migration -> bundle has ZERO insights fields/counts; history read returns `MIGRATION_FROZEN`
        const frozenAbort = await provider.freezeForForwardMigration({
          partitionId: partId,
          migrationId: 'mig_abort_1',
          nowMs: nowMs + 50,
        });
        expect(frozenAbort.ok).toBe(true);
        if (!frozenAbort.ok) return;

        const bundleJson = JSON.stringify(frozenAbort.bundle);
        expect(bundleJson).not.toContain('insightsEnabled');
        expect(bundleJson).not.toContain('insightsRev');
        expect(bundleJson).not.toContain('insightsTimeZone');
        expect(bundleJson).not.toContain('bookmarks_added_count');
        expect(bundleJson).not.toContain(INSIGHTS_ACCEPTANCE_KEY_PREFIX);

        expect(
          await runInsightsHistory(
            backend,
            { partitionId: partId, authorityEpoch: 1, querySeq: 1, windowDays: 30, op: 'read' },
            { verifiedAccountId: '88801', viewer: 'alice', nowMs: nowMs + 60, timeZone: tz },
          ),
        ).toEqual({ ok: false, code: 'MIGRATION_FROZEN' });

        // Aborting forward migration before commit preserves original `EXT_IDB` counts (`1`)
        expect(
          (
            await provider.abortForwardMigration({
              partitionId: partId,
              migrationId: 'mig_abort_1',
              nowMs: nowMs + 70,
            })
          ).ok,
        ).toBe(true);
        const afterAbort = await runInsightsHistory(
          backend,
          { partitionId: partId, authorityEpoch: 1, querySeq: 2, windowDays: 30, op: 'read' },
          { verifiedAccountId: '88801', viewer: 'alice', nowMs: nowMs + 80, timeZone: tz },
        );
        expect(
          afterAbort.ok && afterAbort.report.metrics.bookmarks_added_count?.summary.total,
        ).toBe(1);

        // 2. Re-freeze and commit forward migration (`EXT_IDB -> SHARED_SQLITE`, `epoch = 2`) -> sealed (`SHARED_DESKTOP_ONLY`)
        const frozenCommit = await provider.freezeForForwardMigration({
          partitionId: partId,
          migrationId: 'mig_commit_1',
          nowMs: nowMs + 100,
        });
        expect(frozenCommit.ok).toBe(true);
        if (!frozenCommit.ok) return;

        expect(
          (
            await provider.confirmForwardMigrationCommitted({
              partitionId: partId,
              migrationId: 'mig_commit_1',
              newAuthorityEpoch: 2,
              nowMs: nowMs + 110,
            })
          ).ok,
        ).toBe(true);

        expect(
          await runInsightsHistory(
            backend,
            { partitionId: partId, authorityEpoch: 2, querySeq: 3, windowDays: 30, op: 'read' },
            { verifiedAccountId: '88801', viewer: 'alice', nowMs: nowMs + 120, timeZone: tz },
          ),
        ).toEqual({ ok: false, code: 'SHARED_DESKTOP_ONLY' });

        // Disaster recovery from sealed backup into a brand-new `partitionId` copies 0 sealed insights counts!
        const recoveredPartId = 'part_recovered_clean';
        const recovered = await provider.recoverFromSealedBackupToNewPartition({
          sealedPartitionId: partId,
          newPartitionId: recoveredPartId,
          acknowledgePointInTimeLossWarning: true,
          nowMs: nowMs + 150,
        });
        expect(recovered).toMatchObject({ ok: true, recoveredBookmarks: 1 });
        const recoveredHistory = await runInsightsHistory(
          backend,
          { partitionId: recoveredPartId, authorityEpoch: 1, querySeq: 31, windowDays: 30, op: 'read' },
          { verifiedAccountId: '88801', viewer: 'alice', nowMs: nowMs + 160, timeZone: tz },
        );
        expect(
          recoveredHistory.ok &&
            recoveredHistory.report.metrics.bookmarks_added_count?.summary.total,
        ).toBeNull();
        // Reset `recoveredPartId` owner so we can also test reverse migration of `partId` below
        await backend.transact(
          s => {
            s.ledgers.delete(recoveredPartId);
          },
          { partitionId: recoveredPartId, tables: ['ledgers'] },
        );

        // 3. Reverse migration (`SHARED_SQLITE -> EXT_IDB`, `epoch = 3`):
        // Pre-switch counts MUST NOT pollute the returned library, and post-migration insights remain `UNAVAILABLE`!
        const reverseBundle: PartitionMigrationBundle = {
          ...frozenCommit.bundle,
          migrationId: 'mig_rev_back_1',
          fromEpoch: 2,
          footprints: [],
        };
        expect(
          (
            await provider.stageReverseMigrationBundle({
              bundle: reverseBundle,
              nowMs: nowMs + 200,
            })
          ).ok,
        ).toBe(true);
        expect(
          (
            await provider.commitReverseMigration({
              partitionId: partId,
              migrationId: 'mig_rev_back_1',
              newAuthorityEpoch: 3,
              nowMs: nowMs + 210,
            })
          ).ok,
        ).toBe(true);

        for (const op of ['read', 'setEnabled', 'clear'] as const) {
          expect(
            await runInsightsHistory(
              backend,
              {
                partitionId: partId,
                authorityEpoch: 3,
                querySeq: 4,
                windowDays: 30,
                op,
                ...(op === 'setEnabled'
                  ? { expectedRev: 1, enabled: true, mutationId: 'm_re_enable' }
                  : op === 'clear'
                    ? { expectedRev: 1, mutationId: 'm_re_clear' }
                    : {}),
              },
              { verifiedAccountId: '88801', viewer: 'alice', nowMs: nowMs + 220, timeZone: tz },
            ),
          ).toEqual({ ok: false, code: 'UNAVAILABLE' });
        }

        // Bookmark business writes on the reverse-migrated `EXT_IDB` partition succeed normally without writing buckets!
        const postRevSave = await provider.bookmarkUpsert({
          partitionId: partId,
          authorityEpoch: 3,
          mutationId: 'mut_post_rev_1',
          requestCreatedAtMs: nowMs + 230,
          nowMs: nowMs + 230,
          trigger: 'manual',
          post: makePost('post_rev_1'),
        });
        expect(postRevSave.ok).toBe(true);

        const dayKeysRemaining = await backend.read(
          s =>
            [...(s.insightsAcceptance?.keys() ?? [])].filter(k =>
              k.startsWith(`${INSIGHTS_ACCEPTANCE_KEY_PREFIX}${partId}:day:`),
            ),
          { partitionId: partId, tables: ['insightsAcceptance'] },
        );
        expect(dayKeysRemaining).toEqual([]);
      });
    },
  );

  it('guarantees real-IDB privacy whitelist, atomic rollback on bookmark failure, stats fault isolation, corrupt recallHost preservation, and minimal broadcast ping (AC-F08-01, F08-06)', async () => {
    const broadcastPayloads: unknown[] = [];
    const OriginalBroadcastChannel = globalThis.BroadcastChannel;
    class SpyBroadcastChannel {
      readonly name: string;
      constructor(name: string) {
        this.name = name;
      }
      postMessage(msg: unknown) {
        if (this.name === INSIGHTS_IDB_BROADCAST_CHANNEL) {
          broadcastPayloads.push(structuredClone(msg));
        }
      }
      close() {}
    }
    vi.stubGlobal('BroadcastChannel', SpyBroadcastChannel);
    const consoleLogSpy = vi.spyOn(console, 'log');
    const consoleWarnSpy = vi.spyOn(console, 'warn');
    const consoleErrorSpy = vi.spyOn(console, 'error');

    try {
      const dbName = 'privacy_atomicity_idb';
      const backend = createIndexedDbExtensionBackend(dbName);
      const tz = 'Asia/Shanghai';
      const provider = createExtensionIdbProvider(backend, { timeZone: () => tz, verifiedAccountId: '77701' });
      const partId = 'part_7f9a3c11e8b2';
      const nowMs = Date.parse('2026-12-28T16:00:00+08:00');

      await provider.ensurePartition({
        partitionId: partId,
        displayHandle: 'alice',
        stableAccountId: '77701',
        nowMs,
      });

      // Seed a corrupt F05 `recallHost` ('host') marker and verify F08 operations NEVER overwrite or clear it!
      const corruptHostRow = { unexpectedCorruptMarker: true };
      const rawDb = await backend.openNativeDatabase!();
      await new Promise<void>((resolve, reject) => {
        const tx = rawDb.transaction(RECALL_HOST_STORE, 'readwrite');
        tx.objectStore(RECALL_HOST_STORE).put(corruptHostRow, RECALL_HOST_SINGLETON_KEY);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      rawDb.close();

      harness.stats.reset();

      const saved = await provider.bookmarkUpsert({
        partitionId: partId,
        authorityEpoch: 1,
        mutationId: 'mut_secret_save',
        requestCreatedAtMs: nowMs + 10,
        nowMs: nowMs + 10,
        trigger: 'manual',
        post: {
          postId: 'secret_post_999',
          authorHandle: 'mori',
          authorName: 'Mori Secret Name',
          publishedDate: '2026-12-28',
          text: 'SENSITIVE_POST_BODY_NEVER_IN_INSIGHTS',
          codeSnippet: 'const apiToken = "NEVER_LEAK";',
          isExcerpt: false,
          externalLinks: [{ url: 'https://secret.example.test/private', label: 'private' }],
        },
      });
      expect(saved.ok).toBe(true);
      if (!saved.ok) return;

      // 1. Underlying IDB write failure on `bookmarks` rolls back the insights increment in the SAME transaction (0 orphan counts!)
      harness.injectFailNextPutOnStore('bookmarks');
      await expect(
        provider.bookmarkUpsert({
          partitionId: partId,
          authorityEpoch: 1,
          mutationId: 'mut_aborted_tx',
          requestCreatedAtMs: nowMs + 20,
          nowMs: nowMs + 20,
          trigger: 'manual',
          post: makePost('should_rollback'),
        }),
      ).rejects.toThrow();

      const notificationsBeforeRead = broadcastPayloads.length;
      const afterRollbackRead = await runInsightsHistory(
        backend,
        { partitionId: partId, authorityEpoch: 1, querySeq: 1, windowDays: 30, op: 'read' },
        { verifiedAccountId: '77701', viewer: 'alice', nowMs: nowMs + 30, timeZone: tz },
      );
      expect(
        afterRollbackRead.ok &&
          afterRollbackRead.report.metrics.bookmarks_added_count?.summary.total,
      ).toBe(1);

      expect(broadcastPayloads).toHaveLength(notificationsBeforeRead);

      // 2. Zero unbounded full-store scans (`unboundGetAllCallsByStore` === 0) and zero console logs!
      expect(harness.stats.unboundGetAllCallsByStore.size).toBe(0);
      expect(consoleLogSpy).not.toHaveBeenCalled();
      expect(consoleWarnSpy).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();

      // 3. BroadcastChannel payloads contain ONLY `{ type: 'insights.changed' }` (never store contents or counts!)
      expect(broadcastPayloads.length).toBeGreaterThan(0);
      for (const msg of broadcastPayloads) {
        expect(msg).toEqual({ type: 'insights.changed' });
      }

      // 4. Raw IDB inspection: zero sensitive fields in `recallHost` (only whitelisted integer bucket + meta + untouched `'host'`)!
      const rawKvValues = harness.inspectRawStoreValues(dbName, RECALL_HOST_STORE);
      expect(rawKvValues).toContainEqual(corruptHostRow);
      const serializedInsightsRows = JSON.stringify(
        rawKvValues.filter(v => JSON.stringify(v) !== JSON.stringify(corruptHostRow)),
      );
      expect(serializedInsightsRows).not.toContain('SENSITIVE_POST_BODY_NEVER_IN_INSIGHTS');
      expect(serializedInsightsRows).not.toContain('NEVER_LEAK');
      expect(serializedInsightsRows).not.toContain('secret.example.test');
      expect(serializedInsightsRows).not.toContain('secret_post_999');
      expect(serializedInsightsRows).not.toContain('mut_secret_save');
      expect(serializedInsightsRows).not.toContain(saved.saveId);
      expect(serializedInsightsRows).not.toContain('mori');
      expect(serializedInsightsRows).not.toContain('alice');
      expect(serializedInsightsRows).not.toContain('77701');
      expect(serializedInsightsRows).not.toContain(String(nowMs + 10));

      // 5. Internal stats overflow (`Number.MAX_SAFE_INTEGER`) NEVER breaks bookmark persistence and marks today sticky `partial`!
      const dayKey = `${INSIGHTS_ACCEPTANCE_KEY_PREFIX}${partId}:day:1:2026-12-28`;
      await backend.transact(
        s => {
          s.insightsAcceptance?.set(dayKey, {
            partitionId: partId,
            localDate: '2026-12-28',
            groupCoverage: { bookmarks: 'observed' },
            counts: { 'bookmarks_added_count.manual_only': Number.MAX_SAFE_INTEGER },
          });
        },
        { partitionId: partId, tables: ['insightsAcceptance'] },
      );

      const savedDespiteOverflow = await provider.bookmarkUpsert({
        partitionId: partId,
        authorityEpoch: 1,
        mutationId: 'mut_overflow_isolated',
        requestCreatedAtMs: nowMs + 40,
        nowMs: nowMs + 40,
        trigger: 'manual',
        post: makePost('overflow_ok_post'),
      });
      expect(savedDespiteOverflow.ok).toBe(true);
      expect(await provider.getBookmark(partId, 'overflow_ok_post')).toMatchObject({
        postId: 'overflow_ok_post',
      });

      const afterOverflow = await runInsightsHistory(
        backend,
        { partitionId: partId, authorityEpoch: 1, querySeq: 2, windowDays: 7, op: 'read' },
        { verifiedAccountId: '77701', viewer: 'alice', nowMs: nowMs + 50, timeZone: tz },
      );
      expect(afterOverflow.ok).toBe(true);
      if (afterOverflow.ok) {
        const todayPt = afterOverflow.report.metrics.bookmarks_added_count?.dailyPoints.find(
          p => p.localDate === '2026-12-28',
        );
        expect(todayPt).toMatchObject({
          coverage: 'partial',
          value: Number.MAX_SAFE_INTEGER,
        });
      }

      // 6.Even corrupting raw insights meta in IDB NEVER breaks subsequent `bookmarkUpsert` or `bookmarkUpdateState`!
      const metaKey = `${INSIGHTS_ACCEPTANCE_KEY_PREFIX}${partId}:meta`;
      await backend.transact(
        s => {
          s.insightsAcceptance?.set(metaKey, { corruptedMeta: true });
        },
        { partitionId: partId, tables: ['insightsAcceptance'] },
      );
      const savedDespiteCorruptMeta = await provider.bookmarkUpsert({
        partitionId: partId,
        authorityEpoch: 1,
        mutationId: 'mut_corrupt_meta_ok',
        requestCreatedAtMs: nowMs + 60,
        nowMs: nowMs + 60,
        trigger: 'manual',
        post: makePost('corrupt_meta_ok_post'),
      });
      expect(savedDespiteCorruptMeta.ok).toBe(true);
      expect(
        await runInsightsHistory(
          backend,
          { partitionId: partId, authorityEpoch: 1, querySeq: 3, windowDays: 7, op: 'read' },
          { verifiedAccountId: '77701', viewer: 'alice', nowMs: nowMs + 70, timeZone: tz },
        ),
      ).toEqual({ ok: false, code: 'STORAGE_ERROR' });
    } finally {
      vi.stubGlobal('BroadcastChannel', OriginalBroadcastChannel);
    }
  });
});
