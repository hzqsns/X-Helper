export const INSIGHTS_WINDOW_OPTIONS = [7, 30, 90] as const;
export type InsightsWindowDays = (typeof INSIGHTS_WINDOW_OPTIONS)[number];

export const INSIGHTS_RETENTION_DAYS = 90;
export const INSIGHTS_LIVE_BOOKMARK_DAYS = 30;

export type InsightsTrendGranularity = 'day' | 'week' | 'month';

export type InsightsTimeZoneErrorReason =
  | 'empty'
  | 'whitespace'
  | 'offset_not_allowed'
  | 'unrecognized_iana';

export type InsightsTimeZoneValidationResult =
  | {
      readonly ok: true;
      readonly timeZone: string;
      readonly canonicalTimeZone: string;
    }
  | {
      readonly ok: false;
      readonly code: 'INVALID_TIME_ZONE';
      readonly reason: InsightsTimeZoneErrorReason;
    };

export type InsightsCalendarErrorCode =
  | 'INVALID_TIME_ZONE'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_LOCAL_DATE'
  | 'INVALID_WINDOW_DAYS';

export type InsightsCalendarResult<
  T,
  E extends InsightsCalendarErrorCode = InsightsCalendarErrorCode,
> =
  | ({ readonly ok: true } & T)
  | {
      readonly ok: false;
      readonly code: E;
      readonly reason: string;
    };

export type InsightsRetentionStatus = 'retained' | 'expired' | 'future' | 'invalid';

export interface InsightsLocalDayBounds {
  readonly localDate: string;
  readonly nextLocalDate: string;
  readonly timeZone: string;
  readonly canonicalTimeZone: string;
  /** Inclusive epoch ms at local start of `localDate`. */
  readonly startMs: number;
  /** Exclusive epoch ms at local start of `nextLocalDate`. */
  readonly endMs: number;
  /** Actual elapsed ms of this local day (e.g. 23h/24h/25h across DST). */
  readonly durationMs: number;
}

export interface InsightsDateWindow {
  readonly windowDays: InsightsWindowDays;
  readonly timeZone: string;
  readonly canonicalTimeZone: string;
  readonly nowMs: number;
  /** Partition-local calendar date `YYYY-MM-DD` of `nowMs`. */
  readonly todayDate: string;
  /** Inclusive start date `YYYY-MM-DD` (`todayDate - (windowDays - 1)`). */
  readonly startDate: string;
  /** Inclusive end date `YYYY-MM-DD` (`todayDate`). */
  readonly endDate: string;
  /** Exclusive end date `YYYY-MM-DD` (`todayDate + 1`). */
  readonly exclusiveEndDate: string;
  /** Inclusive epoch ms at local start of `startDate`. */
  readonly startMs: number;
  /** Exclusive epoch ms at local start of `exclusiveEndDate`. */
  readonly endMs: number;
  /** Ordered calendar dates from `startDate` through `endDate` (length === `windowDays`). */
  readonly dates: readonly string[];
  readonly defaultGranularity: 'day' | 'week';
  /** Today is always a partial in-progress calendar day ("截至当前"). */
  readonly todayInProgress: true;
}

export interface InsightsFixed30DayLiveRange {
  readonly windowDays: typeof INSIGHTS_LIVE_BOOKMARK_DAYS;
  readonly timeZone: string;
  readonly canonicalTimeZone: string;
  readonly nowMs: number;
  readonly todayDate: string;
  /** Inclusive start date `D - 29` (`YYYY-MM-DD`). */
  readonly startDate: string;
  /** Inclusive end date `D` (`YYYY-MM-DD`). */
  readonly endDate: string;
  /** Exclusive calendar end date `D + 1` (`YYYY-MM-DD`). */
  readonly exclusiveEndDate: string;
  /** Inclusive start epoch ms at local midnight `D - 29 00:00`. */
  readonly startMs: number;
  /** Exclusive calendar end epoch ms at local midnight `D + 1 00:00`. */
  readonly calendarEndMs: number;
  /** Inclusive upper timestamp cutoff (`nowMs`, which satisfies `startMs <= nowMs < calendarEndMs`). */
  readonly maxSavedAtMs: number;
}

