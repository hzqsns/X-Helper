export * from './recall-host';
import { isValidRecallNotifyTime, type RecallHostState } from './recall-host';
import {
  isValidPartitionId,
  isValidPostId,
  isValidSafeHttpsUrl,
  type AuthorityLedgerRecord,
  type AuthorityMode,
  type StoredTimelineRecord,
} from './storage';

export const MAX_RECALL_FRAME_BYTES = 1024 * 1024;
export const MAX_RECALL_PAYLOAD_BYTES = MAX_RECALL_FRAME_BYTES - 4;
export const SAFE_RECALL_WIRE_BYTES = 960 * 1024;

export const RECALL_OPS = [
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
] as const;
export type RecallOp = (typeof RECALL_OPS)[number];

export const RECALL_DELIVERY_OPS = [
  'plan',
  'schedule',
  'tick',
  'verify',
  'settle',
  'click',
] as const;
export type RecallDeliveryOp = (typeof RECALL_DELIVERY_OPS)[number];

export const RECALL_UPDATE_ACTIONS = [
  'enable',
  'disable',
  'seen',
  'dismiss',
  'restoreToday',
  'hidePost',
  'showPost',
  'muteDate',
  'unmuteDate',
  'clear',
  'enableTimeline',
  'disableTimeline',
  'enablePassive',
  'disablePassive',
] as const;
export type RecallUpdateAction = (typeof RECALL_UPDATE_ACTIONS)[number];

export interface RecallPartition {
  partitionId: string;
  authorityEpoch: number;
  displayHandle: string;
  stableAccountId: string | null;
  mode: AuthorityMode;
  canManage: boolean;
  canImport: boolean;
  canNotify: boolean;
}

export interface RecallPlan {
  enabled: boolean;
  time: string;
  version: number;
  otherPartition: boolean;
  clockError: boolean;
  nextAtMs?: number;
}

export interface RecallYearCount {
  year: number;
  count: number;
}

export interface RecallHiddenDateEntry {
  monthDay: string;
  count: number;
  muted: boolean;
}

export interface RecallRequest {
  partitionId: string;
  authorityEpoch: number;
  querySeq: number;
  op: RecallOp;
  year?: number;
  month?: string;
  monthDay?: string;
  postId?: string;
  limit?: number;
  cursor?: string;
  expectedRev?: number;
  localDate?: string;
  mutationId?: string;
  action?: RecallUpdateAction;
  posts?: StoredTimelineRecord[];
  ownerAccountId?: string;
  confirmOwner?: boolean;
  planVersion?: number;
  enabled?: boolean;
  time?: string;
  confirmSwitch?: boolean;
  correctClock?: boolean;
  token?: string;
  outcome?: 'accepted' | 'failed';
}

export interface RecallReplyFailure {
  ok: false;
  error: string;
  code?: string;
}

export interface RecallReplySuccess {
  ok: true;
  partitionId: string;
  authorityEpoch: number;
  querySeq: number;
  recallRev: number;
  localDate: string;
  enabled: boolean;
  timelineEnabled: boolean;
  passiveEnabled: boolean;
  ownerAccountId: string | null;
  seen: boolean;
  dismissed: boolean;
  muted: boolean;
  hasHistory: boolean;
  yearCount: number;
  totalCount: number;
  years: RecallYearCount[];
  items: StoredTimelineRecord[];
  nextCursor?: string | null;
  hiddenDates?: RecallHiddenDateEntry[];
  emptyReason?: string;
  /** Distinct posts inserted or changed, retained on the mutation receipt. */
  imported?: number;
  /** Eligible distinct posts, including unchanged ones. Fresh passive imports only, never persisted. */
  accepted?: number;
  superseded?: boolean;
  plan?: RecallPlan;
  notifyToken?: string;
  withdrawToken?: string;
  month?: string;
  prevMonth?: string | null;
  nextMonth?: string | null;
}

export type RecallReply = RecallReplyFailure | RecallReplySuccess;

export interface RecallContext {
  nowMs: number;
  timeZone: string;
  canManage: boolean;
  canImport: boolean;
  canNotify: boolean;
  permissionGranted?: boolean;
  actorId: string;
  authRev: number;
  token?: string;
}

export interface RecallDismissal {
  localDate: string;
  dismissed: boolean;
}

