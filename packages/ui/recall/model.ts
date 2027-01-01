import {
  isValidRecallIsoDate,
  isValidRecallMonthDay,
  isValidRecallMutationId,
  isValidRecallYearMonth,
  recallUtf8ByteLength,
  type RecallReplySuccess,
  type RecallYearCount,
  type StoredTimelineRecord,
} from '@xh/contracts';
import {
  MAX_ARCHIVE_IMPORT_BATCH_SIZE,
  type NormalizedArchiveTimelinePost,
} from '@xh/domain/timeline';
import type { RecallPartitionItem, RecallPlanItem } from './types';

export const MAX_IMPORT_FRAME_POSTS = MAX_ARCHIVE_IMPORT_BATCH_SIZE;
export const MAX_IMPORT_FRAME_BYTES = 220 * 1024;
export const REDACTED_NOTIFICATION_TITLE = '那年今日' as const;
export const REDACTED_NOTIFICATION_BODY = '往年的今天，你留下过记录。点开看看吧。' as const;

const HANDLE_CLEAN_PATTERN = /^@?([A-Za-z0-9_]{1,15})$/;
const NUMERIC_STATUS_ID_PATTERN = /^[0-9]{1,32}$/;
const MACHINE_CODE_ONLY_PATTERN = /^[A-Z0-9_:\s.-]+$/;
const INTERNAL_JARGON_PATTERN =
  /分区|epoch|纪元|子范围|mutationId|ownerAccountId|recallRev|authRev|authorityEpoch/i;

export function createRecallMutationId(prefix = 'rcm'): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) || 'rcm';
  let suffix: string;
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    suffix = globalThis.crypto.randomUUID();
  } else if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    suffix = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  } else {
    suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }
  const candidate = `${safePrefix}-${suffix}`;
  return isValidRecallMutationId(candidate) ? candidate : `rcm-${suffix.slice(0, 64)}`;
}

export function formatUserFacingArchiveError(rawError: string): string {
  const text = (rawError || '').trim();
  const upper = text.toUpperCase();
  if (/ACCOUNT_MISMATCH|OWNERACCOUNTID|不一致/.test(upper) || text.includes('不一致')) {
    return '所选档案的账号与当前本机账号不一致，已拒绝导入';
  }
  if (/MISSING_ACCOUNT_FILE/.test(upper) || text.includes('account.js')) {
    return '未找到官方档案中的账号信息文件（account.js），无法核对归属';
  }
  if (/MISSING_TWEETS_FILE/.test(upper)) {
    return '未找到官方档案中的推文记录文件（tweets.js）';
  }
  if (/ARCHIVE_LIMIT_EXCEEDED|ZIP_BOMB/.test(upper)) {
    return '所选档案体积或条目数量超出本机安全导入上限';
  }
  if (!text || MACHINE_CODE_ONLY_PATTERN.test(text)) {
    return '无法读取所选档案文件，请确认选择了完整的 X 官方导出档案';
  }
  return text
    .replaceAll('目标分区', '当前本机账号')
    .replaceAll('当前分区', '当前本机账号')
    .replaceAll('分区', '账号')
    .replaceAll('ownerAccountId', '账号编号')
    .replaceAll('accountId', '账号编号')
    .replaceAll('分片槽位', '档案文件')
    .replaceAll('分片', '文件');
}

export function formatMonthDayLabel(dateOrMonthDay: string): string {
  const raw: unknown = dateOrMonthDay;
  if (isValidRecallIsoDate(raw)) {
    const [, m, d] = dateOrMonthDay.split('-');
    return `${Number(m)} 月 ${Number(d)} 日`;
  }
  if (isValidRecallMonthDay(raw)) {
    const [m, d] = dateOrMonthDay.split('-');
    return `${Number(m)} 月 ${Number(d)} 日`;
  }
  return dateOrMonthDay;
}

export function extractMonthDay(localDate: string): string | null {
  if (!isValidRecallIsoDate(localDate)) return null;
  return localDate.slice(5, 10);
}