export interface InsightsPrunedRecords<T extends { readonly localDate: string }> {
  readonly todayDate: string;
  readonly retentionStartDate: string;
  readonly retained: readonly T[];
  readonly expired: readonly T[];
  readonly future: readonly T[];
  readonly invalid: readonly T[];
}

export type InsightsBatchDayAlignmentResult =
  | {
      readonly ok: true;
      readonly localDate: string;
      readonly timeZone: string;
      readonly canonicalTimeZone: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'INVALID_TIME_ZONE'
        | 'INVALID_TIMESTAMP'
        | 'INVALID_LOCAL_DATE'
        | 'STALE_PAST_DAY'
        | 'CLOCK_SKEW_FUTURE_DAY';
      readonly reason: string;
      readonly currentLocalDate?: string;
      readonly boundLocalDate?: string;
    };

const DAY_MS = 86_400_000;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MAX_TIME_ZONE_LEN = 64;

const SUPPORTED_IANA_TIME_ZONES: ReadonlySet<string> = new Set(
  Intl.supportedValuesOf('timeZone'),
);

// Strictly canonical regional IANA syntax (`Area/Location[/Sublocation]`), uppercase area initial,
// letters/underscores/hyphens only (no digits or `+`, blocking fixed offsets and POSIX `EST5EDT`/`Etc/GMT-8`).
const REGIONAL_IANA_PATTERN = /^[A-Z][A-Za-z_]*(?:\/[A-Za-z_][A-Za-z_-]*)+$/;

const OFFSET_LIKE_PATTERN =
  /^(?:[+-]\d|[Zz]$|(?:UTC|GMT)\s*[+-]|Etc\/GMT(?:[+-]\d+)?$|(?:EST|CST|MST|PST)\d)/i;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

interface LocalDateTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly ymd: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly localDate: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function formatYmd(year: number, month: number, day: number): string {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

function getFormatter(canonicalOrValidTimeZone: string): Intl.DateTimeFormat {
  let cached = formatterCache.get(canonicalOrValidTimeZone);
  if (!cached) {
    cached = new Intl.DateTimeFormat('en-CA', {
      timeZone: canonicalOrValidTimeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(canonicalOrValidTimeZone, cached);
  }
  return cached;
}

function extractLocalParts(timestampMs: number, validTimeZone: string): LocalDateTimeParts {
  const parts = getFormatter(validTimeZone).formatToParts(new Date(timestampMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value);
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
      default:
        break;
    }
  }
  if (hour === 24) {
    hour = 0;
  }
  return {
    year,
    month,
    day,
    ymd: year * 10_000 + month * 100 + day,
    hour,
    minute,
    second,
    localDate: formatYmd(year, month, day),
  };
}

function parseValidatedYmd(localDate: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function tryShiftValidatedYmd(
  parsed: { year: number; month: number; day: number },
  deltaDays: number,
): { year: number; month: number; day: number; localDate: string } | null {
  if (!Number.isSafeInteger(deltaDays)) return null;
  const shifted = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + deltaDays));
  const year = shifted.getUTCFullYear();
  if (!Number.isFinite(shifted.getTime()) || year < 1900 || year > 9999) {
    return null;
  }
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  return { year, month, day, localDate: formatYmd(year, month, day) };
}

export function isValidInsightsTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_EPOCH_MS
  );
}

