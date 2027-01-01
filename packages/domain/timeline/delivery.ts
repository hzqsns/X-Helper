import {
  DEFAULT_RECALL_NOTIFY_TIME,
  RECALL_CLOCK_ERROR_THRESHOLD_DAYS,
  cloneRecallState,
  isValidPartitionId,
  isValidRecallIsoDate,
  isValidRecallNotifyTime,
  type RecallClickTokenRecord,
  type RecallCommandInput,
  type RecallCommandResult,
  type RecallDeliveryRecord,
  type RecallHostState,
  type RecallPlan,
  type RecallReplyFailure,
  type RecallState,
} from '@xh/contracts';
import { parseGregorianDate } from './recall';
import { makeRecallReply } from './service';

export interface ResolvedLocalCivilClock {
  readonly localDate: string;
  readonly epochDay: number;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly minuteOfDay: number;
  readonly epochMinute: number;
}

interface NormalizedHostState {
  planPartitionId: string | null;
  planEpoch: number;
  enabled: boolean;
  time: string;
  planVersion: number;
  effectiveFromDate: string | null;
  lastTimeZone: string | null;
  nextAtMs: number | null;
  occupiedDay: string | null;
  lastCheckedDay: string | null;
  checkedPartitionIds: string[];
  clockCorrectedDay: string | null;
  delivery: RecallDeliveryRecord | null;
  clickToken: RecallClickTokenRecord | null;
  pendingWithdrawToken: string | null;
}

const MS_PER_SECOND = 1_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const MINUTES_PER_DAY = 1440;
const MAX_FORMATTER_CACHE = 64;
const formatterCache = new Map<string, Intl.DateTimeFormat>();
const FIXED_OFFSET_TZ_RE = /^(?:UTC)?([+-])(\d{1,2})(?::?(\d{2}))?$/i;

const EXPIRED_CLICK_MESSAGE = '这条提醒已过期';
const UNAUTHORIZED_CLICK_MESSAGE = '请重新选择有权查看的本机账号';

function failReply(code: string, error: string = code): RecallReplyFailure {
  return { ok: false, code, error };
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isValidOpaqueRecallToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    !hasControlOrWhitespace(value)
  );
}

export function civilDateToEpochDay(isoDate: string): number | null {
  const parsed = parseGregorianDate(isoDate);
  if (!parsed) return null;
  const y = parsed.year - (parsed.month <= 2 ? 1 : 0);
  const era = Math.floor((y >= 0 ? y : y - 399) / 400);
  const yoe = y - era * 400;
  const doy =
    Math.floor((153 * (parsed.month + (parsed.month > 2 ? -3 : 9)) + 2) / 5) + parsed.day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

export function epochDayToCivilDate(epochDay: number): string | null {
  if (!Number.isSafeInteger(epochDay)) return null;
  const z = epochDay + 719468;
  const era = Math.floor((z >= 0 ? z : z - 146096) / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  if (year < 1 || year > 9999) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function civilDayDiff(laterIsoDate: string, earlierIsoDate: string): number | null {
  const later = civilDateToEpochDay(laterIsoDate);
  const earlier = civilDateToEpochDay(earlierIsoDate);
  if (later === null || earlier === null) return null;
  return later - earlier;
}

export function addCivilDays(isoDate: string, deltaDays: number): string | null {
  const base = civilDateToEpochDay(isoDate);
  if (base === null || !Number.isSafeInteger(deltaDays)) return null;
  return epochDayToCivilDate(base + deltaDays);
}

function parseFixedUtcOffsetMinutes(timeZone: string): number | null {
  if (typeof timeZone !== 'string') return null;
  const tz = timeZone.trim();
  if (tz.length === 0 || tz.length > 128) return null;
  const upper = tz.toUpperCase();
  if (upper === 'UTC' || upper === 'GMT' || tz === 'Z') {
    return 0;
  }
  const match = FIXED_OFFSET_TZ_RE.exec(tz);
  if (!match) return null;
  const sign = match[1] === '-' ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = match[3] ? Number(match[3]) : 0;
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes > 0)) return null;
  return sign * (hours * 60 + minutes);
}

function getTimeZoneFormatter(timeZone: string): Intl.DateTimeFormat | null {
  if (typeof timeZone !== 'string') return null;
  const trimmed = timeZone.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return null;
  const cached = formatterCache.get(trimmed);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: trimmed,
      calendar: 'gregory',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    if (formatterCache.size >= MAX_FORMATTER_CACHE) {
      const oldestKey = formatterCache.keys().next().value;
      if (oldestKey !== undefined) formatterCache.delete(oldestKey);
    }
    formatterCache.set(trimmed, formatter);
    return formatter;
  } catch {
    return null;
  }
}

function isSupportedTimeZone(timeZone: string): boolean {
  return parseFixedUtcOffsetMinutes(timeZone) !== null || getTimeZoneFormatter(timeZone) !== null;
}

export function resolveLocalCivilClock(
  nowMs: number,
  timeZone: string,
): ResolvedLocalCivilClock | null {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return null;

  const fixedOffsetMinutes = parseFixedUtcOffsetMinutes(timeZone);
  if (fixedOffsetMinutes !== null) {
    const shiftedMs = Math.trunc(nowMs) + fixedOffsetMinutes * MS_PER_MINUTE;
    const epochDay = Math.floor(shiftedMs / MS_PER_DAY);
    const localDate = epochDayToCivilDate(epochDay);
    const parsed = localDate ? parseGregorianDate(localDate) : null;
    if (!localDate || !parsed) return null;
    const msInDay = shiftedMs - epochDay * MS_PER_DAY;
    const hour = Math.floor(msInDay / MS_PER_HOUR);
    const minute = Math.floor((msInDay % MS_PER_HOUR) / MS_PER_MINUTE);
    const second = Math.floor((msInDay % MS_PER_MINUTE) / MS_PER_SECOND);
    const minuteOfDay = hour * 60 + minute;
    return {
      localDate,
      epochDay,
      year: parsed.year,
      month: parsed.month,
      day: parsed.day,
      hour,
      minute,
      second,
      minuteOfDay,
      epochMinute: epochDay * MINUTES_PER_DAY + minuteOfDay,
    };
  }

  const formatter = getTimeZoneFormatter(timeZone);
  if (!formatter) return null;

  let year = -1;
  let month = -1;
  let day = -1;
  let hour = -1;
  let minute = -1;
  let second = -1;

  const parts = formatter.formatToParts(new Date(Math.trunc(nowMs)));
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') {
      const parsedHour = Number(part.value);
      hour = parsedHour === 24 ? 0 : parsedHour;
    } else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }

  if (
    !Number.isSafeInteger(year) ||
    year < 1 ||
    year > 9999 ||
    !Number.isSafeInteger(month) ||
    month < 1 ||
    month > 12 ||
    !Number.isSafeInteger(day) ||
    day < 1 ||
    day > 31 ||
    !Number.isSafeInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isSafeInteger(minute) ||
    minute < 0 ||
    minute > 59 ||
    !Number.isSafeInteger(second) ||
    second < 0 ||
    second > 60
  ) {
    return null;
  }

  const localDate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const epochDay = civilDateToEpochDay(localDate);
  if (epochDay === null) return null;
  const minuteOfDay = hour * 60 + minute;
  return {
    localDate,
    epochDay,
    year,
    month,
    day,
    hour,
    minute,
    second,
    minuteOfDay,
    epochMinute: epochDay * MINUTES_PER_DAY + minuteOfDay,
  };
}

