import { describe, expect, it } from 'vitest';
import {
  buildInsightsTrend,
  isValidInsightsMutationId,
  type HistoryReport,
} from '@xh/domain';
import {
  CONNECTED_HISTORY_METRICS,
  DEFAULT_HISTORY_METRIC,
  DEFAULT_HISTORY_WINDOW_DAYS,
  HISTORY_WINDOW_OPTIONS,
  classifyHistoryError,
  createInsightsMutationId,
  getConnectedMetricMeta,
  hasAnyRecordedHistory,
  hasPartialCoverageInConnectedMetrics,
  projectTrendItems,
  summarizeMetricCard,
} from '../../insights/model';

const TZ = 'Asia/Shanghai';

describe('insights history UI model (@xh/ui/insights)', () => {
  it('exposes only wired bookmark & reread metrics with 30-day default window', () => {
    expect(DEFAULT_HISTORY_WINDOW_DAYS).toBe(30);
    expect(HISTORY_WINDOW_OPTIONS).toEqual([7, 30, 90]);
    expect(DEFAULT_HISTORY_METRIC).toBe('bookmarks_added_count');
    expect(CONNECTED_HISTORY_METRICS.map(m => m.code)).toEqual([
      'bookmarks_added_count',
      'rereads_completed_count',
    ]);
  });

  it('creates valid unique admin mutation IDs matching domain constraints', () => {
    const first = createInsightsMutationId('set');
    const second = createInsightsMutationId('clr');
    expect(first).not.toBe(second);
    expect(isValidInsightsMutationId(first)).toBe(true);
    expect(isValidInsightsMutationId(second)).toBe(true);
  });

  it('preserves tri-state daily distinctions between unobserved, partial, confirmed zero, and positive counts', () => {
    // 2026-12-31 12:00:00+08:00
    const nowMs = Date.parse('2026-12-31T04:00:00.000Z');
    const res = buildInsightsTrend({
      nowMs,
      timeZone: TZ,
      windowDays: 7,
      samples: [
        { localDate: '2026-12-26', coverage: 'observed', value: 0 },
        { localDate: '2026-12-28', coverage: 'partial', value: 4 },
        { localDate: '2026-12-29', coverage: 'partial', value: null },
        { localDate: '2026-12-31', coverage: 'observed', value: 8 },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const meta = getConnectedMetricMeta('bookmarks_added_count');
    const items = projectTrendItems(res.report, meta);
    expect(items).toHaveLength(7);

    const unobservedDay = items.find(i => i.key === '2026-12-25')!;
    expect(unobservedDay.barState).toBe('unobserved');
    expect(unobservedDay.value).toBeNull();
    expect(unobservedDay.heightPct).toBeNull();
    expect(unobservedDay.valueText).toBe('无记录');
    expect(unobservedDay.coverageText).toBe('未覆盖');

    const zeroDay = items.find(i => i.key === '2026-12-26')!;
    expect(zeroDay.barState).toBe('observed-zero');
    expect(zeroDay.value).toBe(0);
    expect(zeroDay.heightPct).toBe(0);
    expect(zeroDay.valueText).toBe('0 条');
    expect(zeroDay.coverageText).toBe('已记录');

    const partialDay = items.find(i => i.key === '2026-12-28')!;
    expect(partialDay.barState).toBe('partial');
    expect(partialDay.value).toBe(4);
    expect(partialDay.heightPct).toBe(50);
    expect(partialDay.valueText).toBe('4 条 · 部分记录');
    expect(partialDay.coverageText).toBe('部分记录');

    const partialGapDay = items.find(i => i.key === '2026-12-29')!;
    expect(partialGapDay.barState).toBe('partial-gap');
    expect(partialGapDay.value).toBeNull();
    expect(partialGapDay.heightPct).toBeNull();
    expect(partialGapDay.valueText).toBe('缺少记录 · 部分记录');

    const today = items.find(i => i.key === '2026-12-31')!;
    expect(today.barState).toBe('observed');
    expect(today.value).toBe(8);
    expect(today.heightPct).toBe(100);
    expect(today.includesToday).toBe(true);
    expect(today.coverageText).toBe('已记录 · 截至当前');
  });

  it('projects 90-day windows into 13 natural weeks when ending Sunday and 14 when ending Monday without crossing window bounds', () => {
    const meta = getConnectedMetricMeta('rereads_completed_count');

    // 2026-12-27 is a Sunday in Asia/Shanghai; 90-day window starts 2026-09-29 (Tuesday) -> 13 natural weeks
    const sundayNowMs = Date.parse('2026-12-27T04:00:00.000Z');
    const sundayTrend = buildInsightsTrend({
      nowMs: sundayNowMs,
      timeZone: TZ,
      windowDays: 90,
      samples: [
        { localDate: '2026-09-29', coverage: 'observed', value: 2 },
        { localDate: '2026-12-27', coverage: 'observed', value: 3 },
      ],
    });
    expect(sundayTrend.ok).toBe(true);
    if (!sundayTrend.ok) return;

    const sundayItems = projectTrendItems(sundayTrend.report, meta);
    expect(sundayItems).toHaveLength(13);
    expect(sundayItems[0]!.startDate).toBe('2026-09-29');
    expect(sundayItems[0]!.isTruncated).toBe(true);
    expect(sundayItems[12]!.endDate).toBe('2026-12-27');
    expect(sundayItems[12]!.includesToday).toBe(true);

    // 2026-12-28 is a Monday in Asia/Shanghai; 90-day window starts 2026-09-30 (Wednesday) -> 14 natural weeks
    const mondayNowMs = Date.parse('2026-12-28T04:00:00.000Z');
    const mondayTrend = buildInsightsTrend({
      nowMs: mondayNowMs,
      timeZone: TZ,
      windowDays: 90,
      samples: [
        { localDate: '2026-12-21', coverage: 'observed', value: 0 },
        { localDate: '2026-12-22', coverage: 'observed', value: 0 },
        { localDate: '2026-12-23', coverage: 'observed', value: 0 },
        { localDate: '2026-12-24', coverage: 'observed', value: 0 },
        { localDate: '2026-12-25', coverage: 'observed', value: 0 },
        { localDate: '2026-12-26', coverage: 'observed', value: 0 },
        { localDate: '2026-12-27', coverage: 'observed', value: 0 },
        { localDate: '2026-12-28', coverage: 'partial', value: 5 },
      ],
    });
    expect(mondayTrend.ok).toBe(true);
    if (!mondayTrend.ok) return;

    const mondayItems = projectTrendItems(mondayTrend.report, meta);
    expect(mondayItems).toHaveLength(14);
    expect(mondayItems[0]!.startDate).toBe('2026-09-30');
    expect(mondayItems[0]!.barState).toBe('unobserved');
    // Full week 2026-12-21..2026-12-27 was observed with 0
    expect(mondayItems[12]!.startDate).toBe('2026-12-21');
    expect(mondayItems[12]!.endDate).toBe('2026-12-27');
    expect(mondayItems[12]!.barState).toBe('observed-zero');
    expect(mondayItems[12]!.valueText).toBe('0 次');
    // Clipped final Monday 2026-12-28..2026-12-28
    expect(mondayItems[13]!.startDate).toBe('2026-12-28');
    expect(mondayItems[13]!.endDate).toBe('2026-12-28');
    expect(mondayItems[13]!.barState).toBe('partial');
    expect(mondayItems[13]!.valueText).toBe('5 次 · 部分记录');
  });

  it('summarizes metric cards and detects recorded history vs unobserved empty reports', () => {
    const nowMs = Date.parse('2026-12-31T04:00:00.000Z');
    const emptyTrend = buildInsightsTrend({
      nowMs,
      timeZone: TZ,
      windowDays: 30,
      samples: [],
    });
    expect(emptyTrend.ok).toBe(true);
    if (!emptyTrend.ok) return;

    const emptySummary = summarizeMetricCard(
      emptyTrend.report,
      getConnectedMetricMeta('bookmarks_added_count'),
    );
    expect(emptySummary.primaryValueText).toBe('无记录');
    expect(emptySummary.total).toBeNull();

    const emptyReport: HistoryReport = {
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      querySeq: 1,
      insightsEnabled: true,
      insightsRev: 1,
      insightsTimeZone: TZ,
      windowDays: 30,
      metrics: {
        bookmarks_added_count: emptyTrend.report,
        rereads_completed_count: emptyTrend.report,
      },
      searchZeroResultRate: null,
    };
    expect(hasAnyRecordedHistory(emptyReport)).toBe(false);
    expect(hasPartialCoverageInConnectedMetrics(emptyReport)).toBe(false);
  });

  it('classifies all contract error codes with deterministic recovery semantics', () => {
    expect(classifyHistoryError('MIGRATION_FROZEN').title).toContain('资料迁移中，统计已暂停');
    expect(classifyHistoryError('UNAVAILABLE').title).toContain(
      '本地数据服务不可用，暂时无法读取或修改统计',
    );
    expect(classifyHistoryError('REV_CONFLICT').requiresReadRecheck).toBe(true);
    expect(classifyHistoryError('TIMEOUT_UNCONFIRMED').requiresReadRecheck).toBe(true);
    expect(classifyHistoryError('SHARED_DESKTOP_ONLY').canRetry).toBe(false);
    expect(classifyHistoryError('FORBIDDEN').tone).toBe('danger');
  });
});