/**
 * Validates partition `insightsTimeZone` (`F08-INSIGHTS.md §3`):
 * - Accepts non-empty, trimmed IANA region identifiers consistently supported by V8/ICU, plus `UTC` / `Etc/UTC`.
 * - Strictly rejects `undefined`/`null`, whitespace-padded strings, pure offsets (`+08:00`, `-05:00`, `Z`, `UTC+8`,
 *   `GMT+8`, `Etc/GMT-8`), bare legacy abbreviations (`EST`, `GMT`, `PST8PDT`), and unknown zone names.
 * - Never falls back to the host OS timezone.
 */
export function validateInsightsTimeZone(timeZone: unknown): InsightsTimeZoneValidationResult {
  if (typeof timeZone !== 'string' || timeZone.length === 0) {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: 'empty' };
  }
  if (timeZone.trim() !== timeZone) {
    return {
      ok: false,
      code: 'INVALID_TIME_ZONE',
      reason: timeZone.trim().length === 0 ? 'empty' : 'whitespace',
    };
  }
  if (timeZone.length > MAX_TIME_ZONE_LEN) {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: 'unrecognized_iana' };
  }
  if (OFFSET_LIKE_PATTERN.test(timeZone) || timeZone === 'GMT') {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: 'offset_not_allowed' };
  }
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return { ok: true, timeZone, canonicalTimeZone: 'UTC' };
  }
  if (!REGIONAL_IANA_PATTERN.test(timeZone) || timeZone.startsWith('Etc/')) {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: 'unrecognized_iana' };
  }
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
    if (!SUPPORTED_IANA_TIME_ZONES.has(resolved)) {
      return { ok: false, code: 'INVALID_TIME_ZONE', reason: 'unrecognized_iana' };
    }
    return { ok: true, timeZone, canonicalTimeZone: resolved };
  } catch {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: 'unrecognized_iana' };
  }
}

export function isValidInsightsTimeZone(timeZone: unknown): timeZone is string {
  return validateInsightsTimeZone(timeZone).ok;
}

export function isValidInsightsWindowDays(value: unknown): value is InsightsWindowDays {
  return (
    typeof value === 'number' &&
    (INSIGHTS_WINDOW_OPTIONS as readonly number[]).includes(value)
  );
}

export function isLeapYear(year: number): boolean {
  return (
    typeof year === 'number' &&
    Number.isSafeInteger(year) &&
    year >= 1 &&
    ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)
  );
}

export function isValidLocalDate(value: unknown): value is string {
  return typeof value === 'string' && parseValidatedYmd(value) !== null;
}

/**
 * Pure proleptic Gregorian calendar day offset (`YYYY-MM-DD`), immune to host `TZ` and DST 23h/25h days.
 */
export function addCalendarDays(localDate: string, deltaDays: number): string {
  const parsed = parseValidatedYmd(localDate);
  const shifted = parsed ? tryShiftValidatedYmd(parsed, deltaDays) : null;
  if (!shifted) {
    throw new RangeError(`Invalid calendar date shift: ${localDate} + ${String(deltaDays)}`);
  }
  return shifted.localDate;
}

/**
 * Signed calendar day difference `endDate - startDate` (e.g. `diffCalendarDays('2026-12-24', '2026-12-30') === 6`).
 */
export function diffCalendarDays(startDate: string, endDate: string): number {
  const a = parseValidatedYmd(startDate);
  const b = parseValidatedYmd(endDate);
  if (!a || !b) {
    throw new RangeError(`Invalid calendar date diff: ${startDate} .. ${endDate}`);
  }
  const utcA = Date.UTC(a.year, a.month - 1, a.day);
  const utcB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((utcB - utcA) / DAY_MS);
}

function enumerateCalendarDates(startDate: string, endDate: string): string[] {
  const span = diffCalendarDays(startDate, endDate);
  if (span < 0) return [];
  const dates: string[] = [];
  for (let i = 0; i <= span; i++) {
    dates.push(addCalendarDays(startDate, i));
  }
  return dates;
}

/**
 * ISO-8601 day of week (`1 = Monday` ... `7 = Sunday`).
 */
