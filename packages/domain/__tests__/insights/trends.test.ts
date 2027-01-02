import { describe, expect, it } from 'vitest';
import * as domain from '@xh/domain';
import {
  addCalendarDays,
  aggregateCoverageStates,
  buildInsightsTrend,
  compareInsightsPeriods,
  computeInsightsRate,
  degradeDayCoverageOnGap,
  isNonNegativeSafeInteger,
  isValidInsightsCoverageState,
  mergeSameDayWriteCoverage,
} from '@xh/domain';
import type { InsightsDailySampleInput } from '@xh/domain';

describe('F08 coverage tri-state, truncated natural weeks (13 vs 14) & trend aggregation', () => {
  it('distinguishes confirmed zero, partial coverage, and unobserved missing days without fabricating zeros', () => {
    expect(isValidInsightsCoverageState('unobserved')).toBe(true);
    expect(isValidInsightsCoverageState('observed')).toBe(true);
    expect(isValidInsightsCoverageState('partial')).toBe(true);
    expect(isValidInsightsCoverageState('unknown')).toBe(false);

    expect(isNonNegativeSafeInteger(0)).toBe(true);
    expect(isNonNegativeSafeInteger(42)).toBe(true);
    expect(isNonNegativeSafeInteger(-1)).toBe(false);
    expect(isNonNegativeSafeInteger(1.5)).toBe(false);
    expect(isNonNegativeSafeInteger(Number.NaN)).toBe(false);

    // Sticky partial on same-day writes (F08-06: subsequent success on same day never clears partial marker)
    expect(mergeSameDayWriteCoverage(undefined, 'observed')).toBe('observed');
    expect(mergeSameDayWriteCoverage('unobserved', 'observed')).toBe('observed');
    expect(mergeSameDayWriteCoverage('observed', 'partial')).toBe('partial');
    expect(mergeSameDayWriteCoverage('partial', 'observed')).toBe('partial');

    // Mid-day pause/resume or isolated collection gap
    expect(degradeDayCoverageOnGap('observed', false)).toBe('partial');
    expect(degradeDayCoverageOnGap('partial', false)).toBe('partial');
    expect(degradeDayCoverageOnGap('unobserved', true)).toBe('partial');
    expect(degradeDayCoverageOnGap(undefined, false)).toBe('unobserved');

    expect(aggregateCoverageStates([])).toBe('unobserved');
    expect(aggregateCoverageStates(['unobserved', 'unobserved'])).toBe('unobserved');
    expect(aggregateCoverageStates(['observed', 'observed'])).toBe('observed');
    expect(aggregateCoverageStates(['observed', 'unobserved'])).toBe('partial');
    expect(aggregateCoverageStates(['observed', 'partial'])).toBe('partial');
    expect(aggregateCoverageStates(['partial', 'unobserved'])).toBe('partial');

    // 7-day trend mixing: missing days, explicit unobserved, observed 0, omitted-value observed (0), partial 0, partial 4
    const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0); // 2026-12-30 UTC
    const res = buildInsightsTrend({
      nowMs,
      timeZone: 'UTC',
      windowDays: 7,
      samples: [
        // 2026-12-24 omitted -> unobserved, null
        { localDate: '2026-12-25', coverage: 'unobserved' },
        { localDate: '2026-12-26', coverage: 'observed', value: 0 },
        { localDate: '2026-12-27', coverage: 'observed' }, // omitted untouched field in observed group -> known 0
        { localDate: '2026-12-28', coverage: 'partial', value: 0 },
        { localDate: '2026-12-29', coverage: 'partial', value: 4 },
        { localDate: '2026-12-30', coverage: 'observed', value: 3 },
      ],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(
        res.report.dailyPoints.map(p => ({
          d: p.localDate,
          c: p.coverage,
          v: p.value,
          today: p.isToday,
        })),
      ).toEqual([
        { d: '2026-12-24', c: 'unobserved', v: null, today: false },
        { d: '2026-12-25', c: 'unobserved', v: null, today: false },
        { d: '2026-12-26', c: 'observed', v: 0, today: false },
        { d: '2026-12-27', c: 'observed', v: 0, today: false },
        { d: '2026-12-28', c: 'partial', v: 0, today: false },
        { d: '2026-12-29', c: 'partial', v: 4, today: false },
        { d: '2026-12-30', c: 'observed', v: 3, today: true },
      ]);
      expect(res.report.summary).toMatchObject({
        dayCount: 7,
        observedDays: 3,
        partialDays: 2,
        unobservedDays: 2,
        recordedDays: 5,
        coverage: 'partial',
        total: 7,
        canComparePeriod: false,
      });
    }

    // Entire window unobserved -> summary.total MUST be null (never fabricated 0!)
    const emptyRes = buildInsightsTrend({
      nowMs,
      timeZone: 'UTC',
      windowDays: 7,
      samples: [],
    });
    expect(emptyRes.ok).toBe(true);
    if (emptyRes.ok) {
      expect(emptyRes.report.summary.coverage).toBe('unobserved');
      expect(emptyRes.report.summary.total).toBeNull();
      expect(emptyRes.report.dailyPoints.every(p => p.value === null)).toBe(true);
    }
  });

  it('rejects malformed, negative, fractional, duplicate, or fabricated-unobserved samples (AC-F08-01)', () => {
    const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);

    // Unobserved sample attempting to carry numeric 0 or positive count is rejected
    expect(
      buildInsightsTrend({
        nowMs,
        timeZone: 'UTC',
        windowDays: 7,
        samples: [{ localDate: '2026-12-30', coverage: 'unobserved', value: 0 }],
      }),
    ).toMatchObject({ ok: false, code: 'INCONSISTENT_COVERAGE_VALUE' });

    // Negative & fractional counts rejected
    for (const badVal of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        buildInsightsTrend({
          nowMs,
          timeZone: 'UTC',
          windowDays: 7,
          samples: [{ localDate: '2026-12-30', coverage: 'observed', value: badVal }],
        }),
      ).toMatchObject({ ok: false, code: 'INVALID_SAMPLE_VALUE' });
    }

    // Duplicate date rejected
    expect(
      buildInsightsTrend({
        nowMs,
        timeZone: 'UTC',
        windowDays: 7,
        samples: [
          { localDate: '2026-12-30', coverage: 'observed', value: 1 },
          { localDate: '2026-12-30', coverage: 'observed', value: 2 },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'DUPLICATE_SAMPLE_DATE' });

    // Impossible calendar date rejected
    expect(
      buildInsightsTrend({
        nowMs,
        timeZone: 'UTC',
        windowDays: 7,
        samples: [{ localDate: '2025-02-29', coverage: 'observed', value: 1 }],
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_LOCAL_DATE' });
  });

  it('aggregates 90-day windows into 13 weeks when ending on Sunday and 14 weeks when ending on Monday with clipped boundaries (F08-09)', () => {
    // Group A: End day = Sunday 2026-12-27 -> 90 days [2026-09-29 (Tue) .. 2026-12-27 (Sun)] => 13 weeks (6 + 11*7 + 7)
    const sundayEndNowMs = Date.UTC(2026, 11, 27, 15, 0, 0);
    const sundaySamples: InsightsDailySampleInput[] = [];

    // Week 2 [2026-10-05..2026-10-11]: all 7 days confirmed zero -> observed, value: 0
    for (let i = 0; i < 7; i++) {
      sundaySamples.push({
        localDate: addCalendarDays('2026-10-05', i),
        coverage: 'observed',
        value: 0,
      });
    }
    // Week 3 [2026-10-12..2026-10-18]: whole week missing -> unobserved, value: null (no entries added)
    // Week 4 [2026-10-19..2026-10-25]: non-zero partial day (4) + 6 observed zeros -> partial, value: 4
    sundaySamples.push({ localDate: '2026-10-19', coverage: 'partial', value: 4 });
    for (let i = 1; i < 7; i++) {
      sundaySamples.push({
        localDate: addCalendarDays('2026-10-19', i),
        coverage: 'observed',
        value: 0,
      });
    }
    // Week 5 [2026-10-26..2026-11-01]: 2 observed zeros + 5 missing days -> partial, value: 0 (NOT confirmed full-week 0!)
    sundaySamples.push({ localDate: '2026-10-26', coverage: 'observed', value: 0 });
    sundaySamples.push({ localDate: '2026-10-27', coverage: 'observed', value: 0 });
    // Week 13 [2026-12-21..2026-12-27]: all 7 days observed, total = 10
    for (let i = 0; i < 7; i++) {
      sundaySamples.push({
        localDate: addCalendarDays('2026-12-21', i),
        coverage: 'observed',
        value: i === 6 ? 4 : 1,
      });
    }

    const sundayRes = buildInsightsTrend({
      nowMs: sundayEndNowMs,
      timeZone: 'UTC',
      windowDays: 90,
      samples: sundaySamples,
    });
    expect(sundayRes.ok).toBe(true);
    if (sundayRes.ok) {
      const weeks = sundayRes.report.weeklyBuckets;
      expect(sundayRes.report.granularity).toBe('week');
      expect(weeks).toHaveLength(13);
      expect(weeks.map(w => w.dayCount)).toEqual([6, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7]);
      expect(weeks.reduce((acc, w) => acc + w.dayCount, 0)).toBe(90);

      // Boundary weeks never cross outside [window.startDate, window.endDate]
      expect(weeks[0]).toMatchObject({
        startDate: '2026-09-29',
        endDate: '2026-10-04',
        naturalWeekMonday: '2026-09-28',
        naturalWeekSunday: '2026-10-04',
        isTruncatedStart: true,
        isTruncatedEnd: false,
        dayCount: 6,
        coverage: 'unobserved',
        value: null,
      });
      expect(weeks[1]).toMatchObject({
        startDate: '2026-10-05',
        endDate: '2026-10-11',
        coverage: 'observed',
        value: 0,
      });
      expect(weeks[2]).toMatchObject({
        startDate: '2026-10-12',
        endDate: '2026-10-18',
        coverage: 'unobserved',
        value: null,
      });
      expect(weeks[3]).toMatchObject({
        startDate: '2026-10-19',
        endDate: '2026-10-25',
        coverage: 'partial',
        value: 4,
      });
      expect(weeks[4]).toMatchObject({
        startDate: '2026-10-26',
        endDate: '2026-11-01',
        coverage: 'partial',
        value: 0,
      });
      expect(weeks[12]).toMatchObject({
        startDate: '2026-12-21',
        endDate: '2026-12-27',
        isTruncatedStart: false,
        isTruncatedEnd: false,
        dayCount: 7,
        coverage: 'observed',
        value: 10,
        includesToday: true,
      });

      // Table & chart consistency: sum of non-null weekly values === sum of non-null daily values === summary.total
      const weeklySum = weeks.reduce((acc, w) => acc + (w.value ?? 0), 0);
      const dailySum = sundayRes.report.dailyPoints.reduce((acc, d) => acc + (d.value ?? 0), 0);
      expect(weeklySum).toBe(14);
      expect(dailySum).toBe(14);
      expect(sundayRes.report.summary.total).toBe(14);
    }

    // Group B: End day = Monday 2026-12-28 -> 90 days [2026-09-30 (Wed) .. 2026-12-28 (Mon)] => 14 weeks (5 + 12*7 + 1)
    const mondayEndNowMs = Date.UTC(2026, 11, 28, 15, 0, 0);
    const mondayRes = buildInsightsTrend({
      nowMs: mondayEndNowMs,
      timeZone: 'UTC',
      windowDays: 90,
      samples: [
        ...sundaySamples,
        { localDate: '2026-12-28', coverage: 'observed', value: 5 },
      ],
    });
    expect(mondayRes.ok).toBe(true);
    if (mondayRes.ok) {
      const weeks = mondayRes.report.weeklyBuckets;
      expect(weeks).toHaveLength(14);
      expect(weeks.map(w => w.dayCount)).toEqual([5, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 1]);
      expect(weeks.reduce((acc, w) => acc + w.dayCount, 0)).toBe(90);

      expect(weeks[0]).toMatchObject({
        startDate: '2026-09-30',
        endDate: '2026-10-04',
        naturalWeekMonday: '2026-09-28',
        naturalWeekSunday: '2026-10-04',
        isTruncatedStart: true,
        isTruncatedEnd: false,
        dayCount: 5,
      });
      // Trailing 1-day Monday bucket does not bleed into Tuesday..Sunday future days!
      expect(weeks[13]).toMatchObject({
        startDate: '2026-12-28',
        endDate: '2026-12-28',
        naturalWeekMonday: '2026-12-28',
        naturalWeekSunday: '2027-01-03',
        isTruncatedStart: false,
        isTruncatedEnd: true,
        dayCount: 1,
        coverage: 'observed',
        value: 5,
        includesToday: true,
      });
      expect(mondayRes.report.summary.total).toBe(19);
    }
  });

  it('keeps cross-year natural weeks intact across New Year and aggregates natural months accurately', () => {
    // 2026-01-03 (Sat), 7-day window [2025-12-28 (Sun) .. 2026-01-03 (Sat)]
    const nowMs = Date.UTC(2026, 0, 3, 10, 0, 0);
    const res = buildInsightsTrend({
      nowMs,
      timeZone: 'UTC',
      windowDays: 7,
      samples: [
        { localDate: '2025-12-31', coverage: 'observed', value: 2 },
        { localDate: '2026-01-01', coverage: 'observed', value: 3 },
      ],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      // Cross-year Monday 2025-12-29 .. Saturday 2026-01-03 stays ONE natural week (not split at Jan 1!)
      expect(res.report.weeklyBuckets).toHaveLength(2);
      expect(res.report.weeklyBuckets[0]).toMatchObject({
        startDate: '2025-12-28',
        endDate: '2025-12-28',
        dayCount: 1,
        coverage: 'unobserved',
        value: null,
      });
      expect(res.report.weeklyBuckets[1]).toMatchObject({
        startDate: '2025-12-29',
        endDate: '2026-01-03',
        dayCount: 6,
        coverage: 'partial',
        value: 5,
      });

      // Natural months split cleanly at 2025-12 vs 2026-01
      expect(res.report.monthlyBuckets).toEqual([
        {
          monthKey: '2025-12',
          startDate: '2025-12-28',
          endDate: '2025-12-31',
          isTruncatedStart: true,
          isTruncatedEnd: false,
          dayCount: 4,
          observedDays: 1,
          partialDays: 0,
          unobservedDays: 3,
          recordedDays: 1,
          coverage: 'partial',
          value: 2,
          includesToday: false,
        },
        {
          monthKey: '2026-01',
          startDate: '2026-01-01',
          endDate: '2026-01-03',
          isTruncatedStart: false,
          isTruncatedEnd: true,
          dayCount: 3,
          observedDays: 1,
          partialDays: 0,
          unobservedDays: 2,
          recordedDays: 1,
          coverage: 'partial',
          value: 3,
          includesToday: true,
        },
      ]);
    }
  });

  it('suppresses period comparisons under partial/unobserved coverage and formats ratios deterministically', () => {
    expect(
      compareInsightsPeriods(
        { coverage: 'observed', total: 18 },
        { coverage: 'observed', total: 12 },
      ),
    ).toEqual({ comparable: true, delta: 6, reason: 'ok' });

    expect(
      compareInsightsPeriods(
        { coverage: 'partial', total: 18 },
        { coverage: 'observed', total: 12 },
      ),
    ).toEqual({ comparable: false, delta: null, reason: 'incomplete_coverage' });

    expect(
      compareInsightsPeriods(
        { coverage: 'observed', total: 18 },
        { coverage: 'unobserved', total: null },
      ),
    ).toEqual({ comparable: false, delta: null, reason: 'incomplete_coverage' });

    // AC-F08-07 & AC-F08-03 exact ratios: 0/0 (no percentage), 1/6 (16.7%), 3/8 (37.5%), 5/8 (62.5%)
    expect(computeInsightsRate(0, 0)).toEqual({
      ok: true,
      rate: {
        hasSample: false,
        numerator: 0,
        denominator: 0,
        fractionText: '0/0',
        percentage: null,
        percentageText: null,
      },
    });
    expect(computeInsightsRate(1, 6)).toEqual({
      ok: true,
      rate: {
        hasSample: true,
        numerator: 1,
        denominator: 6,
        fractionText: '1/6',
        percentage: 16.7,
        percentageText: '16.7%',
      },
    });
    expect(computeInsightsRate(3, 8)).toEqual({
      ok: true,
      rate: {
        hasSample: true,
        numerator: 3,
        denominator: 8,
        fractionText: '3/8',
        percentage: 37.5,
        percentageText: '37.5%',
      },
    });
    expect(computeInsightsRate(5, 8)).toEqual({
      ok: true,
      rate: {
        hasSample: true,
        numerator: 5,
        denominator: 8,
        fractionText: '5/8',
        percentage: 62.5,
        percentageText: '62.5%',
      },
    });

    // Rejects empty_searches_count > searches_count (7 > 6) and negatives
    expect(computeInsightsRate(7, 6)).toMatchObject({ ok: false, code: 'INVALID_RATIO_BOUNDS' });
    expect(computeInsightsRate(-1, 6)).toMatchObject({ ok: false, code: 'INVALID_RATIO_BOUNDS' });

    // Week/month helpers are internal; sparse weekly samples (Mon 12-21 + Wed 12-23, missing Tue 12-22)
    // go through buildInsightsTrend and MUST report week coverage 'partial' (never 'observed')
    expect('aggregateDailyPointsByNaturalWeek' in domain).toBe(false);
    expect('aggregateDailyPointsByNaturalMonth' in domain).toBe(false);

    const wedNowMs = Date.UTC(2026, 11, 23, 12, 0, 0); // Wed 2026-12-23
    const sparseWeekRes = buildInsightsTrend({
      nowMs: wedNowMs,
      timeZone: 'UTC',
      windowDays: 7,
      samples: [
        { localDate: '2026-12-21', coverage: 'observed', value: 2 },
        { localDate: '2026-12-23', coverage: 'observed', value: 3 },
      ],
    });
    expect(sparseWeekRes.ok).toBe(true);
    if (sparseWeekRes.ok) {
      expect(sparseWeekRes.report.weeklyBuckets[1]).toEqual({
        startDate: '2026-12-21',
        endDate: '2026-12-23',
        naturalWeekMonday: '2026-12-21',
        naturalWeekSunday: '2026-12-27',
        isTruncatedStart: false,
        isTruncatedEnd: true,
        dayCount: 3,
        observedDays: 2,
        partialDays: 0,
        unobservedDays: 1,
        recordedDays: 2,
        coverage: 'partial',
        value: 5,
        includesToday: true,
      });
      // Report never exposes out-of-window / expired date lists
      expect('excludedExpiredDates' in sparseWeekRes.report).toBe(false);
      expect('excludedPriorRetainedDates' in sparseWeekRes.report).toBe(false);
      expect('excludedFutureDates' in sparseWeekRes.report).toBe(false);
    }
  });

  it('preserves partial gap with null across daily, weekly, monthly, and total when value is omitted, while keeping explicit 0/4 and summing only known values (F08-INSIGHTS §4.1 L89, L171)', () => {
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0); // UTC 2026-12-28 (Monday)

    // 1. Gap-only partial on today without value (and explicit null) -> coverage: 'partial', value/total: null everywhere
    for (const gapSample of [
      { localDate: '2026-12-28', coverage: 'partial' as const },
      { localDate: '2026-12-28', coverage: 'partial' as const, value: null },
    ]) {
      const gapOnly = buildInsightsTrend({
        nowMs,
        timeZone: 'UTC',
        windowDays: 7,
        samples: [gapSample],
      });
      expect(gapOnly.ok).toBe(true);
      if (gapOnly.ok) {
        const todayPt = gapOnly.report.dailyPoints[6];
        expect(todayPt).toMatchObject({
          localDate: '2026-12-28',
          coverage: 'partial',
          value: null,
          isToday: true,
        });
        expect(gapOnly.report.weeklyBuckets).toHaveLength(2);
        expect(gapOnly.report.weeklyBuckets[0]).toMatchObject({
          startDate: '2026-12-22',
          endDate: '2026-12-27',
          coverage: 'unobserved',
          value: null,
        });
        expect(gapOnly.report.weeklyBuckets[1]).toMatchObject({
          startDate: '2026-12-28',
          endDate: '2026-12-28',
          coverage: 'partial',
          partialDays: 1,
          recordedDays: 0,
          value: null,
        });
        expect(gapOnly.report.monthlyBuckets[0]).toMatchObject({
          monthKey: '2026-12',
          coverage: 'partial',
          partialDays: 1,
          recordedDays: 0,
          value: null,
        });
        expect(gapOnly.report.summary).toMatchObject({
          coverage: 'partial',
          partialDays: 1,
          unobservedDays: 6,
          recordedDays: 0,
          total: null,
          canComparePeriod: false,
        });
      }
    }

    // 2. Explicit partial 0 and explicit partial 4 are preserved accurately
    for (const explicitVal of [0, 4] as const) {
      const withExplicit = buildInsightsTrend({
        nowMs,
        timeZone: 'UTC',
        windowDays: 7,
        samples: [{ localDate: '2026-12-28', coverage: 'partial', value: explicitVal }],
      });
      expect(withExplicit.ok).toBe(true);
      if (withExplicit.ok) {
        expect(withExplicit.report.dailyPoints[6]?.value).toBe(explicitVal);
        expect(withExplicit.report.weeklyBuckets[1]?.value).toBe(explicitVal);
        expect(withExplicit.report.monthlyBuckets[0]?.value).toBe(explicitVal);
        expect(withExplicit.report.summary.total).toBe(explicitVal);
        expect(withExplicit.report.summary.coverage).toBe('partial');
      }
    }

    // 3. Mixed known counts (4, 0) + gap-only partial (no value) sums ONLY known values
    const mixed = buildInsightsTrend({
      nowMs,
      timeZone: 'UTC',
      windowDays: 7,
      samples: [
        { localDate: '2026-12-23', coverage: 'partial' },
        { localDate: '2026-12-24', coverage: 'partial', value: 4 },
        { localDate: '2026-12-25', coverage: 'partial', value: 0 },
        { localDate: '2026-12-28', coverage: 'partial' },
      ],
    });
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.report.weeklyBuckets[0]).toMatchObject({
        startDate: '2026-12-22',
        endDate: '2026-12-27',
        coverage: 'partial',
        partialDays: 3,
        recordedDays: 2,
        value: 4,
      });
      expect(mixed.report.weeklyBuckets[1]).toMatchObject({
        startDate: '2026-12-28',
        endDate: '2026-12-28',
        coverage: 'partial',
        partialDays: 1,
        recordedDays: 0,
        value: null,
      });
      expect(mixed.report.monthlyBuckets[0]).toMatchObject({
        coverage: 'partial',
        partialDays: 4,
        recordedDays: 2,
        value: 4,
      });
      expect(mixed.report.summary).toMatchObject({
        coverage: 'partial',
        partialDays: 4,
        recordedDays: 2,
        total: 4,
      });
    }

    // Full 'observed' with explicit null is rejected as inconsistent
    expect(
      buildInsightsTrend({
        nowMs,
        timeZone: 'UTC',
        windowDays: 7,
        samples: [{ localDate: '2026-12-28', coverage: 'observed', value: null }],
      }),
    ).toMatchObject({ ok: false, code: 'INCONSISTENT_COVERAGE_VALUE' });
  });

  it('rejects safe-integer addition overflow (MAX_SAFE_INTEGER + 2) before aggregation while allowing exact MAX_SAFE_INTEGER', () => {
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);

    // Overflowing pair MAX_SAFE_INTEGER + 2 is rejected before aggregation
    expect(
      buildInsightsTrend({
        nowMs,
        timeZone: 'UTC',
        windowDays: 7,
        samples: [
          { localDate: '2026-12-27', coverage: 'observed', value: Number.MAX_SAFE_INTEGER },
          { localDate: '2026-12-28', coverage: 'observed', value: 2 },
        ],
      }),
    ).toEqual({
      ok: false,
      code: 'SAMPLE_SUM_OVERFLOW',
      reason: 'aggregated_total_exceeds_max_safe_integer',
    });

    // Exact MAX_SAFE_INTEGER boundary ((MAX_SAFE_INTEGER - 2) + 2) succeeds with a safe integer
    const exactBoundary = buildInsightsTrend({
      nowMs,
      timeZone: 'UTC',
      windowDays: 7,
      samples: [
        { localDate: '2026-12-26', coverage: 'partial' },
        { localDate: '2026-12-27', coverage: 'observed', value: Number.MAX_SAFE_INTEGER - 2 },
        { localDate: '2026-12-28', coverage: 'observed', value: 2 },
      ],
    });
    expect(exactBoundary.ok).toBe(true);
    if (exactBoundary.ok) {
      expect(exactBoundary.report.summary.total).toBe(Number.MAX_SAFE_INTEGER);
      expect(Number.isSafeInteger(exactBoundary.report.summary.total)).toBe(true);
    }

    // Large safe integers in computeInsightsRate do not overflow intermediate * 1000 multiplication
    expect(computeInsightsRate(Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER)).toEqual({
      ok: true,
      rate: {
        hasSample: true,
        numerator: Number.MAX_SAFE_INTEGER - 1,
        denominator: Number.MAX_SAFE_INTEGER,
        fractionText: `${Number.MAX_SAFE_INTEGER - 1}/${Number.MAX_SAFE_INTEGER}`,
        percentage: 100,
        percentageText: '100.0%',
      },
    });

    // Extreme year boundaries (9999-12-30/31 and >4-digit years) return INVALID_TIMESTAMP instead of throwing
    for (const edgeNowMs of [
      Date.UTC(9999, 11, 30, 12, 0, 0),
      Date.UTC(9999, 11, 31, 12, 0, 0),
      Date.UTC(10_000, 0, 1, 0, 0, 0),
      8_640_000_000_000_000,
    ]) {
      expect(
        buildInsightsTrend({
          nowMs: edgeNowMs,
          timeZone: 'UTC',
          windowDays: 7,
          samples: [],
        }),
      ).toMatchObject({ ok: false, code: 'INVALID_TIMESTAMP' });
    }
  });
});
