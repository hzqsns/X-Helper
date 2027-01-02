import { isValidPartitionId, isValidPostId } from '@xh/contracts';
import type { ExternalLink, TimelineImportBatchInput } from '@xh/contracts';
import {
  daysInGregorianMonth,
  formatCivilDateAtUtcOffset,
  mergeRecallCandidatePost,
  parseGregorianDate,
  resolvePartitionSelfThreads,
  type RecallCandidatePost,
  type SelfOriginalPostKind,
} from './recall';

export const MAX_ARCHIVE_IMPORT_BATCH_SIZE = 200;
export const DEFAULT_ARCHIVE_MAX_FILES = 256;
export const DEFAULT_ARCHIVE_MAX_TOTAL_CHARS = 256 * 1024 * 1024;
export const DEFAULT_ARCHIVE_MAX_RAW_TWEETS = 500_000;

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const HANDLE_PATTERN = /^@?([A-Za-z0-9_]{1,15})$/;
const SAFE_HTTPS_URL_PATTERN =
  /^https:\/\/([A-Za-z0-9-]+\.)*[A-Za-z0-9-]+(?::\d{1,5})?(?:[/?#][^\s]*)?$/i;
const QUOTED_STATUS_URL_PATTERN =
  /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{1,15}\/status\/\d+(?:[/?#].*)?$/i;
const RT_MENTION_PREFIX_PATTERN = /^RT @([A-Za-z0-9_]{1,15}): \S/;

const TWITTER_CREATED_AT_PATTERN =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) {1,2}(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (\d{4})$/;
const ISO_CREATED_AT_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):?(\d{2}))$/;

const MONTH_INDEX_BY_NAME: Readonly<Record<string, number>> = {
  Jan: 1,
  Feb: 2,
  Mar: 3,
  Apr: 4,
  May: 5,
  Jun: 6,
  Jul: 7,
  Aug: 8,
  Sep: 9,
  Oct: 10,
  Nov: 11,
  Dec: 12,
};

const HARD_REASON_PRIORITY: Readonly<
  Record<'foreign_author' | 'pure_repost' | 'reply_to_other' | 'malformed_entry', number>
> = {
  foreign_author: 5,
  pure_repost: 4,
  reply_to_other: 3,
  malformed_entry: 2,
};

export interface ArchiveTextFileInput {
  readonly fileName: string;
  readonly content: string;
}

export type ArchiveDateNormalizer =
  | ((publishedAtMs: number) => string)
  | { readonly kind: 'utc_offset'; readonly utcOffsetMinutes: number }
  | { readonly kind: 'iana_time_zone'; readonly timeZone: string }
  | { readonly kind: 'host_formatter'; readonly formatLocalDate: (publishedAtMs: number) => string };

export interface ArchiveParseOptions {
  readonly partitionId: string;
  readonly ownerAccountId: string;
  readonly files: readonly ArchiveTextFileInput[];
  readonly dateNormalizer: ArchiveDateNormalizer;
  readonly batchSize?: number;
  readonly maxFiles?: number;
  readonly maxTotalChars?: number;
  readonly maxRawTweets?: number;
}

export type ArchivePostRejectionReason =
  | 'malformed_entry'
  | 'foreign_author'
  | 'invalid_date'
  | 'pure_repost'
  | 'reply_to_other'
  | 'unconfirmed_reply';

export type ArchiveRejectionSummary = Readonly<Record<ArchivePostRejectionReason, number>>;

export interface NormalizedArchiveTimelinePost
  extends RecallCandidatePost,
    Omit<TimelineImportBatchInput['posts'][number], 'isExcerpt'> {
  readonly partitionId: string;
  readonly postId: string;
  readonly authorAccountId: string;
  readonly isSelfAuthor: true;
  readonly authorHandle: string;
  readonly authorName: string;
  readonly publishedDate: string;
  readonly publishedMonth: string;
  readonly publishedAtMs: number;
  readonly text: string;
  readonly isExcerpt: boolean;
  readonly externalLinks: readonly ExternalLink[];
  readonly source: 'official_archive';
  readonly postKind: SelfOriginalPostKind;
  readonly updatedAtMs: number;
}

export type ArchiveParseErrorCode =
  | 'PARTITION_REQUIRED'
  | 'INVALID_PARTITION'
  | 'INVALID_OWNER_ACCOUNT_ID'
  | 'INVALID_DATE_STRATEGY'
  | 'INVALID_BATCH_SIZE'
  | 'ARCHIVE_LIMIT_EXCEEDED'
  | 'MISSING_ACCOUNT_FILE'
  | 'MISSING_TWEETS_FILE'
  | 'DUPLICATE_ARCHIVE_FILE'
  | 'UNKNOWN_ARCHIVE_FILE'
  | 'INVALID_ARCHIVE_WRAPPER'
  | 'INVALID_ARCHIVE_JSON'
  | 'INVALID_ACCOUNT_SCHEMA'
  | 'ACCOUNT_MISMATCH';

export interface ArchiveParseSuccess {
  readonly partitionId: string;
  readonly ownerAccountId: string;
  readonly archiveAccount: {
    readonly accountId: string;
    readonly username: string;
    readonly displayName: string;
  };
  readonly posts: readonly NormalizedArchiveTimelinePost[];
  readonly batches: readonly (readonly NormalizedArchiveTimelinePost[])[];
  readonly stats: {
    readonly rawTweetCount: number;
    readonly acceptedCount: number;
    readonly deduplicatedCount: number;
    readonly rejectedTotal: number;
    readonly rejectedByReason: ArchiveRejectionSummary;
  };
}

export type ArchiveParseResult =
  | ({ readonly ok: true } & ArchiveParseSuccess)
  | {
      readonly ok: false;
      readonly code: ArchiveParseErrorCode;
      readonly error: string;
      readonly fileName?: string;
    };

type ArchiveFileDescriptor =
  | { readonly kind: 'account'; readonly slotKey: 'account'; readonly partIndex: 0 }
  | { readonly kind: 'tweets' | 'tweet'; readonly slotKey: string; readonly partIndex: number };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function classifyArchiveFileName(rawFileName: string): ArchiveFileDescriptor | null {
  if (typeof rawFileName !== 'string' || rawFileName.includes('\0')) return null;
  const normalized = rawFileName.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/')) return null;
  const segments = normalized.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) return null;
  if (segments.length > 2 || (segments.length === 2 && segments[0] !== 'data')) return null;

  const base = segments[segments.length - 1]!;
  if (base === 'account.js') return { kind: 'account', slotKey: 'account', partIndex: 0 };
  if (base === 'tweets.js' || base === 'tweet.js') {
    return { kind: base === 'tweets.js' ? 'tweets' : 'tweet', slotKey: 'tweets:0', partIndex: 0 };
  }
  const partMatch = /^(tweets|tweet)-part(0|[1-9]\d*)\.js$/.exec(base);
  if (partMatch) {
    const partIndex = Number(partMatch[2]);
    if (!Number.isSafeInteger(partIndex)) return null;
    return {
      kind: partMatch[1] as 'tweets' | 'tweet',
      slotKey: `tweets:${partIndex}`,
      partIndex,
    };
  }
  return null;
}

function quoteUnsafeJsonIntegers(validJson: string): string | null {
  let out = '';
  let lastCopied = 0;
  let inString = false;
  let changed = false;
  let i = 0;

  while (i < validJson.length) {
    const ch = validJson[i]!;
    if (inString) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      i += 1;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i;
      i += 1;
      while (i < validJson.length) {
        const c = validJson[i]!;
        if ((c >= '0' && c <= '9') || c === '.' || c === 'e' || c === 'E' || c === '+' || c === '-') {
          i += 1;
        } else {
          break;
        }
      }
      const token = validJson.slice(start, i);
      if (/^-?\d{16,}$/.test(token) || (/^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token)))) {
        out += `${validJson.slice(lastCopied, start)}"${token}"`;
        lastCopied = i;
        changed = true;
      }
      continue;
    }
    i += 1;
  }

  return changed ? out + validJson.slice(lastCopied) : null;
}