export function getIsoWeekday(localDate: string): 1 | 2 | 3 | 4 | 5 | 6 | 7 {
  const parsed = parseValidatedYmd(localDate);
  if (!parsed) {
    throw new RangeError(`Invalid local date: ${localDate}`);
  }
  const utcDay = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay();
  return (utcDay === 0 ? 7 : utcDay) as 1 | 2 | 3 | 4 | 5 | 6 | 7;
}

export function getNaturalWeekMonday(localDate: string): string {
  return addCalendarDays(localDate, -(getIsoWeekday(localDate) - 1));
}

export function getNaturalWeekSunday(localDate: string): string {
  return addCalendarDays(getNaturalWeekMonday(localDate), 6);
}

export function getNaturalMonthKey(localDate: string): string {
  if (!isValidLocalDate(localDate)) {
    throw new RangeError(`Invalid local date: ${localDate}`);
  }
  return localDate.slice(0, 7);
}

/**
 * Solves exact epoch ms where `localDate` starts (`[startMs, ...)`), handling:
 * - Standard fixed offsets & UTC
 * - Northern/Southern hemisphere DST spring-forward (23h) & fall-back (25h)
 * - 30-min / 45-min offsets (e.g. `Asia/Kolkata`, `Australia/Lord_Howe`, `Pacific/Chatham`)
 * - Midnight DST jumps where `00:00` jumps directly to `01:00` (e.g. `America/Havana`)
 */
function computeStartOfLocalDayMs(
  parsed: { year: number; month: number; day: number },
  validTimeZone: string,
): number {
  const targetYmd = parsed.year * 10_000 + parsed.month * 100 + parsed.day;
  const targetUtcMidnight = Date.UTC(parsed.year, parsed.month - 1, parsed.day, 0, 0, 0, 0);
  let guess = targetUtcMidnight;
  for (let i = 0; i < 4; i++) {
    const p = extractLocalParts(guess, validTimeZone);
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = localAsUtc - targetUtcMidnight;
    if (diff === 0) break;
    guess -= diff;
  }
  if (
    guess > -MAX_EPOCH_MS &&
    guess <= MAX_EPOCH_MS &&
    extractLocalParts(guess, validTimeZone).ymd === targetYmd &&
    extractLocalParts(guess - 1, validTimeZone).ymd < targetYmd
  ) {
    return guess;
  }

  let lo = Math.max(-MAX_EPOCH_MS, targetUtcMidnight - 36 * 3_600_000);
  let hi = Math.min(MAX_EPOCH_MS, targetUtcMidnight + 36 * 3_600_000);
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (extractLocalParts(mid, validTimeZone).ymd >= targetYmd) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

/**
 * Formats an explicit `timestampMs` into its partition-local natural date (`YYYY-MM-DD`).
 * Pauses with `INVALID_TIME_ZONE` rather than falling back to host `TZ` if `timeZone` cannot be parsed.
 */
export function resolveInsightsLocalDate(
  timestampMs: number,
  timeZone: string,
): InsightsCalendarResult<
  {
    readonly localDate: string;
    readonly timeZone: string;
    readonly canonicalTimeZone: string;
  },
  'INVALID_TIME_ZONE' | 'INVALID_TIMESTAMP'
> {
  const tzCheck = validateInsightsTimeZone(timeZone);
  if (!tzCheck.ok) {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: tzCheck.reason };
  }
  if (!isValidInsightsTimestamp(timestampMs)) {
    return { ok: false, code: 'INVALID_TIMESTAMP', reason: 'non_finite_or_out_of_range' };
  }
  const parts = extractLocalParts(timestampMs, tzCheck.canonicalTimeZone);
  if (parts.year < 1900 || parts.year > 9999) {
    return { ok: false, code: 'INVALID_TIMESTAMP', reason: 'local_year_out_of_range' };
  }
  return {
    ok: true,
    localDate: parts.localDate,
    timeZone: tzCheck.timeZone,
    canonicalTimeZone: tzCheck.canonicalTimeZone,
  };
}