export interface RecallReceipt {
  mutationId: string;
  op: 'update' | 'import';
  action?: RecallUpdateAction;
  target?: string;
  expectedRev?: number;
  actorId: string;
  authRev: number;
  recallRev: number;
  imported?: number;
  appliedAtMs: number;
}

export interface RecallState {
  ownerAccountId: string | null;
  recallRev: number;
  enabled: boolean;
  timelineEnabled: boolean;
  passiveEnabled: boolean;
  hiddenPostIds: string[];
  mutedMonthDays: string[];
  lastSeenDate: string | null;
  dismissal: RecallDismissal | null;
  occupiedDay: string | null;
  receipts: RecallReceipt[];
  clearedRev?: number;
}

export interface RecallCommandInput {
  request: RecallRequest;
  ledger: AuthorityLedgerRecord;
  posts: readonly StoredTimelineRecord[];
  host?: RecallHostState;
  context: RecallContext;
  usedMutationIds?: ReadonlySet<string>;
}

export interface RecallCommandResult {
  reply: RecallReply;
  state?: RecallState;
  host?: RecallHostState;
  upserts?: StoredTimelineRecord[];
  clear?: boolean;
}

export interface RecallPort {
  partitions(): Promise<RecallPartition[]>;
  run(request: RecallRequest): Promise<RecallReply>;
  grant(partitionId: string): Promise<boolean>;
  requestPermission(): Promise<boolean>;
  subscribe?(listener: () => void): () => void;
}

const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MUTATION_ID_RE = /^[A-Za-z0-9_:-]{1,120}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_DAY_RE = /^(\d{2})-(\d{2})$/;
const YEAR_MONTH_RE = /^(\d{4})-(\d{2})$/;

const RECALL_REQUEST_ALLOWED_KEYS = new Set<string>([
  'partitionId',
  'authorityEpoch',
  'querySeq',
  'op',
  'year',
  'month',
  'monthDay',
  'postId',
  'limit',
  'cursor',
  'expectedRev',
  'localDate',
  'mutationId',
  'action',
  'posts',
  'ownerAccountId',
  'confirmOwner',
  'planVersion',
  'enabled',
  'time',
  'confirmSwitch',
  'correctClock',
  'token',
  'outcome',
]);

const RECALL_STATE_ALLOWED_KEYS = new Set<string>([
  'ownerAccountId',
  'recallRev',
  'enabled',
  'timelineEnabled',
  'passiveEnabled',
  'hiddenPostIds',
  'mutedMonthDays',
  'lastSeenDate',
  'dismissal',
  'occupiedDay',
  'receipts',
  'clearedRev',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function recallUtf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function daysInMonth(year: number, month: number): number {
  if (!Number.isSafeInteger(year) || year < 1 || year > 9999) return 0;
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  if (month >= 1 && month <= 12 && Number.isSafeInteger(month)) return 31;
  return 0;
}

export function isValidRecallAccountId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID_RE.test(value);
}

export function isValidRecallMutationId(value: unknown): value is string {
  return typeof value === 'string' && MUTATION_ID_RE.test(value);
}

export function isValidRecallIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const maxDay = daysInMonth(year, month);
  return maxDay > 0 && day >= 1 && day <= maxDay;
}

export function isValidRecallMonthDay(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = MONTH_DAY_RE.exec(value);
  if (!m) return false;
  const maxDay = daysInMonth(2024, Number(m[1]));
  const day = Number(m[2]);
  return maxDay > 0 && day >= 1 && day <= maxDay;
}

export function isValidRecallYearMonth(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = YEAR_MONTH_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  return year >= 1 && year <= 9999 && month >= 1 && month <= 12;
}

export function isRecallDeliveryOp(op: unknown): op is RecallDeliveryOp {
  return typeof op === 'string' && (RECALL_DELIVERY_OPS as readonly string[]).includes(op);
}

export function createDefaultRecallState(ownerAccountId: string | null = null): RecallState {
  return {
    ownerAccountId: isValidRecallAccountId(ownerAccountId) ? ownerAccountId : null,
    recallRev: 0,
    enabled: true,
    timelineEnabled: true,
    passiveEnabled: true,
    hiddenPostIds: [],
    mutedMonthDays: [],
    lastSeenDate: null,
    dismissal: null,
    occupiedDay: null,
    receipts: [],
  };
}

