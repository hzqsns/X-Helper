import { isValidPartitionId, isValidPostId } from '@xh/contracts';
import type { ExternalLink, StoredTimelineRecord } from '@xh/contracts';

export const DEFAULT_RECALL_PAGE_LIMIT = 20;
export const MAX_RECALL_PAGE_LIMIT = 20;

const CURSOR_VERSION = 'rc1';
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_DAY_PATTERN = /^(\d{2})-(\d{2})$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type TimelinePostSource = StoredTimelineRecord['source'];

export interface ParsedGregorianDate {
  readonly isoDate: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly monthDay: string;
  readonly publishedMonth: string;
}

export interface SelfPostClassificationInput {
  readonly postId: string;
  readonly text: string;
  readonly isSelfAuthor?: boolean;
  readonly authorAccountId?: string | null;
  readonly isRepost?: boolean;
  readonly isQuote?: boolean;
  readonly isReply?: boolean;
  readonly inReplyToPostId?: string | null;
  readonly inReplyToAccountId?: string | null;
  readonly isConfirmedSelfThread?: boolean;
}

export interface SelfPostClassificationContext {
  readonly ownerAccountId?: string | null;
  readonly confirmedSelfPostIds?: ReadonlySet<string>;
  readonly rejectedPostIds?: ReadonlySet<string>;
}

export type SelfOriginalPostKind = 'self_original' | 'self_thread' | 'self_quote';

export type SelfPostExclusionReason =
  | 'invalid_post_id'
  | 'not_self_author'
  | 'unverified_author'
  | 'pure_repost'
  | 'reply_to_other'
  | 'unconfirmed_reply';

export type SelfPostClassificationVerdict =
  | { readonly allowed: true; readonly kind: SelfOriginalPostKind }
  | { readonly allowed: false; readonly reason: SelfPostExclusionReason };

/**
 * Minimal pure candidate post shape derived from `@xh/contracts` `StoredTimelineRecord`.
 * Excludes mutable `@handle` / `authorName` and storage `updatedAtMs` from ownership, date, and ordering rules.
 */
export interface RecallCandidatePost
  extends Pick<
      StoredTimelineRecord,
      'partitionId' | 'postId' | 'publishedDate' | 'text' | 'isExcerpt' | 'source'
    >,
    Partial<Pick<StoredTimelineRecord, 'codeSnippet' | 'externalLinks'>> {
  readonly publishedAtMs?: number | null;
  readonly isSelfAuthor?: boolean;
  readonly authorAccountId?: string | null;
  readonly isRepost?: boolean;
  readonly isQuote?: boolean;
  readonly isReply?: boolean;
  readonly inReplyToPostId?: string | null;
  readonly inReplyToAccountId?: string | null;
  readonly isConfirmedSelfThread?: boolean;
}

export interface RecallSuppressionRules {
  readonly hiddenPostIds?: ReadonlySet<string> | readonly string[];
  readonly mutedMonthDays?: ReadonlySet<string> | readonly string[];
}

export interface RecallPostItem {
  readonly partitionId: string;
  readonly postId: string;
  readonly publishedDate: string;
  readonly publishedMonth: string;
  readonly year: number;
  readonly monthDay: string;
  readonly publishedAtMs: number | null;
  readonly text: string;
  readonly isExcerpt: boolean;
  readonly codeSnippet?: string;
  readonly externalLinks: readonly ExternalLink[];
  readonly source: TimelinePostSource;
  readonly postKind: SelfOriginalPostKind;
}

export interface RecallYearSummary {
  readonly year: number;
  readonly postCount: number;
}

export interface RecallYearGroup {
  readonly year: number;
  readonly items: readonly RecallPostItem[];
}

export interface RecallQueryScope {
  readonly partitionId: string;
  readonly localDate: string;
  readonly ownerAccountId?: string | null;
  readonly authorityEpoch?: number;
  readonly recallRev?: number;
  readonly querySeq?: number;
}

export interface RecallEvaluateInput extends RecallQueryScope {
  readonly posts: readonly RecallCandidatePost[];
  readonly suppression?: RecallSuppressionRules;
  readonly year?: number;
  readonly limit?: number;
  readonly cursor?: string | null;
}

export type RecallErrorCode =
  | 'PARTITION_REQUIRED'
  | 'INVALID_PARTITION'
  | 'INVALID_LOCAL_DATE'
  | 'INVALID_YEAR_FILTER'
  | 'INVALID_MONTH_DAY'
  | 'INVALID_POST_ID'
  | 'INVALID_LIMIT'
  | 'INVALID_CURSOR'
  | 'STALE_CURSOR'
  | 'POST_NOT_VISIBLE';

export type RecallEmptyReason =
  | 'no_timeline_history'
  | 'no_match_today'
  | 'all_hidden'
  | 'year_no_match';