/**
 * Computes `[首日零点, 次日零点)` (`[startMs, endMs)`) in partition `timeZone`.
 * Across DST transitions, a 23-hour or 25-hour local day still resolves as exactly 1 natural day.
 */
export function resolveInsightsLocalDayBounds(
  localDate: string,
  timeZone: string,
): InsightsCalendarResult<InsightsLocalDayBounds> {
  const tzCheck = validateInsightsTimeZone(timeZone);
  if (!tzCheck.ok) {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: tzCheck.reason };
  }
  const parsed = parseValidatedYmd(localDate);
  if (!parsed) {
    return { ok: false, code: 'INVALID_LOCAL_DATE', reason: 'malformed_or_impossible_date' };
  }
  const nextShifted = tryShiftValidatedYmd(parsed, 1);
  if (!nextShifted) {
    return { ok: false, code: 'INVALID_LOCAL_DATE', reason: 'date_overflow' };
  }
  const startMs = computeStartOfLocalDayMs(parsed, tzCheck.canonicalTimeZone);
  const endMs = computeStartOfLocalDayMs(nextShifted, tzCheck.canonicalTimeZone);
  const targetYmd = parsed.year * 10_000 + parsed.month * 100 + parsed.day;
  const startParts = extractLocalParts(startMs, tzCheck.canonicalTimeZone);
  const endParts = extractLocalParts(endMs, tzCheck.canonicalTimeZone);
  if (
    endMs <= startMs ||
    startParts.ymd !== targetYmd ||
    extractLocalParts(startMs - 1, tzCheck.canonicalTimeZone).ymd >= targetYmd ||
    extractLocalParts(endMs - 1, tzCheck.canonicalTimeZone).ymd !== targetYmd ||
    endParts.ymd <= targetYmd
  ) {
    return {
      ok: false,
      code: 'INVALID_LOCAL_DATE',
      reason: 'nonexistent_local_date_in_time_zone',
    };
  }
  if (endParts.year < 1900 || endParts.year > 9999) {
    return { ok: false, code: 'INVALID_LOCAL_DATE', reason: 'date_overflow' };
  }
  return {
    ok: true,
    localDate,
    nextLocalDate: endParts.localDate,
    timeZone: tzCheck.timeZone,
    canonicalTimeZone: tzCheck.canonicalTimeZone,
    startMs,
    endMs,
    durationMs: endMs - startMs,
  };
}

/**
 * Enforces midnight batch boundary discipline (`F08-INSIGHTS.md §3`, `F08-07`):
 * - UI surface batches bound to yesterday's `boundLocalDate` arriving after local midnight are rejected
 *   (`STALE_PAST_DAY`, never backfilled into historical buckets).
 * - Batches claiming a future `boundLocalDate` relative to `nowMs` are rejected (`CLOCK_SKEW_FUTURE_DAY`).
 */
export function verifyInsightsBatchLocalDay(params: {
  readonly boundLocalDate: string;
  readonly nowMs: number;
  readonly timeZone: string;
}): InsightsBatchDayAlignmentResult {
  const tzCheck = validateInsightsTimeZone(params.timeZone);
  if (!tzCheck.ok) {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: tzCheck.reason };
  }
  if (!isValidLocalDate(params.boundLocalDate)) {
    return {
      ok: false,
      code: 'INVALID_LOCAL_DATE',
      reason: 'malformed_or_impossible_date',
      boundLocalDate: params.boundLocalDate,
    };
  }
  const nowResolved = resolveInsightsLocalDate(params.nowMs, tzCheck.timeZone);
  if (!nowResolved.ok) {
    return { ok: false, code: nowResolved.code, reason: nowResolved.reason };
  }
  if (params.boundLocalDate < nowResolved.localDate) {
    return {
      ok: false,
      code: 'STALE_PAST_DAY',
      reason: 'cross_midnight_late_batch_dropped',
      currentLocalDate: nowResolved.localDate,
      boundLocalDate: params.boundLocalDate,
    };
  }
  if (params.boundLocalDate > nowResolved.localDate) {
    return {
      ok: false,
      code: 'CLOCK_SKEW_FUTURE_DAY',
      reason: 'bound_date_ahead_of_authority_clock',
      currentLocalDate: nowResolved.localDate,
      boundLocalDate: params.boundLocalDate,
    };
  }
  return {
    ok: true,
    localDate: nowResolved.localDate,
    timeZone: tzCheck.timeZone,
    canonicalTimeZone: tzCheck.canonicalTimeZone,
  };
}