export const INVALID_RECALL_STATE_MARKER: RecallState = Object.freeze({
  ownerAccountId: null,
  recallRev: -1,
  enabled: false,
  timelineEnabled: false,
  passiveEnabled: false,
  hiddenPostIds: [],
  mutedMonthDays: [],
  lastSeenDate: null,
  dismissal: null,
  occupiedDay: null,
  receipts: [],
});

export function cloneRecallState(state: RecallState): RecallState {
  if (!isValidRecallState(state)) {
    return { ...INVALID_RECALL_STATE_MARKER };
  }
  return {
    ownerAccountId: state.ownerAccountId,
    recallRev: state.recallRev,
    enabled: state.enabled,
    timelineEnabled: state.timelineEnabled,
    passiveEnabled: state.passiveEnabled,
    hiddenPostIds: [...state.hiddenPostIds],
    mutedMonthDays: [...state.mutedMonthDays],
    lastSeenDate: state.lastSeenDate,
    dismissal: state.dismissal ? { ...state.dismissal } : null,
    occupiedDay: state.occupiedDay,
    receipts: state.receipts.map(r => ({ ...r })),
    ...(state.clearedRev !== undefined ? { clearedRev: state.clearedRev } : {}),
  };
}

export function hasRecallState(state: RecallState | undefined): boolean {
  if (state === undefined) return false;
  if (!isValidRecallState(state)) return true;
  return (
    state.enabled !== true ||
    state.timelineEnabled !== true ||
    state.passiveEnabled !== true ||
    state.hiddenPostIds.length > 0 ||
    state.mutedMonthDays.length > 0 ||
    state.lastSeenDate !== null ||
    state.dismissal !== null ||
    state.occupiedDay !== null ||
    state.receipts.length > 0
  );
}

export function isValidRecallReceipt(value: unknown): value is RecallReceipt {
  if (!isPlainRecord(value)) return false;
  if (!isValidRecallMutationId(value.mutationId)) return false;
  if (value.op !== 'update' && value.op !== 'import') return false;
  if (
    value.action !== undefined &&
    (typeof value.action !== 'string' ||
      !(RECALL_UPDATE_ACTIONS as readonly string[]).includes(value.action))
  ) {
    return false;
  }
  if (
    value.target !== undefined &&
    (typeof value.target !== 'string' ||
      value.target.length > 256 ||
      hasControlCharacters(value.target))
  ) {
    return false;
  }
  if (
    value.expectedRev !== undefined &&
    (typeof value.expectedRev !== 'number' ||
      !Number.isSafeInteger(value.expectedRev) ||
      value.expectedRev < 0)
  ) {
    return false;
  }
  if (
    typeof value.actorId !== 'string' ||
    value.actorId.length === 0 ||
    value.actorId.length > 160 ||
    hasControlCharacters(value.actorId)
  ) {
    return false;
  }
  if (
    typeof value.authRev !== 'number' ||
    !Number.isSafeInteger(value.authRev) ||
    value.authRev < 0
  ) {
    return false;
  }
  if (
    typeof value.recallRev !== 'number' ||
    !Number.isSafeInteger(value.recallRev) ||
    value.recallRev < 0
  ) {
    return false;
  }
  if (
    value.imported !== undefined &&
    (typeof value.imported !== 'number' ||
      !Number.isSafeInteger(value.imported) ||
      value.imported < 0)
  ) {
    return false;
  }
  if (
    typeof value.appliedAtMs !== 'number' ||
    !Number.isSafeInteger(value.appliedAtMs) ||
    value.appliedAtMs < 0
  ) {
    return false;
  }
  return true;
}