function parseTimeMinutes(time: string): number | null {
  if (!isValidRecallNotifyTime(time)) return null;
  const [hourRaw, minuteRaw] = time.split(':');
  return Number(hourRaw) * 60 + Number(minuteRaw);
}

/**
 * Resolves the exact UTC timestamp (ms, minute precision) on `civilDate` in `timeZone`
 * matching `time` (`HH:mm`):
 * - Normal day: exact local `HH:mm`;
 * - DST spring-forward gap (skipped local minutes): earliest valid minute on `civilDate` >= `HH:mm`;
 * - DST fall-back overlap (repeated local minutes): first occurrence only.
 * Returns `null` if inputs are invalid or `civilDate` has no valid local minute >= `HH:mm`.
 */
export function resolveScheduledInstantForDate(
  civilDate: string,
  time: string,
  timeZone: string,
): number | null {
  const dayEpoch = civilDateToEpochDay(civilDate);
  const targetMinuteOfDay = parseTimeMinutes(time);
  if (dayEpoch === null || targetMinuteOfDay === null || !isSupportedTimeZone(timeZone)) {
    return null;
  }

  const targetEpochMin = dayEpoch * MINUTES_PER_DAY + targetMinuteOfDay;
  const clockAtUtcMin = (utcMinute: number): ResolvedLocalCivilClock | null =>
    resolveLocalCivilClock(utcMinute * MS_PER_MINUTE, timeZone);

  const offsetAtUtcMin = (utcMinute: number): number | null => {
    const c = clockAtUtcMin(utcMinute);
    return c === null ? null : c.epochMinute - utcMinute;
  };

  const qualifies = (utcMinute: number): boolean => {
    const c = clockAtUtcMin(utcMinute);
    return c !== null && c.epochDay === dayEpoch && c.minuteOfDay >= targetMinuteOfDay;
  };

  const off0 = offsetAtUtcMin(targetEpochMin);
  if (off0 === null) return null;
  const approx1 = targetEpochMin - off0;
  const off1 = offsetAtUtcMin(approx1);
  if (off1 === null) return null;
  const centerMin = targetEpochMin - off1;

  // ±180m window covers all IANA DST transitions around the local target instant.
  const lowMin = centerMin - 180;
  const highMin = centerMin + 180;
  const offLow = offsetAtUtcMin(lowMin);
  const offHigh = offsetAtUtcMin(highMin);
  if (offLow === null || offHigh === null) return null;

  if (offLow === offHigh) {
    const exactMin = targetEpochMin - offLow;
    if (qualifies(exactMin) && !qualifies(exactMin - 1)) {
      return exactMin * MS_PER_MINUTE;
    }
  } else {
    const candLow = targetEpochMin - offLow;
    const candHigh = targetEpochMin - offHigh;
    const firstCand = Math.min(candLow, candHigh);
    const secondCand = Math.max(candLow, candHigh);

    // Fall-back overlap: offLow > offHigh -> firstCand = targetEpochMin - offLow is the 1st occurrence.
    if (
      firstCand >= lowMin &&
      offsetAtUtcMin(firstCand) === offLow &&
      qualifies(firstCand) &&
      !qualifies(firstCand - 1)
    ) {
      return firstCand * MS_PER_MINUTE;
    }

    // Spring-forward gap: binary search for exact transition minute where offset leaves offLow.
    let lo = Math.max(lowMin, Math.min(firstCand, highMin));
    let hi = Math.min(highMin, Math.max(secondCand, lowMin));
    if (offsetAtUtcMin(lo) === offLow && offsetAtUtcMin(hi) !== offLow) {
      while (lo + 1 < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (offsetAtUtcMin(mid) === offLow) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      if (qualifies(hi) && !qualifies(hi - 1)) {
        return hi * MS_PER_MINUTE;
      }
    }
  }

  for (let m = lowMin; m <= highMin; m += 1) {
    if (qualifies(m) && !qualifies(m - 1)) {
      return m * MS_PER_MINUTE;
    }
  }
  return null;
}

export function computeNextRecallAlarmMs(params: {
  readonly nowMs: number;
  readonly timeZone: string;
  readonly time: string;
  readonly localDate?: string;
  readonly startFromDate?: string | null;
  readonly startTomorrow?: boolean;
}): number | null {
  const clock = resolveLocalCivilClock(params.nowMs, params.timeZone);
  if (!clock || !isValidRecallNotifyTime(params.time)) return null;

  const baseDate =
    params.localDate !== undefined && isValidRecallIsoDate(params.localDate)
      ? params.localDate
      : clock.localDate;
  let candidateDate = params.startTomorrow ? addCivilDays(baseDate, 1) : baseDate;
  if (candidateDate === null) return null;

  if (params.startFromDate && isValidRecallIsoDate(params.startFromDate)) {
    const diff = civilDayDiff(params.startFromDate, candidateDate);
    if (diff !== null && diff > 0) {
      candidateDate = params.startFromDate;
    }
  }

  for (let offset = 0; offset < 8; offset += 1) {
    const curDate = offset === 0 ? candidateDate : addCivilDays(candidateDate, offset);
    if (curDate === null) return null;
    const targetMs = resolveScheduledInstantForDate(curDate, params.time, params.timeZone);
    if (targetMs !== null && targetMs > params.nowMs) {
      return targetMs;
    }
  }
  return null;
}

function normalizeDeliveryRecord(
  raw: RecallHostState['delivery'],
): RecallDeliveryRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  if (
    !isValidOpaqueRecallToken(raw.token) ||
    !isValidPartitionId(raw.partitionId) ||
    typeof raw.authorityEpoch !== 'number' ||
    !Number.isSafeInteger(raw.authorityEpoch) ||
    raw.authorityEpoch < 0 ||
    !isValidRecallIsoDate(raw.localDate) ||
    typeof raw.planVersion !== 'number' ||
    !Number.isSafeInteger(raw.planVersion) ||
    raw.planVersion < 0 ||
    typeof raw.authRev !== 'number' ||
    !Number.isSafeInteger(raw.authRev) ||
    raw.authRev < 0 ||
    (raw.state !== 'delivering' && raw.state !== 'accepted' && raw.state !== 'failed') ||
    typeof raw.occupiedAtMs !== 'number' ||
    !Number.isSafeInteger(raw.occupiedAtMs) ||
    (raw.settledAtMs !== null &&
      (typeof raw.settledAtMs !== 'number' || !Number.isSafeInteger(raw.settledAtMs)))
  ) {
    return null;
  }
  return {
    token: raw.token,
    partitionId: raw.partitionId,
    authorityEpoch: raw.authorityEpoch,
    localDate: raw.localDate,
    planVersion: raw.planVersion,
    authRev: raw.authRev,
    state: raw.state,
    occupiedAtMs: raw.occupiedAtMs,
    settledAtMs: raw.settledAtMs,
  };
}