export function extractCurrentYear(localDate: string): number | null {
  if (!isValidRecallIsoDate(localDate)) return null;
  return Number(localDate.slice(0, 4));
}

export function formatFullDateLabel(isoDate: string): string {
  if (!isValidRecallIsoDate(isoDate)) return isoDate;
  const [y, m, d] = isoDate.split('-');
  return `${Number(y)} 年 ${Number(m)} 月 ${Number(d)} 日`;
}

export function formatYearMonthLabel(yearMonth: string): string {
  if (!isValidRecallYearMonth(yearMonth)) return yearMonth;
  const [y, m] = yearMonth.split('-');
  return `${Number(y)} 年 ${Number(m)} 月`;
}

export function shiftYearMonth(yearMonth: string, deltaMonths: number): string | null {
  if (!isValidRecallYearMonth(yearMonth) || !Number.isSafeInteger(deltaMonths)) return null;
  const [yearStr, monthStr] = yearMonth.split('-');
  const year = Number(yearStr);
  const monthIndex = Number(monthStr) - 1;
  const totalMonths = year * 12 + monthIndex + deltaMonths;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  if (nextYear < 1970 || nextYear > 9999 || nextMonth < 1 || nextMonth > 12) {
    return null;
  }
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

export function getLocalCivilDateAndZone(now: Date = new Date()): {
  localDate: string;
  timeZone: string;
} {
  let timeZone: string;
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    timeZone = 'UTC';
  }
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const y = parts.find(p => p.type === 'year')?.value;
    const m = parts.find(p => p.type === 'month')?.value;
    const d = parts.find(p => p.type === 'day')?.value;
    if (y && m && d) {
      return { localDate: `${y}-${m}-${d}`, timeZone };
    }
  } catch {
    // Fallback to local getters below.
  }
  const y = String(now.getFullYear()).padStart(4, '0');
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return { localDate: `${y}-${m}-${d}`, timeZone };
}

export function parseInitialRecallGateNotice(search: string): string {
  if (!search) return '';
  try {
    const params = new URLSearchParams(search);
    const notice = params.get('recallNotice');
    if (
      notice === 'expired' ||
      params.get('recallExpired') === '1' ||
      params.get('expired') === '1'
    ) {
      return '这条提醒已过期';
    }
    if (notice === 'reselect' || notice === 'unauthorized') {
      return '请重新选择有权查看的本机账号';
    }
    if (notice === 'frozen') {
      return '资料迁移中，回顾已暂停';
    }
  } catch {
    // Ignore malformed URL search strings.
  }
  return '';
}

export function mergePaginatedRecallItems(
  existing: readonly StoredTimelineRecord[],
  incoming: readonly StoredTimelineRecord[],
): StoredTimelineRecord[] {
  const seen = new Set<string>();
  const merged: StoredTimelineRecord[] = [];
  for (const item of existing) {
    if (!seen.has(item.postId)) {
      seen.add(item.postId);
      merged.push(item);
    }
  }
  for (const item of incoming) {
    if (!seen.has(item.postId)) {
      seen.add(item.postId);
      merged.push(item);
    }
  }
  return merged;
}

export interface YearTimelineGroup {
  year: number;
  fullDateLabel: string;
  totalCount: number;
  items: StoredTimelineRecord[];
}

export function groupTimelineRecordsByYear(
  items: readonly StoredTimelineRecord[],
  yearSummaries: readonly RecallYearCount[],
  localDate: string,
): YearTimelineGroup[] {
  const countMap = new Map<number, number>(yearSummaries.map(y => [y.year, y.count]));
  const monthDay = extractMonthDay(localDate);
  const groups: YearTimelineGroup[] = [];
  const byYear = new Map<number, YearTimelineGroup>();

  for (const item of items) {
    const yearNum = Number(item.publishedDate.slice(0, 4));
    const year = Number.isSafeInteger(yearNum) && yearNum > 0 ? yearNum : 0;
    let group = byYear.get(year);
    if (!group) {
      const dateStr =
        monthDay && year > 0
          ? `${String(year).padStart(4, '0')}-${monthDay}`
          : item.publishedDate;
      group = {
        year,
        fullDateLabel: formatFullDateLabel(dateStr),
        totalCount: countMap.get(year) ?? 0,
        items: [],
      };
      byYear.set(year, group);
      groups.push(group);
    }
    group.items.push(item);
  }

  for (const group of groups) {
    if (group.totalCount < group.items.length) {
      group.totalCount = group.items.length;
    }
  }
  return groups;
}

