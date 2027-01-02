import type { StoredBookmarkRecord } from '@xh/contracts';
import {
  addCalendarDays,
  classifyInsightsRetentionDate,
  getIsoWeekday,
  getNaturalMonthKey,
  getNaturalWeekMonday,
  isTimestampInFixed30DayLiveRange,
  isValidInsightsTimestamp,
  isValidLocalDate,
  resolveFixed30DayLiveRange,
  resolveInsightsDateWindow,
} from './calendar';
import type {
  InsightsCalendarErrorCode,
  InsightsDateWindow,
  InsightsFixed30DayLiveRange,
  InsightsTrendGranularity,
  InsightsWindowDays,
} from './calendar';

export const INSIGHTS_COVERAGE_STATES = ['unobserved', 'observed', 'partial'] as const;
export type InsightsCoverageState = (typeof INSIGHTS_COVERAGE_STATES)[number];

export type InsightsTrendErrorCode =
  | InsightsCalendarErrorCode
  | 'INVALID_COVERAGE_STATE'
  | 'INVALID_SAMPLE_VALUE'
  | 'SAMPLE_SUM_OVERFLOW'
  | 'INCONSISTENT_COVERAGE_VALUE'
  | 'DUPLICATE_SAMPLE_DATE'
  | 'INVALID_GRANULARITY'
  | 'INVALID_RATIO_BOUNDS'
  | 'INVALID_BOOKMARK_SNAPSHOT';

export type InsightsTrendResult<T> =
  | ({ readonly ok: true } & T)
  | {
      readonly ok: false;
      readonly code: InsightsTrendErrorCode;
      readonly reason: string;
    };

export interface InsightsDailySampleInput {
  readonly localDate: string;
  readonly coverage: InsightsCoverageState;
  /**
   * Recorded non-negative safe integer count for `localDate`.
   * - `'unobserved'`: `value` must be `null` or `undefined` (resolves to `null`).
   * - `'partial'`: `null` or `undefined` preserves the gap without fabricating `0` (resolves to `null`);
   *   explicit `0` or positive safe integers are preserved as known partial counts.
   * - `'observed'`: omitted `value` resolves to `0` (untouched metric in a fully observed group);
   *   explicit `null` is rejected.
   */
  readonly value?: number | null;
}

export interface InsightsDailyTrendPoint {
  readonly localDate: string;
  readonly isoWeekday: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  readonly coverage: InsightsCoverageState;
  /** `null` when `unobserved` or when `partial` has no known numeric sample; non-negative safe integer otherwise. */
  readonly value: number | null;
  readonly isToday: boolean;
}

export interface InsightsWeeklyTrendBucket {
  /** Clipped start date within `[window.startDate, window.endDate]`. */
  readonly startDate: string;
  /** Clipped end date within `[window.startDate, window.endDate]`. */
  readonly endDate: string;
  /** Unclipped Monday (`YYYY-MM-DD`) of this natural week. */
  readonly naturalWeekMonday: string;
  /** Unclipped Sunday (`YYYY-MM-DD`) of this natural week. */
  readonly naturalWeekSunday: string;
  readonly isTruncatedStart: boolean;
  readonly isTruncatedEnd: boolean;
  /** Calendar day count inside this clipped week bucket (`1..7`). */
  readonly dayCount: number;
  readonly observedDays: number;
  readonly partialDays: number;
  readonly unobservedDays: number;
  readonly recordedDays: number;
  readonly coverage: InsightsCoverageState;
  /** Sum of recorded (`observed` + `partial`) days; `null` when all days are `unobserved`. */
  readonly value: number | null;
  readonly includesToday: boolean;
}

export interface InsightsMonthlyTrendBucket {
  /** `YYYY-MM` natural month identifier. */
  readonly monthKey: string;
  /** Clipped start date within `[window.startDate, window.endDate]`. */
  readonly startDate: string;
  /** Clipped end date within `[window.startDate, window.endDate]`. */
  readonly endDate: string;
  readonly isTruncatedStart: boolean;
  readonly isTruncatedEnd: boolean;
  readonly dayCount: number;
  readonly observedDays: number;
  readonly partialDays: number;
  readonly unobservedDays: number;
  readonly recordedDays: number;
  readonly coverage: InsightsCoverageState;
  /** Sum of recorded (`observed` + `partial`) days; `null` when all days are `unobserved`. */
  readonly value: number | null;
  readonly includesToday: boolean;
}

