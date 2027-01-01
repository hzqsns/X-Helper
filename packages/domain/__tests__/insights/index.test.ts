import { describe, expect, it } from 'vitest';
import type { AuthorityLedgerRecord } from '@xh/contracts';
import {
  accumulateInsightsSurfaceBatch,
  addCalendarDays,
  applyInsightsClear,
  applyInsightsSetEnabled,
  buildInsightsTrend,
  computeFixed30DayBookmarkRates,
  createInsightsConnectionSeqState,
  createInsightsPartitionState,
  pruneInsightsDailyRecords,
  queryPartitionInsightsHistory,
  reconcileInsightsAdminMutation,
  resolveFixed30DayLiveRange,
  resolveInsightsLocalDate,
} from '@xh/domain';
import type { InsightsDailySampleInput } from '@xh/domain';

describe('F08 public @xh/domain insights rules acceptance scenarios (AC-F08-05, AC-F08-07 & F08-07)', () => {
  it('verifies AC-F08-07: offsets 0/6/7/29/30/89/90 yield 2/4/6 across 7/30/90d, prunes 90d, and preserves 3/8 (37.5%) & 5/8 (62.5%) live ratios after history clear', () => {
    const timeZone = 'Asia/Shanghai';
    // 2026-12-30 14:30:00 in Asia/Shanghai (2026-12-30T06:30:00.000Z)
    const nowMs = Date.UTC(2026, 11, 30, 6, 30, 0);
    const todayRes = resolveInsightsLocalDate(nowMs, timeZone);
    expect(todayRes.ok && todayRes.localDate).toBe('2026-12-30');
    const today = '2026-12-30';

    const offsets = [0, 6, 7, 29, 30, 89, 90] as const;
    const samples: InsightsDailySampleInput[] = offsets.map(daysAgo => ({
      localDate: addCalendarDays(today, -daysAgo),
      coverage: 'observed',
      value: 1,
    }));

    const r7 = buildInsightsTrend({ nowMs, timeZone, windowDays: 7, samples });
    const r30 = buildInsightsTrend({ nowMs, timeZone, windowDays: 30, samples });
    const r90 = buildInsightsTrend({ nowMs, timeZone, windowDays: 90, samples });

    expect(r7.ok && r7.report.summary.total).toBe(2);
    expect(r30.ok && r30.report.summary.total).toBe(4);
    expect(r90.ok && r90.report.summary.total).toBe(6);

    // 90 days ago is excluded from the 90-day report (without leaking expired date arrays) and pruned by pruneInsightsDailyRecords
    expect(r90.ok && r90.report.dailyPoints[0]?.localDate).toBe(addCalendarDays(today, -89));
    expect(r90.ok && 'excludedExpiredDates' in r90.report).toBe(false);
    const pruned = pruneInsightsDailyRecords({ records: samples, nowMs, timeZone });
    expect(pruned.ok && pruned.expired.map(s => s.localDate)).toEqual([
      addCalendarDays(today, -90),
    ]);
    expect(pruned.ok && pruned.retained).toHaveLength(6);

    // Live 30-day active bookmark snapshot: 10 added in period, 2 deleted -> 8 active remaining (3 read, 2 archived, 3 unread)
    const liveRangeRes = resolveFixed30DayLiveRange({ nowMs, timeZone });
    expect(liveRangeRes.ok).toBe(true);
    if (!liveRangeRes.ok) return;
    const baseMs = liveRangeRes.range.startMs + 3_600_000;

    const activeBookmarks = [
      { savedAtMs: baseMs + 1_000, status: 'read' as const },
      { savedAtMs: baseMs + 2_000, status: 'read' as const },
      { savedAtMs: baseMs + 3_000, status: 'read' as const },
      { savedAtMs: baseMs + 4_000, status: 'archived' as const },
      { savedAtMs: baseMs + 5_000, status: 'archived' as const },
      { savedAtMs: baseMs + 6_000, status: 'unread' as const },
      { savedAtMs: baseMs + 7_000, status: 'unread' as const },
      { savedAtMs: baseMs + 8_000, status: 'unread' as const },
    ];

    const liveSummary = computeFixed30DayBookmarkRates({
      bookmarks: activeBookmarks,
      nowMs,
      timeZone,
    });
    expect(liveSummary.ok).toBe(true);
    if (liveSummary.ok) {
      expect(liveSummary.summary.totalActiveCount).toBe(8);
      expect(liveSummary.summary.readingCompletionRate).toMatchObject({
        hasSample: true,
        fractionText: '3/8',
        percentage: 37.5,
        percentageText: '37.5%',
      });
      expect(liveSummary.summary.processedRate).toMatchObject({
        hasSample: true,
        fractionText: '5/8',
        percentage: 62.5,
        percentageText: '62.5%',
      });
    }

    // After clearing insights history (samples = []), historical count is null/unobserved while live 3/8 & 5/8 stay intact
    const clearedTrend = buildInsightsTrend({ nowMs, timeZone, windowDays: 30, samples: [] });
    const liveAfterClear = computeFixed30DayBookmarkRates({
      bookmarks: activeBookmarks,
      nowMs,
      timeZone,
    });
    expect(clearedTrend.ok && clearedTrend.report.summary.total).toBeNull();
    expect(liveAfterClear.ok && liveAfterClear.summary.readingCompletionRate.fractionText).toBe(
      '3/8',
    );
    expect(liveAfterClear.ok && liveAfterClear.summary.processedRate.fractionText).toBe('5/8');

    // Empty live denominator -> 0/0 without percentage
    const emptyLive = computeFixed30DayBookmarkRates({
      bookmarks: [],
      nowMs,
      timeZone,
    });
    expect(emptyLive.ok && emptyLive.summary.readingCompletionRate).toEqual({
      hasSample: false,
      numerator: 0,
      denominator: 0,
      fractionText: '0/0',
      percentage: null,
      percentageText: null,
    });
  });

  it('verifies F08-07: D-30 23:00 vs D-29 00:00 vs future timestamps and partition-timezone invariance', () => {
    const timeZone = 'America/New_York';
    // D = 2026-12-30 12:00:00 EST (2026-12-30T17:00:00.000Z)
    const nowMs = Date.UTC(2026, 11, 30, 17, 0, 0);
    const liveRangeRes = resolveFixed30DayLiveRange({ nowMs, timeZone });
    expect(liveRangeRes.ok).toBe(true);
    if (!liveRangeRes.ok) return;

    // D-29 = 2026-12-01 00:00:00 EST; D-30 23:00 = 2026-11-30 23:00:00 EST; future = 2026-12-31 01:00:00 EST
    const dMinus29MidnightMs = liveRangeRes.range.startMs;
    const dMinus30At23hMs = dMinus29MidnightMs - 3_600_000;
    const futureMs = liveRangeRes.range.calendarEndMs + 3_600_000;

    const dMinus30Date = resolveInsightsLocalDate(dMinus30At23hMs, timeZone);
    const dMinus29Date = resolveInsightsLocalDate(dMinus29MidnightMs, timeZone);
    const futureDate = resolveInsightsLocalDate(futureMs, timeZone);
    expect(dMinus30Date.ok && dMinus30Date.localDate).toBe('2026-11-30');
    expect(dMinus29Date.ok && dMinus29Date.localDate).toBe('2026-12-01');
    expect(futureDate.ok && futureDate.localDate).toBe('2026-12-31');

    // Both 30-day history and 30-day live bookmarks include ONLY the middle D-29 00:00 record!
    const history30 = buildInsightsTrend({
      nowMs,
      timeZone,
      windowDays: 30,
      samples: [
        { localDate: '2026-11-30', coverage: 'observed', value: 1 },
        { localDate: '2026-12-01', coverage: 'observed', value: 1 },
        { localDate: '2026-12-31', coverage: 'observed', value: 1 },
      ],
    });
    expect(history30.ok).toBe(true);
    if (history30.ok) {
      expect(history30.report.summary.total).toBe(1);
      expect(history30.report.dailyPoints[0]).toMatchObject({
        localDate: '2026-12-01',
        value: 1,
      });
      expect(history30.report.dailyPoints[29]).toMatchObject({
        localDate: '2026-12-30',
        value: null,
      });
    }

    const live30 = computeFixed30DayBookmarkRates({
      nowMs,
      timeZone,
      bookmarks: [
        { savedAtMs: dMinus30At23hMs, status: 'read' },
        { savedAtMs: dMinus29MidnightMs, status: 'read' },
        { savedAtMs: futureMs, status: 'unread' },
      ],
    });
    expect(live30.ok).toBe(true);
    if (live30.ok) {
      expect(live30.summary.totalActiveCount).toBe(1);
      expect(live30.summary.readCount).toBe(1);
      expect(live30.summary.readingCompletionRate.percentageText).toBe('100.0%');
    }

    // Fractional savedAtMs is rejected rather than silently skipped
    expect(
      computeFixed30DayBookmarkRates({
        nowMs,
        timeZone,
        bookmarks: [{ savedAtMs: dMinus29MidnightMs + 0.5, status: 'read' }],
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_BOOKMARK_SNAPSHOT' });
  });

  it('verifies AC-F08-05 end-to-end lifecycle: preset 5 -> pause (3 dropped) -> reopen (+2 = 7) -> clear with suspended batch & lost ack -> reconcile -> +1 -> replay old clear & suspended batch -> final 1', () => {
    const nowMs = Date.UTC(2026, 11, 30, 6, 30, 0);
    const today = '2026-12-30';
    const ledger: AuthorityLedgerRecord = {
      partitionId: 'part_01alice',
      displayHandle: 'alice',
      displayName: 'Alice',
      stableAccountId: 'acct_alice_01',
      mode: 'EXT_IDB',
      authorityEpoch: 1,
      activeMigrationId: null,
      migrationPhase: 'IDLE',
      footprintState: 'off',
      dailyDigestEnabled: true,
      clearEpoch: 1,
      footprintMutationRev: 0,
      updatedAtMs: nowMs,
    };

    const stateInit = createInsightsPartitionState({
      partitionId: 'part_01alice',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    });
    expect(stateInit.ok).toBe(true);
    if (!stateInit.ok) return;

    const wbActor = { kind: 'local_trusted' as const, hostRole: 'workbench' as const };
    const feedActor = { kind: 'local_trusted' as const, hostRole: 'extension_feed' as const };
    const confirmedBinding = {
      snapshot: {
        partitionId: 'part_01alice',
        partitionDisplayHandle: 'alice',
        partitionStableAccountId: 'acct_alice_01',
        userConfirmedBinding: true,
        currentContextVersion: 1,
      },
      live: {
        requestedPartitionId: 'part_01alice',
        contextVersion: 1,
        stableAccountId: 'acct_alice_01',
        viewerHandle: 'alice',
      },
    };
    let seq = createInsightsConnectionSeqState({
      connectionId: 'conn_ext_1',
      source: 'extension_feed',
      partitionId: 'part_01alice',
    });

    // 0. Before binding confirmation, web feed cannot record
    expect(
      accumulateInsightsSurfaceBatch({
        ledger,
        expectedMode: 'EXT_IDB',
        state: stateInit.state,
        buckets: [],
        seqTracker: seq,
        actor: feedActor,
        connectionId: 'conn_ext_1',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 5 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'UNBOUND_PARTITION' });

    // 1. Preset 5 at rev 1 with confirmed binding
    const step1 = accumulateInsightsSurfaceBatch({
      ledger,
      expectedMode: 'EXT_IDB',
      state: stateInit.state,
      buckets: [],
      seqTracker: seq,
      actor: feedActor,
      binding: confirmedBinding,
      connectionId: 'conn_ext_1',
      nowMs,
      batch: {
        partitionId: 'part_01alice',
        authorityEpoch: 1,
        expectedInsightsRev: 1,
        contextVersion: 1,
        source: 'extension_feed',
        boundLocalDate: today,
        batchSeq: 1,
        deltas: { masked_posts_count: 5 },
      },
    });
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;
    seq = step1.seqTracker;

    // 2. Pause (rev 1 -> 2), trigger 3 while paused -> rejected
    const paused = applyInsightsSetEnabled({
      ledger,
      expectedMode: 'EXT_IDB',
      state: stateInit.state,
      buckets: step1.buckets,
      actor: wbActor,
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      expectedInsightsRev: 1,
      enabled: false,
      mutationId: 'mut_pause',
      nowMs,
    });
    expect(paused.ok).toBe(true);
    if (!paused.ok) return;

    const whilePaused = accumulateInsightsSurfaceBatch({
      ledger,
      expectedMode: 'EXT_IDB',
      state: paused.state,
      buckets: paused.buckets,
      seqTracker: seq,
      actor: feedActor,
      binding: confirmedBinding,
      connectionId: 'conn_ext_1',
      nowMs,
      batch: {
        partitionId: 'part_01alice',
        authorityEpoch: 1,
        expectedInsightsRev: 2,
        contextVersion: 1,
        source: 'extension_feed',
        boundLocalDate: today,
        batchSeq: 2,
        deltas: { masked_posts_count: 3 },
      },
    });
    expect(whilePaused).toMatchObject({ ok: false, code: 'INSIGHTS_DISABLED' });

    // 3. Reopen (rev 2 -> 3) and add 2 -> total before clear === 7
    const reopened = applyInsightsSetEnabled({
      ledger,
      expectedMode: 'EXT_IDB',
      state: paused.state,
      buckets: paused.buckets,
      actor: wbActor,
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      expectedInsightsRev: 2,
      enabled: true,
      mutationId: 'mut_reopen',
      nowMs,
    });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;

    const step3 = accumulateInsightsSurfaceBatch({
      ledger,
      expectedMode: 'EXT_IDB',
      state: reopened.state,
      buckets: reopened.buckets,
      seqTracker: seq,
      actor: feedActor,
      binding: confirmedBinding,
      connectionId: 'conn_ext_1',
      nowMs,
      batch: {
        partitionId: 'part_01alice',
        authorityEpoch: 1,
        expectedInsightsRev: 3,
        contextVersion: 1,
        source: 'extension_feed',
        boundLocalDate: today,
        batchSeq: 2,
        deltas: { masked_posts_count: 2 },
      },
    });
    expect(step3.ok).toBe(true);
    if (!step3.ok) return;
    seq = step3.seqTracker;

    const beforeClearReport = queryPartitionInsightsHistory({
      ledger,
      expectedMode: 'EXT_IDB',
      state: reopened.state,
      buckets: step3.buckets,
      actor: wbActor,
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      querySeq: 1,
      windowDays: 7,
      nowMs,
      metrics: ['masked_posts_count'],
    });
    expect(beforeClearReport.ok && beforeClearReport.report.metrics.masked_posts_count?.summary.total).toBe(7);

    // 4. Suspend an in-flight batch at rev 3, then commit clear (rev 3 -> 4) whose ack is lost
    const suspendedRev3Batch = {
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      expectedInsightsRev: 3,
      source: 'extension_feed',
      boundLocalDate: today,
      batchSeq: 3,
      deltas: { masked_posts_count: 9 },
    } as const;

    const cleared = applyInsightsClear({
      ledger,
      expectedMode: 'EXT_IDB',
      state: reopened.state,
      buckets: step3.buckets,
      actor: wbActor,
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      expectedInsightsRev: 3,
      mutationId: 'mut_clear_lost_ack',
      userConfirmed: true,
    });
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;

    // 5. Reconnect & reconcile read-only -> sees confirmed_applied at rev 4 with no history
    const reconciled = reconcileInsightsAdminMutation({
      ledger,
      state: cleared.state,
      query: {
        partitionId: 'part_01alice',
        expectedAuthorityEpoch: 1,
        expectedInsightsRev: 3,
        mutationId: 'mut_clear_lost_ack',
        operation: 'clear',
      },
    });
    expect(reconciled.status).toBe('confirmed_applied');
    expect(reconciled.currentInsightsRev).toBe(4);

    // 6. Record 1 new count at rev 4
    const afterClearAdd1 = accumulateInsightsSurfaceBatch({
      ledger,
      expectedMode: 'EXT_IDB',
      state: cleared.state,
      buckets: cleared.buckets,
      seqTracker: seq,
      actor: feedActor,
      binding: confirmedBinding,
      connectionId: 'conn_ext_1',
      nowMs,
      batch: {
        partitionId: 'part_01alice',
        authorityEpoch: 1,
        expectedInsightsRev: 4,
        contextVersion: 1,
        source: 'extension_feed',
        boundLocalDate: today,
        batchSeq: 3,
        deltas: { masked_posts_count: 1 },
      },
    });
    expect(afterClearAdd1.ok).toBe(true);
    if (!afterClearAdd1.ok) return;

    // 7. Replay previous clear (mut_clear_lost_ack, expectedRev 3) AND suspended rev-3 batch -> final stays 1!
    const replayOldClear = applyInsightsClear({
      ledger,
      expectedMode: 'EXT_IDB',
      state: cleared.state,
      buckets: afterClearAdd1.buckets,
      actor: wbActor,
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      expectedInsightsRev: 3,
      mutationId: 'mut_clear_lost_ack',
      userConfirmed: true,
    });
    expect(replayOldClear.ok && replayOldClear.replayed).toBe(true);
    const bucketsAfterOldClearReplay = replayOldClear.ok
      ? replayOldClear.buckets
      : afterClearAdd1.buckets;

    const replaySuspendedBatch = accumulateInsightsSurfaceBatch({
      ledger,
      expectedMode: 'EXT_IDB',
      state: cleared.state,
      buckets: bucketsAfterOldClearReplay,
      seqTracker: afterClearAdd1.seqTracker,
      actor: feedActor,
      binding: confirmedBinding,
      connectionId: 'conn_ext_1',
      nowMs,
      batch: suspendedRev3Batch,
    });
    expect(replaySuspendedBatch).toMatchObject({ ok: false, code: 'STALE_INSIGHTS_REV' });

    const finalReport = queryPartitionInsightsHistory({
      ledger,
      expectedMode: 'EXT_IDB',
      state: cleared.state,
      buckets: bucketsAfterOldClearReplay,
      actor: wbActor,
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      querySeq: 2,
      windowDays: 7,
      nowMs,
      metrics: ['masked_posts_count'],
    });
    expect(finalReport.ok && finalReport.report.metrics.masked_posts_count?.summary.total).toBe(1);
  });
});