export function formatRelativeYearLabel(currentYear: number | null, targetYear: number): string {
  if (currentYear !== null && currentYear > targetYear) {
    return `${currentYear - targetYear} 年前`;
  }
  return `${targetYear} 年`;
}

export function partitionYearFilterOptions(
  years: readonly RecallYearCount[],
  selectedYear: number | null,
  maxInline = 4,
): {
  inlineYears: RecallYearCount[];
  overflowYears: RecallYearCount[];
} {
  if (years.length <= maxInline) {
    return { inlineYears: [...years], overflowYears: [] };
  }
  const keepCount = Math.max(1, maxInline - (selectedYear !== null ? 1 : 0));
  const inlineSet = new Set<number>();
  const inlineYears: RecallYearCount[] = [];

  for (const entry of years) {
    if (inlineYears.length < keepCount) {
      inlineSet.add(entry.year);
      inlineYears.push(entry);
    }
  }
  if (selectedYear !== null && !inlineSet.has(selectedYear)) {
    const selectedEntry = years.find(y => y.year === selectedYear);
    if (selectedEntry) {
      inlineSet.add(selectedEntry.year);
      inlineYears.push(selectedEntry);
    }
  }
  const overflowYears = years.filter(y => !inlineSet.has(y.year));
  return { inlineYears, overflowYears };
}

export function toImportTimelineRecord(
  post: NormalizedArchiveTimelinePost,
): StoredTimelineRecord {
  return {
    partitionId: post.partitionId,
    postId: post.postId,
    authorAccountId: post.authorAccountId,
    authorHandle: post.authorHandle,
    authorName: post.authorName,
    publishedDate: post.publishedDate,
    publishedMonth: post.publishedMonth,
    publishedAtMs: post.publishedAtMs,
    text: post.text,
    isExcerpt: post.isExcerpt,
    ...(post.codeSnippet !== undefined ? { codeSnippet: post.codeSnippet } : {}),
    externalLinks: [...post.externalLinks],
    source: 'official_archive',
    postKind: post.postKind,
    updatedAtMs:
      typeof post.updatedAtMs === 'number' && Number.isSafeInteger(post.updatedAtMs)
        ? post.updatedAtMs
        : post.publishedAtMs,
    ...(post.isQuote === true ? { isQuote: true } : {}),
    ...(post.isReply === true ? { isReply: true } : {}),
    ...(post.inReplyToPostId !== undefined ? { inReplyToPostId: post.inReplyToPostId } : {}),
    ...(post.inReplyToAccountId !== undefined
      ? { inReplyToAccountId: post.inReplyToAccountId }
      : {}),
    ...(post.isConfirmedSelfThread === true ? { isConfirmedSelfThread: true } : {}),
  };
}

export function chunkImportPostsForFrame(
  posts: readonly NormalizedArchiveTimelinePost[],
  maxPosts: number = MAX_IMPORT_FRAME_POSTS,
  maxBytes: number = MAX_IMPORT_FRAME_BYTES,
): StoredTimelineRecord[][] {
  if (posts.length === 0) {
    return [[]];
  }
  const safeMaxPosts = Math.max(1, Math.min(maxPosts, MAX_ARCHIVE_IMPORT_BATCH_SIZE));
  const safeMaxBytes = Math.max(4096, maxBytes);

  const chunks: StoredTimelineRecord[][] = [];
  let currentChunk: StoredTimelineRecord[] = [];
  let currentBytes = 2; // '[' + ']'

  for (const rawPost of posts) {
    const record = toImportTimelineRecord(rawPost);
    const recordBytes = recallUtf8ByteLength(JSON.stringify(record));
    const delimiterBytes = currentChunk.length > 0 ? 1 : 0;

    if (
      currentChunk.length > 0 &&
      (currentChunk.length >= safeMaxPosts ||
        currentBytes + delimiterBytes + recordBytes > safeMaxBytes)
    ) {
      chunks.push(currentChunk);
      currentChunk = [record];
      currentBytes = 2 + recordBytes;
    } else {
      currentChunk.push(record);
      currentBytes += delimiterBytes + recordBytes;
    }
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }
  return chunks;
}