export interface InsightsPeriodSummary {
  readonly windowDays: InsightsWindowDays;
  readonly startDate: string;
  readonly endDate: string;
  readonly dayCount: number;
  readonly observedDays: number;
  readonly partialDays: number;
  readonly unobservedDays: number;
  readonly recordedDays: number;
  readonly coverage: InsightsCoverageState;
  /** Sum across recorded days in the window; `null` when `coverage === 'unobserved'`. */
  readonly total: number | null;
  /** Period-over-period delta comparisons are only valid under full `'observed'` coverage (`F08-INSIGHTS.md §3`). */
  readonly canComparePeriod: boolean;
}

export interface InsightsPeriodComparison {
  readonly comparable: boolean;
  readonly delta: number | null;
  readonly reason: 'ok' | 'incomplete_coverage';
}

export interface InsightsTrendReport {
  readonly window: InsightsDateWindow;
  readonly granularity: InsightsTrendGranularity;
  readonly summary: InsightsPeriodSummary;
  readonly dailyPoints: readonly InsightsDailyTrendPoint[];
  readonly weeklyBuckets: readonly InsightsWeeklyTrendBucket[];
  readonly monthlyBuckets: readonly InsightsMonthlyTrendBucket[];
}

export interface InsightsRateValue {
  readonly hasSample: boolean;
  readonly numerator: number;
  readonly denominator: number;
  /** E.g. `'0/0'`, `'1/6'`, `'3/8'`. */
  readonly fractionText: string;
  /** Rounded to one decimal place (e.g. `16.7`, `37.5`); `null` when `denominator === 0`. */
  readonly percentage: number | null;
  /** E.g. `'16.7%'`, `'37.5%'`; `null` when `denominator === 0` (`AC-F08-07`). */
  readonly percentageText: string | null;
}

export interface InsightsFixed30DayBookmarkSummary {
  readonly range: InsightsFixed30DayLiveRange;
  readonly readCount: number;
  readonly archivedCount: number;
  readonly unreadCount: number;
  readonly processedCount: number;
  readonly totalActiveCount: number;
  /** `readCount / totalActiveCount` (direct `'archived'` does not count as read). */
  readonly readingCompletionRate: InsightsRateValue;
  /** `(readCount + archivedCount) / totalActiveCount`. */
  readonly processedRate: InsightsRateValue;
}

const VALID_GRANULARITIES: readonly InsightsTrendGranularity[] = ['day', 'week', 'month'];
const VALID_BOOKMARK_STATUSES: ReadonlySet<StoredBookmarkRecord['status']> = new Set([
  'unread',
  'read',
  'archived',
]);