function normalizeClickTokenRecord(
  raw: RecallHostState['clickToken'],
): RecallClickTokenRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  if (
    !isValidOpaqueRecallToken(raw.token) ||
    !isValidPartitionId(raw.partitionId) ||
    typeof raw.authorityEpoch !== 'number' ||
    !Number.isSafeInteger(raw.authorityEpoch) ||
    raw.authorityEpoch < 0 ||
    !isValidRecallIsoDate(raw.localDate) ||
    typeof raw.planVersion !== 'number' ||
    !Number.isSafeInteger(raw.planVersion) ||
    raw.planVersion < 0 ||
    typeof raw.authRev !== 'number' ||
    !Number.isSafeInteger(raw.authRev) ||
    raw.authRev < 0
  ) {
    return null;
  }
  return {
    token: raw.token,
    partitionId: raw.partitionId,
    authorityEpoch: raw.authorityEpoch,
    localDate: raw.localDate,
    planVersion: raw.planVersion,
    authRev: raw.authRev,
  };
}

function normalizeHostState(raw: RecallHostState | undefined): NormalizedHostState {
  const planPartitionId = isValidPartitionId(raw?.planPartitionId) ? raw.planPartitionId : null;
  const planEpoch =
    typeof raw?.planEpoch === 'number' && Number.isSafeInteger(raw.planEpoch) && raw.planEpoch >= 0
      ? raw.planEpoch
      : 0;
  const enabled = raw?.enabled === true && planPartitionId !== null;
  const time = isValidRecallNotifyTime(raw?.time) ? raw.time : DEFAULT_RECALL_NOTIFY_TIME;
  const planVersion =
    typeof raw?.planVersion === 'number' &&
    Number.isSafeInteger(raw.planVersion) &&
    raw.planVersion >= 0
      ? raw.planVersion
      : 0;
  const effectiveFromDate = isValidRecallIsoDate(raw?.effectiveFromDate)
    ? raw.effectiveFromDate
    : null;
  const lastTimeZone =
    typeof raw?.lastTimeZone === 'string' && raw.lastTimeZone.trim().length > 0
      ? raw.lastTimeZone.trim()
      : null;
  const nextAtMs =
    typeof raw?.nextAtMs === 'number' && Number.isSafeInteger(raw.nextAtMs) ? raw.nextAtMs : null;
  const occupiedDay = isValidRecallIsoDate(raw?.occupiedDay) ? raw.occupiedDay : null;
  const lastCheckedDay = isValidRecallIsoDate(raw?.lastCheckedDay) ? raw.lastCheckedDay : null;
  const checkedPartitionIds =
    lastCheckedDay !== null && Array.isArray(raw?.checkedPartitionIds)
      ? [...new Set(raw.checkedPartitionIds.filter(isValidPartitionId))]
      : [];
  const clockCorrectedDay = isValidRecallIsoDate(raw?.clockCorrectedDay)
    ? raw.clockCorrectedDay
    : null;
  const delivery = normalizeDeliveryRecord(raw?.delivery);
  const clickToken = normalizeClickTokenRecord(raw?.clickToken);
  const pendingWithdrawToken = isValidOpaqueRecallToken(raw?.pendingWithdrawToken)
    ? raw.pendingWithdrawToken
    : null;

  return {
    planPartitionId,
    planEpoch,
    enabled,
    time,
    planVersion,
    effectiveFromDate,
    lastTimeZone,
    nextAtMs,
    occupiedDay,
    lastCheckedDay,
    checkedPartitionIds,
    clockCorrectedDay,
    delivery,
    clickToken,
    pendingWithdrawToken,
  };
}

function toPublicHostState(host: NormalizedHostState): RecallHostState {
  return {
    planPartitionId: host.planPartitionId,
    planEpoch: host.planEpoch,
    enabled: host.enabled,
    time: host.time,
    planVersion: host.planVersion,
    effectiveFromDate: host.effectiveFromDate,
    lastTimeZone: host.lastTimeZone,
    nextAtMs: host.nextAtMs,
    occupiedDay: host.occupiedDay,
    lastCheckedDay: host.lastCheckedDay,
    checkedPartitionIds: [...host.checkedPartitionIds],
    clockCorrectedDay: host.clockCorrectedDay,
    delivery: host.delivery ? { ...host.delivery } : null,
    clickToken: host.clickToken ? { ...host.clickToken } : null,
    pendingWithdrawToken: host.pendingWithdrawToken,
  };
}

function isDefaultEmptyHost(host: NormalizedHostState): boolean {
  return (
    host.planPartitionId === null &&
    host.planEpoch === 0 &&
    !host.enabled &&
    host.time === DEFAULT_RECALL_NOTIFY_TIME &&
    host.planVersion === 0 &&
    host.effectiveFromDate === null &&
    host.lastTimeZone === null &&
    host.nextAtMs === null &&
    host.occupiedDay === null &&
    host.lastCheckedDay === null &&
    host.checkedPartitionIds.length === 0 &&
    host.clockCorrectedDay === null &&
    host.delivery === null &&
    host.clickToken === null &&
    host.pendingWithdrawToken === null
  );
}

function sameDeliveryRecord(
  a: RecallDeliveryRecord | null | undefined,
  b: RecallDeliveryRecord | null,
): boolean {
  if ((a ?? null) === null && b === null) return true;
  if (!a || !b) return false;
  return (
    a.token === b.token &&
    a.partitionId === b.partitionId &&
    a.authorityEpoch === b.authorityEpoch &&
    a.localDate === b.localDate &&
    a.planVersion === b.planVersion &&
    a.authRev === b.authRev &&
    a.state === b.state &&
    a.occupiedAtMs === b.occupiedAtMs &&
    a.settledAtMs === b.settledAtMs
  );
}

function sameClickTokenRecord(
  a: RecallClickTokenRecord | null | undefined,
  b: RecallClickTokenRecord | null,
): boolean {
  if ((a ?? null) === null && b === null) return true;
  if (!a || !b) return false;
  return (
    a.token === b.token &&
    a.partitionId === b.partitionId &&
    a.authorityEpoch === b.authorityEpoch &&
    a.localDate === b.localDate &&
    a.planVersion === b.planVersion &&
    a.authRev === b.authRev
  );
}

function hostMatchesRaw(raw: RecallHostState | undefined, next: NormalizedHostState): boolean {
  if (raw === undefined) {
    return isDefaultEmptyHost(next);
  }
  const rawChecked = raw.checkedPartitionIds ?? [];
  const sameChecked =
    rawChecked.length === next.checkedPartitionIds.length &&
    rawChecked.every((id, idx) => id === next.checkedPartitionIds[idx]);
  return (
    raw.planPartitionId === next.planPartitionId &&
    raw.planEpoch === next.planEpoch &&
    (raw.enabled ?? false) === next.enabled &&
    (raw.time ?? DEFAULT_RECALL_NOTIFY_TIME) === next.time &&
    (raw.planVersion ?? 0) === next.planVersion &&
    (raw.effectiveFromDate ?? null) === next.effectiveFromDate &&
    (raw.lastTimeZone ?? null) === next.lastTimeZone &&
    (raw.nextAtMs ?? null) === next.nextAtMs &&
    (raw.occupiedDay ?? null) === next.occupiedDay &&
    (raw.lastCheckedDay ?? null) === next.lastCheckedDay &&
    sameChecked &&
    (raw.clockCorrectedDay ?? null) === next.clockCorrectedDay &&
    sameDeliveryRecord(raw.delivery, next.delivery) &&
    sameClickTokenRecord(raw.clickToken, next.clickToken) &&
    (raw.pendingWithdrawToken ?? null) === next.pendingWithdrawToken
  );
}