export interface RecallEvaluationData {
  readonly partitionId: string;
  readonly localDate: string;
  readonly monthDay: string;
  readonly currentYear: number;
  readonly authorityEpoch?: number;
  readonly recallRev?: number;
  readonly querySeq?: number;
  readonly selectedYear: number | null;
  readonly yearCount: number;
  readonly postCount: number;
  readonly years: readonly RecallYearSummary[];
  readonly filteredPostCount: number;
  readonly hiddenMatchCount: number;
  readonly isDateMuted: boolean;
  readonly items: readonly RecallPostItem[];
  readonly yearGroups: readonly RecallYearGroup[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly emptyReason: RecallEmptyReason | null;
}

export interface RecallHiddenDateSummary {
  readonly monthDay: string;
  readonly isDateMuted: boolean;
  readonly hiddenPostCount: number;
}

export interface RecallHiddenViewData {
  readonly partitionId: string;
  readonly localDate: string | null;
  readonly selectedMonthDay: string | null;
  readonly selectedPostId: string | null;
  readonly mutedMonthDays: readonly string[];
  readonly hiddenDates: readonly RecallHiddenDateSummary[];
  readonly items: readonly RecallPostItem[];
}

export type RecallResult<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly code: RecallErrorCode; readonly error: string };

export function isTrustedTimelineSource(value: unknown): value is TimelinePostSource {
  return value === 'official_archive' || value === 'web_passive';
}

export function isGregorianLeapYear(year: number): boolean {
  return (
    Number.isSafeInteger(year) &&
    year >= 1 &&
    year <= 9999 &&
    ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)
  );
}

export function daysInGregorianMonth(year: number, month: number): number {
  if (!Number.isSafeInteger(year) || year < 1 || year > 9999) return 0;
  if (month === 2) return isGregorianLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  if (month >= 1 && month <= 12 && Number.isSafeInteger(month)) return 31;
  return 0;
}

export function parseGregorianDate(value: unknown): ParsedGregorianDate | null {
  if (typeof value !== 'string') return null;
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const maxDay = daysInGregorianMonth(year, month);
  if (maxDay === 0 || day < 1 || day > maxDay) return null;
  return {
    isoDate: value,
    year,
    month,
    day,
    monthDay: `${match[2]}-${match[3]}`,
    publishedMonth: `${match[1]}-${match[2]}`,
  };
}

export function isValidGregorianDate(value: unknown): value is string {
  return parseGregorianDate(value) !== null;
}

export function isValidMonthDay(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = MONTH_DAY_PATTERN.exec(value);
  if (!match) return false;
  const maxDay = daysInGregorianMonth(2024, Number(match[1]));
  const day = Number(match[2]);
  return maxDay > 0 && day >= 1 && day <= maxDay;
}

/**
 * Converts a UTC epoch timestamp and explicit UTC offset (minutes) into `YYYY-MM-DD`
 * using integer civil-calendar arithmetic, completely independent of host local timezone.
 */