export function isValidRecallState(value: unknown): value is RecallState {
  if (!isPlainRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (!RECALL_STATE_ALLOWED_KEYS.has(key)) return false;
  }
  if (value.ownerAccountId !== null && !isValidRecallAccountId(value.ownerAccountId)) return false;
  if (
    typeof value.recallRev !== 'number' ||
    !Number.isSafeInteger(value.recallRev) ||
    value.recallRev < 0
  ) {
    return false;
  }
  if (
    typeof value.enabled !== 'boolean' ||
    typeof value.timelineEnabled !== 'boolean' ||
    typeof value.passiveEnabled !== 'boolean'
  ) {
    return false;
  }
  if (!Array.isArray(value.hiddenPostIds) || !value.hiddenPostIds.every(isValidPostId)) {
    return false;
  }
  if (
    !Array.isArray(value.mutedMonthDays) ||
    !value.mutedMonthDays.every(isValidRecallMonthDay)
  ) {
    return false;
  }
  if (value.lastSeenDate !== null && !isValidRecallIsoDate(value.lastSeenDate)) return false;
  if (value.dismissal !== null) {
    if (!isPlainRecord(value.dismissal)) return false;
    if (
      !isValidRecallIsoDate(value.dismissal.localDate) ||
      typeof value.dismissal.dismissed !== 'boolean'
    ) {
      return false;
    }
  }
  if (value.occupiedDay !== null && !isValidRecallIsoDate(value.occupiedDay)) return false;
  if (!Array.isArray(value.receipts) || !value.receipts.every(isValidRecallReceipt)) return false;
  if (
    value.clearedRev !== undefined &&
    (typeof value.clearedRev !== 'number' ||
      !Number.isSafeInteger(value.clearedRev) ||
      value.clearedRev < 0 ||
      value.clearedRev > value.recallRev)
  ) {
    return false;
  }
  return true;
}

function isValidWireTimelinePost(value: unknown): value is StoredTimelineRecord {
  if (!isPlainRecord(value)) return false;
  if (!isValidPartitionId(value.partitionId) || !isValidPostId(value.postId)) return false;
  if (
    typeof value.authorHandle !== 'string' ||
    value.authorHandle.length === 0 ||
    value.authorHandle.length > 64 ||
    hasControlCharacters(value.authorHandle)
  ) {
    return false;
  }
  if (
    typeof value.authorName !== 'string' ||
    value.authorName.length > 200 ||
    value.authorName.includes('\u0000')
  ) {
    return false;
  }
  if (
    typeof value.publishedDate !== 'string' ||
    value.publishedDate.length > 40 ||
    hasControlCharacters(value.publishedDate)
  ) {
    return false;
  }
  if (
    typeof value.publishedMonth !== 'string' ||
    value.publishedMonth.length > 20 ||
    hasControlCharacters(value.publishedMonth)
  ) {
    return false;
  }
  if (typeof value.text !== 'string' || value.text.includes('\u0000')) return false;
  if (typeof value.isExcerpt !== 'boolean') return false;
  if (
    value.codeSnippet !== undefined &&
    (typeof value.codeSnippet !== 'string' || value.codeSnippet.includes('\u0000'))
  ) {
    return false;
  }
  if (!Array.isArray(value.externalLinks) || value.externalLinks.length > 128) return false;
  for (const rawLink of value.externalLinks) {
    if (!isPlainRecord(rawLink)) return false;
    if (!isValidSafeHttpsUrl(rawLink.url)) return false;
    if (
      typeof rawLink.label !== 'string' ||
      rawLink.label.trim().length === 0 ||
      rawLink.label.length > 512 ||
      hasControlCharacters(rawLink.label)
    ) {
      return false;
    }
    if (rawLink.isShortLink !== undefined && typeof rawLink.isShortLink !== 'boolean') {
      return false;
    }
  }
  if (value.source !== 'official_archive' && value.source !== 'web_passive') return false;
  if (
    typeof value.updatedAtMs !== 'number' ||
    !Number.isSafeInteger(value.updatedAtMs) ||
    value.updatedAtMs < 0
  ) {
    return false;
  }
  if (
    value.publishedAtMs !== undefined &&
    value.publishedAtMs !== null &&
    (typeof value.publishedAtMs !== 'number' ||
      !Number.isSafeInteger(value.publishedAtMs) ||
      value.publishedAtMs < 0)
  ) {
    return false;
  }
  if (
    value.authorAccountId !== undefined &&
    value.authorAccountId !== null &&
    !isValidRecallAccountId(value.authorAccountId)
  ) {
    return false;
  }
  if (value.isPreviewTruncated !== undefined && typeof value.isPreviewTruncated !== 'boolean') {
    return false;
  }
  if (
    value.postKind !== undefined &&
    value.postKind !== 'self_original' &&
    value.postKind !== 'self_thread' &&
    value.postKind !== 'self_quote'
  ) {
    return false;
  }
  if (value.isRepost !== undefined && typeof value.isRepost !== 'boolean') return false;
  if (value.isQuote !== undefined && typeof value.isQuote !== 'boolean') return false;
  if (value.isReply !== undefined && typeof value.isReply !== 'boolean') return false;
  if (
    value.inReplyToPostId !== undefined &&
    value.inReplyToPostId !== null &&
    !isValidPostId(value.inReplyToPostId)
  ) {
    return false;
  }
  if (
    value.inReplyToAccountId !== undefined &&
    value.inReplyToAccountId !== null &&
    !isValidRecallAccountId(value.inReplyToAccountId)
  ) {
    return false;
  }
  if (
    value.isConfirmedSelfThread !== undefined &&
    typeof value.isConfirmedSelfThread !== 'boolean'
  ) {
    return false;
  }
  return true;
}