function cleanCrossDayHostArtifacts(host: NormalizedHostState, localDate: string): void {
  if (host.delivery && host.delivery.localDate !== localDate) {
    host.delivery = null;
  }
  if (host.clickToken && host.clickToken.localDate !== localDate) {
    host.clickToken = null;
  }
  if (host.clockCorrectedDay !== null) {
    const diff = civilDayDiff(localDate, host.clockCorrectedDay);
    if (diff !== null && diff > 0) {
      host.clockCorrectedDay = null;
    }
  }
  if (host.lastCheckedDay !== null && host.checkedPartitionIds.length > 0) {
    const diff = civilDayDiff(localDate, host.lastCheckedDay);
    if (diff !== null && diff > 0) {
      host.checkedPartitionIds = [];
    }
  }
}

function isFutureClockAnomalyMarker(markerDate: string | null, localDate: string): boolean {
  if (markerDate === null) return false;
  const diff = civilDayDiff(markerDate, localDate);
  return diff !== null && diff >= RECALL_CLOCK_ERROR_THRESHOLD_DAYS;
}

function hasClockAnomaly(
  host: NormalizedHostState,
  state: RecallState,
  localDate: string,
): boolean {
  return (
    isFutureClockAnomalyMarker(host.occupiedDay, localDate) ||
    isFutureClockAnomalyMarker(host.lastCheckedDay, localDate) ||
    isFutureClockAnomalyMarker(host.clockCorrectedDay, localDate) ||
    isFutureClockAnomalyMarker(state.occupiedDay, localDate)
  );
}

function isPartitionCheckedOnDate(
  host: NormalizedHostState,
  partitionId: string,
  localDate: string,
): boolean {
  if (host.lastCheckedDay === null) return false;
  const diff = civilDayDiff(localDate, host.lastCheckedDay);
  if (diff === null) return false;
  if (diff < 0) return true;
  if (diff === 0) {
    return host.checkedPartitionIds.includes(partitionId);
  }
  return false;
}

function computeEarliestAllowedDate(
  host: NormalizedHostState,
  state: RecallState,
  partitionId: string,
  localDate: string,
  forceStartTomorrow: boolean,
): string | null {
  let candidate = forceStartTomorrow ? addCivilDays(localDate, 1) : localDate;
  if (candidate === null) return null;

  const advanceStrictlyAfter = (marker: string | null): void => {
    if (marker === null || candidate === null) return;
    const afterMarker = addCivilDays(marker, 1);
    if (afterMarker === null) return;
    const diff = civilDayDiff(afterMarker, candidate);
    if (diff !== null && diff > 0) {
      candidate = afterMarker;
    }
  };

  advanceStrictlyAfter(host.occupiedDay);
  advanceStrictlyAfter(state.occupiedDay);
  advanceStrictlyAfter(host.clockCorrectedDay);

  if (isPartitionCheckedOnDate(host, partitionId, localDate)) {
    advanceStrictlyAfter(localDate);
    advanceStrictlyAfter(host.lastCheckedDay);
  }

  if (host.effectiveFromDate !== null && candidate !== null) {
    const diff = civilDayDiff(host.effectiveFromDate, candidate);
    if (diff !== null && diff > 0) {
      candidate = host.effectiveFromDate;
    }
  }
  return candidate;
}

function drainActiveHostToken(host: NormalizedHostState): string | undefined {
  const token =
    host.clickToken?.token ??
    (host.delivery?.state === 'delivering' ? host.delivery.token : null) ??
    host.pendingWithdrawToken ??
    undefined;
  host.clickToken = null;
  if (host.delivery?.state === 'delivering') {
    host.delivery = null;
  }
  host.pendingWithdrawToken = null;
  return token;
}

function retireHostPlan(host: NormalizedHostState): string | undefined {
  const withdrawToken = drainActiveHostToken(host);
  if (host.enabled || host.planPartitionId !== null || host.nextAtMs !== null) {
    host.planVersion += 1;
  }
  host.planPartitionId = null;
  host.planEpoch = 0;
  host.enabled = false;
  host.effectiveFromDate = null;
  host.nextAtMs = null;
  return withdrawToken;
}

function buildPlanSnapshot(
  host: NormalizedHostState,
  partitionId: string,
  authorityEpoch: number,
  clockError: boolean,
): RecallPlan {
  const enabledForPartition =
    host.enabled && host.planPartitionId === partitionId && host.planEpoch === authorityEpoch;
  const otherPartition =
    host.enabled && host.planPartitionId !== null && host.planPartitionId !== partitionId;
  const plan: RecallPlan = {
    enabled: enabledForPartition,
    time: host.time,
    version: host.planVersion,
    otherPartition,
    clockError,
  };
  if (enabledForPartition && !clockError && host.nextAtMs !== null) {
    plan.nextAtMs = host.nextAtMs;
  }
  return plan;
}

/**
 * Out-of-band host invalidation helper used when recall state or authority changes:
 * - `disable = true`: stops the scheduled plan for `partitionId`, increments `planVersion`, and invalidates active tokens.
 * - `disable = false`: preserves tomorrow's recurring schedule while invalidating today's active click/delivering tokens for `partitionId`.
 */
export function invalidateRecallHost(
  host: RecallHostState | undefined,
  partitionId: string,
  disable: boolean,
): RecallHostState | undefined {
  if (!host || !isValidPartitionId(partitionId)) return host;

  const next = normalizeHostState(host);
  const matchesPlan = next.planPartitionId === partitionId;
  const matchesClick = next.clickToken?.partitionId === partitionId;
  const matchesDelivering =
    next.delivery?.partitionId === partitionId && next.delivery.state === 'delivering';

  if (!matchesPlan && !matchesClick && !matchesDelivering) {
    return host;
  }

  let invalidatedToken: string | null = next.pendingWithdrawToken;
  if (matchesClick && next.clickToken) {
    invalidatedToken = next.clickToken.token;
    next.clickToken = null;
  }
  if (matchesDelivering && next.delivery) {
    if (!invalidatedToken) invalidatedToken = next.delivery.token;
    next.delivery = null;
  }

  if (disable && matchesPlan) {
    if (next.enabled || next.planPartitionId !== null || next.nextAtMs !== null) {
      next.planVersion += 1;
    }
    next.planPartitionId = null;
    next.planEpoch = 0;
    next.enabled = false;
    next.effectiveFromDate = null;
    next.nextAtMs = null;
  }

  next.pendingWithdrawToken = invalidatedToken;
  return hostMatchesRaw(host, next) ? host : toPublicHostState(next);
}