/**
 * Validates archive filename and anchored `window.YTD.<ns>.part<N> = [...]` wrapper (or standard JSON array)
 * without `eval`, script execution, or loose bracket slicing, while preserving 64-bit Snowflake decimal IDs.
 */
export function unwrapOfficialArchiveJsonArray(
  fileName: string,
  content: string,
):
  | { readonly ok: true; readonly descriptor: ArchiveFileDescriptor; readonly items: readonly unknown[] }
  | { readonly ok: false; readonly code: ArchiveParseErrorCode; readonly error: string; readonly fileName: string } {
  const descriptor = classifyArchiveFileName(fileName);
  if (!descriptor) {
    return {
      ok: false,
      code: 'UNKNOWN_ARCHIVE_FILE',
      error: '仅支持官方档案 account.js、tweets.js / tweets-partN.js 及兼容旧版 tweet.js / tweet-partN.js',
      fileName,
    };
  }
  if (typeof content !== 'string') {
    return { ok: false, code: 'INVALID_ARCHIVE_WRAPPER', error: '档案内容必须为文本字符串', fileName };
  }

  const stripped = (content.startsWith('\uFEFF') ? content.slice(1) : content).trim();
  if (!stripped) {
    return { ok: false, code: 'INVALID_ARCHIVE_WRAPPER', error: '档案文件内容为空', fileName };
  }

  let jsonPayload: string | null = null;
  if (stripped.startsWith('[') && stripped.endsWith(']')) {
    jsonPayload = stripped;
  } else {
    const allowedNamespaces = descriptor.kind === 'account' ? ['account'] : ['tweets', 'tweet'];
    for (const ns of allowedNamespaces) {
      const match = new RegExp(
        `^window\\.YTD\\.${ns}\\.part${descriptor.partIndex}\\s*=\\s*(\\[[\\s\\S]*\\]);?$`,
      ).exec(stripped);
      if (match) {
        jsonPayload = match[1]!;
        break;
      }
    }
  }

  if (jsonPayload === null) {
    return {
      ok: false,
      code: 'INVALID_ARCHIVE_WRAPPER',
      error: '档案包装头尾校验失败，拒绝未知脚本或跨类型赋值包装',
      fileName,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonPayload);
    const losslessPayload = quoteUnsafeJsonIntegers(jsonPayload);
    if (losslessPayload !== null) parsed = JSON.parse(losslessPayload);
  } catch {
    return {
      ok: false,
      code: 'INVALID_ARCHIVE_JSON',
      error: '档案 JSON 载荷语法无效或混入非 JSON 脚本语句',
      fileName,
    };
  }

  if (!Array.isArray(parsed)) {
    return { ok: false, code: 'INVALID_ARCHIVE_JSON', error: '档案顶层载荷必须为 JSON 数组', fileName };
  }

  return { ok: true, descriptor, items: parsed };
}