/**
 * Resolves the `7`, `30`, or `90` natural-day query window `[D - (windowDays - 1) 00:00, D + 1 00:00)`
 * in partition `timeZone` at explicit `nowMs`.
 */
export function resolveInsightsDateWindow(params: {
  readonly nowMs: number;
  readonly timeZone: string;
  readonly windowDays: InsightsWindowDays;
}): InsightsCalendarResult<{ readonly window: InsightsDateWindow }> {
  const tzCheck = validateInsightsTimeZone(params.timeZone);
  if (!tzCheck.ok) {
    return { ok: false, code: 'INVALID_TIME_ZONE', reason: tzCheck.reason };
  }
  if (!isValidInsightsWindowDays(params.windowDays)) {
    return { ok: false, code: 'INVALID_WINDOW_DAYS', reason: 'unsupported_window_days' };
  }
  const todayResolved = resolveInsightsLocalDate(params.nowMs, tzCheck.timeZone);
  if (!todayResolved.ok) {
    return todayResolved;
  }
  const todayDate = todayResolved.localDate;
  const todayParsed = parseValidatedYmd(todayDate);
  const startShifted = todayParsed ? tryShiftValidatedYmd(todayParsed, -(params.windowDays - 1)) : null;
  const endShifted = todayParsed ? tryShiftValidatedYmd(todayParsed, 1) : null;
  if (!todayParsed || !startShifted || !endShifted) {
    return { ok: false, code: 'INVALID_TIMESTAMP', reason: 'window_date_out_of_bounds' };
  }

  const startMs = computeStartOfLocalDayMs(startShifted, tzCheck.canonicalTimeZone);
  const endMs = computeStartOfLocalDayMs(endShifted, tzCheck.canonicalTimeZone);
  const endParts = extractLocalParts(endMs, tzCheck.canonicalTimeZone);
  if (endMs <= startMs || endParts.year < 1900 || endParts.year > 9999) {
    return { ok: false, code: 'INVALID_TIMESTAMP', reason: 'window_date_out_of_bounds' };
  }
  const dates = enumerateCalendarDates(startShifted.localDate, todayDate);

  return {
    ok: true,
    window: {
      windowDays: params.windowDays,
      timeZone: tzCheck.timeZone,
      canonicalTimeZone: tzCheck.canonicalTimeZone,
      nowMs: params.nowMs,
      todayDate,
      startDate: startShifted.localDate,
      endDate: todayDate,
      exclusiveEndDate: endParts.localDate,
      startMs,
      endMs,
      dates,
      defaultGranularity: params.windowDays === 90 ? 'week' : 'day',
      todayInProgress: true,
    },
  };
}

/**
 * Classifies a stored bucket date against `todayDate` and the fixed 90-day retention window `[D - 89, D]`:
 * - `0..89` days before `todayDate` -> `'retained'`
 * - `>= 90` days before `todayDate` (including `D - 90`) -> `'expired'`
 * - `> todayDate` -> `'future'`
 */
export function classifyInsightsRetentionDate(
  localDate: string,
  todayDate: string,
): InsightsRetentionStatus {
  if (!isValidLocalDate(localDate) || !isValidLocalDate(todayDate)) {
    return 'invalid';
  }
  const ageDays = diffCalendarDays(localDate, todayDate);
  if (ageDays < 0) return 'future';
  if (ageDays >= INSIGHTS_RETENTION_DAYS) return 'expired';
  return 'retained';
}