export function runRecallDelivery(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
  eligible: boolean,
): RecallCommandResult {
  const { request, ledger, context } = input;

  if (!isValidRecallIsoDate(localDate)) {
    return { reply: failReply('INVALID_LOCAL_DATE') };
  }
  const clock = resolveLocalCivilClock(context.nowMs, context.timeZone);
  if (!clock || clock.localDate !== localDate) {
    return { reply: failReply('INVALID_LOCAL_DATE') };
  }

  // Click notification verification runs privacy-first checks before returning any partition summary.
  if (request.op === 'click') {
    return handleRecallClick(input, state, localDate, eligible);
  }

  if (context.canNotify !== true) {
    return { reply: failReply('FORBIDDEN') };
  }
  if (
    !isValidPartitionId(request.partitionId) ||
    request.partitionId !== ledger.partitionId
  ) {
    return { reply: failReply('INVALID_PARTITION') };
  }
  if (ledger.migrationPhase !== 'IDLE') {
    return { reply: failReply('MIGRATION_FROZEN', '资料迁移中，回顾已暂停') };
  }
  if (request.authorityEpoch !== ledger.authorityEpoch) {
    return { reply: failReply('EPOCH_MISMATCH') };
  }
  if (request.localDate !== undefined && request.localDate !== localDate) {
    return { reply: failReply('STALE_CONTEXT') };
  }

  switch (request.op) {
    case 'plan':
      return handleRecallPlan(input, state, localDate);
    case 'schedule':
      return handleRecallSchedule(input, state, localDate);
    case 'tick':
      return handleRecallTick(input, state, localDate, eligible);
    case 'verify':
      return handleRecallVerify(input, state, localDate, eligible);
    case 'settle':
      return handleRecallSettle(input, state, localDate, eligible);
    default:
      return { reply: failReply('INVALID_INPUT') };
  }
}

function handleRecallPlan(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
): RecallCommandResult {
  const { request, ledger, context } = input;
  const host = normalizeHostState(input.host);
  cleanCrossDayHostArtifacts(host, localDate);

  let withdrawToken: string | undefined = host.pendingWithdrawToken ?? undefined;
  host.pendingWithdrawToken = null;

  if (context.permissionGranted !== true) {
    if (host.enabled || host.clickToken !== null || host.delivery?.state === 'delivering') {
      withdrawToken = retireHostPlan(host) ?? withdrawToken;
    }
  } else if (host.planPartitionId === request.partitionId && host.enabled) {
    if (
      host.planEpoch !== ledger.authorityEpoch ||
      !state.timelineEnabled ||
      !state.enabled
    ) {
      withdrawToken = retireHostPlan(host) ?? withdrawToken;
    }
  }

  const clockError = hasClockAnomaly(host, state, localDate);
  if (
    host.enabled &&
    host.planPartitionId === request.partitionId &&
    host.planEpoch === ledger.authorityEpoch
  ) {
    if (clockError) {
      host.nextAtMs = null;
    } else {
      const todayTargetMs = resolveScheduledInstantForDate(localDate, host.time, context.timeZone);
      const forceTomorrow = todayTargetMs === null || context.nowMs >= todayTargetMs;
      const startFromDate = computeEarliestAllowedDate(
        host,
        state,
        request.partitionId,
        localDate,
        forceTomorrow,
      );
      host.nextAtMs = computeNextRecallAlarmMs({
        nowMs: context.nowMs,
        timeZone: context.timeZone,
        time: host.time,
        localDate,
        startFromDate,
      });
      host.lastTimeZone = context.timeZone.trim();
    }
  }

  const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
  const reply = {
    ...makeRecallReply(input, state, localDate),
    plan,
    ...(withdrawToken ? { withdrawToken } : {}),
  };

  return hostMatchesRaw(input.host, host)
    ? { reply }
    : { reply, host: toPublicHostState(host) };
}

