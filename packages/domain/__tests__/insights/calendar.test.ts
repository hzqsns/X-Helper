import { describe, expect, it } from 'vitest';
import {
  addCalendarDays,
  classifyInsightsRetentionDate,
  diffCalendarDays,
  getIsoWeekday,
  getNaturalMonthKey,
  getNaturalWeekMonday,
  getNaturalWeekSunday,
  isLeapYear,
  isTimestampInFixed30DayLiveRange,
  isValidInsightsTimeZone,
  isValidInsightsWindowDays,
  isValidLocalDate,
  pruneInsightsDailyRecords,
  resolveFixed30DayLiveRange,
  resolveInsightsDateWindow,
  resolveInsightsLocalDate,
  resolveInsightsLocalDayBounds,
  validateInsightsTimeZone,
  verifyInsightsBatchLocalDay,
} from '@xh/domain';

describe('F08 local insights calendar, IANA timezone & DST boundaries', () => {
  it('accepts UTC and canonical IANA region identifiers while rejecting offsets, abbreviations, and invalid zones', () => {
    for (const validZone of [
      'UTC',
      'Etc/UTC',
      'Asia/Shanghai',
      'Asia/Tokyo',
      'Asia/Kolkata',
      'Asia/Ho_Chi_Minh',
      'Europe/Kyiv',
      'America/Nuuk',
      'America/New_York',
      'America/Los_Angeles',
      'America/Argentina/Buenos_Aires',
      'America/Havana',
      'Europe/London',
      'Australia/Lord_Howe',
      'Pacific/Auckland',
      'US/Eastern',
    ]) {
      const res = validateInsightsTimeZone(validZone);
      expect(res.ok, `expected ${validZone} to be valid`).toBe(true);
      expect(isValidInsightsTimeZone(validZone)).toBe(true);
    }

    expect(validateInsightsTimeZone('UTC')).toEqual({
      ok: true,
      timeZone: 'UTC',
      canonicalTimeZone: 'UTC',
    });
    expect(validateInsightsTimeZone('Etc/UTC')).toEqual({
      ok: true,
      timeZone: 'Etc/UTC',
      canonicalTimeZone: 'UTC',
    });

    const rejectedOffsets = [
      '+08:00',
      '-05:00',
      '+00:00',
      '-00:00',
      '+08',
      '+0800',
      'Z',
      'z',
      'UTC+8',
      'UTC-5',
      'UTC+08:00',
      'GMT+8',
      'GMT-5',
      'GMT',
      'Etc/GMT',
      'Etc/GMT-8',
      'Etc/GMT+5',
      'Etc/GMT+0',
      'Etc/GMT-0',
      'PST8PDT',
      'EST5EDT',
    ];
    for (const badOffset of rejectedOffsets) {
      const res = validateInsightsTimeZone(badOffset);
      expect(res.ok, `expected offset ${badOffset} to be rejected`).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('INVALID_TIME_ZONE');
        expect(res.reason).toBe('offset_not_allowed');
      }
      expect(isValidInsightsTimeZone(badOffset)).toBe(false);
    }

    for (const badZone of [
      '',
      '   ',
      ' Asia/Shanghai',
      'Asia/Shanghai ',
      'UTC ',
      'EST',
      'HST',
      'CET',
      'Invalid/Zone',
      'Mars/Olympus',
      'Local',
      'System',
      'utc',
      'asia/shanghai',
      null,
      undefined,
      480,
      {},
    ]) {
      expect(isValidInsightsTimeZone(badZone)).toBe(false);
    }
  });

  it('pauses date, window, retention, and batch checks on invalid timezones without falling back to host TZ', () => {
    const fixedNowMs = Date.UTC(2026, 11, 30, 6, 0, 0);
    for (const invalidTz of ['', '+08:00', 'UTC+8', 'Etc/GMT-8', 'Mars/Olympus']) {
      expect(resolveInsightsLocalDate(fixedNowMs, invalidTz)).toMatchObject({
        ok: false,
        code: 'INVALID_TIME_ZONE',
      });
      expect(resolveInsightsLocalDayBounds('2026-12-30', invalidTz)).toMatchObject({
        ok: false,
        code: 'INVALID_TIME_ZONE',
      });
      expect(
        resolveInsightsDateWindow({ nowMs: fixedNowMs, timeZone: invalidTz, windowDays: 30 }),
      ).toMatchObject({
        ok: false,
        code: 'INVALID_TIME_ZONE',
      });
      expect(
        pruneInsightsDailyRecords({
          records: [{ localDate: '2026-12-30' }],
          nowMs: fixedNowMs,
          timeZone: invalidTz,
        }),
      ).toMatchObject({
        ok: false,
        code: 'INVALID_TIME_ZONE',
      });
      expect(resolveFixed30DayLiveRange({ nowMs: fixedNowMs, timeZone: invalidTz })).toMatchObject({
        ok: false,
        code: 'INVALID_TIME_ZONE',
      });
      expect(
        verifyInsightsBatchLocalDay({
          boundLocalDate: '2026-12-30',
          nowMs: fixedNowMs,
          timeZone: invalidTz,
        }),
      ).toMatchObject({
        ok: false,
        code: 'INVALID_TIME_ZONE',
      });
    }
  });

  it('handles leap years, non-leap centuries, cross-year calendar shifts, and ISO weekdays deterministically', () => {
    expect(isLeapYear(2024)).toBe(true);
    expect(isLeapYear(2000)).toBe(true);
    expect(isLeapYear(2025)).toBe(false);
    expect(isLeapYear(1900)).toBe(false);
    expect(isLeapYear(2100)).toBe(false);

    expect(isValidLocalDate('2024-02-29')).toBe(true);
    expect(isValidLocalDate('2000-02-29')).toBe(true);
    expect(isValidLocalDate('1969-12-31')).toBe(true);
    expect(isValidLocalDate('2025-02-29')).toBe(false);
    expect(isValidLocalDate('2100-02-29')).toBe(false);
    expect(isValidLocalDate('2026-04-31')).toBe(false);
    expect(isValidLocalDate('2026-00-10')).toBe(false);
    expect(isValidLocalDate('2026-13-01')).toBe(false);
    expect(isValidLocalDate('2026-1-05')).toBe(false);

    // Leap year vs non-leap year February transition
    expect(addCalendarDays('2024-03-01', -1)).toBe('2024-02-29');
    expect(addCalendarDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addCalendarDays('2025-03-01', -1)).toBe('2025-02-28');
    expect(diffCalendarDays('2024-02-28', '2024-03-01')).toBe(2);
    expect(diffCalendarDays('2025-02-28', '2025-03-01')).toBe(1);

    // Cross-year transition
    expect(addCalendarDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addCalendarDays('2025-12-31', 1)).toBe('2026-01-01');
    expect(diffCalendarDays('2025-12-30', '2026-01-02')).toBe(3);

    // ISO weekday (1 = Monday .. 7 = Sunday) & natural week bounds
    expect(getIsoWeekday('2026-12-28')).toBe(1); // Monday
    expect(getIsoWeekday('2026-12-27')).toBe(7); // Sunday
    expect(getNaturalWeekMonday('2026-12-27')).toBe('2026-12-21');
    expect(getNaturalWeekSunday('2026-12-27')).toBe('2026-12-27');
    expect(getNaturalWeekMonday('2026-01-01')).toBe('2025-12-29');
    expect(getNaturalWeekSunday('2026-01-01')).toBe('2026-01-04');
    expect(getNaturalMonthKey('2026-12-30')).toBe('2026-12');
  });

  it('computes exact two-way DST day boundaries (23h spring-forward, 25h fall-back, 30m offset, and midnight skip)', () => {
    // 1. America/New_York Spring Forward: 2026-03-08 (EST UTC-5 -> EDT UTC-4 at 02:00, 23-hour day)
    const nySpring = resolveInsightsLocalDayBounds('2026-03-08', 'America/New_York');
    expect(nySpring.ok).toBe(true);
    if (nySpring.ok) {
      expect(nySpring.startMs).toBe(Date.UTC(2026, 2, 8, 5, 0, 0, 0));
      expect(nySpring.endMs).toBe(Date.UTC(2026, 2, 9, 4, 0, 0, 0));
      expect(nySpring.durationMs).toBe(23 * 3_600_000);

      expect(resolveInsightsLocalDate(nySpring.startMs - 1, 'America/New_York')).toMatchObject({
        ok: true,
        localDate: '2026-03-07',
      });
      expect(resolveInsightsLocalDate(nySpring.startMs, 'America/New_York')).toMatchObject({
        ok: true,
        localDate: '2026-03-08',
      });
      expect(resolveInsightsLocalDate(nySpring.endMs - 1, 'America/New_York')).toMatchObject({
        ok: true,
        localDate: '2026-03-08',
      });
      expect(resolveInsightsLocalDate(nySpring.endMs, 'America/New_York')).toMatchObject({
        ok: true,
        localDate: '2026-03-09',
      });
    }

    // 2. America/New_York Fall Back: 2026-11-01 (EDT UTC-4 -> EST UTC-5 at 02:00, 25-hour day)
    const nyFall = resolveInsightsLocalDayBounds('2026-11-01', 'America/New_York');
    expect(nyFall.ok).toBe(true);
    if (nyFall.ok) {
      expect(nyFall.startMs).toBe(Date.UTC(2026, 10, 1, 4, 0, 0, 0));
      expect(nyFall.endMs).toBe(Date.UTC(2026, 10, 2, 5, 0, 0, 0));
      expect(nyFall.durationMs).toBe(25 * 3_600_000);

      // First 01:30 (EDT), repeated 01:30 (EST), and 23:30 EST (24.5h after startMs!) all stay in 2026-11-01
      for (const instant of [
        Date.UTC(2026, 10, 1, 5, 30, 0),
        Date.UTC(2026, 10, 1, 6, 30, 0),
        Date.UTC(2026, 10, 2, 4, 30, 0),
      ]) {
        expect(resolveInsightsLocalDate(instant, 'America/New_York')).toMatchObject({
          ok: true,
          localDate: '2026-11-01',
        });
      }
      expect(resolveInsightsLocalDate(nyFall.endMs, 'America/New_York')).toMatchObject({
        ok: true,
        localDate: '2026-11-02',
      });
    }

    // 3. Australia/Lord_Howe 30-minute DST transitions (+11:00 <-> +10:30)
    const lordHoweFall = resolveInsightsLocalDayBounds('2026-04-05', 'Australia/Lord_Howe');
    const lordHoweSpring = resolveInsightsLocalDayBounds('2026-10-04', 'Australia/Lord_Howe');
    expect(lordHoweFall.ok && lordHoweFall.durationMs).toBe(24.5 * 3_600_000);
    expect(lordHoweSpring.ok && lordHoweSpring.durationMs).toBe(23.5 * 3_600_000);

    // 4. America/Havana midnight DST jump (00:00 skipped directly to 01:00 on 2026-03-08)
    const havanaSpring = resolveInsightsLocalDayBounds('2026-03-08', 'America/Havana');
    expect(havanaSpring.ok).toBe(true);
    if (havanaSpring.ok) {
      expect(havanaSpring.durationMs).toBe(23 * 3_600_000);
      expect(resolveInsightsLocalDate(havanaSpring.startMs - 1, 'America/Havana')).toMatchObject({
        ok: true,
        localDate: '2026-03-07',
      });
      expect(resolveInsightsLocalDate(havanaSpring.startMs, 'America/Havana')).toMatchObject({
        ok: true,
        localDate: '2026-03-08',
      });
    }

    // 5. Unix epoch boundary 1970-01-01 in UTC (startMs === 0) and Asia/Shanghai (startMs === -28_800_000)
    const epochUtc = resolveInsightsLocalDayBounds('1970-01-01', 'UTC');
    const epochShanghai = resolveInsightsLocalDayBounds('1970-01-01', 'Asia/Shanghai');
    expect(epochUtc.ok && epochUtc.startMs).toBe(0);
    expect(epochShanghai.ok && epochShanghai.startMs).toBe(-8 * 3_600_000);

    // Rejects fractional / negative / NaN epoch timestamps
    expect(resolveInsightsLocalDate(1234.5, 'UTC')).toMatchObject({
      ok: false,
      code: 'INVALID_TIMESTAMP',
    });
    expect(resolveInsightsLocalDate(-1, 'UTC')).toMatchObject({
      ok: false,
      code: 'INVALID_TIMESTAMP',
    });

    // 6. Common global DST transitions (US West, UK, Central Europe, Australia, New Zealand, Chatham 45m)
    const commonDstCases: ReadonlyArray<readonly [string, string, number]> = [
      ['America/Los_Angeles', '2026-03-08', 23 * 3_600_000],
      ['America/Los_Angeles', '2026-11-01', 25 * 3_600_000],
      ['Europe/London', '2026-03-29', 23 * 3_600_000],
      ['Europe/London', '2026-10-25', 25 * 3_600_000],
      ['Europe/Berlin', '2026-03-29', 23 * 3_600_000],
      ['Europe/Berlin', '2026-10-25', 25 * 3_600_000],
      ['Australia/Sydney', '2026-04-05', 25 * 3_600_000],
      ['Australia/Sydney', '2026-10-04', 23 * 3_600_000],
      ['Pacific/Auckland', '2026-04-05', 25 * 3_600_000],
      ['Pacific/Auckland', '2026-09-27', 23 * 3_600_000],
      ['Pacific/Chatham', '2026-04-05', 25 * 3_600_000],
      ['Pacific/Chatham', '2026-09-27', 23 * 3_600_000],
    ];
    for (const [zone, date, expectedDurationMs] of commonDstCases) {
      const b = resolveInsightsLocalDayBounds(date, zone);
      expect(b.ok, `${zone} ${date}`).toBe(true);
      if (b.ok) {
        expect(b.durationMs).toBe(expectedDurationMs);
        const before = resolveInsightsLocalDate(b.startMs - 1, zone);
        const atStart = resolveInsightsLocalDate(b.startMs, zone);
        const atEndMinus1 = resolveInsightsLocalDate(b.endMs - 1, zone);
        const atEnd = resolveInsightsLocalDate(b.endMs, zone);
        expect(before.ok && before.localDate < date).toBe(true);
        expect(atStart.ok && atStart.localDate).toBe(date);
        expect(atEndMinus1.ok && atEndMinus1.localDate).toBe(date);
        expect(atEnd.ok && atEnd.localDate > date).toBe(true);
      }
    }
  });

  it('returns explicit invalid date/timestamp results for skipped date-line days and 9999/10000+ year boundaries while keeping low-level throwing helpers intact', () => {
    // International Date Line skipped calendar days MUST NOT succeed with 0 duration
    for (const [zone, skippedDate] of [
      ['Pacific/Apia', '2011-12-30'],
      ['Pacific/Fakaofo', '2011-12-30'],
      ['Pacific/Kiritimati', '1994-12-31'],
      ['Pacific/Kwajalein', '1993-08-21'],
    ] as const) {
      expect(resolveInsightsLocalDayBounds(skippedDate, zone)).toEqual({
        ok: false,
        code: 'INVALID_LOCAL_DATE',
        reason: 'nonexistent_local_date_in_time_zone',
      });
    }

    // Neighboring real dates around Pacific/Apia's skipped 2011-12-30 remain exact 24h days
    const apiaBefore = resolveInsightsLocalDayBounds('2011-12-29', 'Pacific/Apia');
    const apiaAfter = resolveInsightsLocalDayBounds('2011-12-31', 'Pacific/Apia');
    expect(apiaBefore).toMatchObject({
      ok: true,
      localDate: '2011-12-29',
      nextLocalDate: '2011-12-31',
      durationMs: 24 * 3_600_000,
    });
    expect(apiaAfter).toMatchObject({
      ok: true,
      localDate: '2011-12-31',
      nextLocalDate: '2012-01-01',
      durationMs: 24 * 3_600_000,
    });
    if (apiaBefore.ok && apiaAfter.ok) {
      expect(apiaBefore.endMs).toBe(apiaAfter.startMs);
    }

    // 9999-12-31 (no representable 4-digit next day) and <1900 return INVALID_LOCAL_DATE without throwing
    for (const zone of ['Pacific/Apia', 'UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      expect(resolveInsightsLocalDayBounds('9999-12-31', zone)).toEqual({
        ok: false,
        code: 'INVALID_LOCAL_DATE',
        reason: 'date_overflow',
      });
      expect(resolveInsightsLocalDayBounds('1899-01-01', zone)).toEqual({
        ok: false,
        code: 'INVALID_LOCAL_DATE',
        reason: 'malformed_or_impossible_date',
      });
      // 9999-12-30 DOES have a representable 4-digit next day (9999-12-31) even when +36h crosses year 10000
      const dec30 = resolveInsightsLocalDayBounds('9999-12-30', zone);
      expect(dec30).toMatchObject({
        ok: true,
        localDate: '9999-12-30',
        nextLocalDate: '9999-12-31',
        durationMs: 24 * 3_600_000,
      });
    }

    // >4-digit year timestamps & 9999-12-31 timestamps lacking a representable next day return INVALID_TIMESTAMP without throwing
    for (const [nowMs, zone] of [
      [Date.UTC(10_000, 0, 1, 0, 0, 0), 'UTC'],
      [8_640_000_000_000_000, 'UTC'],
      [8_640_000_000_000_000, 'Pacific/Apia'],
      [Date.UTC(9999, 11, 31, 20, 0, 0), 'Asia/Shanghai'], // 10000-01-01 04:00 local
    ] as const) {
      expect(resolveInsightsLocalDate(nowMs, zone)).toEqual({
        ok: false,
        code: 'INVALID_TIMESTAMP',
        reason: 'local_year_out_of_range',
      });
      expect(resolveInsightsDateWindow({ nowMs, timeZone: zone, windowDays: 7 })).toEqual({
        ok: false,
        code: 'INVALID_TIMESTAMP',
        reason: 'local_year_out_of_range',
      });
      expect(resolveFixed30DayLiveRange({ nowMs, timeZone: zone })).toEqual({
        ok: false,
        code: 'INVALID_TIMESTAMP',
        reason: 'local_year_out_of_range',
      });
      expect(pruneInsightsDailyRecords({ records: [], nowMs, timeZone: zone })).toEqual({
        ok: false,
        code: 'INVALID_TIMESTAMP',
        reason: 'local_year_out_of_range',
      });
      expect(
        verifyInsightsBatchLocalDay({ boundLocalDate: '9999-12-31', nowMs, timeZone: zone }),
      ).toEqual({
        ok: false,
        code: 'INVALID_TIMESTAMP',
        reason: 'local_year_out_of_range',
      });
    }

    const last4DigitDayMs = Date.UTC(9999, 11, 31, 12, 0, 0);
    expect(resolveInsightsLocalDate(last4DigitDayMs, 'UTC')).toMatchObject({
      ok: true,
      localDate: '9999-12-31',
    });
    expect(
      resolveInsightsDateWindow({ nowMs: last4DigitDayMs, timeZone: 'UTC', windowDays: 7 }),
    ).toEqual({
      ok: false,
      code: 'INVALID_TIMESTAMP',
      reason: 'window_date_out_of_bounds',
    });
    expect(resolveFixed30DayLiveRange({ nowMs: last4DigitDayMs, timeZone: 'UTC' })).toEqual({
      ok: false,
      code: 'INVALID_TIMESTAMP',
      reason: 'window_date_out_of_bounds',
    });

    // classifyInsightsRetentionDate does not underflow/throw near 1900-01-01
    expect(classifyInsightsRetentionDate('1900-01-01', '1900-01-10')).toBe('retained');

    // Low-level throwing calendar utilities preserve RangeError semantics
    expect(() => addCalendarDays('9999-12-31', 1)).toThrow(RangeError);
    expect(() => addCalendarDays('1900-01-01', -1)).toThrow(RangeError);
    expect(() => getNaturalWeekSunday('9999-12-30')).toThrow(RangeError);
  });

  it('resolves the same UTC instant to partition-specific local dates and rejects cross-midnight late batches', () => {
    // 2026-12-31T20:30:00.000Z is New Year 2027-01-01 04:30 in Asia/Shanghai, still 2026-12-31 in UTC & New York
    const crossYearUtcMs = Date.UTC(2026, 11, 31, 20, 30, 0);
    expect(resolveInsightsLocalDate(crossYearUtcMs, 'Asia/Shanghai')).toMatchObject({
      ok: true,
      localDate: '2027-01-01',
    });
    expect(resolveInsightsLocalDate(crossYearUtcMs, 'UTC')).toMatchObject({
      ok: true,
      localDate: '2026-12-31',
    });
    expect(resolveInsightsLocalDate(crossYearUtcMs, 'America/New_York')).toMatchObject({
      ok: true,
      localDate: '2026-12-31',
    });

    // Batch bound to 2026-12-31 arriving at 2027-01-01 00:00:01 Asia/Shanghai is dropped (never backfilled)
    const afterShanghaiMidnightMs = Date.UTC(2026, 11, 31, 16, 0, 1);
    expect(
      verifyInsightsBatchLocalDay({
        boundLocalDate: '2026-12-31',
        nowMs: afterShanghaiMidnightMs,
        timeZone: 'Asia/Shanghai',
      }),
    ).toEqual({
      ok: false,
      code: 'STALE_PAST_DAY',
      reason: 'cross_midnight_late_batch_dropped',
      currentLocalDate: '2027-01-01',
      boundLocalDate: '2026-12-31',
    });

    // Future boundLocalDate ahead of authority clock is rejected
    expect(
      verifyInsightsBatchLocalDay({
        boundLocalDate: '2027-01-02',
        nowMs: afterShanghaiMidnightMs,
        timeZone: 'Asia/Shanghai',
      }),
    ).toEqual({
      ok: false,
      code: 'CLOCK_SKEW_FUTURE_DAY',
      reason: 'bound_date_ahead_of_authority_clock',
      currentLocalDate: '2027-01-01',
      boundLocalDate: '2027-01-02',
    });

    // Matching current local day succeeds
    expect(
      verifyInsightsBatchLocalDay({
        boundLocalDate: '2027-01-01',
        nowMs: afterShanghaiMidnightMs,
        timeZone: 'Asia/Shanghai',
      }),
    ).toMatchObject({
      ok: true,
      localDate: '2027-01-01',
    });
  });

  it('enforces 7/30/90 windows, 90-day retention boundaries (0/6/7/29/30/89/90), and fixed 30-day live range vs rolling 720h', () => {
    expect(isValidInsightsWindowDays(7)).toBe(true);
    expect(isValidInsightsWindowDays(30)).toBe(true);
    expect(isValidInsightsWindowDays(90)).toBe(true);
    expect(isValidInsightsWindowDays(14)).toBe(false);

    // D = 2026-12-30 15:00:00 in Asia/Shanghai (2026-12-30T07:00:00.000Z)
    const nowMs = Date.UTC(2026, 11, 30, 7, 0, 0);
    const todayDate = '2026-12-30';

    const w7 = resolveInsightsDateWindow({ nowMs, timeZone: 'Asia/Shanghai', windowDays: 7 });
    const w30 = resolveInsightsDateWindow({ nowMs, timeZone: 'Asia/Shanghai', windowDays: 30 });
    const w90 = resolveInsightsDateWindow({ nowMs, timeZone: 'Asia/Shanghai', windowDays: 90 });
    expect(w7.ok && w7.window.dates).toHaveLength(7);
    expect(w7.ok && w7.window.startDate).toBe(addCalendarDays(todayDate, -6));
    expect(w7.ok && w7.window.defaultGranularity).toBe('day');

    expect(w30.ok && w30.window.dates).toHaveLength(30);
    expect(w30.ok && w30.window.startDate).toBe(addCalendarDays(todayDate, -29));
    expect(w30.ok && w30.window.defaultGranularity).toBe('day');

    expect(w90.ok && w90.window.dates).toHaveLength(90);
    expect(w90.ok && w90.window.startDate).toBe(addCalendarDays(todayDate, -89));
    expect(w90.ok && w90.window.defaultGranularity).toBe('week');

    // Exact retention classification across 0/6/7/29/30/89/90 days ago + future + invalid
    for (const retainedOffset of [0, 6, 7, 29, 30, 89]) {
      expect(
        classifyInsightsRetentionDate(addCalendarDays(todayDate, -retainedOffset), todayDate),
      ).toBe('retained');
    }
    expect(classifyInsightsRetentionDate(addCalendarDays(todayDate, -90), todayDate)).toBe(
      'expired',
    );
    expect(classifyInsightsRetentionDate(addCalendarDays(todayDate, 1), todayDate)).toBe('future');
    expect(classifyInsightsRetentionDate('2025-02-29', todayDate)).toBe('invalid');

    // Fixed 90-day hard cap: D-90 ('2026-09-29' vs '2026-12-28') is ALWAYS expired, even if extra args are passed at runtime
    expect(classifyInsightsRetentionDate('2026-09-29', '2026-12-28')).toBe('expired');
    expect(classifyInsightsRetentionDate('2026-09-30', '2026-12-28')).toBe('retained');
    const untypedClassify = classifyInsightsRetentionDate as (...args: unknown[]) => unknown;
    expect(untypedClassify('2026-09-29', '2026-12-28', 91)).toBe('expired');

    const pruned = pruneInsightsDailyRecords({
      nowMs,
      timeZone: 'Asia/Shanghai',
      records: [
        { localDate: addCalendarDays(todayDate, -90), tag: 'd90' },
        { localDate: addCalendarDays(todayDate, -89), tag: 'd89' },
        { localDate: addCalendarDays(todayDate, 0), tag: 'd0' },
        { localDate: addCalendarDays(todayDate, 1), tag: 'future' },
        { localDate: '2026-02-30', tag: 'bad' },
      ],
    });
    expect(pruned.ok).toBe(true);
    if (pruned.ok) {
      expect(pruned.retained.map(r => r.tag)).toEqual(['d89', 'd0']);
      expect(pruned.expired.map(r => r.tag)).toEqual(['d90']);
      expect(pruned.future.map(r => r.tag)).toEqual(['future']);
      expect(pruned.invalid.map(r => r.tag)).toEqual(['bad']);
    }

    // F08-07: Fixed 30-day live range [D-29 00:00, D+1 00:00) clipped to <= nowMs (NOT rolling 720h!)
    const liveRes = resolveFixed30DayLiveRange({ nowMs, timeZone: 'Asia/Shanghai' });
    expect(liveRes.ok).toBe(true);
    if (liveRes.ok) {
      const { range } = liveRes;
      // D-30 23:00 Asia/Shanghai is only 29d 16h (< 720h) before D 15:00, yet MUST be excluded!
      const dMinus30At23h = range.startMs - 3_600_000;
      expect(nowMs - dMinus30At23h).toBeLessThan(720 * 3_600_000);
      expect(isTimestampInFixed30DayLiveRange(dMinus30At23h, range)).toBe(false);

      // D-29 00:00 Asia/Shanghai is 29d 15h ago -> exact inclusive lower boundary!
      expect(isTimestampInFixed30DayLiveRange(range.startMs, range)).toBe(true);

      // Also check D-29 00:00 when nowMs is D 23:59 (where elapsed is 719h59m, or across 25h DST fall-back > 720h!)
      const nyNowLate = Date.UTC(2026, 10, 16, 4, 30, 0); // 2026-11-15 23:30 EST (crosses Nov 1 25h DST day!)
      const nyLive = resolveFixed30DayLiveRange({
        nowMs: nyNowLate,
        timeZone: 'America/New_York',
      });
      expect(nyLive.ok).toBe(true);
      if (nyLive.ok) {
        // Elapsed from D-29 00:00 EDT to D 23:30 EST across 25h fall-back day is 720.5 hours (> 720h), still included!
        expect(nyNowLate - nyLive.range.startMs).toBe(720.5 * 3_600_000);
        expect(isTimestampInFixed30DayLiveRange(nyLive.range.startMs, nyLive.range)).toBe(true);
      }

      // Query instant nowMs is included, future timestamp (even 1 ms ahead on same day D, or D+1) is excluded
      expect(isTimestampInFixed30DayLiveRange(nowMs, range)).toBe(true);
      expect(isTimestampInFixed30DayLiveRange(nowMs + 1, range)).toBe(false);
      expect(isTimestampInFixed30DayLiveRange(range.calendarEndMs, range)).toBe(false);
    }
  });
});