export function isValidInsightsCoverageState(value: unknown): value is InsightsCoverageState {
  return (
    typeof value === 'string' &&
    (INSIGHTS_COVERAGE_STATES as readonly string[]).includes(value)
  );
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function mergeSameDayWriteCoverage(
  existing: InsightsCoverageState | undefined,
  incoming: 'observed' | 'partial',
): 'observed' | 'partial' {
  if (existing !== undefined && !isValidInsightsCoverageState(existing)) {
    throw new RangeError(`Invalid existing coverage state: ${String(existing)}`);
  }
  if (incoming !== 'observed' && incoming !== 'partial') {
    throw new RangeError(`Invalid incoming write coverage state: ${String(incoming)}`);
  }
  if (existing === 'partial' || incoming === 'partial') {
    return 'partial';
  }
  return 'observed';
}

export function degradeDayCoverageOnGap(
  existing: InsightsCoverageState | undefined,
  hadActiveWindowToday: boolean,
): InsightsCoverageState {
  if (existing !== undefined && !isValidInsightsCoverageState(existing)) {
    throw new RangeError(`Invalid existing coverage state: ${String(existing)}`);
  }
  if (existing === 'observed' || existing === 'partial' || hadActiveWindowToday === true) {
    return 'partial';
  }
  return 'unobserved';
}

/**
 * Combines coverage states across multiple calendar days (week, month, or 7/30/90-day period):
 * - Empty or all `'unobserved'` -> `'unobserved'`
 * - All `'observed'` -> `'observed'`
 * - Any mix of recorded (`'observed'` / `'partial'`) with `'unobserved'` or `'partial'` -> `'partial'`
 */
export function aggregateCoverageStates(
  states: readonly InsightsCoverageState[],
): InsightsCoverageState {
  if (states.length === 0) return 'unobserved';
  let hasObserved = false;
  let hasPartial = false;
  let hasUnobserved = false;
  for (const state of states) {
    if (state === 'observed') hasObserved = true;
    else if (state === 'partial') hasPartial = true;
    else if (state === 'unobserved') hasUnobserved = true;
    else throw new RangeError(`Invalid coverage state: ${String(state)}`);
  }
  if (!hasObserved && !hasPartial) return 'unobserved';
  if (hasObserved && !hasPartial && !hasUnobserved) return 'observed';
  return 'partial';
}

function summarizePointSlice(points: readonly InsightsDailyTrendPoint[]): {
  readonly dayCount: number;
  readonly observedDays: number;
  readonly partialDays: number;
  readonly unobservedDays: number;
  readonly recordedDays: number;
  readonly coverage: InsightsCoverageState;
  readonly value: number | null;
  readonly includesToday: boolean;
} {
  let observedDays = 0;
  let partialDays = 0;
  let unobservedDays = 0;
  let recordedDays = 0;
  let sum = 0;
  let includesToday = false;

  for (const pt of points) {
    if (pt.isToday) includesToday = true;
    if (pt.coverage === 'observed') {
      observedDays++;
    } else if (pt.coverage === 'partial') {
      partialDays++;
    } else {
      unobservedDays++;
    }
    if (pt.value !== null) {
      if (!isNonNegativeSafeInteger(pt.value) || pt.value > Number.MAX_SAFE_INTEGER - sum) {
        throw new RangeError('Daily point value or aggregated sum exceeds safe integer bounds');
      }
      recordedDays++;
      sum += pt.value;
    }
  }

  const coverage: InsightsCoverageState =
    observedDays === 0 && partialDays === 0
      ? 'unobserved'
      : partialDays === 0 && unobservedDays === 0
        ? 'observed'
        : 'partial';

  return {
    dayCount: points.length,
    observedDays,
    partialDays,
    unobservedDays,
    recordedDays,
    coverage,
    value: recordedDays === 0 ? null : sum,
    includesToday,
  };
}

function aggregateDailyPointsByNaturalWeek(
  dailyPoints: readonly InsightsDailyTrendPoint[],
): InsightsWeeklyTrendBucket[] | null {
  if (dailyPoints.length === 0) return [];

  const buckets: InsightsWeeklyTrendBucket[] = [];
  let currentMonday: string | null = null;
  let group: InsightsDailyTrendPoint[] = [];

  const flush = (): boolean => {
    if (group.length === 0 || currentMonday === null) return true;
    if (currentMonday > '9999-12-25') return false;
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const naturalWeekSunday = addCalendarDays(currentMonday, 6);
    const stats = summarizePointSlice(group);
    buckets.push({
      startDate: first.localDate,
      endDate: last.localDate,
      naturalWeekMonday: currentMonday,
      naturalWeekSunday,
      isTruncatedStart: first.localDate > currentMonday,
      isTruncatedEnd: last.localDate < naturalWeekSunday,
      dayCount: stats.dayCount,
      observedDays: stats.observedDays,
      partialDays: stats.partialDays,
      unobservedDays: stats.unobservedDays,
      recordedDays: stats.recordedDays,
      coverage: stats.coverage,
      value: stats.value,
      includesToday: stats.includesToday,
    });
    return true;
  };

  for (const point of dailyPoints) {
    const monday = getNaturalWeekMonday(point.localDate);
    if (currentMonday !== null && monday !== currentMonday) {
      if (!flush()) return null;
      group = [];
    }
    currentMonday = monday;
    group.push(point);
  }
  if (!flush()) return null;

  return buckets;
}

function aggregateDailyPointsByNaturalMonth(
  dailyPoints: readonly InsightsDailyTrendPoint[],
): InsightsMonthlyTrendBucket[] {
  if (dailyPoints.length === 0) return [];

  const buckets: InsightsMonthlyTrendBucket[] = [];
  let currentMonth: string | null = null;
  let group: InsightsDailyTrendPoint[] = [];

  const flush = () => {
    if (group.length === 0 || currentMonth === null) return;
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const nextDayMonth =
      last.localDate === '9999-12-31'
        ? null
        : getNaturalMonthKey(addCalendarDays(last.localDate, 1));
    const stats = summarizePointSlice(group);
    buckets.push({
      monthKey: currentMonth,
      startDate: first.localDate,
      endDate: last.localDate,
      isTruncatedStart: first.localDate !== `${currentMonth}-01`,
      isTruncatedEnd: nextDayMonth === currentMonth,
      dayCount: stats.dayCount,
      observedDays: stats.observedDays,
      partialDays: stats.partialDays,
      unobservedDays: stats.unobservedDays,
      recordedDays: stats.recordedDays,
      coverage: stats.coverage,
      value: stats.value,
      includesToday: stats.includesToday,
    });
  };

  for (const point of dailyPoints) {
    const monthKey = getNaturalMonthKey(point.localDate);
    if (currentMonth !== null && monthKey !== currentMonth) {
      flush();
      group = [];
    }
    currentMonth = monthKey;
    group.push(point);
  }
  flush();

  return buckets;
}

/**
 * Suppresses misleading period-over-period comparisons whenever either period has partial or unobserved coverage
 * (`F08-INSIGHTS.md §3`: "部分覆盖时隐藏易误读的比较值").
 */
export function compareInsightsPeriods(
  current: Pick<InsightsPeriodSummary, 'coverage' | 'total'>,
  previous: Pick<InsightsPeriodSummary, 'coverage' | 'total'>,
): InsightsPeriodComparison {
  if (
    current.coverage !== 'observed' ||
    previous.coverage !== 'observed' ||
    !isNonNegativeSafeInteger(current.total) ||
    !isNonNegativeSafeInteger(previous.total)
  ) {
    return { comparable: false, delta: null, reason: 'incomplete_coverage' };
  }
  return {
    comparable: true,
    delta: current.total - previous.total,
    reason: 'ok',
  };
}

/**
 * Builds a deterministic `7 / 30 / 90`-day trend report (daily points, truncated Monday-start weekly buckets,
 * natural monthly buckets, and period summary) under explicit `(nowMs, timeZone)`:
 * - Validates every input sample strictly (rejects unknown/invalid dates, negative/float/NaN counts,
 *   duplicate dates, and `unobserved` rows carrying fabricated numeric values).
 * - Excludes expired (`< D - 89`), out-of-window (`< window.startDate`), and future (`> D`) samples.
 * - Preserves the tri-state distinction between confirmed `0` (`observed`, `0`), `partial` (`>= 0`),
 *   and missing (`unobserved`, `null`).
 */
export function buildInsightsTrend(params: {
  readonly nowMs: number;
  readonly timeZone: string;
  readonly windowDays: InsightsWindowDays;
  readonly samples: readonly InsightsDailySampleInput[];
  readonly granularity?: InsightsTrendGranularity;
}): InsightsTrendResult<{ readonly report: InsightsTrendReport }> {
  const windowRes = resolveInsightsDateWindow({
    nowMs: params.nowMs,
    timeZone: params.timeZone,
    windowDays: params.windowDays,
  });
  if (!windowRes.ok) {
    return windowRes;
  }
  const { window } = windowRes;

  const granularity = params.granularity ?? window.defaultGranularity;
  if (!VALID_GRANULARITIES.includes(granularity)) {
    return { ok: false, code: 'INVALID_GRANULARITY', reason: 'unsupported_granularity' };
  }

  const seenDates = new Set<string>();
  const inWindowMap = new Map<
    string,
    { readonly coverage: InsightsCoverageState; readonly value: number | null }
  >();
  let inWindowKnownSum = 0;

  for (const sample of params.samples) {
    if (!sample || typeof sample !== 'object' || !isValidLocalDate(sample.localDate)) {
      return { ok: false, code: 'INVALID_LOCAL_DATE', reason: 'malformed_sample_date' };
    }
    if (seenDates.has(sample.localDate)) {
      return { ok: false, code: 'DUPLICATE_SAMPLE_DATE', reason: sample.localDate };
    }
    seenDates.add(sample.localDate);

    if (!isValidInsightsCoverageState(sample.coverage)) {
      return { ok: false, code: 'INVALID_COVERAGE_STATE', reason: 'unknown_coverage_state' };
    }

    let resolvedValue: number | null;
    if (sample.coverage === 'unobserved') {
      if (sample.value !== undefined && sample.value !== null) {
        return {
          ok: false,
          code: 'INCONSISTENT_COVERAGE_VALUE',
          reason: 'unobserved_sample_cannot_carry_numeric_value',
        };
      }
      resolvedValue = null;
    } else if (sample.coverage === 'partial') {
      if (sample.value === undefined || sample.value === null) {
        resolvedValue = null;
      } else if (!isNonNegativeSafeInteger(sample.value)) {
        return {
          ok: false,
          code: 'INVALID_SAMPLE_VALUE',
          reason: 'recorded_sample_requires_non_negative_safe_integer',
        };
      } else {
        resolvedValue = sample.value;
      }
    } else {
      if (sample.value === null) {
        return {
          ok: false,
          code: 'INCONSISTENT_COVERAGE_VALUE',
          reason: 'observed_sample_cannot_carry_null_value',
        };
      }
      const rawValue = sample.value === undefined ? 0 : sample.value;
      if (!isNonNegativeSafeInteger(rawValue)) {
        return {
          ok: false,
          code: 'INVALID_SAMPLE_VALUE',
          reason: 'recorded_sample_requires_non_negative_safe_integer',
        };
      }
      resolvedValue = rawValue;
    }

    if (
      classifyInsightsRetentionDate(sample.localDate, window.todayDate) !== 'retained' ||
      sample.localDate < window.startDate
    ) {
      continue;
    }

    if (resolvedValue !== null) {
      if (resolvedValue > Number.MAX_SAFE_INTEGER - inWindowKnownSum) {
        return {
          ok: false,
          code: 'SAMPLE_SUM_OVERFLOW',
          reason: 'aggregated_total_exceeds_max_safe_integer',
        };
      }
      inWindowKnownSum += resolvedValue;
    }

    inWindowMap.set(sample.localDate, {
      coverage: sample.coverage,
      value: resolvedValue,
    });
  }

  const dailyPoints: InsightsDailyTrendPoint[] = window.dates.map(localDate => {
    const matched = inWindowMap.get(localDate);
    return {
      localDate,
      isoWeekday: getIsoWeekday(localDate),
      coverage: matched?.coverage ?? 'unobserved',
      value: matched ? matched.value : null,
      isToday: localDate === window.todayDate,
    };
  });

  const weeklyBuckets = aggregateDailyPointsByNaturalWeek(dailyPoints);
  if (!weeklyBuckets) {
    return { ok: false, code: 'INVALID_TIMESTAMP', reason: 'window_week_out_of_bounds' };
  }
  const monthlyBuckets = aggregateDailyPointsByNaturalMonth(dailyPoints);
  const sliceSummary = summarizePointSlice(dailyPoints);

  const summary: InsightsPeriodSummary = {
    windowDays: window.windowDays,
    startDate: window.startDate,
    endDate: window.endDate,
    dayCount: sliceSummary.dayCount,
    observedDays: sliceSummary.observedDays,
    partialDays: sliceSummary.partialDays,
    unobservedDays: sliceSummary.unobservedDays,
    recordedDays: sliceSummary.recordedDays,
    coverage: sliceSummary.coverage,
    total: sliceSummary.value,
    canComparePeriod: sliceSummary.coverage === 'observed',
  };

  return {
    ok: true,
    report: {
      window,
      granularity,
      summary,
      dailyPoints,
      weeklyBuckets,
      monthlyBuckets,
    },
  };
}

/**
 * Computes deterministic ratio & one-decimal percentage (`F08-INSIGHTS.md §2–3`, `AC-F08-03`, `AC-F08-07`):
 * - Enforces `0 <= numerator <= denominator` with non-negative safe integers (e.g. `0 <= empty_searches_count <= searches_count`).
 * - When `denominator === 0`, returns `fractionText: '0/0'` and `percentage: null, percentageText: null` ("暂无样本（0/0）").
 * - When `denominator > 0`, rounds to 1 decimal place via exact integer tenths (`1/6 -> 16.7%`, `3/8 -> 37.5%`, `5/8 -> 62.5%`).
 */
export function computeInsightsRate(
  numerator: number,
  denominator: number,
): InsightsTrendResult<{ readonly rate: InsightsRateValue }> {
  if (
    !isNonNegativeSafeInteger(numerator) ||
    !isNonNegativeSafeInteger(denominator) ||
    numerator > denominator
  ) {
    return {
      ok: false,
      code: 'INVALID_RATIO_BOUNDS',
      reason: 'requires_0_lte_numerator_lte_denominator_safe_integers',
    };
  }
  if (denominator === 0) {
    return {
      ok: true,
      rate: {
        hasSample: false,
        numerator: 0,
        denominator: 0,
        fractionText: '0/0',
        percentage: null,
        percentageText: null,
      },
    };
  }
  const tenths = Number(
    (BigInt(numerator) * 2000n + BigInt(denominator)) / (2n * BigInt(denominator)),
  );
  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  return {
    ok: true,
    rate: {
      hasSample: true,
      numerator,
      denominator,
      fractionText: `${numerator}/${denominator}`,
      percentage: tenths / 10,
      percentageText: `${whole}.${frac}%`,
    },
  };
}

/**
 * Computes the fixed 30-day real-time bookmark completion & processed ratios from active (non-deleted)
 * bookmark snapshots (`F08-INSIGHTS.md §3`, `AC-F08-07`, `F08-07`):
 * - Filters `savedAtMs` strictly by local calendar `[D - 29 00:00, D + 1 00:00)` AND `savedAtMs <= nowMs`
 *   (never rolling 720 hours).
 * - Independent of historical `bookmarks_added_count`, pause state, or cleared insights history.
 */
export function computeFixed30DayBookmarkRates(params: {
  readonly bookmarks: readonly Pick<StoredBookmarkRecord, 'savedAtMs' | 'status'>[];
  readonly nowMs: number;
  readonly timeZone: string;
}): InsightsTrendResult<{ readonly summary: InsightsFixed30DayBookmarkSummary }> {
  const rangeRes = resolveFixed30DayLiveRange({
    nowMs: params.nowMs,
    timeZone: params.timeZone,
  });
  if (!rangeRes.ok) {
    return rangeRes;
  }
  const { range } = rangeRes;

  let readCount = 0;
  let archivedCount = 0;
  let unreadCount = 0;

  for (const bm of params.bookmarks) {
    if (
      !bm ||
      typeof bm !== 'object' ||
      !isValidInsightsTimestamp(bm.savedAtMs) ||
      !VALID_BOOKMARK_STATUSES.has(bm.status)
    ) {
      return {
        ok: false,
        code: 'INVALID_BOOKMARK_SNAPSHOT',
        reason: 'malformed_bookmark_status_or_savedAtMs',
      };
    }
    if (!isTimestampInFixed30DayLiveRange(bm.savedAtMs, range)) {
      continue;
    }
    if (bm.status === 'read') readCount++;
    else if (bm.status === 'archived') archivedCount++;
    else unreadCount++;
  }

  const totalActiveCount = readCount + archivedCount + unreadCount;
  const processedCount = readCount + archivedCount;
  const readingRes = computeInsightsRate(readCount, totalActiveCount);
  const processedRes = computeInsightsRate(processedCount, totalActiveCount);
  if (!readingRes.ok) return readingRes;
  if (!processedRes.ok) return processedRes;

  return {
    ok: true,
    summary: {
      range,
      readCount,
      archivedCount,
      unreadCount,
      processedCount,
      totalActiveCount,
      readingCompletionRate: readingRes.rate,
      processedRate: processedRes.rate,
    },
  };
}