function handleRecallSchedule(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
): RecallCommandResult {
  const { request, ledger, context } = input;
  const host = normalizeHostState(input.host);
  cleanCrossDayHostArtifacts(host, localDate);

  if (
    typeof request.planVersion !== 'number' ||
    !Number.isSafeInteger(request.planVersion) ||
    request.planVersion !== host.planVersion
  ) {
    return {
      reply: failReply('PLAN_VERSION_CONFLICT', '提醒计划已更新，请确认最新设置后重试'),
    };
  }

  let withdrawToken: string | undefined = host.pendingWithdrawToken ?? undefined;
  host.pendingWithdrawToken = null;

  let nextState = state;
  let stateMutated = false;
  let clockError = hasClockAnomaly(host, state, localDate);

  if (request.correctClock === true) {
    if (!clockError) {
      return {
        reply: failReply('CLOCK_CORRECTION_NOT_NEEDED', '当前提醒日期无需校正'),
      };
    }

    const stateHasFutureMarker =
      state.occupiedDay !== null && (civilDayDiff(state.occupiedDay, localDate) ?? 0) > 0;
    if (stateHasFutureMarker && context.canManage !== true) {
      return { reply: failReply('FORBIDDEN') };
    }

    if (host.occupiedDay !== null && (civilDayDiff(host.occupiedDay, localDate) ?? 0) > 0) {
      host.occupiedDay = localDate;
    }
    if (host.lastCheckedDay !== null && (civilDayDiff(host.lastCheckedDay, localDate) ?? 0) > 0) {
      host.lastCheckedDay = localDate;
      host.checkedPartitionIds = [request.partitionId];
    }
    if (stateHasFutureMarker) {
      const cloned = cloneRecallState(state);
      cloned.occupiedDay = localDate;
      cloned.recallRev = state.recallRev + 1;
      nextState = cloned;
      stateMutated = true;
    }

    host.clockCorrectedDay = localDate;
    withdrawToken = drainActiveHostToken(host) ?? withdrawToken;
    clockError = hasClockAnomaly(host, nextState, localDate);

    // If correctClock was submitted alone without explicit enabled/time edits, update existing plan or version.
    if (request.enabled === undefined && request.time === undefined) {
      host.planVersion += 1;
      if (
        host.enabled &&
        host.planPartitionId === request.partitionId &&
        host.planEpoch === ledger.authorityEpoch &&
        context.permissionGranted === true &&
        nextState.timelineEnabled &&
        nextState.enabled
      ) {
        const tomorrow = addCivilDays(localDate, 1);
        host.effectiveFromDate = tomorrow;
        host.lastTimeZone = context.timeZone.trim();
        host.nextAtMs = computeNextRecallAlarmMs({
          nowMs: context.nowMs,
          timeZone: context.timeZone,
          time: host.time,
          localDate,
          startFromDate: tomorrow,
          startTomorrow: true,
        });
      } else if (
        host.planPartitionId === request.partitionId &&
        (context.permissionGranted !== true ||
          host.planEpoch !== ledger.authorityEpoch ||
          !nextState.timelineEnabled ||
          !nextState.enabled)
      ) {
        host.planPartitionId = null;
        host.planEpoch = 0;
        host.enabled = false;
        host.effectiveFromDate = null;
        host.nextAtMs = null;
      }

      const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
      return {
        reply: {
          ...makeRecallReply(input, nextState, localDate),
          plan,
          ...(withdrawToken ? { withdrawToken } : {}),
        },
        ...(stateMutated ? { state: nextState } : {}),
        host: toPublicHostState(host),
      };
    }
  }

  if (request.time !== undefined && !isValidRecallNotifyTime(request.time)) {
    return {
      reply: failReply('INVALID_TIME', '请输入有效的 24 小时制时间（HH:mm）'),
    };
  }

  const isCurrentlyActiveHere =
    host.enabled &&
    host.planPartitionId === request.partitionId &&
    host.planEpoch === ledger.authorityEpoch;
  const isActiveOnOtherPartition =
    host.enabled &&
    host.planPartitionId !== null &&
    host.planPartitionId !== request.partitionId;

  const targetEnabled =
    request.enabled !== undefined
      ? request.enabled
      : request.time !== undefined && isCurrentlyActiveHere
        ? true
        : undefined;

  if (typeof targetEnabled !== 'boolean') {
    return { reply: failReply('INVALID_INPUT') };
  }

  if (!targetEnabled) {
    if (isActiveOnOtherPartition && request.confirmSwitch !== true) {
      return {
        reply: failReply('OTHER_PARTITION_ACTIVE', '当前由另一本机账号启用提醒'),
      };
    }
    withdrawToken = drainActiveHostToken(host) ?? withdrawToken;
    if (request.time !== undefined) {
      host.time = request.time;
    }
    host.planVersion += 1;
    host.planPartitionId = null;
    host.planEpoch = 0;
    host.enabled = false;
    host.effectiveFromDate = null;
    host.nextAtMs = null;

    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
    return {
      reply: {
        ...makeRecallReply(input, nextState, localDate),
        plan,
        ...(withdrawToken ? { withdrawToken } : {}),
      },
      ...(stateMutated ? { state: nextState } : {}),
      host: toPublicHostState(host),
    };
  }

  // Enabling, editing time, or switching active reminder partition:
  if (clockError) {
    return {
      reply: failReply('CLOCK_ERROR_PAUSED', '系统日期有变，提醒已暂停'),
    };
  }
  if (!nextState.timelineEnabled || !nextState.enabled) {
    return {
      reply: failReply('RECALL_DISABLED', '请先开启个人时间轴与那年今日'),
    };
  }
  if (context.permissionGranted !== true) {
    return {
      reply: failReply('PERMISSION_DENIED', '通知未开启，仍可在工作台查看'),
    };
  }
  if (isActiveOnOtherPartition && request.confirmSwitch !== true) {
    return {
      reply: failReply('CONFIRM_SWITCH_REQUIRED', '改为提醒当前账号？原账号仍可手动回顾。'),
    };
  }

  const nextTime = request.time ?? host.time;
  if (!isValidRecallNotifyTime(nextTime)) {
    return {
      reply: failReply('INVALID_TIME', '请输入有效的 24 小时制时间（HH:mm）'),
    };
  }

  // Invalidate prior version & active token before arming the new schedule.
  withdrawToken = drainActiveHostToken(host) ?? withdrawToken;

  const todayTargetMs = resolveScheduledInstantForDate(localDate, nextTime, context.timeZone);
  const todayMomentPassed = todayTargetMs === null || context.nowMs >= todayTargetMs;
  const forceStartTomorrow = todayMomentPassed || request.correctClock === true;

  host.planPartitionId = request.partitionId;
  host.planEpoch = ledger.authorityEpoch;
  host.enabled = true;
  host.time = nextTime;
  host.planVersion += 1;
  host.effectiveFromDate = null;

  const earliestDate = computeEarliestAllowedDate(
    host,
    nextState,
    request.partitionId,
    localDate,
    forceStartTomorrow,
  );
  host.effectiveFromDate = earliestDate;
  host.lastTimeZone = context.timeZone.trim();
  host.nextAtMs = computeNextRecallAlarmMs({
    nowMs: context.nowMs,
    timeZone: context.timeZone,
    time: nextTime,
    localDate,
    startFromDate: earliestDate,
    startTomorrow: forceStartTomorrow,
  });

  const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
  return {
    reply: {
      ...makeRecallReply(input, nextState, localDate),
      plan,
      ...(withdrawToken ? { withdrawToken } : {}),
    },
    ...(stateMutated ? { state: nextState } : {}),
    host: toPublicHostState(host),
  };
}