export function parseArchiveCreatedAtMs(rawCreatedAt: unknown): number | null {
  if (typeof rawCreatedAt !== 'string') return null;
  const trimmed = rawCreatedAt.trim();
  if (!trimmed) return null;

  const twitterMatch = TWITTER_CREATED_AT_PATTERN.exec(trimmed);
  if (twitterMatch) {
    const month = MONTH_INDEX_BY_NAME[twitterMatch[2]!];
    const day = Number(twitterMatch[3]);
    const hour = Number(twitterMatch[4]);
    const minute = Number(twitterMatch[5]);
    const second = Number(twitterMatch[6]);
    const sign = twitterMatch[7] === '-' ? -1 : 1;
    const offsetHour = Number(twitterMatch[8]);
    const offsetMinute = Number(twitterMatch[9]);
    const year = Number(twitterMatch[10]);

    if (!month) return null;
    const maxDay = daysInGregorianMonth(year, month);
    if (
      maxDay === 0 ||
      day < 1 ||
      day > maxDay ||
      hour > 23 ||
      minute > 59 ||
      second > 59 ||
      offsetHour > 14 ||
      offsetMinute > 59 ||
      (offsetHour === 14 && offsetMinute > 0)
    ) {
      return null;
    }
    const offsetMs = sign * (offsetHour * 60 + offsetMinute) * 60_000;
    const epochMs = Date.UTC(year, month - 1, day, hour, minute, second, 0) - offsetMs;
    return Number.isSafeInteger(epochMs) && epochMs >= 0 ? epochMs : null;
  }

  const isoMatch = ISO_CREATED_AT_PATTERN.exec(trimmed);
  if (isoMatch) {
    const parsedDate = parseGregorianDate(isoMatch[1]);
    if (!parsedDate) return null;
    const hour = Number(isoMatch[2]);
    const minute = Number(isoMatch[3]);
    const second = Number(isoMatch[4]);
    const millis = isoMatch[5] ? Number(isoMatch[5].padEnd(3, '0')) : 0;
    if (hour > 23 || minute > 59 || second > 59) return null;

    let offsetMs = 0;
    if (isoMatch[6] !== 'Z') {
      const sign = isoMatch[7] === '-' ? -1 : 1;
      const offsetHour = Number(isoMatch[8]);
      const offsetMinute = Number(isoMatch[9]);
      if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute > 0)) {
        return null;
      }
      offsetMs = sign * (offsetHour * 60 + offsetMinute) * 60_000;
    }

    const epochMs =
      Date.UTC(parsedDate.year, parsedDate.month - 1, parsedDate.day, hour, minute, second, millis) -
      offsetMs;
    return Number.isSafeInteger(epochMs) && epochMs >= 0 ? epochMs : null;
  }

  return null;
}