export function buildSafeXStatusUrl(authorHandle: string, postId: string): string | null {
  const handleMatch = HANDLE_CLEAN_PATTERN.exec(authorHandle.trim());
  if (!handleMatch) return null;
  const cleanPostId = postId.trim();
  if (!NUMERIC_STATUS_ID_PATTERN.test(cleanPostId)) return null;
  return `https://x.com/${handleMatch[1]}/status/${cleanPostId}`;
}

export function formatSourceBadge(source: StoredTimelineRecord['source']): string {
  return source === 'official_archive' ? 'X 档案' : '网页收录';
}

export function isConfirmedThreadRecord(
  item: StoredTimelineRecord,
  ownerAccountId: string | null,
): boolean {
  if (item.isConfirmedSelfThread !== true && item.postKind !== 'self_thread') return false;
  if (item.inReplyToAccountId && ownerAccountId && item.inReplyToAccountId !== ownerAccountId) {
    return false;
  }
  return true;
}

export function shouldOfferTextExpand(item: StoredTimelineRecord): boolean {
  if (item.isPreviewTruncated === true) return true;
  if (item.codeSnippet && item.codeSnippet.trim().length > 0) return true;
  const lines = item.text.split(/\r?\n/);
  if (lines.length > 4) return true;
  return item.text.length > 180;
}

export function buildNeighborOrder(
  visiblePostIds: readonly string[],
  targetIndex: number,
): string[] {
  const neighbors: string[] = [];
  for (let offset = 1; offset < visiblePostIds.length; offset += 1) {
    const nextIdx = targetIndex + offset;
    const prevIdx = targetIndex - offset;
    if (nextIdx < visiblePostIds.length) {
      neighbors.push(visiblePostIds[nextIdx]!);
    }
    if (prevIdx >= 0) {
      neighbors.push(visiblePostIds[prevIdx]!);
    }
  }
  return neighbors;
}

export function resolveReturnAnchorTarget(
  visiblePostIds: readonly string[],
  anchorPostId: string,
  neighborPostIds: readonly string[],
): { targetPostId: string | null; disappeared: boolean } {
  if (visiblePostIds.includes(anchorPostId)) {
    return { targetPostId: anchorPostId, disappeared: false };
  }
  const visibleSet = new Set(visiblePostIds);
  for (const neighborId of neighborPostIds) {
    if (visibleSet.has(neighborId)) {
      return { targetPostId: neighborId, disappeared: true };
    }
  }
  return {
    targetPostId: visiblePostIds[0] ?? null,
    disappeared: true,
  };
}

export function hasNonDefaultRecallReplyState(reply: RecallReplySuccess | null): boolean {
  if (!reply) return false;
  return (
    reply.recallRev > 0 ||
    !reply.enabled ||
    !reply.timelineEnabled ||
    !reply.passiveEnabled ||
    reply.seen ||
    reply.dismissed ||
    reply.muted
  );
}

export type PartitionGrantUiMode =
  | { kind: 'none' }
  | { kind: 'desktop_unmigrated_ext' }
  | { kind: 'missing_base_permission' }
  | { kind: 'readonly_needs_grant' }
  | { kind: 'paired_ext_needs_grant'; hasStatefulRecall: boolean };