export function isRecallRequest(value: unknown): value is RecallRequest {
  if (!isPlainRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (!RECALL_REQUEST_ALLOWED_KEYS.has(key)) return false;
  }
  if (!isValidPartitionId(value.partitionId)) return false;
  if (
    typeof value.authorityEpoch !== 'number' ||
    !Number.isSafeInteger(value.authorityEpoch) ||
    value.authorityEpoch < 0
  ) {
    return false;
  }
  if (typeof value.querySeq !== 'number' || !Number.isSafeInteger(value.querySeq)) return false;
  if (typeof value.op !== 'string' || !(RECALL_OPS as readonly string[]).includes(value.op)) {
    return false;
  }
  if (
    value.year !== undefined &&
    (typeof value.year !== 'number' || !Number.isSafeInteger(value.year))
  ) {
    return false;
  }
  if (
    value.month !== undefined &&
    (typeof value.month !== 'string' || value.month.length > 32 || hasControlCharacters(value.month))
  ) {
    return false;
  }
  if (
    value.monthDay !== undefined &&
    (typeof value.monthDay !== 'string' ||
      value.monthDay.length > 32 ||
      hasControlCharacters(value.monthDay))
  ) {
    return false;
  }
  if (
    value.postId !== undefined &&
    (typeof value.postId !== 'string' ||
      value.postId.length > 64 ||
      hasControlCharacters(value.postId))
  ) {
    return false;
  }
  if (
    value.limit !== undefined &&
    (typeof value.limit !== 'number' || !Number.isSafeInteger(value.limit))
  ) {
    return false;
  }
  if (
    value.cursor !== undefined &&
    (typeof value.cursor !== 'string' ||
      value.cursor.length > 512 ||
      hasControlCharacters(value.cursor))
  ) {
    return false;
  }
  if (
    value.expectedRev !== undefined &&
    (typeof value.expectedRev !== 'number' ||
      !Number.isSafeInteger(value.expectedRev) ||
      value.expectedRev < 0)
  ) {
    return false;
  }
  if (
    value.localDate !== undefined &&
    (typeof value.localDate !== 'string' ||
      value.localDate.length > 32 ||
      hasControlCharacters(value.localDate))
  ) {
    return false;
  }
  if (value.mutationId !== undefined && !isValidRecallMutationId(value.mutationId)) return false;
  if (
    value.action !== undefined &&
    (typeof value.action !== 'string' ||
      !(RECALL_UPDATE_ACTIONS as readonly string[]).includes(value.action))
  ) {
    return false;
  }
  if (value.posts !== undefined) {
    if (!Array.isArray(value.posts) || !value.posts.every(isValidWireTimelinePost)) return false;
  }
  if (value.ownerAccountId !== undefined && !isValidRecallAccountId(value.ownerAccountId)) {
    return false;
  }
  if (value.confirmOwner !== undefined && typeof value.confirmOwner !== 'boolean') return false;
  if (
    value.planVersion !== undefined &&
    (typeof value.planVersion !== 'number' ||
      !Number.isSafeInteger(value.planVersion) ||
      value.planVersion < 0)
  ) {
    return false;
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return false;
  if (value.time !== undefined && !isValidRecallNotifyTime(value.time)) return false;
  if (value.confirmSwitch !== undefined && typeof value.confirmSwitch !== 'boolean') return false;
  if (value.correctClock !== undefined && typeof value.correctClock !== 'boolean') return false;
  if (
    value.token !== undefined &&
    (typeof value.token !== 'string' ||
      value.token.length === 0 ||
      value.token.length > 256 ||
      hasControlCharacters(value.token))
  ) {
    return false;
  }
  if (
    value.outcome !== undefined &&
    value.outcome !== 'accepted' &&
    value.outcome !== 'failed'
  ) {
    return false;
  }
  try {
    if (recallUtf8ByteLength(JSON.stringify(value)) > MAX_RECALL_PAYLOAD_BYTES) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}
