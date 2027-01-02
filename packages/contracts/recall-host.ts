export const DEFAULT_RECALL_NOTIFY_TIME = '09:00';
export const RECALL_CLOCK_ERROR_THRESHOLD_DAYS = 3;

const RECALL_NOTIFY_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ISO_CIVIL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type RecallDeliveryStatus = 'delivering' | 'accepted' | 'failed';

export interface RecallDeliveryRecord {
  readonly token: string;
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly localDate: string;
  readonly planVersion: number;
  readonly authRev: number;
  readonly state: RecallDeliveryStatus;
  readonly occupiedAtMs: number;
  readonly settledAtMs: number | null;
}

export interface RecallClickTokenRecord {
  readonly token: string;
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly localDate: string;
  readonly planVersion: number;
  readonly authRev: number;
}

/**
 * Host-singleton reminder schedule, occupancy, delivery status, and short-lived click mapping.
 * Persisted strictly in host-local storage (IDB host store or SQLite host table),
 * never exported in partition snapshots or migration bundles.
 */
export interface RecallHostState {
  readonly planPartitionId: string | null;
  readonly planEpoch: number;
  readonly enabled?: boolean;
  readonly time?: string;
  readonly planVersion?: number;
  readonly effectiveFromDate?: string | null;
  readonly lastTimeZone?: string | null;
  readonly nextAtMs?: number | null;
  /** Host-wide latest occupied civil date (YYYY-MM-DD), preserved across partition switches. */
  readonly occupiedDay?: string | null;
  /** Host latest no-match check civil date (YYYY-MM-DD). */
  readonly lastCheckedDay?: string | null;
  /** Partition IDs already checked with no match on `lastCheckedDay`. */
  readonly checkedPartitionIds?: readonly string[];
  /** Same-day suppression date set when user confirms abnormal future clock correction. */
  readonly clockCorrectedDay?: string | null;
  /** Current day's in-flight (`delivering`) or settled (`accepted` | `failed`) delivery record. */
  readonly delivery?: RecallDeliveryRecord | null;
  /** Short-lived opaque notification token mapping for click verification. */
  readonly clickToken?: RecallClickTokenRecord | null;
  /** Token invalidated by out-of-band state update (`invalidateRecallHost`) for best-effort OS withdrawal. */
  readonly pendingWithdrawToken?: string | null;
}

export function isValidRecallNotifyTime(value: unknown): value is string {
  return typeof value === 'string' && RECALL_NOTIFY_TIME_PATTERN.test(value);
}

export function createDefaultRecallHostState(): RecallHostState {
  return {
    planPartitionId: null,
    planEpoch: 0,
    enabled: false,
    time: DEFAULT_RECALL_NOTIFY_TIME,
    planVersion: 0,
    effectiveFromDate: null,
    lastTimeZone: null,
    nextAtMs: null,
    occupiedDay: null,
    lastCheckedDay: null,
    checkedPartitionIds: [],
    clockCorrectedDay: null,
    delivery: null,
    clickToken: null,
    pendingWithdrawToken: null,
  };
}

function isNullableIsoDateString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || (typeof value === 'string' && ISO_CIVIL_DATE_PATTERN.test(value));
}

function isValidDeliveryRecord(value: unknown): value is RecallDeliveryRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.token === 'string' &&
    r.token.length > 0 &&
    r.token.length <= 256 &&
    typeof r.partitionId === 'string' &&
    r.partitionId.length > 0 &&
    typeof r.authorityEpoch === 'number' &&
    Number.isSafeInteger(r.authorityEpoch) &&
    r.authorityEpoch >= 0 &&
    typeof r.localDate === 'string' &&
    ISO_CIVIL_DATE_PATTERN.test(r.localDate) &&
    typeof r.planVersion === 'number' &&
    Number.isSafeInteger(r.planVersion) &&
    r.planVersion >= 0 &&
    typeof r.authRev === 'number' &&
    Number.isSafeInteger(r.authRev) &&
    r.authRev >= 0 &&
    (r.state === 'delivering' || r.state === 'accepted' || r.state === 'failed') &&
    typeof r.occupiedAtMs === 'number' &&
    Number.isSafeInteger(r.occupiedAtMs) &&
    (r.settledAtMs === null || (typeof r.settledAtMs === 'number' && Number.isSafeInteger(r.settledAtMs)))
  );
}

function isValidClickTokenRecord(value: unknown): value is RecallClickTokenRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.token === 'string' &&
    r.token.length > 0 &&
    r.token.length <= 256 &&
    typeof r.partitionId === 'string' &&
    r.partitionId.length > 0 &&
    typeof r.authorityEpoch === 'number' &&
    Number.isSafeInteger(r.authorityEpoch) &&
    r.authorityEpoch >= 0 &&
    typeof r.localDate === 'string' &&
    ISO_CIVIL_DATE_PATTERN.test(r.localDate) &&
    typeof r.planVersion === 'number' &&
    Number.isSafeInteger(r.planVersion) &&
    r.planVersion >= 0 &&
    typeof r.authRev === 'number' &&
    Number.isSafeInteger(r.authRev) &&
    r.authRev >= 0
  );
}

export function isRecallHostState(value: unknown): value is RecallHostState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const h = value as Record<string, unknown>;
  if (h.planPartitionId !== null && (typeof h.planPartitionId !== 'string' || h.planPartitionId.length === 0)) {
    return false;
  }
  if (typeof h.planEpoch !== 'number' || !Number.isSafeInteger(h.planEpoch) || h.planEpoch < 0) {
    return false;
  }
  if (h.enabled !== undefined && typeof h.enabled !== 'boolean') return false;
  if (h.time !== undefined && !isValidRecallNotifyTime(h.time)) return false;
  if (h.planVersion !== undefined && (typeof h.planVersion !== 'number' || !Number.isSafeInteger(h.planVersion) || h.planVersion < 0)) {
    return false;
  }
  if (!isNullableIsoDateString(h.effectiveFromDate)) return false;
  if (h.lastTimeZone !== undefined && h.lastTimeZone !== null && (typeof h.lastTimeZone !== 'string' || h.lastTimeZone.length === 0)) {
    return false;
  }
  if (h.nextAtMs !== undefined && h.nextAtMs !== null && (typeof h.nextAtMs !== 'number' || !Number.isSafeInteger(h.nextAtMs))) {
    return false;
  }
  if (!isNullableIsoDateString(h.occupiedDay)) return false;
  if (!isNullableIsoDateString(h.lastCheckedDay)) return false;
  if (
    h.checkedPartitionIds !== undefined &&
    (!Array.isArray(h.checkedPartitionIds) || h.checkedPartitionIds.some(id => typeof id !== 'string'))
  ) {
    return false;
  }
  if (!isNullableIsoDateString(h.clockCorrectedDay)) return false;
  if (h.delivery !== undefined && h.delivery !== null && !isValidDeliveryRecord(h.delivery)) return false;
  if (h.clickToken !== undefined && h.clickToken !== null && !isValidClickTokenRecord(h.clickToken)) return false;
  if (
    h.pendingWithdrawToken !== undefined &&
    h.pendingWithdrawToken !== null &&
    (typeof h.pendingWithdrawToken !== 'string' || h.pendingWithdrawToken.length === 0 || h.pendingWithdrawToken.length > 256)
  ) {
    return false;
  }
  return true;
}
