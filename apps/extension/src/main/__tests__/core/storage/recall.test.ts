import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RecallContext, RecallRequest, StoredTimelineRecord } from '@xh/contracts';
import { createIndexedDbExtensionBackend } from '../../../core/storage/idb-backend';
import { createExtensionIdbProvider } from '../../../core/storage/repositories';
import {
  getIdbRecallHost,
  listIdbRecallPartitions,
  runIdbRecall,
} from '../../../core/storage/recall';
import { installIdbHarness, type IdbHarnessController } from './idb-harness';

let harness: IdbHarnessController;

beforeEach(() => {
  harness = installIdbHarness();
});

afterEach(() => {
  harness.uninstall();
});

function makeContext(overrides: Partial<RecallContext> = {}): RecallContext {
  return {
    // 2026-12-31 10:00:00+08:00
    nowMs: Date.UTC(2026, 11, 31, 2, 0, 0),
    timeZone: 'Asia/Shanghai',
    canManage: true,
    canImport: true,
    canNotify: true,
    permissionGranted: true,
    actorId: 'ext-workbench',
    authRev: 1,
    ...overrides,
  };
}

function makeTimelinePost(
  partitionId: string,
  ownerAccountId: string,
  overrides: Partial<StoredTimelineRecord> & Pick<StoredTimelineRecord, 'postId' | 'publishedDate' | 'text'>,
): StoredTimelineRecord {
  return {
    partitionId,
    authorHandle: 'mori',
    authorName: 'Mori',
    publishedMonth: overrides.publishedDate.slice(0, 7),
    isExcerpt: false,
    externalLinks: [],
    source: 'official_archive',
    updatedAtMs: 1_000,
    publishedAtMs: null,
    authorAccountId: ownerAccountId,
    ...overrides,
  };
}