function buildDateFormatter(
  strategy: ArchiveDateNormalizer,
): ((publishedAtMs: number) => string | null) | null {
  if (typeof strategy === 'function') {
    return ms => {
      try {
        return parseGregorianDate(strategy(ms))?.isoDate ?? null;
      } catch {
        return null;
      }
    };
  }
  if (!strategy || typeof strategy !== 'object') return null;

  if (strategy.kind === 'utc_offset') {
    const offset = strategy.utcOffsetMinutes;
    if (
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < -14 * 60 ||
      offset > 14 * 60
    ) {
      return null;
    }
    return ms => formatCivilDateAtUtcOffset(ms, offset);
  }

  if (strategy.kind === 'iana_time_zone') {
    if (typeof strategy.timeZone !== 'string' || !strategy.timeZone.trim()) return null;
    try {
      const dtf = new Intl.DateTimeFormat('en-US', {
        timeZone: strategy.timeZone.trim(),
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      return ms => {
        if (!Number.isSafeInteger(ms) || ms < 0) return null;
        const parts = dtf.formatToParts(ms);
        const year = parts.find(p => p.type === 'year')?.value;
        const month = parts.find(p => p.type === 'month')?.value;
        const day = parts.find(p => p.type === 'day')?.value;
        if (!year || !month || !day) return null;
        return parseGregorianDate(`${year.padStart(4, '0')}-${month}-${day}`)?.isoDate ?? null;
      };
    } catch {
      return null;
    }
  }

  if (strategy.kind === 'host_formatter') {
    if (typeof strategy.formatLocalDate !== 'function') return null;
    return ms => {
      try {
        return parseGregorianDate(strategy.formatLocalDate(ms))?.isoDate ?? null;
      } catch {
        return null;
      }
    };
  }

  return null;
}

/**
 * Inspects EVERY provided explicit ID candidate individually without `??` coalescing
 * so contradictory or foreign sibling IDs can never be masked by a valid leading field.
 */
function collectExplicitIds(
  values: readonly unknown[],
  validator: (v: string) => boolean,
): { readonly ids: readonly string[]; readonly hasMalformed: boolean } {
  const distinct = new Set<string>();
  let hasMalformed = false;
  for (const v of values) {
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (!trimmed) continue;
      if (validator(trimmed)) distinct.add(trimmed);
      else hasMalformed = true;
    } else if (typeof v === 'number') {
      if (Number.isSafeInteger(v) && v >= 0) {
        const asStr = String(v);
        if (validator(asStr)) distinct.add(asStr);
        else hasMalformed = true;
      } else {
        hasMalformed = true;
      }
    } else {
      hasMalformed = true;
    }
  }
  return { ids: [...distinct], hasMalformed };
}

function isValidAccountId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID_PATTERN.test(value);
}

function normalizeDisplayHandle(raw: unknown): string {
  if (typeof raw !== 'string') return 'self';
  const match = HANDLE_PATTERN.exec(raw.trim());
  return match ? match[1]!.toLowerCase() : 'self';
}