function handleRecallTick(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
  eligible: boolean,
): RecallCommandResult {
  const { request, ledger, context } = input;
  const host = normalizeHostState(input.host);
  cleanCrossDayHostArtifacts(host, localDate);

  let withdrawToken: string | undefined = host.pendingWithdrawToken ?? undefined;
  host.pendingWithdrawToken = null;

  // Fail closed when OS notification permission is missing or revoked.
  if (context.permissionGranted !== true) {
    if (host.enabled || host.clickToken !== null || host.delivery?.state === 'delivering') {
      withdrawToken = retireHostPlan(host) ?? withdrawToken;
    }
    const clockError = hasClockAnomaly(host, state, localDate);
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
    const reply = {
      ...makeRecallReply(input, state, localDate),
      plan,
      ...(withdrawToken ? { withdrawToken } : {}),
    };
    return hostMatchesRaw(input.host, host)
      ? { reply }
      : { reply, host: toPublicHostState(host) };
  }

  if (!host.enabled || host.planPartitionId !== request.partitionId) {
    const clockError = hasClockAnomaly(host, state, localDate);
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
    const reply = {
      ...makeRecallReply(input, state, localDate),
      plan,
      ...(withdrawToken ? { withdrawToken } : {}),
    };
    return hostMatchesRaw(input.host, host)
      ? { reply }
      : { reply, host: toPublicHostState(host) };
  }

  if (
    host.planEpoch !== ledger.authorityEpoch ||
    !state.timelineEnabled ||
    !state.enabled
  ) {
    withdrawToken = retireHostPlan(host) ?? withdrawToken;
    const clockError = hasClockAnomaly(host, state, localDate);
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
    return {
      reply: {
        ...makeRecallReply(input, state, localDate),
        plan,
        ...(withdrawToken ? { withdrawToken } : {}),
      },
      host: toPublicHostState(host),
    };
  }

  const clockError = hasClockAnomaly(host, state, localDate);
  if (clockError) {
    host.nextAtMs = null;
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, true);
    const reply = {
      ...makeRecallReply(input, state, localDate),
      plan,
      ...(withdrawToken ? { withdrawToken } : {}),
    };
    return hostMatchesRaw(input.host, host)
      ? { reply }
      : { reply, host: toPublicHostState(host) };
  }

  const hostAllowsToday =
    host.occupiedDay === null || (civilDayDiff(localDate, host.occupiedDay) ?? 0) > 0;
  const stateAllowsToday =
    state.occupiedDay === null || (civilDayDiff(localDate, state.occupiedDay) ?? 0) > 0;
  const notCheckedToday = !isPartitionCheckedOnDate(host, request.partitionId, localDate);
  const notCorrectedToday =
    host.clockCorrectedDay === null || (civilDayDiff(localDate, host.clockCorrectedDay) ?? 0) > 0;
  const planEffectiveToday =
    host.effectiveFromDate === null || (civilDayDiff(localDate, host.effectiveFromDate) ?? 0) >= 0;

  if (
    !hostAllowsToday ||
    !stateAllowsToday ||
    !notCheckedToday ||
    !notCorrectedToday ||
    !planEffectiveToday
  ) {
    const startFromDate = computeEarliestAllowedDate(
      host,
      state,
      request.partitionId,
      localDate,
      !planEffectiveToday ? false : true,
    );
    host.nextAtMs = computeNextRecallAlarmMs({
      nowMs: context.nowMs,
      timeZone: context.timeZone,
      time: host.time,
      localDate,
      startFromDate,
    });
    host.lastTimeZone = context.timeZone.trim();
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, false);
    const reply = {
      ...makeRecallReply(input, state, localDate),
      plan,
      ...(withdrawToken ? { withdrawToken } : {}),
    };
    return hostMatchesRaw(input.host, host)
      ? { reply }
      : { reply, host: toPublicHostState(host) };
  }

  const todayTargetMs = resolveScheduledInstantForDate(localDate, host.time, context.timeZone);
  if (todayTargetMs === null) {
    const tomorrow = addCivilDays(localDate, 1);
    host.nextAtMs = computeNextRecallAlarmMs({
      nowMs: context.nowMs,
      timeZone: context.timeZone,
      time: host.time,
      localDate,
      startFromDate: tomorrow,
      startTomorrow: true,
    });
    host.lastTimeZone = context.timeZone.trim();
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, false);
    const reply = {
      ...makeRecallReply(input, state, localDate),
      plan,
      ...(withdrawToken ? { withdrawToken } : {}),
    };
    return hostMatchesRaw(input.host, host)
      ? { reply }
      : { reply, host: toPublicHostState(host) };
  }

  // Today's local scheduled time has not arrived yet (do not backfill missed yesterday).
  if (context.nowMs < todayTargetMs) {
    host.nextAtMs = todayTargetMs;
    host.lastTimeZone = context.timeZone.trim();
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, false);
    const reply = {
      ...makeRecallReply(input, state, localDate),
      plan,
      ...(withdrawToken ? { withdrawToken } : {}),
    };
    return hostMatchesRaw(input.host, host)
      ? { reply }
      : { reply, host: toPublicHostState(host) };
  }

  // Scheduled moment arrived on an active plan: if not eligible, record lastCheckedDay so restarts/edits/imports won't push today.
  if (!eligible) {
    if (host.lastCheckedDay === localDate) {
      if (!host.checkedPartitionIds.includes(request.partitionId)) {
        host.checkedPartitionIds = [...host.checkedPartitionIds, request.partitionId];
      }
    } else {
      host.lastCheckedDay = localDate;
      host.checkedPartitionIds = [request.partitionId];
    }
    const tomorrow = addCivilDays(localDate, 1);
    host.nextAtMs = computeNextRecallAlarmMs({
      nowMs: context.nowMs,
      timeZone: context.timeZone,
      time: host.time,
      localDate,
      startFromDate: tomorrow,
      startTomorrow: true,
    });
    host.lastTimeZone = context.timeZone.trim();
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, false);
    return {
      reply: {
        ...makeRecallReply(input, state, localDate),
        plan,
        ...(withdrawToken ? { withdrawToken } : {}),
      },
      host: toPublicHostState(host),
    };
  }

  // Eligible and quota available: require trusted host-generated opaque token before occupying.
  if (!isValidOpaqueRecallToken(context.token)) {
    return { reply: failReply('INVALID_TOKEN') };
  }

  const token = context.token;
  withdrawToken = drainActiveHostToken(host) ?? withdrawToken;

  const nextState = cloneRecallState(state);
  nextState.occupiedDay = localDate;
  nextState.recallRev = state.recallRev + 1;

  const tomorrow = addCivilDays(localDate, 1);
  host.occupiedDay = localDate;
  host.lastTimeZone = context.timeZone.trim();
  host.nextAtMs = computeNextRecallAlarmMs({
    nowMs: context.nowMs,
    timeZone: context.timeZone,
    time: host.time,
    localDate,
    startFromDate: tomorrow,
    startTomorrow: true,
  });

  const occupiedAtMs = Math.trunc(context.nowMs);
  host.delivery = {
    token,
    partitionId: request.partitionId,
    authorityEpoch: ledger.authorityEpoch,
    localDate,
    planVersion: host.planVersion,
    authRev: context.authRev,
    state: 'delivering',
    occupiedAtMs,
    settledAtMs: null,
  };
  host.clickToken = {
    token,
    partitionId: request.partitionId,
    authorityEpoch: ledger.authorityEpoch,
    localDate,
    planVersion: host.planVersion,
    authRev: context.authRev,
  };

  const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, false);
  return {
    reply: {
      ...makeRecallReply(input, nextState, localDate),
      plan,
      notifyToken: token,
      ...(withdrawToken ? { withdrawToken } : {}),
    },
    state: nextState,
    host: toPublicHostState(host),
  };
}

function handleRecallVerify(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
  eligible: boolean,
): RecallCommandResult {
  const { request, ledger, context } = input;
  const token = request.token ?? context.token;
  if (!isValidOpaqueRecallToken(token)) {
    return { reply: failReply('INVALID_TOKEN') };
  }

  const host = normalizeHostState(input.host);
  const activeDelivery = host.delivery;
  if (
    !activeDelivery ||
    activeDelivery.token !== token ||
    activeDelivery.state !== 'delivering'
  ) {
    return { reply: failReply('STALE_CONTEXT') };
  }
  if (activeDelivery.partitionId !== request.partitionId) {
    return { reply: failReply('FORBIDDEN') };
  }

  cleanCrossDayHostArtifacts(host, localDate);
  let withdrawToken: string | undefined = host.pendingWithdrawToken ?? undefined;
  host.pendingWithdrawToken = null;

  const clockError = hasClockAnomaly(host, state, localDate);
  const stillValid =
    host.delivery !== null &&
    host.delivery.token === token &&
    host.delivery.state === 'delivering' &&
    host.delivery.localDate === localDate &&
    host.delivery.authorityEpoch === ledger.authorityEpoch &&
    host.delivery.planVersion === host.planVersion &&
    host.delivery.authRev === context.authRev &&
    (request.planVersion === undefined || request.planVersion === host.planVersion) &&
    context.permissionGranted === true &&
    host.enabled &&
    host.planPartitionId === request.partitionId &&
    host.planEpoch === ledger.authorityEpoch &&
    state.timelineEnabled &&
    state.enabled &&
    !clockError &&
    eligible;

  if (!stillValid) {
    // Cancel in-flight delivery without refunding occupiedDay quota; emit withdrawToken for cleanup.
    if (context.permissionGranted !== true) {
      withdrawToken = retireHostPlan(host) ?? token;
    } else if (
      host.planPartitionId === request.partitionId &&
      (host.planEpoch !== ledger.authorityEpoch || !state.timelineEnabled || !state.enabled)
    ) {
      withdrawToken = retireHostPlan(host) ?? token;
    } else {
      withdrawToken = drainActiveHostToken(host) ?? token;
    }
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
    return {
      reply: {
        ...makeRecallReply(input, state, localDate),
        plan,
        withdrawToken,
      },
      host: toPublicHostState(host),
    };
  }

  const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, false);
  const reply = {
    ...makeRecallReply(input, state, localDate),
    plan,
    notifyToken: token,
    ...(withdrawToken ? { withdrawToken } : {}),
  };
  return hostMatchesRaw(input.host, host)
    ? { reply }
    : { reply, host: toPublicHostState(host) };
}