describe('F05 IndexedDB recall storage: indexed queries, zero full-scan, atomic host+state tx, and freeze/seal guards', () => {
  it('evaluates multi-year calendar, leap-day, cross-day self-threads, excerpt anti-downgrade, and pagination purely via IDB indexes with 0 full-table reads (AC-F05-07, AC-F05-08)', async () => {
    const dbName = 'recall_calendar_db';
    const backend = createIndexedDbExtensionBackend(dbName);
    const provider = createExtensionIdbProvider(backend);

    const partA = 'part_mori_a';
    const partB = 'part_work_b';
    const ownerA = 'uid_mori_101';
    const ownerB = 'uid_work_202';

    await provider.ensurePartition({
      partitionId: partA,
      displayHandle: 'mori',
      stableAccountId: ownerA,
      nowMs: 1_000,
    });
    await provider.ensurePartition({
      partitionId: partB,
      displayHandle: 'work',
      stableAccountId: ownerB,
      nowMs: 1_000,
    });

    // Seed 2,500 historical posts on April–November dates (days 05..25) in partA so any accidental full-table scan is obvious
    for (let batch = 0; batch < 10; batch += 1) {
      const posts: StoredTimelineRecord[] = [];
      for (let i = 0; i < 250; i += 1) {
        const idx = batch * 250 + i;
        const year = 2018 + (idx % 7);
        const monthNum = (idx % 8) + 4; // months 04..11
        const dayNum = (idx % 21) + 5; // days 05..25
        const month = String(monthNum).padStart(2, '0');
        const day = String(dayNum).padStart(2, '0');
        posts.push(
          makeTimelinePost(partA, ownerA, {
            postId: `hist_${idx}`,
            publishedDate: `${year}-${month}-${day}`,
            publishedAtMs: Date.UTC(year, monthNum - 1, dayNum, 8, 0, 0),
            text: `Historical background note #${idx}`,
          }),
        );
      }
      const imp = await runIdbRecall(
        backend,
        {
          partitionId: partA,
          authorityEpoch: 1,
          querySeq: batch + 1,
          op: 'import',
          ownerAccountId: ownerA,
          posts,
        },
        makeContext(),
      );
      expect(imp.ok).toBe(true);
    }

    // Seed replayable 12-31 & 02-29 fixture from QUALITY-AND-RELEASE.md §5.1 + cross-day self-thread
    const importFixture = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 20,
        op: 'import',
        mutationId: 'imp_fixture_a',
        ownerAccountId: ownerA,
        posts: [
          // 2025: 09:00 `z9` and 18:00 `a8` (time order opposite to ASCII ID order)
          makeTimelinePost(partA, ownerA, {
            postId: 'z9',
            publishedDate: '2025-12-31',
            publishedAtMs: Date.UTC(2025, 11, 31, 1, 0, 0),
            text: '2025 morning complete archive text with full reflection',
          }),
          makeTimelinePost(partA, ownerA, {
            postId: 'a8',
            publishedDate: '2025-12-31',
            publishedAtMs: Date.UTC(2025, 11, 31, 10, 0, 0),
            text: '2025 evening archive reflection',
          }),
          // 2023: 1 post
          makeTimelinePost(partA, ownerA, {
            postId: 'p2023',
            publishedDate: '2023-12-31',
            publishedAtMs: Date.UTC(2023, 11, 31, 5, 0, 0),
            text: '2023 year-end note',
          }),
          // Cross-day self-thread: root on 2022-12-30, self-reply on 2022-12-31
          makeTimelinePost(partA, ownerA, {
            postId: 'th_root_1230',
            publishedDate: '2022-12-30',
            publishedAtMs: Date.UTC(2022, 11, 30, 15, 58, 0),
            text: '2022 thread root on Dec 30',
          }),
          makeTimelinePost(partA, ownerA, {
            postId: 'th_reply_1231',
            publishedDate: '2022-12-31',
            publishedAtMs: Date.UTC(2022, 11, 30, 16, 5, 0),
            text: '2022 thread continuation after midnight on Dec 31',
            isReply: true,
            inReplyToPostId: 'th_root_1230',
            inReplyToAccountId: ownerA,
          }),
          // 2021: 2 posts without time (`b` and `a` -> must sort `a`, `b`)
          makeTimelinePost(partA, ownerA, {
            postId: 'b',
            publishedDate: '2021-12-31',
            publishedAtMs: null,
            text: '2021 timeless note B',
          }),
          makeTimelinePost(partA, ownerA, {
            postId: 'a',
            publishedDate: '2021-12-31',
            publishedAtMs: null,
            text: '2021 timeless note A',
          }),
          // Exclusions: same-year 2026-12-31, adjacent day 2024-12-30, pure repost, reply to other, leap day 2024-02-29
          makeTimelinePost(partA, ownerA, {
            postId: 'today_2026',
            publishedDate: '2026-12-31',
            publishedAtMs: Date.UTC(2026, 11, 31, 0, 30, 0),
            text: 'Today in 2026 should not appear in past recall',
          }),
          makeTimelinePost(partA, ownerA, {
            postId: 'adj_2024',
            publishedDate: '2024-12-30',
            publishedAtMs: Date.UTC(2024, 11, 30, 4, 0, 0),
            text: 'Adjacent day Dec 30',
          }),
          makeTimelinePost(partA, ownerA, {
            postId: 'repost_2024',
            publishedDate: '2024-12-31',
            text: 'RT @alice: pure repost excluded',
            isRepost: true,
          }),
          makeTimelinePost(partA, ownerA, {
            postId: 'reply_other_2024',
            publishedDate: '2024-12-31',
            text: '@alice reply to someone else excluded',
            isReply: true,
            inReplyToPostId: '999888',
            inReplyToAccountId: 'uid_other_999',
          }),
          makeTimelinePost(partA, ownerA, {
            postId: 'leap_2024',
            publishedDate: '2024-02-29',
            publishedAtMs: Date.UTC(2024, 1, 29, 6, 0, 0),
            text: 'Leap day 2024-02-29 memory',
          }),
        ],
      },
      makeContext(),
    );
    expect(importFixture.ok).toBe(true);

    // Feed a short web_passive excerpt for `z9` -> full archive text MUST NOT be downgraded!
    const passiveAttempt = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 21,
        op: 'import',
        ownerAccountId: ownerA,
        posts: [
          makeTimelinePost(partA, ownerA, {
            postId: 'z9',
            publishedDate: '2025-12-31',
            text: '2025 morning...',
            isExcerpt: true,
            source: 'web_passive',
          }),
        ],
      },
      makeContext(),
    );
    expect(passiveAttempt.ok).toBe(true);

    // Partition B imports same postId `z9` -> strictly isolated!
    await runIdbRecall(
      backend,
      {
        partitionId: partB,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: ownerB,
        posts: [
          makeTimelinePost(partB, ownerB, {
            postId: 'z9',
            publishedDate: '2025-12-31',
            text: 'Partition B independent post z9',
          }),
        ],
      },
      makeContext(),
    );

    // Reset telemetry right before daily recall queries to prove ZERO `timelines` store `getAll()` calls!
    harness.stats.reset();

    const summary = await runIdbRecall(
      backend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 30, op: 'summary' },
      makeContext(),
    );
    expect(summary.ok).toBe(true);
    if (!summary.ok) return;
    expect(summary.items).toEqual([]);
    expect(summary.hasHistory).toBe(true);
    expect(summary.yearCount).toBe(4);
    expect(summary.totalCount).toBe(6);
    expect(summary.years).toEqual([
      { year: 2025, count: 2 },
      { year: 2023, count: 1 },
      { year: 2022, count: 1 },
      { year: 2021, count: 2 },
    ]);

    // Paginate 2 items per page: expected order ['z9', 'a8'], ['p2023', 'th_reply_1231'], ['a', 'b']
    const collectedIds: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const pageRes = await runIdbRecall(
        backend,
        {
          partitionId: partA,
          authorityEpoch: 1,
          querySeq: 31,
          op: 'list',
          limit: 2,
          ...(cursor ? { cursor } : {}),
        },
        makeContext(),
      );
      expect(pageRes.ok).toBe(true);
      if (!pageRes.ok) return;
      collectedIds.push(...pageRes.items.map(i => i.postId));
      if (page === 0) {
        expect(pageRes.items[0]?.text).toBe(
          '2025 morning complete archive text with full reflection',
        );
        expect(pageRes.items[0]?.source).toBe('official_archive');
      }
      cursor = pageRes.nextCursor ?? undefined;
    }
    expect(collectedIds).toEqual(['z9', 'a8', 'p2023', 'th_reply_1231', 'a', 'b']);
    expect(cursor).toBeUndefined();

    // Leap day check: 2024-02-29 invisible on 2027-02-28 & 2027-03-01, visible on 2028-02-29
    for (const nonLeapMs of [Date.UTC(2027, 1, 28, 4, 0, 0), Date.UTC(2027, 2, 1, 4, 0, 0)]) {
      const nonLeap = await runIdbRecall(
        backend,
        { partitionId: partA, authorityEpoch: 1, querySeq: 32, op: 'summary' },
        makeContext({ nowMs: nonLeapMs, timeZone: 'UTC' }),
      );
      expect(nonLeap).toMatchObject({
        ok: true,
        hasHistory: true,
        totalCount: 0,
        emptyReason: 'no_match_today',
      });
    }
    const leap2028 = await runIdbRecall(
      backend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 33, op: 'list' },
      makeContext({ nowMs: Date.UTC(2028, 1, 29, 4, 0, 0), timeZone: 'UTC' }),
    );
    expect(leap2028.ok && leap2028.items.map(i => i.postId)).toEqual(['leap_2024']);

    // Month browsing + postId-anchored month jump (`查看当月` without explicit `month`) + prevMonth / nextMonth
    const jumpMonth = await runIdbRecall(
      backend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 34, op: 'month', postId: 'p2023' },
      makeContext(),
    );
    expect(jumpMonth.ok).toBe(true);
    if (jumpMonth.ok) {
      expect(jumpMonth.month).toBe('2023-12');
      expect(jumpMonth.items.some(i => i.postId === 'p2023')).toBe(true);
      expect(jumpMonth.prevMonth).not.toBeNull();
      expect(jumpMonth.nextMonth).not.toBeNull();
    }

    // Hide 2023 post -> visible drops to 3 years, 5 posts; Partition B unaffected; hidden view & detail rules enforced
    const revBeforeHide = summary.recallRev;
    const hideRes = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 35,
        op: 'update',
        action: 'hidePost',
        postId: 'p2023',
        expectedRev: revBeforeHide,
        mutationId: 'mut_hide_2023',
      },
      makeContext(),
    );
    expect(hideRes).toMatchObject({ ok: true, yearCount: 3, totalCount: 5 });

    // Ordinary `detail` cannot fetch hidden post `p2023`, must go through `hidden` with explicit `monthDay` + `postId`
    const blockedDetail = await runIdbRecall(
      backend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 36, op: 'detail', postId: 'p2023' },
      makeContext(),
    );
    expect(blockedDetail.ok).toBe(false);

    const hiddenDatesSummary = await runIdbRecall(
      backend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 37, op: 'hidden' },
      makeContext(),
    );
    expect(hiddenDatesSummary).toMatchObject({
      ok: true,
      items: [],
      hiddenDates: [{ monthDay: '12-31', count: 1, muted: false }],
    });

    const hiddenDetail = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 38,
        op: 'hidden',
        monthDay: '12-31',
        postId: 'p2023',
      },
      makeContext(),
    );
    expect(hiddenDetail.ok && hiddenDetail.items[0]?.postId).toBe('p2023');

    const partBSummary = await runIdbRecall(
      backend,
      { partitionId: partB, authorityEpoch: 1, querySeq: 2, op: 'summary' },
      makeContext(),
    );
    expect(partBSummary).toMatchObject({ ok: true, yearCount: 1, totalCount: 1 });

    // ZERO full-table `getAll` calls on `timelines` across every single recall operation above!
    expect(harness.stats.getAllCallsByStore.get('timelines') ?? 0).toBe(0);
    expect(harness.stats.indexGetAllCalls.get('timelines.by_partition_month_day_year')).toBeGreaterThan(0);
  });

  it('commits ledger.recall and recallHost atomically in one transaction (rolling back both on failure), survives SW restarts, and clears safely (AC-F05-14, AC-F05-16, AC-F05-17)', async () => {
    const dbName = 'recall_delivery_atomic_db';
    const backend = createIndexedDbExtensionBackend(dbName);
    const provider = createExtensionIdbProvider(backend);
    const partA = 'part_sched_a';
    const partB = 'part_sched_b';
    const ownerA = 'uid_sched_a';
    const ownerB = 'uid_sched_b';

    await provider.ensurePartition({
      partitionId: partA,
      displayHandle: 'mori',
      stableAccountId: ownerA,
      nowMs: 1_000,
    });
    await provider.ensurePartition({
      partitionId: partB,
      displayHandle: 'alice',
      stableAccountId: ownerB,
      nowMs: 1_000,
    });

    await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: ownerA,
        posts: [
          makeTimelinePost(partA, ownerA, {
            postId: 'm1',
            publishedDate: '2024-12-31',
            text: 'Morning memory in partA',
          }),
        ],
      },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 30, 0) }), // 08:30 CST
    );
    await runIdbRecall(
      backend,
      {
        partitionId: partB,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: ownerB,
        posts: [
          makeTimelinePost(partB, ownerB, {
            postId: 'b1',
            publishedDate: '2024-12-31',
            text: 'Memory in partB',
          }),
        ],
      },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 30, 0) }),
    );

    // Enable schedule for 09:00 local time at 08:30 CST
    const schedRes = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 2,
        op: 'schedule',
        planVersion: 0,
        enabled: true,
        time: '09:00',
      },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 30, 0), permissionGranted: true }),
    );
    expect(schedRes.ok && schedRes.plan?.enabled).toBe(true);

    // Inject write failure on `recallHost` during 09:05 `tick` -> `ledger.recall.occupiedDay` MUST roll back too!
    harness.injectFailNextPutOnStore('recallHost');
    const abortedTick = await runIdbRecall(
      backend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 3, op: 'tick' },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 1, 5, 0),
        permissionGranted: true,
        token: 'tok_aborted',
      }),
    );
    expect(abortedTick.ok).toBe(false);

    const ledgerAfterAbort = await provider.getAuthorityState(partA);
    const hostAfterAbort = await getIdbRecallHost(backend);
    expect(ledgerAfterAbort?.recall?.occupiedDay ?? null).toBeNull();
    expect(hostAfterAbort?.occupiedDay ?? null).toBeNull();
    expect(hostAfterAbort?.delivery ?? null).toBeNull();

    // Real 09:05 `tick` succeeds atomically, occupying both partition and host for 2026-12-31
    const tickRes = await runIdbRecall(
      backend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 4, op: 'tick' },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 1, 5, 0),
        permissionGranted: true,
        token: 'tok_live_20261231',
      }),
    );
    expect(tickRes.ok && tickRes.notifyToken).toBe('tok_live_20261231');

    const verifyRes = await runIdbRecall(
      backend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 5, op: 'verify', token: 'tok_live_20261231' },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 1, 5, 1),
        permissionGranted: true,
        token: 'tok_live_20261231',
      }),
    );
    expect(verifyRes.ok && verifyRes.notifyToken).toBe('tok_live_20261231');

    const settleRes = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 6,
        op: 'settle',
        token: 'tok_live_20261231',
        outcome: 'accepted',
      },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 1, 5, 2),
        permissionGranted: true,
        token: 'tok_live_20261231',
      }),
    );
    expect(settleRes.ok).toBe(true);

    // Simulate Extension Service Worker termination & fresh restart with a brand-new backend instance
    const restartedBackend = createIndexedDbExtensionBackend(dbName);
    const persistedHost = await getIdbRecallHost(restartedBackend);
    expect(persistedHost).toMatchObject({
      planPartitionId: partA,
      enabled: true,
      time: '09:00',
      occupiedDay: '2026-12-31',
      delivery: { token: 'tok_live_20261231', state: 'accepted' },
      clickToken: { token: 'tok_live_20261231', partitionId: partA },
    });

    // Duplicate tick after SW restart on same day does NOT re-send
    const dupTick = await runIdbRecall(
      restartedBackend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 7, op: 'tick' },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 2, 0, 0),
        permissionGranted: true,
        token: 'tok_dup',
      }),
    );
    expect(dupTick.ok && dupTick.notifyToken).toBeUndefined();

    // Valid notification click (even with empty `partitionId: ''`) verifies token without marking `seen`
    const clickValid = await runIdbRecall(
      restartedBackend,
      { partitionId: '', authorityEpoch: 0, querySeq: 8, op: 'click', token: 'tok_live_20261231' },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 2, 10, 0),
        permissionGranted: true,
        token: 'tok_live_20261231',
      }),
    );
    expect(clickValid).toMatchObject({ ok: true, partitionId: partA, seen: false });

    const clickExpired = await runIdbRecall(
      restartedBackend,
      { partitionId: '', authorityEpoch: 0, querySeq: 9, op: 'click', token: 'tok_unknown' },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 2, 10, 0), permissionGranted: true }),
    );
    expect(clickExpired).toEqual({
      ok: false,
      error: '这条提醒已过期',
      code: 'EXPIRED_TOKEN',
    });

    // `action: 'clear'` wipes partA timeline first, disables host plan, retains occupiedDay, leaves partB intact
    const latestLedgerA = await provider.getAuthorityState(partA);
    const clearRes = await runIdbRecall(
      restartedBackend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 10,
        op: 'update',
        action: 'clear',
        expectedRev: latestLedgerA?.recall?.recallRev ?? 1,
        mutationId: 'mut_clear_a',
      },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 3, 0, 0) }),
    );
    expect(clearRes).toMatchObject({
      ok: true,
      hasHistory: false,
      totalCount: 0,
      withdrawToken: 'tok_live_20261231',
    });
    expect((await provider.getAuthorityState(partA))?.recall?.occupiedDay).toBe('2026-12-31');
    expect((await getIdbRecallHost(restartedBackend))?.enabled).toBe(false);
    expect(
      await restartedBackend.read(
        s => [...s.timelines.values()].filter(t => t.partitionId === partB).length,
        { partitionId: partB, tables: ['timelines'] },
      ),
    ).toBe(1);
  });

  it('never bypasses migration freeze phases or SHARED_SQLITE sealed backup across any op (AC-F05-15)', async () => {
    const backend = createIndexedDbExtensionBackend('recall_gates_db');
    const provider = createExtensionIdbProvider(backend);
    const partId = 'part_gated';

    await provider.ensurePartition({
      partitionId: partId,
      displayHandle: 'mori',
      stableAccountId: 'uid_gated',
      nowMs: 1_000,
    });
    await runIdbRecall(
      backend,
      {
        partitionId: partId,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: 'uid_gated',
        posts: [
          makeTimelinePost(partId, 'uid_gated', {
            postId: 'g1',
            publishedDate: '2025-12-31',
            text: 'Gated memory',
          }),
        ],
      },
      makeContext(),
    );

    // Epoch mismatch rejected
    const badEpoch = await runIdbRecall(
      backend,
      { partitionId: partId, authorityEpoch: 99, querySeq: 2, op: 'summary' },
      makeContext(),
    );
    expect(badEpoch).toMatchObject({ ok: false, error: 'EPOCH_MISMATCH' });

    // Forward freeze (`FWD_COPY_VERIFY` and `FWD_COMMITTING`) blocks ALL recall ops!
    const frozen = await provider.freezeForForwardMigration({
      partitionId: partId,
      migrationId: 'mig_gate_1',
      nowMs: 2_000,
    });
    expect(frozen.ok).toBe(true);

    const probeOps: RecallRequest['op'][] = [
      'summary',
      'list',
      'detail',
      'hidden',
      'month',
      'update',
      'import',
      'plan',
      'schedule',
      'tick',
      'verify',
      'settle',
      'click',
    ];
    for (const op of probeOps) {
      const reply = await runIdbRecall(
        backend,
        {
          partitionId: partId,
          authorityEpoch: 1,
          querySeq: 10,
          op,
          ...(op === 'update' ? { action: 'enable', expectedRev: 1, mutationId: 'm_try' } : {}),
          ...(op === 'import' ? { posts: [] } : {}),
          ...(op === 'click' ? { token: 'tok_any' } : {}),
        },
        makeContext(),
      );
      expect(reply).toMatchObject({ ok: false, error: 'MIGRATION_FROZEN' });
    }

    await provider.markForwardCommitting({
      partitionId: partId,
      migrationId: 'mig_gate_1',
      nowMs: 2_500,
    });
    expect(
      await runIdbRecall(
        backend,
        { partitionId: partId, authorityEpoch: 1, querySeq: 11, op: 'summary' },
        makeContext(),
      ),
    ).toMatchObject({ ok: false, error: 'MIGRATION_FROZEN' });

    // Commit to `SHARED_SQLITE` -> sealed IDB rejects ALL ops with `FROZEN_SEALED_BACKUP`!
    await provider.confirmForwardMigrationCommitted({
      partitionId: partId,
      migrationId: 'mig_gate_1',
      newAuthorityEpoch: 2,
      nowMs: 3_000,
    });

    for (const op of probeOps) {
      const reply = await runIdbRecall(
        backend,
        {
          partitionId: partId,
          authorityEpoch: 2,
          querySeq: 12,
          op,
          ...(op === 'update' ? { action: 'enable', expectedRev: 1, mutationId: 'm_try2' } : {}),
          ...(op === 'import' ? { posts: [] } : {}),
          ...(op === 'click' ? { token: 'tok_any' } : {}),
        },
        makeContext(),
      );
      expect(reply).toMatchObject({ ok: false, error: 'FROZEN_SEALED_BACKUP' });
    }

    const listed = await listIdbRecallPartitions(backend);
    expect(listed).toEqual([
      {
        partitionId: partId,
        authorityEpoch: 2,
        displayHandle: 'mori',
        stableAccountId: 'uid_gated',
        mode: 'SHARED_SQLITE',
        canManage: false,
        canImport: false,
        canNotify: false,
      },
    ]);
  });

  it('streams oversized multi-byte UTF-8 detail segments via opaque cursor without splitting surrogate pairs and supports non-native ExtensionDbBackend fallback', async () => {
    const backend = createIndexedDbExtensionBackend('recall_segments_db');
    const provider = createExtensionIdbProvider(backend);
    const partId = 'part_long_utf8';
    const ownerId = 'uid_long_1';

    await provider.ensurePartition({
      partitionId: partId,
      displayHandle: 'mori',
      stableAccountId: ownerId,
      nowMs: 1_000,
    });

    // ~320k UTF-8 bytes per post -> expand above 800 KB JSON budget while staying under 1 MiB import frame
    const unit = '山海晨雾🌅跨年长文段落';
    const longText = unit.repeat(26_000); // ~832 KB UTF-8, < 1 MiB request limit
    const imp = await runIdbRecall(
      backend,
      {
        partitionId: partId,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: ownerId,
        posts: [
          makeTimelinePost(partId, ownerId, {
            postId: 'huge_1',
            publishedDate: '2023-12-31',
            text: longText,
            isExcerpt: true,
          }),
        ],
      },
      makeContext(),
    );
    expect(imp.ok).toBe(true);

    harness.stats.reset();
    let reconstructed = '';
    let nextCursor: string | undefined;
    let segments = 0;
    do {
      segments += 1;
      const segReply = await runIdbRecall(
        backend,
        {
          partitionId: partId,
          authorityEpoch: 1,
          querySeq: 2,
          op: 'detail',
          postId: 'huge_1',
          ...(nextCursor ? { cursor: nextCursor } : {}),
        },
        makeContext(),
      );
      expect(segReply.ok).toBe(true);
      if (!segReply.ok) return;
      const item = segReply.items[0]!;
      expect(item.isExcerpt).toBe(true);
      expect(item.isPreviewTruncated).toBe(Boolean(segReply.nextCursor));
      reconstructed += item.text;
      nextCursor = segReply.nextCursor ?? undefined;
    } while (nextCursor && segments < 10);

    expect(segments).toBeGreaterThan(1);
    expect(reconstructed).toBe(longText);
    expect(harness.stats.getAllCallsByStore.get('timelines') ?? 0).toBe(0);

    // Verify pure snapshot fallback (`ExtensionDbBackend` without `openNativeDatabase`) preserves identical semantics
    let snap = {
      ledgers: new Map(),
      bookmarks: new Map(),
      tombstones: new Map(),
      reminders: new Map(),
      footprints: new Map(),
      timelines: new Map(),
      appliedMutations: new Map(),
      reverseStaging: new Map(),
    };
    const fallbackBackend = {
      async read<T>(fn: (s: typeof snap) => T): Promise<T> {
        return structuredClone(fn(snap));
      },
      async transact<T>(fn: (s: typeof snap) => T): Promise<T> {
        const draft = structuredClone(snap);
        const out = fn(draft);
        snap = draft;
        return structuredClone(out);
      },
    };
    const memProvider = createExtensionIdbProvider(fallbackBackend);
    await memProvider.ensurePartition({
      partitionId: 'part_mem_fb',
      displayHandle: 'alice',
      stableAccountId: 'uid_alice_fb',
      nowMs: 1_000,
    });
    const memImp = await runIdbRecall(
      fallbackBackend,
      {
        partitionId: 'part_mem_fb',
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: 'uid_alice_fb',
        posts: [
          makeTimelinePost('part_mem_fb', 'uid_alice_fb', {
            postId: 'fb_1',
            publishedDate: '2024-12-31',
            text: 'Fallback memory post',
          }),
        ],
      },
      makeContext(),
    );
    expect(memImp).toMatchObject({ ok: true, totalCount: 1 });
    await runIdbRecall(
      fallbackBackend,
      {
        partitionId: 'part_mem_fb',
        authorityEpoch: 1,
        querySeq: 2,
        op: 'schedule',
        planVersion: 0,
        enabled: true,
        time: '09:00',
      },
      makeContext({ permissionGranted: true }),
    );
    expect((await getIdbRecallHost(fallbackBackend))?.planPartitionId).toBe('part_mem_fb');
  });

  it('fails closed on corrupted/future ledger.recall or recallHost occupancy markers without exposing hidden posts, re-sending notifications, or overwriting raw values, and enforces pre-read operation permissions', async () => {
    const dbName = 'recall_corrupt_and_perms_db';
    const backend = createIndexedDbExtensionBackend(dbName);
    const provider = createExtensionIdbProvider(backend);
    const partA = 'part_corrupt_a';
    const partB = 'part_corrupt_b';
    const ownerA = 'uid_bound_owner_a';

    await provider.ensurePartition({
      partitionId: partA,
      displayHandle: 'mori',
      stableAccountId: ownerA,
      nowMs: 1_000,
    });
    await provider.ensurePartition({
      partitionId: partB,
      displayHandle: 'mori',
      stableAccountId: null,
      nowMs: 1_000,
    });

    const impRes = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: ownerA,
        posts: [
          makeTimelinePost(partA, ownerA, {
            postId: 'secret_hidden_1',
            publishedDate: '2025-12-31',
            text: 'Top-secret hidden memory that must never reappear on corrupt recall state',
          }),
        ],
      },
      makeContext(),
    );
    expect(impRes.ok).toBe(true);

    // Cross-partition same-account import into another active EXT_IDB partition is rejected (`ACCOUNT_MISMATCH`)
    const crossPartCollision = await runIdbRecall(
      backend,
      {
        partitionId: partB,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: ownerA,
        confirmOwner: true,
        posts: [
          makeTimelinePost(partB, ownerA, {
            postId: 'dup_owner_1',
            publishedDate: '2025-12-31',
            text: 'Attempt to bind same stable ownerAccountId to second active EXT_IDB partition',
          }),
        ],
      },
      makeContext(),
    );
    expect(crossPartCollision).toMatchObject({ ok: false, error: 'ACCOUNT_MISMATCH' });

    const hideRes = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 2,
        op: 'update',
        action: 'hidePost',
        postId: 'secret_hidden_1',
        expectedRev: 1,
        mutationId: 'mut_hide_secret',
      },
      makeContext(),
    );
    expect(hideRes).toMatchObject({ ok: true, totalCount: 0 });

    // Pre-read query & write permission checks: unauthorized `hidden`, `update`, `import`, and delivery ops read 0 timeline rows!
    harness.stats.reset();
    expect(
      await runIdbRecall(
        backend,
        { partitionId: partA, authorityEpoch: 1, querySeq: 3, op: 'hidden', monthDay: '12-31' },
        makeContext({ canManage: false }),
      ),
    ).toMatchObject({ ok: false, error: 'FORBIDDEN' });
    expect(
      await runIdbRecall(
        backend,
        {
          partitionId: partA,
          authorityEpoch: 1,
          querySeq: 4,
          op: 'update',
          action: 'clear',
          expectedRev: 2,
          mutationId: 'mut_unauth_clear',
        },
        makeContext({ canManage: true, canImport: false }),
      ),
    ).toMatchObject({ ok: false, error: 'FORBIDDEN' });
    expect(
      await runIdbRecall(
        backend,
        { partitionId: partA, authorityEpoch: 1, querySeq: 5, op: 'import', posts: [] },
        makeContext({ canImport: false }),
      ),
    ).toMatchObject({ ok: false, error: 'FORBIDDEN' });
    expect(
      await runIdbRecall(
        backend,
        { partitionId: partA, authorityEpoch: 1, querySeq: 6, op: 'tick' },
        makeContext({ canNotify: false, token: 'tok_no_notify' }),
      ),
    ).toMatchObject({ ok: false, error: 'FORBIDDEN' });
    expect(harness.stats.indexGetAllCalls.size).toBe(0);
    expect(harness.stats.pointGetCallsByStore.get('timelines') ?? 0).toBe(0);

    // 1. Corrupt `ledger.recall` with future/invalid schema directly in IDB -> must NEVER default to enabled or expose `secret_hidden_1`!
    const validLedgerSnapshot = await provider.getAuthorityState(partA);
    const futureRecallPayload = {
      schemaVersion: 99,
      ownerAccountId: ownerA,
      hiddenPostIds: ['secret_hidden_1'],
      unknownFlag: true,
    };
    const writeRawStoreValue = async (storeName: string, key: string, value: unknown) => {
      const db = await backend.openNativeDatabase!();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).put(value, key);
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    };
    const readRawStoreValue = async (storeName: string, key: string): Promise<unknown> => {
      const db = await backend.openNativeDatabase!();
      try {
        return await new Promise<unknown>((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const req = tx.objectStore(storeName).get(key);
          tx.oncomplete = () => resolve(req.result);
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    };

    await writeRawStoreValue('ledgers', partA, {
      ...validLedgerSnapshot,
      recall: futureRecallPayload,
    });

    const allOps: RecallRequest['op'][] = [
      'summary',
      'list',
      'hidden',
      'detail',
      'month',
      'update',
      'import',
      'plan',
      'schedule',
      'tick',
      'verify',
      'settle',
      'click',
    ];
    for (const op of allOps) {
      const res = await runIdbRecall(
        backend,
        {
          partitionId: partA,
          authorityEpoch: 1,
          querySeq: 10,
          op,
          ...(op === 'detail' ? { postId: 'secret_hidden_1' } : {}),
          ...(op === 'update'
            ? { action: 'enable', expectedRev: 0, mutationId: 'mut_attempt_overwrite' }
            : {}),
          ...(op === 'import' ? { posts: [] } : {}),
          ...(op === 'schedule' ? { planVersion: 0, enabled: true, time: '09:00' } : {}),
          ...(op === 'verify' || op === 'click' ? { token: 'tok_corrupt' } : {}),
          ...(op === 'settle' ? { token: 'tok_corrupt', outcome: 'accepted' } : {}),
        },
        makeContext({ token: 'tok_corrupt' }),
      );
      expect(res).toEqual({
        ok: false,
        error: 'CORRUPT_RECALL_STATE',
        code: 'CORRUPT_RECALL_STATE',
      });
      expect(JSON.stringify(res)).not.toContain('Top-secret hidden memory');
    }

    const partitionsWhileCorrupt = await listIdbRecallPartitions(backend);
    expect(partitionsWhileCorrupt.find(p => p.partitionId === partA)).toMatchObject({
      canManage: false,
      canImport: false,
      canNotify: false,
    });
    // Raw corrupt `ledger.recall` preserved 100% intact!
    expect(await readRawStoreValue('ledgers', partA)).toMatchObject({
      recall: futureRecallPayload,
    });

    // 2. Restore valid `ledger`, then corrupt `recallHost` occupancy marker -> zero duplicate notification & raw host preserved!
    await writeRawStoreValue('ledgers', partA, validLedgerSnapshot);
    const corruptHostValue = {
      planPartitionId: partA,
      planEpoch: 1,
      enabled: true,
      time: '09:00',
      occupiedDay: '2026-02-30', // impossible Gregorian date corrupting occupancy marker
    };
    await writeRawStoreValue('recallHost', 'host', corruptHostValue);

    await expect(getIdbRecallHost(backend)).rejects.toThrow('CORRUPT_RECALL_HOST');
    for (const deliveryOp of ['plan', 'schedule', 'tick', 'verify', 'settle', 'click'] as const) {
      const res = await runIdbRecall(
        backend,
        {
          partitionId: partA,
          authorityEpoch: 1,
          querySeq: 20,
          op: deliveryOp,
          ...(deliveryOp === 'schedule' ? { planVersion: 0, enabled: true, time: '09:00' } : {}),
          ...(deliveryOp === 'verify' || deliveryOp === 'click' ? { token: 'tok_h' } : {}),
          ...(deliveryOp === 'settle' ? { token: 'tok_h', outcome: 'accepted' } : {}),
        },
        makeContext({ token: 'tok_h' }),
      );
      expect(res).toEqual({
        ok: false,
        error: 'CORRUPT_RECALL_HOST',
        code: 'CORRUPT_RECALL_HOST',
      });
    }
    // Even an unrelated partition `update` MUST NOT overwrite the raw corrupt `recallHost` entry!
    const showAgain = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 21,
        op: 'update',
        action: 'showPost',
        postId: 'secret_hidden_1',
        expectedRev: 2,
        mutationId: 'mut_show_while_host_corrupt',
      },
      makeContext(),
    );
    expect(showAgain.ok).toBe(true);
    expect(await readRawStoreValue('recallHost', 'host')).toEqual(corruptHostValue);
  });
});