function extractUrlsAndQuoteFlag(entities: unknown): {
  readonly externalLinks: readonly ExternalLink[];
  readonly hasQuotedStatusUrl: boolean;
} {
  if (!isPlainObject(entities) || !Array.isArray(entities.urls)) {
    return { externalLinks: [], hasQuotedStatusUrl: false };
  }
  const linkMap = new Map<string, ExternalLink>();
  let hasQuotedStatusUrl = false;

  for (const entry of entities.urls) {
    if (!isPlainObject(entry)) continue;
    const expanded = typeof entry.expanded_url === 'string' ? entry.expanded_url.trim() : '';
    const shortUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
    const display = typeof entry.display_url === 'string' ? entry.display_url.trim() : '';
    const candidate = expanded || shortUrl;
    if (!candidate || !SAFE_HTTPS_URL_PATTERN.test(candidate)) continue;

    if (QUOTED_STATUS_URL_PATTERN.test(candidate)) {
      hasQuotedStatusUrl = true;
      continue;
    }

    const isShort = /^https:\/\/t\.co\//i.test(candidate);
    const label = display || candidate.replace(/^https:\/\//i, '');
    if (!linkMap.has(candidate)) {
      linkMap.set(candidate, isShort ? { url: candidate, label, isShortLink: true } : { url: candidate, label });
    }
  }

  return { externalLinks: [...linkMap.values()], hasQuotedStatusUrl };
}

/**
 * Evaluates repost vs technical `"RT ..."` original posts by prioritizing structural evidence:
 * 1. Explicit structural repost fields (`retweeted === true`, `is_retweet === true`, `retweeted_status`, `retweeted_status_id*`) -> repost;
 * 2. Text not starting with `RT @<1..15_char_handle>: <body>` (e.g. `"RT Linux..."`, `"RT 低延迟..."`, `"RT: ..."`) -> not a repost;
 * 3. For `RT @<handle>: <body>`:
 *    - When structural evidence is complete (`tweet.retweeted === false` AND `entities.user_mentions` is a well-formed
 *      mention list): excluded if and only if `user_mentions` binds `@<handle>` at index `[3, 4 + handle.length]`;
 *      explicit `user_mentions: []` (or mentions only at later positions) disproves a mention repost and preserves technical originals (`RT @60fps: ...`).
 *    - When `user_mentions` or `retweeted === false` is missing/malformed (incomplete structural evidence),
 *      conservatively excluded due to unresolved ambiguity rather than treating plain text alone as proof of authorship.
 */
function isArchivePureRepost(tweet: Record<string, unknown>, fullText: string): boolean {
  if (tweet.retweeted === true || tweet.is_retweet === true) return true;
  if (tweet.retweeted_status !== undefined && tweet.retweeted_status !== null) return true;
  const rtIds = collectExplicitIds(
    [tweet.retweeted_status_id_str, tweet.retweeted_status_id],
    isValidPostId,
  );
  if (rtIds.ids.length > 0 || rtIds.hasMalformed) return true;

  const rtPrefix = RT_MENTION_PREFIX_PATTERN.exec(fullText);
  if (!rtPrefix) return false;

  if (
    tweet.retweeted !== false ||
    !isPlainObject(tweet.entities) ||
    !Array.isArray(tweet.entities.user_mentions)
  ) {
    return true;
  }

  const expectedHandle = rtPrefix[1]!.toLowerCase();
  const expectedEnd = 4 + expectedHandle.length;
  for (const mention of tweet.entities.user_mentions) {
    if (!isPlainObject(mention) || typeof mention.screen_name !== 'string') return true;
    const indices = mention.indices;
    if (!Array.isArray(indices) || indices.length < 2) return true;
    const startIdx = Number(indices[0]);
    const endIdx = Number(indices[1]);
    if (!Number.isSafeInteger(startIdx) || !Number.isSafeInteger(endIdx) || startIdx < 0 || endIdx < startIdx) {
      return true;
    }
    if (
      mention.screen_name.trim().toLowerCase() === expectedHandle &&
      startIdx === 3 &&
      endIdx === expectedEnd
    ) {
      return true;
    }
  }

  return false;
}

function compareArchivePostsChronologically(
  a: Pick<NormalizedArchiveTimelinePost, 'publishedAtMs' | 'postId'>,
  b: Pick<NormalizedArchiveTimelinePost, 'publishedAtMs' | 'postId'>,
): number {
  if (a.publishedAtMs !== b.publishedAtMs) return a.publishedAtMs - b.publishedAtMs;
  return a.postId < b.postId ? -1 : a.postId > b.postId ? 1 : 0;
}

export function parseOfficialXArchive(options: ArchiveParseOptions): ArchiveParseResult {
  if (typeof options.partitionId !== 'string' || !options.partitionId.trim()) {
    return { ok: false, code: 'PARTITION_REQUIRED', error: '导入官方档案必须指定明确的目标分区' };
  }
  if (!isValidPartitionId(options.partitionId)) {
    return { ok: false, code: 'INVALID_PARTITION', error: '目标分区标识格式无效' };
  }

  const ownerAccountId =
    typeof options.ownerAccountId === 'string' ? options.ownerAccountId.trim() : '';
  if (!isValidAccountId(ownerAccountId)) {
    return {
      ok: false,
      code: 'INVALID_OWNER_ACCOUNT_ID',
      error: '导入官方档案必须提供外部已核验的稳定不可变 ownerAccountId（禁止仅凭 @handle 证明归属）',
    };
  }

  const formatDate = buildDateFormatter(options.dateNormalizer);
  if (!formatDate) {
    return {
      ok: false,
      code: 'INVALID_DATE_STRATEGY',
      error: '必须显式提供合法的日期归一策略（宿主回调 / utc_offset / iana_time_zone）',
    };
  }

  const batchSize = options.batchSize ?? MAX_ARCHIVE_IMPORT_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_ARCHIVE_IMPORT_BATCH_SIZE) {
    return {
      ok: false,
      code: 'INVALID_BATCH_SIZE',
      error: `导入分批大小须为 1..${MAX_ARCHIVE_IMPORT_BATCH_SIZE} 的整数`,
    };
  }

  const maxFiles = options.maxFiles ?? DEFAULT_ARCHIVE_MAX_FILES;
  const maxTotalChars = options.maxTotalChars ?? DEFAULT_ARCHIVE_MAX_TOTAL_CHARS;
  const maxRawTweets = options.maxRawTweets ?? DEFAULT_ARCHIVE_MAX_RAW_TWEETS;
  if (
    !Number.isSafeInteger(maxFiles) ||
    maxFiles < 1 ||
    !Number.isSafeInteger(maxTotalChars) ||
    maxTotalChars < 1 ||
    !Number.isSafeInteger(maxRawTweets) ||
    maxRawTweets < 1 ||
    !Array.isArray(options.files) ||
    options.files.length > maxFiles
  ) {
    return { ok: false, code: 'ARCHIVE_LIMIT_EXCEEDED', error: '档案文件数量或安全上限参数无效' };
  }

  let totalChars = 0;
  for (const file of options.files) {
    if (!file || typeof file.content !== 'string') {
      return { ok: false, code: 'INVALID_ARCHIVE_WRAPPER', error: '档案文件输入结构无效' };
    }
    totalChars += file.content.length;
    if (totalChars > maxTotalChars) {
      return { ok: false, code: 'ARCHIVE_LIMIT_EXCEEDED', error: '档案总文本体积超出允许上限' };
    }
  }

  const seenSlots = new Set<string>();
  let accountItems: readonly unknown[] | null = null;
  let accountFileName = 'account.js';
  const tweetBatchesRaw: { readonly fileName: string; readonly items: readonly unknown[] }[] = [];
  let rawTweetCount = 0;

  for (const file of options.files) {
    const unwrapped = unwrapOfficialArchiveJsonArray(file.fileName, file.content);
    if (!unwrapped.ok) return unwrapped;
    if (seenSlots.has(unwrapped.descriptor.slotKey)) {
      return {
        ok: false,
        code: 'DUPLICATE_ARCHIVE_FILE',
        error: '检测到重复的档案分片槽位，拒绝覆盖式导入',
        fileName: file.fileName,
      };
    }
    seenSlots.add(unwrapped.descriptor.slotKey);

    if (unwrapped.descriptor.kind === 'account') {
      accountItems = unwrapped.items;
      accountFileName = file.fileName;
    } else {
      rawTweetCount += unwrapped.items.length;
      if (rawTweetCount > maxRawTweets) {
        return {
          ok: false,
          code: 'ARCHIVE_LIMIT_EXCEEDED',
          error: '档案推文总条数超出允许上限',
          fileName: file.fileName,
        };
      }
      tweetBatchesRaw.push({ fileName: file.fileName, items: unwrapped.items });
    }
  }

  if (accountItems === null) {
    return { ok: false, code: 'MISSING_ACCOUNT_FILE', error: '缺少官方档案 account.js，无法核验不可变账号归属' };
  }
  if (tweetBatchesRaw.length === 0) {
    return { ok: false, code: 'MISSING_TWEETS_FILE', error: '缺少官方档案 tweets.js 或 tweets-partN.js' };
  }
  if (accountItems.length !== 1 || !isPlainObject(accountItems[0])) {
    return {
      ok: false,
      code: 'INVALID_ACCOUNT_SCHEMA',
      error: 'account.js 必须且只能包含单个合法账号对象',
      fileName: accountFileName,
    };
  }

  const accountWrapper = accountItems[0];
  if (
    !Object.hasOwn(accountWrapper, 'account') ||
    Object.keys(accountWrapper).length !== 1 ||
    !isPlainObject(accountWrapper.account)
  ) {
    return {
      ok: false,
      code: 'INVALID_ACCOUNT_SCHEMA',
      error: 'account.js 顶层结构非法或包含矛盾包装字段',
      fileName: accountFileName,
    };
  }
  const accountObj = accountWrapper.account;

  const archiveAcctIds = collectExplicitIds(
    [
      accountObj.accountId,
      accountObj.account_id,
      accountObj.id,
      accountObj.id_str,
      accountObj.user_id,
      accountObj.user_id_str,
    ],
    isValidAccountId,
  );
  if (archiveAcctIds.hasMalformed || archiveAcctIds.ids.length !== 1) {
    return {
      ok: false,
      code: 'INVALID_ACCOUNT_SCHEMA',
      error: 'account.js 缺少唯一有效的不可变 accountId 或存在矛盾 ID，禁止凭 username 推定归属',
      fileName: accountFileName,
    };
  }
  if (archiveAcctIds.ids[0] !== ownerAccountId) {
    return {
      ok: false,
      code: 'ACCOUNT_MISMATCH',
      error: '档案 accountId 与目标分区已验证 ownerAccountId 不一致，拒绝跨账号导入',
      fileName: accountFileName,
    };
  }

  const displayHandle = normalizeDisplayHandle(accountObj.username);
  const rawDisplayName =
    typeof accountObj.accountDisplayName === 'string' ? accountObj.accountDisplayName.trim() : '';
  const displayName = rawDisplayName || `@${displayHandle}`;

  const rejected: Record<ArchivePostRejectionReason, number> = {
    malformed_entry: 0,
    foreign_author: 0,
    invalid_date: 0,
    pure_repost: 0,
    reply_to_other: 0,
    unconfirmed_reply: 0,
  };
  let deduplicatedCount = 0;

  const seenPostIds = new Set<string>();
  const candidatesById = new Map<string, RecallCandidatePost & { publishedAtMs: number }>();
  const hardRejectById = new Map<
    string,
    { readonly reason: 'foreign_author' | 'pure_repost' | 'reply_to_other' | 'malformed_entry'; readonly priority: number }
  >();
  const softRejectById = new Map<string, 'invalid_date' | 'malformed_entry'>();

  const applyHardReject = (
    postId: string,
    reason: 'foreign_author' | 'pure_repost' | 'reply_to_other' | 'malformed_entry',
  ) => {
    const priority = HARD_REASON_PRIORITY[reason];
    const current = hardRejectById.get(postId);
    if (!current || priority > current.priority) {
      hardRejectById.set(postId, { reason, priority });
    }
    candidatesById.delete(postId);
    softRejectById.delete(postId);
  };

  for (const part of tweetBatchesRaw) {
    for (const rawEntry of part.items) {
      if (!isPlainObject(rawEntry)) {
        rejected.malformed_entry += 1;
        continue;
      }
      const hasTweetProp = Object.hasOwn(rawEntry, 'tweet');
      if (hasTweetProp && Object.keys(rawEntry).length !== 1) {
        rejected.malformed_entry += 1;
        continue;
      }
      const tweet = hasTweetProp ? rawEntry.tweet : rawEntry;
      if (!isPlainObject(tweet)) {
        rejected.malformed_entry += 1;
        continue;
      }

      const postIds = collectExplicitIds([tweet.id_str, tweet.id], isValidPostId);
      if (postIds.hasMalformed || postIds.ids.length !== 1) {
        rejected.malformed_entry += 1;
        continue;
      }
      const postId = postIds.ids[0]!;

      if (
        (tweet.full_text !== undefined && typeof tweet.full_text !== 'string') ||
        (tweet.full_text === undefined && typeof tweet.text !== 'string')
      ) {
        if (seenPostIds.has(postId)) deduplicatedCount += 1;
        else seenPostIds.add(postId);
        applyHardReject(postId, 'malformed_entry');
        continue;
      }
      const rawText = (typeof tweet.full_text === 'string' ? tweet.full_text : tweet.text) as string;

      if (seenPostIds.has(postId)) deduplicatedCount += 1;
      else seenPostIds.add(postId);

      const hasUserProp = Object.hasOwn(tweet, 'user');
      if (hasUserProp && tweet.user !== undefined && tweet.user !== null && !isPlainObject(tweet.user)) {
        applyHardReject(postId, 'malformed_entry');
        continue;
      }
      const userObj = hasUserProp && isPlainObject(tweet.user) ? tweet.user : null;

      // Verify every explicit author ID field without `??` masking.
      const authorIds = collectExplicitIds(
        [
          tweet.author_id,
          tweet.author_id_str,
          tweet.user_id,
          tweet.user_id_str,
          tweet.authorAccountId,
          userObj?.id,
          userObj?.id_str,
          userObj?.accountId,
          userObj?.account_id,
          userObj?.user_id,
          userObj?.user_id_str,
        ],
        isValidAccountId,
      );
      if (authorIds.ids.some(id => id !== ownerAccountId)) {
        applyHardReject(postId, 'foreign_author');
        continue;
      }
      if (authorIds.hasMalformed) {
        applyHardReject(postId, 'malformed_entry');
        continue;
      }

      if (isArchivePureRepost(tweet, rawText)) {
        applyHardReject(postId, 'pure_repost');
        continue;
      }

      const replyUserIds = collectExplicitIds(
        [tweet.in_reply_to_user_id_str, tweet.in_reply_to_user_id],
        isValidAccountId,
      );
      if (replyUserIds.ids.some(id => id !== ownerAccountId)) {
        applyHardReject(postId, 'reply_to_other');
        continue;
      }
      if (replyUserIds.hasMalformed) {
        applyHardReject(postId, 'malformed_entry');
        continue;
      }

      const replyStatusIds = collectExplicitIds(
        [tweet.in_reply_to_status_id_str, tweet.in_reply_to_status_id],
        isValidPostId,
      );
      const quotedIds = collectExplicitIds(
        [tweet.quoted_status_id_str, tweet.quoted_status_id],
        isValidPostId,
      );
      if (
        replyStatusIds.hasMalformed ||
        replyStatusIds.ids.length > 1 ||
        quotedIds.hasMalformed ||
        quotedIds.ids.length > 1
      ) {
        applyHardReject(postId, 'malformed_entry');
        continue;
      }

      if (hardRejectById.has(postId)) continue;

      const publishedAtMs = parseArchiveCreatedAtMs(tweet.created_at);
      const publishedDate = publishedAtMs !== null ? formatDate(publishedAtMs) : null;
      if (publishedAtMs === null || publishedDate === null) {
        if (!candidatesById.has(postId) && !softRejectById.has(postId)) {
          softRejectById.set(postId, 'invalid_date');
        }
        continue;
      }

      const { externalLinks, hasQuotedStatusUrl } = extractUrlsAndQuoteFlag(tweet.entities);
      if (rawText.trim().length === 0 && externalLinks.length === 0) {
        if (!candidatesById.has(postId)) {
          softRejectById.set(postId, 'malformed_entry');
        }
        continue;
      }

      softRejectById.delete(postId);

      const replyStatusId = replyStatusIds.ids[0] ?? null;
      const replyUserId = replyUserIds.ids[0] ?? null;
      const replyScreenName =
        typeof tweet.in_reply_to_screen_name === 'string' && tweet.in_reply_to_screen_name.trim()
          ? tweet.in_reply_to_screen_name.trim()
          : null;
      const isQuote =
        tweet.is_quote_status === true || quotedIds.ids.length === 1 || hasQuotedStatusUrl;
      const isReply = replyStatusId !== null || replyUserId !== null || replyScreenName !== null;

      const candidate: RecallCandidatePost & { publishedAtMs: number } = {
        partitionId: options.partitionId,
        postId,
        publishedDate,
        publishedAtMs,
        text: rawText,
        isExcerpt: tweet.truncated === true,
        externalLinks,
        source: 'official_archive',
        isSelfAuthor: true,
        authorAccountId: ownerAccountId,
        isQuote: isQuote ? true : undefined,
        isReply: isReply ? true : undefined,
        inReplyToPostId: replyStatusId,
        inReplyToAccountId: replyUserId,
      };

      const prev = candidatesById.get(postId);
      if (prev) {
        const candidateFirst =
          candidate.publishedAtMs < prev.publishedAtMs ||
          (candidate.publishedAtMs === prev.publishedAtMs &&
            candidate.publishedDate < prev.publishedDate);
        const merged = candidateFirst
          ? mergeRecallCandidatePost(candidate, prev)
          : mergeRecallCandidatePost(prev, candidate);
        candidatesById.set(postId, {
          ...merged,
          publishedAtMs: Math.min(prev.publishedAtMs, candidate.publishedAtMs),
        });
      } else {
        candidatesById.set(postId, candidate);
      }
    }
  }

  const hardExcludedIds = new Set<string>();
  for (const [postId, entry] of hardRejectById) {
    rejected[entry.reason] += 1;
    hardExcludedIds.add(postId);
  }
  for (const reason of softRejectById.values()) {
    rejected[reason] += 1;
  }

  const { confirmedKinds, rejectedReasons } = resolvePartitionSelfThreads({
    ownerAccountId,
    candidatesById,
    hardExcludedIds,
  });

  const acceptedPosts: NormalizedArchiveTimelinePost[] = [];
  for (const [postId, post] of candidatesById) {
    const kind = confirmedKinds.get(postId);
    if (!kind) {
      const reason = rejectedReasons.get(postId) ?? 'unconfirmed_reply';
      rejected[reason] += 1;
      continue;
    }
    acceptedPosts.push({
      partitionId: options.partitionId,
      postId,
      authorAccountId: ownerAccountId,
      isSelfAuthor: true,
      authorHandle: displayHandle,
      authorName: displayName,
      publishedDate: post.publishedDate,
      publishedMonth: post.publishedDate.slice(0, 7),
      publishedAtMs: post.publishedAtMs,
      text: post.text,
      isExcerpt: Boolean(post.isExcerpt),
      externalLinks: [...(post.externalLinks ?? [])],
      source: 'official_archive',
      postKind: kind,
      updatedAtMs: post.publishedAtMs,
      ...(post.isQuote === true ? { isQuote: true } : {}),
      ...(kind === 'self_thread'
        ? {
            isReply: true,
            inReplyToPostId: post.inReplyToPostId ?? null,
            inReplyToAccountId: ownerAccountId,
            isConfirmedSelfThread: true,
          }
        : {}),
    });
  }

  acceptedPosts.sort(compareArchivePostsChronologically);

  const batches: NormalizedArchiveTimelinePost[][] = [];
  for (let idx = 0; idx < acceptedPosts.length; idx += batchSize) {
    batches.push(acceptedPosts.slice(idx, idx + batchSize));
  }

  const rejectedTotal =
    rejected.malformed_entry +
    rejected.foreign_author +
    rejected.invalid_date +
    rejected.pure_repost +
    rejected.reply_to_other +
    rejected.unconfirmed_reply;

  return {
    ok: true,
    partitionId: options.partitionId,
    ownerAccountId,
    archiveAccount: {
      accountId: ownerAccountId,
      username: displayHandle,
      displayName,
    },
    posts: acceptedPosts,
    batches,
    stats: {
      rawTweetCount,
      acceptedCount: acceptedPosts.length,
      deduplicatedCount,
      rejectedTotal,
      rejectedByReason: rejected,
    },
  };
}