/**
 * Deterministically partitions daily records against the fixed 90-day retention window `[D - 89, D]`
 * at explicit `(nowMs, timeZone)`. Never prunes when `timeZone` or `nowMs` is invalid.
 */
export function pruneInsightsDailyRecords<T extends { readonly localDate: string }>(params: {
  readonly records: readonly T[];
  readonly nowMs: number;
  readonly timeZone: string;
}): InsightsCalendarResult<InsightsPrunedRecords<T>> {
  const todayResolved = resolveInsightsLocalDate(params.nowMs, params.timeZone);
  if (!todayResolved.ok) {
    return todayResolved;
  }
  const todayDate = todayResolved.localDate;
  const todayParsed = parseValidatedYmd(todayDate);
  const retentionShifted = todayParsed
    ? tryShiftValidatedYmd(todayParsed, -(INSIGHTS_RETENTION_DAYS - 1))
    : null;
  if (!retentionShifted) {
    return { ok: false, code: 'INVALID_TIMESTAMP', reason: 'retention_window_out_of_bounds' };
  }
  const retentionStartDate = retentionShifted.localDate;

  const retained: T[] = [];
  const expired: T[] = [];
  const future: T[] = [];
  const invalid: T[] = [];

  for (const record of params.records) {
    const status = classifyInsightsRetentionDate(record.localDate, todayDate);
    switch (status) {
      case 'retained':
        retained.push(record);
        break;
      case 'expired':
        expired.push(record);
        break;
      case 'future':
        future.push(record);
        break;
      case 'invalid':
        invalid.push(record);
        break;
    }
  }

  const byDateAsc = (a: T, b: T) => (a.localDate < b.localDate ? -1 : a.localDate > b.localDate ? 1 : 0);
  retained.sort(byDateAsc);
  expired.sort(byDateAsc);
  future.sort(byDateAsc);

  return {
    ok: true,
    todayDate,
    retentionStartDate,
    retained,
    expired,
    future,
    invalid,
  };
}

/**
 * Resolves the fixed 30-day local calendar range `[D - 29 00:00, D + 1 00:00)` clipped to `<= nowMs`
 * for real-time bookmark completion/processed ratios (`F08-INSIGHTS.md §3`, never rolling 720 hours).
 */
export function resolveFixed30DayLiveRange(params: {
  readonly nowMs: number;
  readonly timeZone: string;
}): InsightsCalendarResult<{ readonly range: InsightsFixed30DayLiveRange }> {
  const winRes = resolveInsightsDateWindow({
    nowMs: params.nowMs,
    timeZone: params.timeZone,
    windowDays: INSIGHTS_LIVE_BOOKMARK_DAYS,
  });
  if (!winRes.ok) {
    return winRes;
  }
  const { window } = winRes;
  return {
    ok: true,
    range: {
      windowDays: INSIGHTS_LIVE_BOOKMARK_DAYS,
      timeZone: window.timeZone,
      canonicalTimeZone: window.canonicalTimeZone,
      nowMs: window.nowMs,
      todayDate: window.todayDate,
      startDate: window.startDate,
      endDate: window.endDate,
      exclusiveEndDate: window.exclusiveEndDate,
      startMs: window.startMs,
      calendarEndMs: window.endMs,
      maxSavedAtMs: Math.min(window.nowMs, window.endMs - 1),
    },
  };
}

export function isTimestampInFixed30DayLiveRange(
  savedAtMs: number,
  range: InsightsFixed30DayLiveRange,
): boolean {
  return (
    isValidInsightsTimestamp(savedAtMs) &&
    savedAtMs >= range.startMs &&
    savedAtMs < range.calendarEndMs &&
    savedAtMs <= range.maxSavedAtMs
  );
}