export function formatCivilDateAtUtcOffset(
  timestampMs: number,
  utcOffsetMinutes: number,
): string | null {
  if (
    typeof timestampMs !== 'number' ||
    !Number.isFinite(timestampMs) ||
    typeof utcOffsetMinutes !== 'number' ||
    !Number.isSafeInteger(utcOffsetMinutes) ||
    utcOffsetMinutes < -14 * 60 ||
    utcOffsetMinutes > 14 * 60
  ) {
    return null;
  }
  const days = Math.floor((Math.trunc(timestampMs) + utcOffsetMinutes * 60_000) / MS_PER_DAY);
  const z = days + 719468;
  const era = Math.floor((z >= 0 ? z : z - 146096) / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  if (year < 1 || year > 9999) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function normalizePublishedAtMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeTrimmed(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function compareAsciiStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function verifySelfOwnership(
  input: Pick<SelfPostClassificationInput, 'isSelfAuthor' | 'authorAccountId'>,
  ownerAccountId?: string | null,
): { readonly ok: true } | { readonly ok: false; readonly reason: 'not_self_author' | 'unverified_author' } {
  const ownerAcct = normalizeTrimmed(ownerAccountId);
  const authorAcct = normalizeTrimmed(input.authorAccountId);
  if (input.isSelfAuthor === false) return { ok: false, reason: 'not_self_author' };
  if (ownerAcct && authorAcct) {
    return ownerAcct === authorAcct ? { ok: true } : { ok: false, reason: 'not_self_author' };
  }
  return input.isSelfAuthor === true ? { ok: true } : { ok: false, reason: 'unverified_author' };
}

export function classifySelfOriginalPost(
  input: SelfPostClassificationInput,
  context: SelfPostClassificationContext = {},
): SelfPostClassificationVerdict {
  if (!isValidPostId(input.postId) || typeof input.text !== 'string') {
    return { allowed: false, reason: 'invalid_post_id' };
  }
  const ownership = verifySelfOwnership(input, context.ownerAccountId);
  if (!ownership.ok) return { allowed: false, reason: ownership.reason };
  if (input.isRepost === true) return { allowed: false, reason: 'pure_repost' };

  const ownerAcct = normalizeTrimmed(context.ownerAccountId);
  const authorAcct = normalizeTrimmed(input.authorAccountId);
  const replyToPostId = normalizeTrimmed(input.inReplyToPostId);
  const replyToAcct = normalizeTrimmed(input.inReplyToAccountId);
  const hasReplySignal = input.isReply === true || replyToPostId !== null || replyToAcct !== null;

  if (hasReplySignal) {
    if (
      (ownerAcct !== null && replyToAcct !== null && replyToAcct !== ownerAcct) ||
      (authorAcct !== null && replyToAcct !== null && replyToAcct !== authorAcct)
    ) {
      return { allowed: false, reason: 'reply_to_other' };
    }
    if (replyToPostId === input.postId) return { allowed: false, reason: 'unconfirmed_reply' };
    if (replyToPostId && context.rejectedPostIds?.has(replyToPostId)) {
      return { allowed: false, reason: 'reply_to_other' };
    }
    if (replyToPostId && context.confirmedSelfPostIds?.has(replyToPostId)) {
      return { allowed: true, kind: 'self_thread' };
    }
    if (input.isConfirmedSelfThread === true) {
      if (ownerAcct === null && authorAcct === null && replyToAcct !== null) {
        return { allowed: false, reason: 'unconfirmed_reply' };
      }
      return { allowed: true, kind: 'self_thread' };
    }
    const replyMatchesSelf =
      (ownerAcct !== null && replyToAcct === ownerAcct) ||
      (authorAcct !== null && replyToAcct === authorAcct);
    return {
      allowed: false,
      reason: replyToAcct !== null && !replyMatchesSelf ? 'reply_to_other' : 'unconfirmed_reply',
    };
  }

  return { allowed: true, kind: input.isQuote === true ? 'self_quote' : 'self_original' };
}

function mergeVerifiedSameKeyPost(
  existing: RecallCandidatePost,
  incoming: RecallCandidatePost,
): RecallCandidatePost {
  const existingExcerpt = Boolean(existing.isExcerpt);
  const incomingExcerpt = Boolean(incoming.isExcerpt);
  const keepExistingText =
    (!existingExcerpt && incomingExcerpt) ||
    (existingExcerpt === incomingExcerpt &&
      (existing.text.length > incoming.text.length ||
        (existing.text.length === incoming.text.length &&
          !(existing.text === incoming.text && incoming.source === 'official_archive'))));

  const textOwner = keepExistingText ? existing : incoming;
  const publishedDate = isValidGregorianDate(existing.publishedDate)
    ? existing.publishedDate
    : isValidGregorianDate(incoming.publishedDate)
      ? incoming.publishedDate
      : existing.publishedDate;
  const publishedAtMs =
    normalizePublishedAtMs(existing.publishedAtMs) ?? normalizePublishedAtMs(incoming.publishedAtMs);

  const linkMap = new Map<string, ExternalLink>();
  for (const link of existing.externalLinks ?? []) {
    if (!linkMap.has(link.url)) linkMap.set(link.url, link);
  }
  for (const link of incoming.externalLinks ?? []) {
    if (!linkMap.has(link.url)) linkMap.set(link.url, link);
  }

  return {
    partitionId: existing.partitionId,
    postId: existing.postId,
    publishedDate,
    publishedAtMs,
    text: textOwner.text,
    isExcerpt: Boolean(textOwner.isExcerpt),
    codeSnippet: existing.codeSnippet ?? incoming.codeSnippet,
    externalLinks: [...linkMap.values()],
    source: textOwner.source,
    isSelfAuthor:
      existing.isSelfAuthor === true || incoming.isSelfAuthor === true ? true : undefined,
    authorAccountId:
      normalizeTrimmed(existing.authorAccountId) ?? normalizeTrimmed(incoming.authorAccountId),
    isRepost: existing.isRepost === true || incoming.isRepost === true ? true : undefined,
    isQuote: existing.isQuote === true || incoming.isQuote === true ? true : undefined,
    isReply: existing.isReply === true || incoming.isReply === true ? true : undefined,
    inReplyToPostId:
      normalizeTrimmed(existing.inReplyToPostId) ?? normalizeTrimmed(incoming.inReplyToPostId),
    inReplyToAccountId:
      normalizeTrimmed(existing.inReplyToAccountId) ?? normalizeTrimmed(incoming.inReplyToAccountId),
    isConfirmedSelfThread:
      existing.isConfirmedSelfThread === true || incoming.isConfirmedSelfThread === true
        ? true
        : undefined,
  };
}

/**
 * Merges two verified representations of the exact same `(partitionId, postId)`.
 * Throws `RangeError` if keys, sources, or ownership identities do not match so foreign text/links never leak.
 */
export function mergeRecallCandidatePost(
  existing: RecallCandidatePost,
  incoming: RecallCandidatePost,
): RecallCandidatePost {
  const existingAcct = normalizeTrimmed(existing.authorAccountId);
  const incomingAcct = normalizeTrimmed(incoming.authorAccountId);
  const existingHasProof =
    existing.isSelfAuthor !== false && (existing.isSelfAuthor === true || existingAcct !== null);
  const incomingHasProof =
    incoming.isSelfAuthor !== false && (incoming.isSelfAuthor === true || incomingAcct !== null);

  if (
    !isValidPartitionId(existing.partitionId) ||
    !isValidPostId(existing.postId) ||
    existing.partitionId !== incoming.partitionId ||
    existing.postId !== incoming.postId ||
    !isTrustedTimelineSource(existing.source) ||
    !isTrustedTimelineSource(incoming.source) ||
    !existingHasProof ||
    !incomingHasProof ||
    (existingAcct !== null && incomingAcct !== null && existingAcct !== incomingAcct)
  ) {
    throw new RangeError(
      'mergeRecallCandidatePost requires identical valid (partitionId, postId), trusted sources, and compatible verified ownership',
    );
  }
  return mergeVerifiedSameKeyPost(existing, incoming);
}

export function mergeRecallTimelineBatch(
  existingPosts: readonly RecallCandidatePost[],
  incomingPosts: readonly RecallCandidatePost[],
  options: { readonly ownerAccountId?: string | null } = {},
): RecallCandidatePost[] {
  const byKey = new Map<string, RecallCandidatePost>();
  for (const list of [existingPosts, incomingPosts]) {
    for (const post of list) {
      if (
        !isValidPartitionId(post.partitionId) ||
        !isValidPostId(post.postId) ||
        !isTrustedTimelineSource(post.source) ||
        !verifySelfOwnership(post, options.ownerAccountId).ok
      ) {
        continue;
      }
      const key = `${post.partitionId}:${post.postId}`;
      const prev = byKey.get(key);
      byKey.set(key, prev ? mergeVerifiedSameKeyPost(prev, post) : post);
    }
  }
  return [...byKey.values()];
}

export function compareRecallItems(
  a: Pick<RecallPostItem, 'year' | 'publishedAtMs' | 'postId'>,
  b: Pick<RecallPostItem, 'year' | 'publishedAtMs' | 'postId'>,
): number {
  if (a.year !== b.year) return b.year - a.year;
  if ((a.publishedAtMs !== null) !== (b.publishedAtMs !== null)) {
    return a.publishedAtMs !== null ? -1 : 1;
  }
  if (a.publishedAtMs !== null && b.publishedAtMs !== null && a.publishedAtMs !== b.publishedAtMs) {
    return a.publishedAtMs - b.publishedAtMs;
  }
  return compareAsciiStrings(a.postId, b.postId);
}

export function groupRecallItemsByYear(items: readonly RecallPostItem[]): RecallYearGroup[] {
  const groups: { year: number; items: RecallPostItem[] }[] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last.year === item.year) {
      last.items.push(item);
    } else {
      groups.push({ year: item.year, items: [item] });
    }
  }
  return groups;
}

export type ResolvedThreadRejectionReason = 'pure_repost' | 'reply_to_other' | 'unconfirmed_reply';

/**
 * Shared linear O(N) non-recursive parent-chain resolver used by both `evaluateOnThisDayRecall`
 * and `parseOfficialXArchive` so archive import and recall queries never drift in self-thread semantics.
 */
export function resolvePartitionSelfThreads(params: {
  readonly ownerAccountId?: string | null;
  readonly candidatesById: ReadonlyMap<string, RecallCandidatePost>;
  readonly hardExcludedIds?: ReadonlySet<string>;
}): {
  readonly confirmedKinds: ReadonlyMap<string, SelfOriginalPostKind>;
  readonly rejectedReasons: ReadonlyMap<string, ResolvedThreadRejectionReason>;
} {
  const ownerAcct = normalizeTrimmed(params.ownerAccountId);
  const hardExcluded = params.hardExcludedIds;
  const confirmedKinds = new Map<string, SelfOriginalPostKind>();
  const rejectedReasons = new Map<string, ResolvedThreadRejectionReason>();
  // 0 = active trail (cycle guard), 1 = confirmed self chain, 2 = rejected
  const state = new Map<string, 0 | 1 | 2>();

  for (const startId of params.candidatesById.keys()) {
    if (state.has(startId)) continue;
    const trail: string[] = [];
    let cursorId: string | null = startId;
    let outcome: 1 | 2 = 2;
    let failReason: ResolvedThreadRejectionReason = 'unconfirmed_reply';

    while (cursorId !== null) {
      const existingState = state.get(cursorId);
      if (existingState === 1) {
        outcome = 1;
        break;
      }
      if (existingState === 2) {
        outcome = 2;
        const parentReason = rejectedReasons.get(cursorId);
        failReason =
          parentReason === 'pure_repost' ? 'reply_to_other' : (parentReason ?? 'unconfirmed_reply');
        break;
      }
      if (existingState === 0) {
        outcome = 2;
        failReason = 'unconfirmed_reply';
        break;
      }

      state.set(cursorId, 0);
      trail.push(cursorId);
      const node: RecallCandidatePost = params.candidatesById.get(cursorId)!;

      if (node.isRepost === true) {
        state.set(cursorId, 2);
        rejectedReasons.set(cursorId, 'pure_repost');
        trail.pop();
        outcome = 2;
        failReason = 'reply_to_other';
        break;
      }

      const replyToPostId: string | null = normalizeTrimmed(node.inReplyToPostId);
      const replyToAcct = normalizeTrimmed(node.inReplyToAccountId);
      const authorAcct = normalizeTrimmed(node.authorAccountId);
      const hasReplySignal =
        node.isReply === true || replyToPostId !== null || replyToAcct !== null;

      if (!hasReplySignal) {
        confirmedKinds.set(cursorId, node.isQuote === true ? 'self_quote' : 'self_original');
        state.set(cursorId, 1);
        trail.pop();
        outcome = 1;
        break;
      }

      if (
        (ownerAcct !== null && replyToAcct !== null && replyToAcct !== ownerAcct) ||
        (authorAcct !== null && replyToAcct !== null && replyToAcct !== authorAcct) ||
        (replyToPostId !== null && hardExcluded?.has(replyToPostId))
      ) {
        outcome = 2;
        failReason = 'reply_to_other';
        break;
      }

      if (replyToPostId === cursorId) {
        outcome = 2;
        failReason = 'unconfirmed_reply';
        break;
      }

      const parentNode =
        replyToPostId !== null ? params.candidatesById.get(replyToPostId) : undefined;
      if (parentNode && replyToPostId !== null) {
        const parentAcct = normalizeTrimmed(parentNode.authorAccountId);
        if (parentAcct !== null && replyToAcct !== null && parentAcct !== replyToAcct) {
          outcome = 2;
          failReason = 'reply_to_other';
          break;
        }
        cursorId = replyToPostId;
        continue;
      }

      if (
        node.isConfirmedSelfThread === true &&
        !(ownerAcct === null && authorAcct === null && replyToAcct !== null)
      ) {
        outcome = 1;
      } else {
        outcome = 2;
        const replyMatchesSelf =
          (ownerAcct !== null && replyToAcct === ownerAcct) ||
          (authorAcct !== null && replyToAcct === authorAcct);
        failReason =
          replyToAcct !== null && !replyMatchesSelf && (ownerAcct !== null || authorAcct !== null)
            ? 'reply_to_other'
            : 'unconfirmed_reply';
      }
      break;
    }

    for (const id of trail) {
      state.set(id, outcome);
      if (outcome === 1) {
        confirmedKinds.set(id, 'self_thread');
      } else {
        rejectedReasons.set(id, failReason);
      }
    }
  }

  return { confirmedKinds, rejectedReasons };
}

function hasRenderablePostContent(post: RecallCandidatePost): boolean {
  return (
    post.text.trim().length > 0 ||
    (post.externalLinks?.length ?? 0) > 0 ||
    Boolean(post.codeSnippet?.trim())
  );
}

function collectPartitionSelfPosts(params: {
  partitionId: string;
  ownerAccountId?: string | null;
  posts: readonly RecallCandidatePost[];
  suppression?: RecallSuppressionRules;
}): {
  readonly items: readonly RecallPostItem[];
  readonly hiddenPostIds: ReadonlySet<string>;
  readonly mutedMonthDays: ReadonlySet<string>;
} {
  const mergedByPostId = new Map<string, RecallCandidatePost>();
  const invalidInPartition = new Set<string>();
  const hardNonSelfInPartition = new Set<string>();

  for (const raw of params.posts) {
    if (raw.partitionId !== params.partitionId || !isValidPostId(raw.postId)) continue;
    if (!isTrustedTimelineSource(raw.source) || typeof raw.text !== 'string') {
      invalidInPartition.add(raw.postId);
      continue;
    }
    const ownership = verifySelfOwnership(raw, params.ownerAccountId);
    if (!ownership.ok) {
      invalidInPartition.add(raw.postId);
      if (ownership.reason === 'not_self_author') hardNonSelfInPartition.add(raw.postId);
      continue;
    }
    const existing = mergedByPostId.get(raw.postId);
    mergedByPostId.set(raw.postId, existing ? mergeVerifiedSameKeyPost(existing, raw) : raw);
  }

  for (const hardBadId of hardNonSelfInPartition) {
    mergedByPostId.delete(hardBadId);
    invalidInPartition.add(hardBadId);
  }
  for (const validId of mergedByPostId.keys()) {
    invalidInPartition.delete(validId);
  }

  const { confirmedKinds } = resolvePartitionSelfThreads({
    ownerAccountId: params.ownerAccountId,
    candidatesById: mergedByPostId,
    hardExcludedIds: invalidInPartition,
  });

  const items: RecallPostItem[] = [];
  for (const [postId, post] of mergedByPostId) {
    const postKind = confirmedKinds.get(postId);
    if (!postKind || !hasRenderablePostContent(post)) continue;
    const parsedDate = parseGregorianDate(post.publishedDate);
    if (!parsedDate) continue;
    items.push({
      partitionId: params.partitionId,
      postId,
      publishedDate: parsedDate.isoDate,
      publishedMonth: parsedDate.publishedMonth,
      year: parsedDate.year,
      monthDay: parsedDate.monthDay,
      publishedAtMs: normalizePublishedAtMs(post.publishedAtMs),
      text: post.text,
      isExcerpt: Boolean(post.isExcerpt),
      codeSnippet: post.codeSnippet,
      externalLinks: [...(post.externalLinks ?? [])],
      source: post.source,
      postKind,
    });
  }

  const hiddenPostIds = new Set<string>();
  for (const id of params.suppression?.hiddenPostIds ?? []) {
    if (isValidPostId(id)) hiddenPostIds.add(id);
  }
  const mutedMonthDays = new Set<string>();
  for (const md of params.suppression?.mutedMonthDays ?? []) {
    if (isValidMonthDay(md)) mutedMonthDays.add(md);
  }

  return { items, hiddenPostIds, mutedMonthDays };
}

function parseNonNegativeSafeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseSignedSafeInt(raw: string): number | null {
  if (!/^-?\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function encodeRecallCursor(payload: {
  readonly partitionId: string;
  readonly localDate: string;
  readonly selectedYear: number | null;
  readonly authorityEpoch?: number;
  readonly recallRev?: number;
  readonly querySeq?: number;
  readonly anchorYear: number;
  readonly anchorPublishedAtMs: number | null;
  readonly anchorPostId: string;
}): string {
  return [
    CURSOR_VERSION,
    payload.partitionId,
    payload.localDate,
    payload.selectedYear === null ? '*' : String(payload.selectedYear),
    payload.authorityEpoch === undefined ? '*' : String(payload.authorityEpoch),
    payload.recallRev === undefined ? '*' : String(payload.recallRev),
    payload.querySeq === undefined ? '*' : String(payload.querySeq),
    String(payload.anchorYear),
    payload.anchorPublishedAtMs === null ? 'null' : String(payload.anchorPublishedAtMs),
    payload.anchorPostId,
  ].join('|');
}

function decodeAndValidateRecallCursor(
  rawCursor: string,
  expected: {
    partitionId: string;
    localDate: string;
    selectedYear: number | null;
    authorityEpoch?: number;
    recallRev?: number;
    querySeq?: number;
  },
): RecallResult<{ anchor: Pick<RecallPostItem, 'year' | 'publishedAtMs' | 'postId'> }> {
  const parts = rawCursor.split('|');
  if (parts.length !== 10 || parts[0] !== CURSOR_VERSION) {
    return { ok: false, code: 'INVALID_CURSOR', error: '分页游标格式无效' };
  }
  const [
    ,
    cursorPartitionId,
    cursorLocalDate,
    yearFilterToken,
    epochToken,
    revToken,
    seqToken,
    anchorYearRaw,
    timeToken,
    anchorPostId,
  ] = parts as [string, string, string, string, string, string, string, string, string, string];

  const parsedCursorDate = parseGregorianDate(cursorLocalDate);
  if (!isValidPartitionId(cursorPartitionId) || !parsedCursorDate || !isValidPostId(anchorPostId)) {
    return { ok: false, code: 'INVALID_CURSOR', error: '分页游标字段非法' };
  }

  let cursorSelectedYear: number | null = null;
  if (yearFilterToken !== '*') {
    const parsedYear = parseNonNegativeSafeInt(yearFilterToken);
    if (parsedYear === null || parsedYear < 1 || parsedYear > 9999) {
      return { ok: false, code: 'INVALID_CURSOR', error: '分页游标年份筛选非法' };
    }
    cursorSelectedYear = parsedYear;
  }

  let cursorEpoch: number | undefined;
  if (epochToken !== '*') {
    const parsedEpoch = parseNonNegativeSafeInt(epochToken);
    if (parsedEpoch === null) return { ok: false, code: 'INVALID_CURSOR', error: '分页游标纪元非法' };
    cursorEpoch = parsedEpoch;
  }

  let cursorRev: number | undefined;
  if (revToken !== '*') {
    const parsedRev = parseNonNegativeSafeInt(revToken);
    if (parsedRev === null) return { ok: false, code: 'INVALID_CURSOR', error: '分页游标版本非法' };
    cursorRev = parsedRev;
  }

  let cursorQuerySeq: number | undefined;
  if (seqToken !== '*') {
    const parsedSeq = parseSignedSafeInt(seqToken);
    if (parsedSeq === null) {
      return { ok: false, code: 'INVALID_CURSOR', error: '分页游标查询序号非法' };
    }
    cursorQuerySeq = parsedSeq;
  }

  const anchorYear = parseNonNegativeSafeInt(anchorYearRaw);
  if (anchorYear === null || anchorYear < 1 || anchorYear >= parsedCursorDate.year) {
    return { ok: false, code: 'INVALID_CURSOR', error: '分页游标锚点年份非法' };
  }

  let anchorPublishedAtMs: number | null = null;
  if (timeToken !== 'null') {
    const parsedTime = parseNonNegativeSafeInt(timeToken);
    if (parsedTime === null) {
      return { ok: false, code: 'INVALID_CURSOR', error: '分页游标锚点时间非法' };
    }
    anchorPublishedAtMs = parsedTime;
  }

  if (
    cursorPartitionId !== expected.partitionId ||
    cursorLocalDate !== expected.localDate ||
    cursorSelectedYear !== expected.selectedYear ||
    cursorEpoch !== expected.authorityEpoch ||
    cursorRev !== expected.recallRev ||
    cursorQuerySeq !== expected.querySeq
  ) {
    return {
      ok: false,
      code: 'STALE_CURSOR',
      error: '分页游标已跨日、切区、换序号或过期失效，请从首屏重新查询',
    };
  }

  return {
    ok: true,
    anchor: { year: anchorYear, publishedAtMs: anchorPublishedAtMs, postId: anchorPostId },
  };
}

function validatePartitionParam(partitionId: unknown): RecallResult<{ partitionId: string }> {
  if (typeof partitionId !== 'string' || partitionId.trim().length === 0) {
    return { ok: false, code: 'PARTITION_REQUIRED', error: '必须明确选定单个分区后才能查询那年今日' };
  }
  if (!isValidPartitionId(partitionId)) {
    return { ok: false, code: 'INVALID_PARTITION', error: '分区标识格式无效' };
  }
  return { ok: true, partitionId };
}

export function evaluateOnThisDayRecall(
  input: RecallEvaluateInput,
): RecallResult<RecallEvaluationData> {
  const partCheck = validatePartitionParam(input.partitionId);
  if (!partCheck.ok) return partCheck;

  const today = parseGregorianDate(input.localDate);
  if (!today) {
    return { ok: false, code: 'INVALID_LOCAL_DATE', error: '查询日期必须为有效公历 YYYY-MM-DD' };
  }

  let selectedYear: number | null = null;
  if (input.year !== undefined) {
    if (!Number.isSafeInteger(input.year) || input.year < 1 || input.year > 9999) {
      return { ok: false, code: 'INVALID_YEAR_FILTER', error: '筛选年份必须为有效四位公历年份' };
    }
    selectedYear = input.year;
  }

  const limit = input.limit ?? DEFAULT_RECALL_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECALL_PAGE_LIMIT) {
    return {
      ok: false,
      code: 'INVALID_LIMIT',
      error: `每页条数须为 1..${MAX_RECALL_PAGE_LIMIT} 的整数`,
    };
  }

  let cursorAnchor: Pick<RecallPostItem, 'year' | 'publishedAtMs' | 'postId'> | null = null;
  if (input.cursor !== undefined && input.cursor !== null) {
    if (typeof input.cursor !== 'string' || input.cursor.length === 0) {
      return { ok: false, code: 'INVALID_CURSOR', error: '分页游标不能为空字符串' };
    }
    const decoded = decodeAndValidateRecallCursor(input.cursor, {
      partitionId: partCheck.partitionId,
      localDate: today.isoDate,
      selectedYear,
      authorityEpoch: input.authorityEpoch,
      recallRev: input.recallRev,
      querySeq: input.querySeq,
    });
    if (!decoded.ok) return decoded;
    cursorAnchor = decoded.anchor;
  }

  const { items: partitionItems, hiddenPostIds, mutedMonthDays } = collectPartitionSelfPosts({
    partitionId: partCheck.partitionId,
    ownerAccountId: input.ownerAccountId,
    posts: input.posts,
    suppression: input.suppression,
  });

  const isDateMuted = mutedMonthDays.has(today.monthDay);
  const sameMonthDayPastItems = partitionItems.filter(
    item => item.year < today.year && item.monthDay === today.monthDay,
  );

  const visibleAllYears: RecallPostItem[] = [];
  let hiddenMatchCount = 0;
  for (const item of sameMonthDayPastItems) {
    if (isDateMuted || hiddenPostIds.has(item.postId)) {
      hiddenMatchCount += 1;
    } else {
      visibleAllYears.push(item);
    }
  }

  visibleAllYears.sort(compareRecallItems);

  const yearSummaryMap = new Map<number, number>();
  for (const item of visibleAllYears) {
    yearSummaryMap.set(item.year, (yearSummaryMap.get(item.year) ?? 0) + 1);
  }
  const years: RecallYearSummary[] = [...yearSummaryMap.entries()].map(([year, postCount]) => ({
    year,
    postCount,
  }));

  const filteredItems =
    selectedYear === null
      ? visibleAllYears
      : visibleAllYears.filter(item => item.year === selectedYear);

  let emptyReason: RecallEmptyReason | null = null;
  if (filteredItems.length === 0) {
    emptyReason =
      partitionItems.length === 0
        ? 'no_timeline_history'
        : sameMonthDayPastItems.length === 0
          ? 'no_match_today'
          : visibleAllYears.length === 0
            ? 'all_hidden'
            : 'year_no_match';
  }

  const seekItems = cursorAnchor
    ? filteredItems.filter(item => compareRecallItems(item, cursorAnchor) > 0)
    : filteredItems;
  const pageItems = seekItems.slice(0, limit);
  const hasMore = seekItems.length > limit;
  const lastPageItem = pageItems[pageItems.length - 1];
  const nextCursor =
    hasMore && lastPageItem
      ? encodeRecallCursor({
          partitionId: partCheck.partitionId,
          localDate: today.isoDate,
          selectedYear,
          authorityEpoch: input.authorityEpoch,
          recallRev: input.recallRev,
          querySeq: input.querySeq,
          anchorYear: lastPageItem.year,
          anchorPublishedAtMs: lastPageItem.publishedAtMs,
          anchorPostId: lastPageItem.postId,
        })
      : null;

  return {
    ok: true,
    partitionId: partCheck.partitionId,
    localDate: today.isoDate,
    monthDay: today.monthDay,
    currentYear: today.year,
    authorityEpoch: input.authorityEpoch,
    recallRev: input.recallRev,
    querySeq: input.querySeq,
    selectedYear,
    yearCount: years.length,
    postCount: visibleAllYears.length,
    years,
    filteredPostCount: filteredItems.length,
    hiddenMatchCount,
    isDateMuted,
    items: pageItems,
    yearGroups: groupRecallItemsByYear(pageItems),
    nextCursor,
    hasMore,
    emptyReason,
  };
}

export function findVisibleRecallPostDetail(
  input: RecallQueryScope & {
    readonly posts: readonly RecallCandidatePost[];
    readonly suppression?: RecallSuppressionRules;
    readonly postId: string;
  },
): RecallResult<{ readonly item: RecallPostItem }> {
  const partCheck = validatePartitionParam(input.partitionId);
  if (!partCheck.ok) return partCheck;
  const today = parseGregorianDate(input.localDate);
  if (!today) {
    return { ok: false, code: 'INVALID_LOCAL_DATE', error: '查询日期必须为有效公历 YYYY-MM-DD' };
  }
  if (!isValidPostId(input.postId)) {
    return { ok: false, code: 'INVALID_POST_ID', error: '目标帖子 ID 格式无效' };
  }

  const { items: partitionItems, hiddenPostIds, mutedMonthDays } = collectPartitionSelfPosts({
    partitionId: partCheck.partitionId,
    ownerAccountId: input.ownerAccountId,
    posts: input.posts,
    suppression: input.suppression,
  });

  if (mutedMonthDays.has(today.monthDay) || hiddenPostIds.has(input.postId)) {
    return { ok: false, code: 'POST_NOT_VISIBLE', error: '目标帖子不在当日可见回顾集合内' };
  }
  const found = partitionItems.find(
    item => item.postId === input.postId && item.year < today.year && item.monthDay === today.monthDay,
  );
  if (!found) {
    return { ok: false, code: 'POST_NOT_VISIBLE', error: '目标帖子不在当日可见回顾集合内' };
  }
  return { ok: true, item: found };
}

export function evaluateHiddenRecallView(input: {
  readonly partitionId: string;
  readonly localDate?: string;
  readonly ownerAccountId?: string | null;
  readonly posts: readonly RecallCandidatePost[];
  readonly suppression?: RecallSuppressionRules;
  readonly monthDay?: string;
  readonly postId?: string;
}): RecallResult<RecallHiddenViewData> {
  const partCheck = validatePartitionParam(input.partitionId);
  if (!partCheck.ok) return partCheck;

  let cutoffYear: number | null = null;
  let normalizedLocalDate: string | null = null;
  if (input.localDate !== undefined) {
    const parsedToday = parseGregorianDate(input.localDate);
    if (!parsedToday) {
      return { ok: false, code: 'INVALID_LOCAL_DATE', error: '查询日期必须为有效公历 YYYY-MM-DD' };
    }
    cutoffYear = parsedToday.year;
    normalizedLocalDate = parsedToday.isoDate;
  }

  let selectedMonthDay: string | null = null;
  if (input.monthDay !== undefined) {
    if (!isValidMonthDay(input.monthDay)) {
      return { ok: false, code: 'INVALID_MONTH_DAY', error: '月日参数须为合法公历 MM-DD' };
    }
    selectedMonthDay = input.monthDay;
  }

  let selectedPostId: string | null = null;
  if (input.postId !== undefined) {
    if (selectedMonthDay === null) {
      return {
        ok: false,
        code: 'INVALID_MONTH_DAY',
        error: '查看单条已屏蔽内容必须同时显式指定合法 MM-DD 与 postId',
      };
    }
    if (!isValidPostId(input.postId)) {
      return { ok: false, code: 'INVALID_POST_ID', error: '目标帖子 ID 格式无效' };
    }
    selectedPostId = input.postId;
  }

  const { items: partitionItems, hiddenPostIds, mutedMonthDays } = collectPartitionSelfPosts({
    partitionId: partCheck.partitionId,
    ownerAccountId: input.ownerAccountId,
    posts: input.posts,
    suppression: input.suppression,
  });

  const sortedMutedDays = [...mutedMonthDays].sort(compareAsciiStrings);
  const hiddenByMonthDay = new Map<string, RecallPostItem[]>();
  for (const md of sortedMutedDays) hiddenByMonthDay.set(md, []);

  for (const item of partitionItems) {
    if (cutoffYear !== null && item.year >= cutoffYear) continue;
    if (mutedMonthDays.has(item.monthDay) || hiddenPostIds.has(item.postId)) {
      const bucket = hiddenByMonthDay.get(item.monthDay);
      if (bucket) bucket.push(item);
      else hiddenByMonthDay.set(item.monthDay, [item]);
    }
  }

  const hiddenDates: RecallHiddenDateSummary[] = [...hiddenByMonthDay.keys()]
    .sort(compareAsciiStrings)
    .map(monthDay => ({
      monthDay,
      isDateMuted: mutedMonthDays.has(monthDay),
      hiddenPostCount: hiddenByMonthDay.get(monthDay)?.length ?? 0,
    }));

  const dayItems =
    selectedMonthDay === null
      ? []
      : [...(hiddenByMonthDay.get(selectedMonthDay) ?? [])].sort(compareRecallItems);
  const items =
    selectedPostId === null ? dayItems : dayItems.filter(item => item.postId === selectedPostId);

  return {
    ok: true,
    partitionId: partCheck.partitionId,
    localDate: normalizedLocalDate,
    selectedMonthDay,
    selectedPostId,
    mutedMonthDays: sortedMutedDays,
    hiddenDates,
    items,
  };
}

export function canAppendRecallPage(
  activeQuery: {
    readonly partitionId: string;
    readonly localDate: string;
    readonly querySeq: number;
    readonly selectedYear: number | null;
    readonly authorityEpoch?: number;
    readonly recallRev?: number;
  },
  incomingPage: {
    readonly partitionId: string;
    readonly localDate: string;
    readonly querySeq?: number;
    readonly selectedYear: number | null;
    readonly authorityEpoch?: number;
    readonly recallRev?: number;
    readonly items: readonly Pick<RecallPostItem, 'postId'>[];
  },
  loadedPostIds: ReadonlySet<string> = new Set(),
): boolean {
  if (
    incomingPage.partitionId !== activeQuery.partitionId ||
    incomingPage.localDate !== activeQuery.localDate ||
    incomingPage.querySeq !== activeQuery.querySeq ||
    incomingPage.selectedYear !== activeQuery.selectedYear ||
    incomingPage.authorityEpoch !== activeQuery.authorityEpoch ||
    incomingPage.recallRev !== activeQuery.recallRev
  ) {
    return false;
  }
  const seenInBatch = new Set<string>();
  for (const item of incomingPage.items) {
    if (loadedPostIds.has(item.postId) || seenInBatch.has(item.postId)) return false;
    seenInBatch.add(item.postId);
  }
  return true;
}