export function resolvePartitionGrantUiMode(
  partition: RecallPartitionItem,
  summaryReply: RecallReplySuccess | null,
  grantedInSession: boolean,
): PartitionGrantUiMode {
  const explicitNeedsGrant =
    partition.needsRecallGrant === true ||
    partition.requiresRecallGrant === true ||
    partition.canGrant === true;
  const explicitAlreadyGranted =
    partition.recallManagementGranted === true ||
    (grantedInSession &&
      partition.recallManagementGranted !== false &&
      !explicitNeedsGrant &&
      partition.canManage);
  const missingBase =
    partition.hasManageSettings === false || partition.canRequestRecallGrant === false;

  if (!partition.canManage) {
    // Desktop listing an unmigrated `EXT_IDB` stub (`canManage: false, canImport: false, canNotify: false`)
    if (
      partition.mode === 'EXT_IDB' &&
      !partition.canImport &&
      !partition.canNotify &&
      partition.paired !== true &&
      !explicitNeedsGrant
    ) {
      return { kind: 'desktop_unmigrated_ext' };
    }
    if (missingBase) {
      return { kind: 'missing_base_permission' };
    }
    return { kind: 'readonly_needs_grant' };
  }

  // `EXT_IDB` locally manageable (`canManage === true`), but already paired with Desktop and needing
  // shared `recallManagementGranted` sub-scope BEFORE migrating stateful recall data (`AC-F05-12`).
  if (partition.mode === 'EXT_IDB') {
    const pairedNeedsGrant =
      explicitNeedsGrant ||
      (partition.paired === true &&
        !explicitAlreadyGranted &&
        partition.needsRecallGrant !== false &&
        partition.requiresRecallGrant !== false &&
        partition.canGrant !== false);

    if (pairedNeedsGrant) {
      if (missingBase) {
        return { kind: 'missing_base_permission' };
      }
      return {
        kind: 'paired_ext_needs_grant',
        hasStatefulRecall: hasNonDefaultRecallReplyState(summaryReply),
      };
    }
  }

  return { kind: 'none' };
}

export function isPlanDeliveryUnconfirmed(
  summaryReply: Pick<RecallReplySuccess, 'emptyReason'> | null,
  plan: RecallPlanItem | null,
): boolean {
  if (summaryReply?.emptyReason === 'delivery_unconfirmed') return true;
  if (!plan) return false;
  return (
    plan.unconfirmed === true ||
    plan.deliveryUnconfirmed === true ||
    plan.deliveryState === 'delivering' ||
    plan.status === 'delivering'
  );
}

export type ClassifiedRecallErrorKind =
  | 'frozen'
  | 'unavailable'
  | 'timeout_unconfirmed'
  | 'expired_notice'
  | 'reselect_account'
  | 'forbidden_manage'
  | 'mode_mismatch'
  | 'corrupt_state'
  | 'conflict'
  | 'generic';

export interface ClassifiedRecallError {
  kind: ClassifiedRecallErrorKind;
  message: string;
  canRetry: boolean;
}