function handleRecallSettle(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
  eligible: boolean,
): RecallCommandResult {
  const { request, ledger, context } = input;
  const token = request.token ?? context.token;
  if (!isValidOpaqueRecallToken(token)) {
    return { reply: failReply('INVALID_TOKEN') };
  }
  if (request.outcome !== 'accepted' && request.outcome !== 'failed') {
    return { reply: failReply('INVALID_INPUT') };
  }

  const host = normalizeHostState(input.host);
  const currentDelivery = host.delivery;
  if (!currentDelivery || currentDelivery.token !== token) {
    return { reply: failReply('STALE_CONTEXT') };
  }
  if (currentDelivery.partitionId !== request.partitionId) {
    return { reply: failReply('FORBIDDEN') };
  }

  // Idempotent replay of the exact same settled outcome.
  if (currentDelivery.state === request.outcome) {
    cleanCrossDayHostArtifacts(host, localDate);
    const clockError = hasClockAnomaly(host, state, localDate);
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
    const reply = {
      ...makeRecallReply(input, state, localDate),
      plan,
    };
    return hostMatchesRaw(input.host, host)
      ? { reply }
      : { reply, host: toPublicHostState(host) };
  }

  if (currentDelivery.state !== 'delivering') {
    return { reply: failReply('STALE_CONTEXT') };
  }

  let withdrawToken: string | undefined = host.pendingWithdrawToken ?? undefined;
  host.pendingWithdrawToken = null;
  const settledAtMs = Math.trunc(context.nowMs);
  const clockError = hasClockAnomaly(host, state, localDate);

  if (request.outcome === 'failed') {
    if (currentDelivery.localDate === localDate) {
      host.delivery = {
        ...currentDelivery,
        state: 'failed',
        settledAtMs,
      };
    } else {
      host.delivery = null;
    }
    if (host.clickToken?.token === token) {
      host.clickToken = null;
    }
    cleanCrossDayHostArtifacts(host, localDate);
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
    return {
      reply: {
        ...makeRecallReply(input, state, localDate),
        plan,
        ...(withdrawToken ? { withdrawToken } : {}),
      },
      host: toPublicHostState(host),
    };
  }

  // outcome === 'accepted': check whether notification remained valid while the OS call was in flight.
  const stillValidForClick =
    currentDelivery.localDate === localDate &&
    currentDelivery.authorityEpoch === ledger.authorityEpoch &&
    currentDelivery.planVersion === host.planVersion &&
    currentDelivery.authRev === context.authRev &&
    context.permissionGranted === true &&
    host.enabled &&
    host.planPartitionId === request.partitionId &&
    host.planEpoch === ledger.authorityEpoch &&
    state.timelineEnabled &&
    state.enabled &&
    !clockError &&
    eligible &&
    host.clickToken?.token === token;

  if (!stillValidForClick) {
    if (currentDelivery.localDate === localDate) {
      host.delivery = {
        ...currentDelivery,
        state: 'accepted',
        settledAtMs,
      };
    } else {
      host.delivery = null;
    }
    if (host.clickToken?.token === token) {
      host.clickToken = null;
    }
    if (context.permissionGranted !== true) {
      withdrawToken = retireHostPlan(host) ?? token;
    } else {
      withdrawToken = token;
    }
    cleanCrossDayHostArtifacts(host, localDate);
    const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, clockError);
    return {
      reply: {
        ...makeRecallReply(input, state, localDate),
        plan,
        withdrawToken,
      },
      host: toPublicHostState(host),
    };
  }

  host.delivery = {
    ...currentDelivery,
    state: 'accepted',
    settledAtMs,
  };
  host.clickToken = {
    token,
    partitionId: request.partitionId,
    authorityEpoch: ledger.authorityEpoch,
    localDate,
    planVersion: host.planVersion,
    authRev: context.authRev,
  };

  const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, false);
  return {
    reply: {
      ...makeRecallReply(input, state, localDate),
      plan,
      ...(withdrawToken ? { withdrawToken } : {}),
    },
    host: toPublicHostState(host),
  };
}

function handleRecallClick(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
  eligible: boolean,
): RecallCommandResult {
  const { request, ledger, context } = input;

  if (context.canNotify !== true || context.permissionGranted !== true) {
    return { reply: failReply('FORBIDDEN', UNAUTHORIZED_CLICK_MESSAGE) };
  }

  const token = request.token ?? context.token;
  if (!isValidOpaqueRecallToken(token)) {
    return { reply: failReply('STALE_CONTEXT', EXPIRED_CLICK_MESSAGE) };
  }

  const host = normalizeHostState(input.host);
  const clickEntry = host.clickToken;
  if (!clickEntry || clickEntry.token !== token) {
    return { reply: failReply('STALE_CONTEXT', EXPIRED_CLICK_MESSAGE) };
  }

  if (
    clickEntry.localDate !== localDate ||
    (request.localDate !== undefined && request.localDate !== localDate)
  ) {
    return { reply: failReply('STALE_CONTEXT', EXPIRED_CLICK_MESSAGE) };
  }

  if (
    !isValidPartitionId(request.partitionId) ||
    request.partitionId !== ledger.partitionId ||
    clickEntry.partitionId !== request.partitionId ||
    request.authorityEpoch !== ledger.authorityEpoch ||
    clickEntry.authorityEpoch !== ledger.authorityEpoch ||
    clickEntry.authRev !== context.authRev
  ) {
    return { reply: failReply('FORBIDDEN', UNAUTHORIZED_CLICK_MESSAGE) };
  }

  if (ledger.migrationPhase !== 'IDLE') {
    return { reply: failReply('MIGRATION_FROZEN', '资料迁移中，回顾已暂停') };
  }

  if (
    host.delivery &&
    host.delivery.token === token &&
    host.delivery.state === 'failed'
  ) {
    return { reply: failReply('STALE_CONTEXT', EXPIRED_CLICK_MESSAGE) };
  }

  const clockError = hasClockAnomaly(host, state, localDate);
  if (
    clockError ||
    !host.enabled ||
    host.planPartitionId !== request.partitionId ||
    host.planEpoch !== ledger.authorityEpoch ||
    clickEntry.planVersion !== host.planVersion ||
    !state.timelineEnabled ||
    !state.enabled ||
    !eligible
  ) {
    return { reply: failReply('STALE_CONTEXT', EXPIRED_CLICK_MESSAGE) };
  }

  cleanCrossDayHostArtifacts(host, localDate);
  const plan = buildPlanSnapshot(host, request.partitionId, ledger.authorityEpoch, false);
  const reply = {
    ...makeRecallReply(input, state, localDate),
    plan,
  };
  return hostMatchesRaw(input.host, host)
    ? { reply }
    : { reply, host: toPublicHostState(host) };
}