export function classifyRecallError(
  rawError: string,
  contextOp?: 'read' | 'write',
): ClassifiedRecallError {
  const text = (rawError || '').trim();
  const upper = text.toUpperCase();

  if (text.includes('这条提醒已过期') || /EXPIRED|INVALID_TOKEN|CLICK_EXPIRED/.test(upper)) {
    return {
      kind: 'expired_notice',
      message: '这条提醒已过期',
      canRetry: false,
    };
  }
  if (
    text.includes('请重新选择有权查看的本机账号') ||
    /UNPAIRED|EPOCH_MISMATCH|INVALID_PARTITION|PARTITION_NOT_FOUND|PARTITION_REQUIRED|AUTH_REV|REVOKED|STALE_CONTEXT/.test(
      upper,
    )
  ) {
    return {
      kind: 'reselect_account',
      message: '请重新选择有权查看的本机账号',
      canRetry: false,
    };
  }
  // When a READ query (`list` / `summary` / `month`) fails with FORBIDDEN / UNAUTHORIZED,
  // read access itself was revoked — must immediately wipe sensitive state and drop to partition gate!
  if (
    contextOp === 'read' &&
    /FORBIDDEN|UNAUTHORIZED|READ_SEARCH/.test(upper)
  ) {
    return {
      kind: 'reselect_account',
      message: '请重新选择有权查看的本机账号',
      canRetry: false,
    };
  }
  if (text.includes('资料迁移中') || /FROZEN|MIGRAT/.test(upper)) {
    return {
      kind: 'frozen',
      message: '资料迁移中，回顾已暂停',
      canRetry: true,
    };
  }
  if (
    text.includes('桌面服务不可用') ||
    /CORE_UNAVAILABLE|SERVICE_UNAVAILABLE|OFFLINE|ECONNREFUSED|ENOENT|DISCONNECTED|SOCKET/.test(
      upper,
    )
  ) {
    return {
      kind: 'unavailable',
      message: '桌面服务不可用，暂时无法读取回顾',
      canRetry: true,
    };
  }
  if (text.includes('状态待核对') || /TIMEOUT_UNCONFIRMED|TIMEOUT|UNCONFIRMED/.test(upper)) {
    return {
      kind: 'timeout_unconfirmed',
      message: '状态待核对',
      canRetry: true,
    };
  }
  if (/CORRUPT|INVALID_STATE|SCHEMA_ERROR/.test(upper)) {
    return {
      kind: 'corrupt_state',
      message: '本机回顾数据格式异常，已暂停操作以保护现有记录',
      canRetry: false,
    };
  }
  if (/MODE_MISMATCH|NOT_SHARED/.test(upper)) {
    return {
      kind: 'mode_mismatch',
      message: '该账号当前保存在浏览器扩展中，完成迁移后方可在桌面端离线查看回顾',
      canRetry: false,
    };
  }
  if (/ACCOUNT_MISMATCH|INVALID_OWNER_ACCOUNT_ID/.test(upper)) {
    return {
      kind: 'generic',
      message: '所选档案与当前本机账号不一致，已拒绝写入',
      canRetry: false,
    };
  }
  if (/POST_NOT_VISIBLE/.test(upper)) {
    return {
      kind: 'generic',
      message: '这条记录已不可用',
      canRetry: false,
    };
  }
  if (/PLAN_VERSION_CONFLICT/.test(upper)) {
    return {
      kind: 'conflict',
      message: '提醒设置已更新，请核对最新状态后重试',
      canRetry: true,
    };
  }
  if (/CLOCK_CORRECTION_NOT_NEEDED/.test(upper)) {
    return {
      kind: 'generic',
      message: '当前提醒日期无需校正',
      canRetry: false,
    };
  }
  if (/^BUSY$|_BUSY/.test(upper)) {
    return {
      kind: 'generic',
      message: '正在等待上一项确认操作完成，请稍候再试',
      canRetry: true,
    };
  }
  if (/RECALL_GRANT|FORBIDDEN|PERMISSION|READ_ONLY|UNAUTHORIZED/.test(upper)) {
    return {
      kind: 'forbidden_manage',
      message: '当前为只读模式，无法修改回顾设置',
      canRetry: false,
    };
  }
  if (
    /REV_CONFLICT|EXPECTED_REV|STALE_CURSOR|INVALID_CURSOR|SUPERSEDED|STALE_LOCAL_DATE/.test(upper)
  ) {
    return {
      kind: 'conflict',
      message: '回顾状态已更新，正在同步最新内容',
      canRetry: true,
    };
  }
  if (
    /INVALID_INPUT|INVALID_POST_ID|INVALID_MONTH_DAY|INVALID_LIMIT|INVALID_LOCAL_DATE|INVALID_YEAR_FILTER|INVALID_TIME_ZONE|STORAGE_REJECTED/.test(
      upper,
    ) ||
    !text ||
    MACHINE_CODE_ONLY_PATTERN.test(text) ||
    INTERNAL_JARGON_PATTERN.test(text)
  ) {
    return {
      kind: 'generic',
      message: '暂时无法完成这项操作，请刷新后重试',
      canRetry: true,
    };
  }
  return {
    kind: 'generic',
    message: text,
    canRetry: true,
  };
}
