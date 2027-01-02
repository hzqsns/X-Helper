import {
  MAX_RECALL_PAYLOAD_BYTES,
  RECALL_OPS,
  RECALL_UPDATE_ACTIONS,
  SAFE_RECALL_WIRE_BYTES,
  cloneRecallState,
  createDefaultRecallState,
  hasRecallState,
  isRecallDeliveryOp,
  isRecallHostState,
  isRecallRequest,
  isValidPartitionId,
  isValidPostId,
  isValidRecallAccountId,
  isValidRecallIsoDate,
  isValidRecallMutationId,
  isValidRecallState,
  isValidRecallYearMonth,
  isValidSafeHttpsUrl,
  recallUtf8ByteLength,
  type ExternalLink,
  type RecallCommandInput,
  type RecallCommandResult,
  type RecallContext,
  type RecallDismissal,
  type RecallReceipt,
  type RecallReply,
  type RecallReplyFailure,
  type RecallReplySuccess,
  type RecallState,
  type RecallUpdateAction,
  type StoredTimelineRecord,
} from '@xh/contracts';

import { invalidateRecallHost, runRecallDelivery } from './delivery';
import {
  DEFAULT_RECALL_PAGE_LIMIT,
  MAX_RECALL_PAGE_LIMIT,
  compareRecallItems,
  evaluateHiddenRecallView,
  formatCivilDateAtUtcOffset,
  isTrustedTimelineSource,
  isValidGregorianDate,
  isValidMonthDay,
  normalizePublishedAtMs,
  parseGregorianDate,
  resolvePartitionSelfThreads,
  type RecallCandidatePost,
  type SelfOriginalPostKind,
} from './recall';

export const RECALL_LIST_PREVIEW_MAX_CHARS = 500;
export const RECALL_MONTH_PREVIEW_MAX_CHARS = 16_000;
export const RECALL_LIST_CODE_PREVIEW_MAX_CHARS = 1_000;
export const DEFAULT_RECALL_MONTH_LIMIT = 50;
export const MAX_RECALL_MONTH_LIMIT = 200;
export const MAX_RECALL_RECEIPTS = 2_000;
export const MAX_DETAIL_SEGMENT_JSON_BYTES = 768 * 1024;

const SERVICE_CURSOR_VERSION = 'rcs1';
const RECEIPT_DIGEST_PREFIX = 'v1:';
const FIXED_OFFSET_TZ_RE = /^(?:UTC)?([+-])(\d{1,2})(?::?(\d{2}))?$/i;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8Bytes(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
        bytes.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
        i += 1;
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Pure ES2023 FIPS 180-4 SHA-256 hex digest (zero Node/WebCrypto globals) used to fingerprint
 * recall mutations and scrub sensitive targets from persisted receipts.
 */
export function recallSha256Hex(input: string): string {
  const msg = encodeUtf8Bytes(input);
  const bitLen = msg.length * 8;
  const totalLen = (((msg.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(totalLen);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = (((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)) >>> 0;
      const s1 = (((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)) >>> 0;
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(v => v.toString(16).padStart(8, '0'))
    .join('');
}

function hashTargetToken(kind: 'post' | 'md' | 'day', rawValue: string): string {
  return recallSha256Hex(`${kind}:${rawValue}`);
}

function formatReceiptTarget(requestDigest: string, targetDigest?: string): string {
  return targetDigest
    ? `${RECEIPT_DIGEST_PREFIX}${requestDigest}:${targetDigest}`
    : `${RECEIPT_DIGEST_PREFIX}${requestDigest}`;
}

function parseReceiptTarget(
  rawTarget: string | undefined,
): { readonly isHashed: true; readonly requestDigest: string; readonly targetDigest: string | null } | { readonly isHashed: false; readonly raw: string | undefined } {
  if (typeof rawTarget === 'string' && rawTarget.startsWith(RECEIPT_DIGEST_PREFIX)) {
    const rest = rawTarget.slice(RECEIPT_DIGEST_PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep === -1) {
      return { isHashed: true, requestDigest: rest, targetDigest: null };
    }
    return {
      isHashed: true,
      requestDigest: rest.slice(0, sep),
      targetDigest: rest.slice(sep + 1) || null,
    };
  }
  return { isHashed: false, raw: rawTarget };
}

// Match retries without retaining the command body in an extension checkpoint.
export function recallMutationDigest(request: RecallCommandInput['request']): string {
  return request.op === 'import' ? computeImportRequestDigest(request) : computeUpdateRequestDigest(request);
}

function computeUpdateRequestDigest(request: RecallCommandInput['request']): string {
  return recallSha256Hex(
    JSON.stringify({
      op: 'update',
      partitionId: request.partitionId,
      action: request.action ?? null,
      hasExpectedRev: request.expectedRev !== undefined,
      expectedRev: request.expectedRev ?? null,
      hasLocalDate: request.localDate !== undefined,
      localDate: request.localDate ?? null,
      hasPostId: request.postId !== undefined,
      postId: request.postId ?? null,
      hasMonthDay: request.monthDay !== undefined,
      monthDay: request.monthDay ?? null,
    }),
  );
}

function computeImportRequestDigest(request: RecallCommandInput['request']): string {
  const posts = Array.isArray(request.posts)
    ? request.posts.map(p => {
        if (!p || typeof p !== 'object') return null;
        const pWithFlag = p as StoredTimelineRecord & { readonly isSelfAuthor?: unknown };
        const links = Array.isArray(p.externalLinks)
          ? p.externalLinks.map(link =>
              link && typeof link === 'object'
                ? {
                    url: link.url,
                    label: link.label,
                    hasShortFlag: link.isShortLink !== undefined,
                    isShortLink: Boolean(link.isShortLink),
                  }
                : null,
            )
          : null;
        return {
          partitionId: p.partitionId,
          postId: p.postId,
          hasAuthorAccountId: p.authorAccountId !== undefined,
          authorAccountId: p.authorAccountId ?? null,
          hasIsSelfAuthor: pWithFlag.isSelfAuthor !== undefined,
          isSelfAuthor: pWithFlag.isSelfAuthor ?? null,
          authorHandle: p.authorHandle,
          authorName: p.authorName,
          publishedDate: p.publishedDate,
          publishedMonth: p.publishedMonth,
          hasPublishedAtMs: p.publishedAtMs !== undefined,
          publishedAtMs: p.publishedAtMs ?? null,
          text: p.text,
          isExcerpt: p.isExcerpt,
          hasCodeSnippet: p.codeSnippet !== undefined,
          codeSnippet: p.codeSnippet ?? null,
          externalLinks: links,
          source: p.source,
          hasPostKind: p.postKind !== undefined,
          postKind: p.postKind ?? null,
          isRepost: Boolean(p.isRepost),
          isQuote: Boolean(p.isQuote),
          isReply: Boolean(p.isReply),
          inReplyToPostId: p.inReplyToPostId ?? null,
          inReplyToAccountId: p.inReplyToAccountId ?? null,
          isConfirmedSelfThread: Boolean(p.isConfirmedSelfThread),
        };
      })
    : null;
  return recallSha256Hex(
    JSON.stringify({
      op: 'import',
      partitionId: request.partitionId,
      hasExpectedRev: request.expectedRev !== undefined,
      expectedRev: request.expectedRev ?? null,
      hasLocalDate: request.localDate !== undefined,
      localDate: request.localDate ?? null,
      hasOwnerAccountId: request.ownerAccountId !== undefined,
      ownerAccountId: request.ownerAccountId ?? null,
      hasConfirmOwner: request.confirmOwner !== undefined,
      confirmOwner: request.confirmOwner ?? null,
      posts,
    }),
  );
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function failReply(code: string, error: string = code): RecallCommandResult {
  const reply: RecallReplyFailure = { ok: false, code, error };
  return { reply };
}

/**
 * Resolves authoritative civil `YYYY-MM-DD` from trusted host `(nowMs, timeZone)`.
 * Supports both IANA timezones (`Asia/Shanghai`, `America/New_York`, `UTC`) and explicit UTC offsets (`+08:00`, `UTC-5`).
 */
export function resolveRecallLocalDate(nowMs: number, timeZone: string): string | null {
  if (typeof nowMs !== 'number' || !Number.isSafeInteger(nowMs)) return null;
  if (typeof timeZone !== 'string') return null;
  const tz = timeZone.trim();
  if (!tz) return null;

  if (tz.toUpperCase() === 'UTC' || tz.toUpperCase() === 'GMT' || tz === 'Z') {
    return formatCivilDateAtUtcOffset(nowMs, 0);
  }

  const fixedMatch = FIXED_OFFSET_TZ_RE.exec(tz);
  if (fixedMatch) {
    const sign = fixedMatch[1] === '-' ? -1 : 1;
    const hours = Number(fixedMatch[2]);
    const minutes = fixedMatch[3] ? Number(fixedMatch[3]) : 0;
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes > 0)) return null;
    return formatCivilDateAtUtcOffset(nowMs, sign * (hours * 60 + minutes));
  }

  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = dtf.formatToParts(nowMs);
    const year = parts.find(p => p.type === 'year')?.value;
    const month = parts.find(p => p.type === 'month')?.value;
    const day = parts.find(p => p.type === 'day')?.value;
    if (!year || !month || !day) return null;
    return parseGregorianDate(`${year.padStart(4, '0')}-${month}-${day}`)?.isoDate ?? null;
  } catch {
    return null;
  }
}

function normalizeExistingOrEmptyState(
  rawState: RecallState | undefined,
  fallbackOwnerAccountId: string | null,
): { readonly ok: true; readonly state: RecallState } | { readonly ok: false } {
  if (rawState === undefined) {
    return { ok: true, state: createDefaultRecallState(fallbackOwnerAccountId) };
  }
  if (!isValidRecallState(rawState)) {
    return { ok: false };
  }
  const cloned = cloneRecallState(rawState);
  cloned.hiddenPostIds = [...new Set(cloned.hiddenPostIds.filter(isValidPostId))].sort(compareAscii);
  cloned.mutedMonthDays = [...new Set(cloned.mutedMonthDays.filter(isValidMonthDay))].sort(
    compareAscii,
  );
  return { ok: true, state: cloned };
}

function resolvePartitionOwnerAccount(
  ledgerStableAccountId: string | null,
  stateOwnerAccountId: string | null,
): { readonly ok: true; readonly ownerAccountId: string | null } | { readonly ok: false } {
  const ledgerAcct = isValidRecallAccountId(ledgerStableAccountId) ? ledgerStableAccountId : null;
  const stateAcct = isValidRecallAccountId(stateOwnerAccountId) ? stateOwnerAccountId : null;
  if (ledgerAcct !== null && stateAcct !== null && ledgerAcct !== stateAcct) {
    return { ok: false };
  }
  return { ok: true, ownerAccountId: ledgerAcct ?? stateAcct };
}

function sanitizeExternalLinks(links: readonly ExternalLink[] | undefined): ExternalLink[] {
  if (!Array.isArray(links)) return [];
  const byUrl = new Map<string, ExternalLink>();
  for (const link of links) {
    if (!link || typeof link !== 'object') continue;
    if (!isValidSafeHttpsUrl(link.url)) continue;
    const label = typeof link.label === 'string' ? link.label.trim() : '';
    if (!label || label.length > 512) continue;
    if (!byUrl.has(link.url)) {
      byUrl.set(
        link.url,
        link.isShortLink === true
          ? { url: link.url, label, isShortLink: true }
          : { url: link.url, label },
      );
    }
  }
  return [...byUrl.values()];
}

function sanitizeStoredRecord(record: StoredTimelineRecord): StoredTimelineRecord {
  const parsedDate = parseGregorianDate(record.publishedDate);
  const publishedDate = parsedDate ? parsedDate.isoDate : record.publishedDate;
  const publishedMonth = parsedDate
    ? parsedDate.publishedMonth
    : isValidRecallYearMonth(record.publishedMonth)
      ? record.publishedMonth
      : publishedDate.slice(0, 7);
  const publishedAtMs = normalizePublishedAtMs(record.publishedAtMs);
  const authorAccountId = isValidRecallAccountId(record.authorAccountId)
    ? record.authorAccountId
    : null;
  const inReplyToPostId = isValidPostId(record.inReplyToPostId) ? record.inReplyToPostId : null;
  const inReplyToAccountId = isValidRecallAccountId(record.inReplyToAccountId)
    ? record.inReplyToAccountId
    : null;

  const out: StoredTimelineRecord = {
    partitionId: record.partitionId,
    postId: record.postId,
    authorHandle: record.authorHandle,
    authorName: record.authorName,
    publishedDate,
    publishedMonth,
    text: record.text,
    isExcerpt: Boolean(record.isExcerpt),
    ...(record.codeSnippet !== undefined ? { codeSnippet: record.codeSnippet } : {}),
    externalLinks: sanitizeExternalLinks(record.externalLinks),
    source: record.source,
    updatedAtMs: record.updatedAtMs,
    publishedAtMs,
    authorAccountId,
    ...(record.postKind !== undefined ? { postKind: record.postKind } : {}),
    ...(record.isRepost === true ? { isRepost: true } : {}),
    ...(record.isQuote === true ? { isQuote: true } : {}),
    ...(record.isReply === true ? { isReply: true } : {}),
    ...(inReplyToPostId !== null ? { inReplyToPostId } : {}),
    ...(inReplyToAccountId !== null ? { inReplyToAccountId } : {}),
    ...(record.isConfirmedSelfThread === true ? { isConfirmedSelfThread: true } : {}),
  };
  return out;
}

/**
 * Deterministic timeline record merger (`BASE.md` & `DATA-AND-CONTRACTS.md §4.2.1`):
 * - Never trusts display handle, nickname, or `isSelfAuthor` flag;
 * - Refuses to let legacy unverified rows (`authorAccountId == null`) poison verified records or forge authorship;
 * - Preserves existing valid `publishedDate`, fills missing `publishedAtMs`, and prevents short excerpts from downgrading full text.
 */
export function mergeRecallRecord(
  target: StoredTimelineRecord | undefined,
  source: StoredTimelineRecord,
): StoredTimelineRecord {
  const cleanSource = sanitizeStoredRecord(source);
  if (!target) return cleanSource;

  if (target.partitionId !== cleanSource.partitionId || target.postId !== cleanSource.postId) {
    throw new RangeError('mergeRecallRecord requires identical (partitionId, postId)');
  }

  const cleanTarget = sanitizeStoredRecord(target);
  const targetAcct = cleanTarget.authorAccountId ?? null;
  const sourceAcct = cleanSource.authorAccountId ?? null;

  // Anti-spoofing: legacy unverified write cannot overwrite a verified self post,
  // and verified self post cleanly replaces legacy unverified row without inheriting unverified text/date.
  if (targetAcct !== null && sourceAcct === null) {
    return cleanTarget;
  }
  if (targetAcct === null && sourceAcct !== null) {
    return cleanSource;
  }
  if (targetAcct !== null && sourceAcct !== null && targetAcct !== sourceAcct) {
    throw new RangeError('ACCOUNT_MISMATCH: Conflicting authorAccountId on timeline record');
  }

  const keepTargetText =
    (!cleanTarget.isExcerpt && cleanSource.isExcerpt) ||
    (cleanTarget.isExcerpt === cleanSource.isExcerpt &&
      (cleanTarget.text.length > cleanSource.text.length ||
        (cleanTarget.text.length === cleanSource.text.length &&
          !(cleanTarget.text === cleanSource.text && cleanSource.source === 'official_archive'))));

  const textWinner = keepTargetText ? cleanTarget : cleanSource;
  const publishedDate = isValidGregorianDate(cleanTarget.publishedDate)
    ? cleanTarget.publishedDate
    : isValidGregorianDate(cleanSource.publishedDate)
      ? cleanSource.publishedDate
      : cleanTarget.publishedDate;
  const publishedMonth = isValidGregorianDate(publishedDate)
    ? publishedDate.slice(0, 7)
    : cleanTarget.publishedMonth || cleanSource.publishedMonth;
  const publishedAtMs = cleanTarget.publishedAtMs ?? cleanSource.publishedAtMs ?? null;

  const linkMap = new Map<string, ExternalLink>();
  for (const link of cleanTarget.externalLinks) {
    if (!linkMap.has(link.url)) linkMap.set(link.url, link);
  }
  for (const link of cleanSource.externalLinks) {
    if (!linkMap.has(link.url)) linkMap.set(link.url, link);
  }

  const codeSnippet = cleanTarget.codeSnippet ?? cleanSource.codeSnippet;
  const postKind = cleanTarget.postKind ?? cleanSource.postKind;
  const isRepost = cleanTarget.isRepost === true || cleanSource.isRepost === true;
  const isQuote = cleanTarget.isQuote === true || cleanSource.isQuote === true;
  const isReply = cleanTarget.isReply === true || cleanSource.isReply === true;
  const inReplyToPostId = cleanTarget.inReplyToPostId ?? cleanSource.inReplyToPostId;
  const inReplyToAccountId = cleanTarget.inReplyToAccountId ?? cleanSource.inReplyToAccountId;
  const isConfirmedSelfThread =
    cleanTarget.isConfirmedSelfThread === true || cleanSource.isConfirmedSelfThread === true;

  return {
    partitionId: cleanTarget.partitionId,
    postId: cleanTarget.postId,
    authorHandle: cleanSource.authorHandle || cleanTarget.authorHandle,
    authorName: cleanSource.authorName || cleanTarget.authorName,
    publishedDate,
    publishedMonth,
    text: textWinner.text,
    isExcerpt: textWinner.isExcerpt,
    ...(codeSnippet !== undefined ? { codeSnippet } : {}),
    externalLinks: [...linkMap.values()],
    source: textWinner.source,
    updatedAtMs: Math.max(cleanTarget.updatedAtMs, cleanSource.updatedAtMs),
    publishedAtMs,
    authorAccountId: targetAcct ?? sourceAcct,
    ...(postKind !== undefined ? { postKind } : {}),
    ...(isRepost ? { isRepost: true } : {}),
    ...(isQuote ? { isQuote: true } : {}),
    ...(isReply ? { isReply: true } : {}),
    ...(inReplyToPostId ? { inReplyToPostId } : {}),
    ...(inReplyToAccountId ? { inReplyToAccountId } : {}),
    ...(isConfirmedSelfThread ? { isConfirmedSelfThread: true } : {}),
  };
}

function pickLaterIsoDate(a: string | null, b: string | null): string | null {
  const va = isValidRecallIsoDate(a) ? a : null;
  const vb = isValidRecallIsoDate(b) ? b : null;
  if (va === null) return vb;
  if (vb === null) return va;
  return va >= vb ? va : vb;
}

/**
 * Deterministic recall state merger strictly for merging an incoming snapshot into an ACTIVE shared target
 * (`DATA-AND-CONTRACTS.md §4.2.1` #2 & `BASE.md`):
 * - Disabled wins (`enabled`, `timelineEnabled`, `passiveEnabled`);
 * - Suppression sets take union (`hiddenPostIds`, `mutedMonthDays`);
 * - `lastSeenDate` and `occupiedDay` each pick the later valid date;
 * - Same-day `dismissal` preserves active `target`'s explicit choice (including `restoreToday` -> `dismissed: false`),
 *   otherwise accepts `source`'s dismissal only if valid for `localDate`;
 * - Bumps `recallRev` to invalidate stale pagination cursors.
 */
export function mergeRecallState(
  target: RecallState | undefined,
  source: RecallState | undefined,
  localDate: string,
): RecallState | undefined {
  if (target === undefined && source === undefined) return undefined;

  if (target !== undefined && !isValidRecallState(target)) {
    throw new RangeError('CORRUPT_RECALL_STATE: target recall state is malformed or incompatible');
  }
  if (source !== undefined && !isValidRecallState(source)) {
    throw new RangeError('CORRUPT_RECALL_STATE: source recall state is malformed or incompatible');
  }

  const tRes = normalizeExistingOrEmptyState(target, source?.ownerAccountId ?? null);
  const sRes = normalizeExistingOrEmptyState(source, tRes.ok ? tRes.state.ownerAccountId : null);
  if (!tRes.ok || !sRes.ok) {
    throw new RangeError('CORRUPT_RECALL_STATE');
  }
  const t = tRes.state;
  const s = sRes.state;

  if (t.ownerAccountId !== null && s.ownerAccountId !== null && t.ownerAccountId !== s.ownerAccountId) {
    throw new RangeError('ACCOUNT_MISMATCH: Cannot merge RecallState across different immutable ownerAccountIds');
  }

  const today = isValidRecallIsoDate(localDate) ? localDate : null;
  let dismissal: RecallDismissal | null = null;
  if (today !== null) {
    if (t.dismissal !== null && t.dismissal.localDate === today) {
      dismissal = { localDate: today, dismissed: t.dismissal.dismissed };
    } else if (s.dismissal !== null && s.dismissal.localDate === today) {
      dismissal = { localDate: today, dismissed: s.dismissal.dismissed };
    }
  } else if (t.dismissal !== null) {
    dismissal = { ...t.dismissal };
  }

  const hiddenPostIds = [
    ...new Set([...t.hiddenPostIds, ...s.hiddenPostIds].filter(isValidPostId)),
  ].sort(compareAscii);
  const mutedMonthDays = [
    ...new Set([...t.mutedMonthDays, ...s.mutedMonthDays].filter(isValidMonthDay)),
  ].sort(compareAscii);

  const receiptById = new Map<string, RecallReceipt>();
  for (const r of t.receipts) {
    receiptById.set(r.mutationId, { ...r });
  }
  for (const r of s.receipts) {
    if (!receiptById.has(r.mutationId)) {
      receiptById.set(r.mutationId, { ...r });
    }
  }
  const receipts = [...receiptById.values()]
    .sort((a, b) => a.appliedAtMs - b.appliedAtMs || compareAscii(a.mutationId, b.mutationId))
    .slice(-MAX_RECALL_RECEIPTS);

  const ownerAccountId = t.ownerAccountId ?? s.ownerAccountId ?? null;
  const recallRev = Math.max(t.recallRev, s.recallRev) + 1;

  return {
    ownerAccountId,
    recallRev,
    enabled: t.enabled && s.enabled,
    timelineEnabled: t.timelineEnabled && s.timelineEnabled,
    passiveEnabled: t.passiveEnabled && s.passiveEnabled,
    hiddenPostIds,
    mutedMonthDays,
    lastSeenDate: pickLaterIsoDate(t.lastSeenDate, s.lastSeenDate),
    dismissal,
    occupiedDay: pickLaterIsoDate(t.occupiedDay, s.occupiedDay),
    receipts,
    ...(t.clearedRev !== undefined ? { clearedRev: t.clearedRev } : {}),
  };
}

export function pruneDeletedTimelinePostFromRecall(
  state: RecallState | undefined,
  postId: string,
): RecallState | undefined {
  if (state === undefined || !isValidRecallState(state)) return state;
  if (!state.hiddenPostIds.includes(postId)) return state;
  const next = cloneRecallState(state);
  next.hiddenPostIds = next.hiddenPostIds.filter(id => id !== postId);
  next.recallRev = state.recallRev + 1;
  return next;
}

interface VerifiedSelfTimelinePost {
  readonly record: StoredTimelineRecord;
  readonly year: number;
  readonly monthDay: string;
  readonly publishedMonth: string;
  readonly publishedAtMs: number | null;
  readonly postKind: SelfOriginalPostKind;
}

function hasRenderableContent(record: StoredTimelineRecord): boolean {
  return (
    record.text.trim().length > 0 ||
    record.externalLinks.length > 0 ||
    Boolean(record.codeSnippet?.trim())
  );
}

/**
 * Collects verified self original / self-thread / self-quote posts for `partitionId`
 * strictly requiring `record.authorAccountId === ownerAccountId` (never trusting `authorHandle`,
 * `authorName`, or `isSelfAuthor` flag, and rejecting legacy unverified writes).
 */
function collectVerifiedPartitionPosts(params: {
  readonly partitionId: string;
  readonly ownerAccountId: string | null;
  readonly posts: readonly StoredTimelineRecord[];
}): {
  readonly verified: readonly VerifiedSelfTimelinePost[];
  readonly verifiedById: ReadonlyMap<string, VerifiedSelfTimelinePost>;
  readonly hardExcludedIds: ReadonlySet<string>;
} {
  if (!params.ownerAccountId || !isValidRecallAccountId(params.ownerAccountId)) {
    return { verified: [], verifiedById: new Map(), hardExcludedIds: new Set() };
  }
  const ownerAcct = params.ownerAccountId;
  const mergedRecords = new Map<string, StoredTimelineRecord>();
  const hardExcludedIds = new Set<string>();

  for (const raw of params.posts) {
    if (!raw || raw.partitionId !== params.partitionId || !isValidPostId(raw.postId)) continue;
    if (!isTrustedTimelineSource(raw.source) || typeof raw.text !== 'string') {
      hardExcludedIds.add(raw.postId);
      continue;
    }
    const rawWithFlag = raw as StoredTimelineRecord & { readonly isSelfAuthor?: unknown };
    if (
      rawWithFlag.isSelfAuthor === false ||
      !isValidRecallAccountId(raw.authorAccountId) ||
      raw.authorAccountId !== ownerAcct
    ) {
      hardExcludedIds.add(raw.postId);
      continue;
    }
    if (raw.isRepost === true) {
      hardExcludedIds.add(raw.postId);
      continue;
    }
    const existing = mergedRecords.get(raw.postId);
    mergedRecords.set(raw.postId, existing ? mergeRecallRecord(existing, raw) : sanitizeStoredRecord(raw));
  }

  for (const badId of hardExcludedIds) {
    mergedRecords.delete(badId);
  }

  const candidatesById = new Map<string, RecallCandidatePost>();
  for (const [postId, rec] of mergedRecords) {
    const replyToPostId = isValidPostId(rec.inReplyToPostId) ? rec.inReplyToPostId : null;
    const replyToAcct = isValidRecallAccountId(rec.inReplyToAccountId)
      ? rec.inReplyToAccountId
      : null;
    const confirmedThread =
      rec.isConfirmedSelfThread === true && replyToAcct === ownerAcct ? true : undefined;

    candidatesById.set(postId, {
      partitionId: rec.partitionId,
      postId: rec.postId,
      publishedDate: rec.publishedDate,
      publishedAtMs: rec.publishedAtMs ?? null,
      text: rec.text,
      isExcerpt: rec.isExcerpt,
      ...(rec.codeSnippet !== undefined ? { codeSnippet: rec.codeSnippet } : {}),
      externalLinks: rec.externalLinks,
      source: rec.source,
      isSelfAuthor: true,
      authorAccountId: ownerAcct,
      ...(rec.isRepost === true ? { isRepost: true } : {}),
      ...(rec.isQuote === true ? { isQuote: true } : {}),
      ...(rec.isReply === true ? { isReply: true } : {}),
      inReplyToPostId: replyToPostId,
      inReplyToAccountId: replyToAcct,
      ...(confirmedThread ? { isConfirmedSelfThread: true } : {}),
    });
  }

  const { confirmedKinds } = resolvePartitionSelfThreads({
    ownerAccountId: ownerAcct,
    candidatesById,
    hardExcludedIds,
  });

  const verified: VerifiedSelfTimelinePost[] = [];
  const verifiedById = new Map<string, VerifiedSelfTimelinePost>();
  for (const [postId, rec] of mergedRecords) {
    const postKind = confirmedKinds.get(postId);
    if (!postKind || !hasRenderableContent(rec)) continue;
    const parsedDate = parseGregorianDate(rec.publishedDate);
    if (!parsedDate) continue;
    const enrichedRecord: StoredTimelineRecord = {
      ...rec,
      publishedDate: parsedDate.isoDate,
      publishedMonth: parsedDate.publishedMonth,
      publishedAtMs: normalizePublishedAtMs(rec.publishedAtMs),
      authorAccountId: ownerAcct,
      postKind,
    };
    const entry: VerifiedSelfTimelinePost = {
      record: enrichedRecord,
      year: parsedDate.year,
      monthDay: parsedDate.monthDay,
      publishedMonth: parsedDate.publishedMonth,
      publishedAtMs: enrichedRecord.publishedAtMs ?? null,
      postKind,
    };
    verified.push(entry);
    verifiedById.set(postId, entry);
  }

  return { verified, verifiedById, hardExcludedIds };
}

function compareMonthPostsChronologically(
  a: VerifiedSelfTimelinePost,
  b: VerifiedSelfTimelinePost,
): number {
  const dateCmp = compareAscii(a.record.publishedDate, b.record.publishedDate);
  if (dateCmp !== 0) return dateCmp;
  if ((a.publishedAtMs !== null) !== (b.publishedAtMs !== null)) {
    return a.publishedAtMs !== null ? -1 : 1;
  }
  if (a.publishedAtMs !== null && b.publishedAtMs !== null && a.publishedAtMs !== b.publishedAtMs) {
    return a.publishedAtMs - b.publishedAtMs;
  }
  return compareAscii(a.record.postId, b.record.postId);
}

/**
 * Truncates `str` cleanly on Unicode code point boundaries (never splitting UTF-16 surrogate pairs).
 */
function truncateByCodePoints(
  str: string,
  maxCodePoints: number,
): { readonly text: string; readonly truncated: boolean } {
  let count = 0;
  let idx = 0;
  while (idx < str.length) {
    if (count >= maxCodePoints) {
      return { text: str.slice(0, idx), truncated: true };
    }
    const cp = str.codePointAt(idx)!;
    idx += cp > 0xffff ? 2 : 1;
    count += 1;
  }
  return { text: str, truncated: false };
}

function toWirePreviewRecord(
  record: StoredTimelineRecord,
  maxTextCodePoints: number,
  maxCodeCodePoints = RECALL_LIST_CODE_PREVIEW_MAX_CHARS,
): StoredTimelineRecord {
  const textSlice = truncateByCodePoints(record.text, maxTextCodePoints);
  const codeSlice =
    record.codeSnippet !== undefined
      ? truncateByCodePoints(record.codeSnippet, maxCodeCodePoints)
      : null;
  const isPreviewTruncated = textSlice.truncated || Boolean(codeSlice?.truncated);
  return {
    ...record,
    text: textSlice.text,
    ...(codeSlice !== null ? { codeSnippet: codeSlice.text } : {}),
    isPreviewTruncated,
  };
}

function jsonEscapedCodePointBytes(str: string, index: number): {
  readonly step: 1 | 2;
  readonly bytes: number;
} {
  const first = str.charCodeAt(index);
  if (first >= 0xd800 && first <= 0xdbff) {
    const second = str.charCodeAt(index + 1);
    if (second >= 0xdc00 && second <= 0xdfff) {
      return { step: 2, bytes: 4 };
    }
    return { step: 1, bytes: 6 };
  }
  if (first >= 0xdc00 && first <= 0xdfff) {
    return { step: 1, bytes: 6 };
  }
  if (first === 0x22 || first === 0x5c) return { step: 1, bytes: 2 };
  if (first === 0x08 || first === 0x09 || first === 0x0a || first === 0x0c || first === 0x0d) {
    return { step: 1, bytes: 2 };
  }
  if (first <= 0x1f) return { step: 1, bytes: 6 };
  if (first <= 0x7f) return { step: 1, bytes: 1 };
  if (first <= 0x7ff) return { step: 1, bytes: 2 };
  return { step: 1, bytes: 3 };
}

function sliceSegmentByJsonBytes(
  str: string,
  startOffset: number,
  maxJsonBytes: number,
): { readonly text: string; readonly nextOffset: number; readonly hasMore: boolean } {
  if (startOffset >= str.length) {
    return { text: '', nextOffset: str.length, hasMore: false };
  }
  let idx = startOffset;
  let usedBytes = 0;
  while (idx < str.length) {
    const { step, bytes } = jsonEscapedCodePointBytes(str, idx);
    if (usedBytes + bytes > maxJsonBytes && idx > startOffset) {
      break;
    }
    usedBytes += bytes;
    idx += step;
  }
  return {
    text: str.slice(startOffset, idx),
    nextOffset: idx,
    hasMore: idx < str.length,
  };
}

interface BoundServiceCursor {
  readonly partitionId: string;
  readonly actorId: string;
  readonly authRev: number;
  readonly canManage: boolean;
  readonly authorityEpoch: number;
  readonly localDate: string;
  readonly recallRev: number;
  readonly op: 'list' | 'month' | 'hidden' | 'detail';
  readonly filter: string;
  readonly querySeq: number;
  readonly targetPostId: string;
  readonly offsetOrIndex: number;
  readonly anchorDate: string;
  readonly anchorAtMs: number | null;
}

function encodeBoundCursor(c: BoundServiceCursor): string {
  return [
    SERVICE_CURSOR_VERSION,
    encodeURIComponent(c.partitionId),
    encodeURIComponent(c.actorId),
    String(c.authRev),
    c.canManage ? '1' : '0',
    String(c.authorityEpoch),
    c.localDate,
    String(c.recallRev),
    c.op,
    encodeURIComponent(c.filter),
    String(c.querySeq),
    encodeURIComponent(c.targetPostId),
    String(c.offsetOrIndex),
    c.anchorDate,
    c.anchorAtMs === null ? 'null' : String(c.anchorAtMs),
  ].join('|');
}

function parseSafeIntToken(raw: string, allowNegative = false): number | null {
  if (allowNegative ? !/^-?\d+$/.test(raw) : !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function decodeAndCheckBoundCursor(
  rawCursor: string,
  expected: Omit<BoundServiceCursor, 'targetPostId' | 'offsetOrIndex' | 'anchorDate' | 'anchorAtMs'> & {
    readonly expectedTargetPostId?: string;
  },
):
  | {
      readonly ok: true;
      readonly targetPostId: string;
      readonly offsetOrIndex: number;
      readonly anchorDate: string;
      readonly anchorAtMs: number | null;
    }
  | { readonly ok: false; readonly code: 'INVALID_CURSOR' | 'STALE_CURSOR'; readonly error: string } {
  if (!rawCursor || typeof rawCursor !== 'string') {
    return { ok: false, code: 'INVALID_CURSOR', error: '分页游标格式无效' };
  }
  const parts = rawCursor.split('|');
  if (parts.length !== 15 || parts[0] !== SERVICE_CURSOR_VERSION) {
    return { ok: false, code: 'INVALID_CURSOR', error: '分页游标格式无效' };
  }

  let partitionId: string;
  let actorId: string;
  let filter: string;
  let targetPostId: string;
  try {
    partitionId = decodeURIComponent(parts[1]!);
    actorId = decodeURIComponent(parts[2]!);
    filter = decodeURIComponent(parts[9]!);
    targetPostId = decodeURIComponent(parts[11]!);
  } catch {
    return { ok: false, code: 'INVALID_CURSOR', error: '分页游标编码损坏' };
  }

  const authRev = parseSafeIntToken(parts[3]!);
  const canManageToken = parts[4]!;
  const authorityEpoch = parseSafeIntToken(parts[5]!);
  const localDate = parts[6]!;
  const recallRev = parseSafeIntToken(parts[7]!);
  const op = parts[8]!;
  const querySeq = parseSafeIntToken(parts[10]!, true);
  const offsetOrIndex = parseSafeIntToken(parts[12]!);
  const anchorDate = parts[13]!;
  const anchorAtToken = parts[14]!;

  if (
    !isValidPartitionId(partitionId) ||
    !actorId ||
    authRev === null ||
    (canManageToken !== '0' && canManageToken !== '1') ||
    authorityEpoch === null ||
    !parseGregorianDate(localDate) ||
    recallRev === null ||
    (op !== 'list' && op !== 'month' && op !== 'hidden' && op !== 'detail') ||
    querySeq === null ||
    !isValidPostId(targetPostId) ||
    offsetOrIndex === null ||
    (anchorDate !== '*' && !parseGregorianDate(anchorDate))
  ) {
    return { ok: false, code: 'INVALID_CURSOR', error: '分页游标字段非法' };
  }

  let anchorAtMs: number | null = null;
  if (anchorAtToken !== 'null') {
    const parsedTime = parseSafeIntToken(anchorAtToken);
    if (parsedTime === null) {
      return { ok: false, code: 'INVALID_CURSOR', error: '分页游标时间锚点非法' };
    }
    anchorAtMs = parsedTime;
  }

  const canManage = canManageToken === '1';
  if (
    partitionId !== expected.partitionId ||
    actorId !== expected.actorId ||
    authRev !== expected.authRev ||
    canManage !== expected.canManage ||
    authorityEpoch !== expected.authorityEpoch ||
    localDate !== expected.localDate ||
    recallRev !== expected.recallRev ||
    op !== expected.op ||
    filter !== expected.filter ||
    querySeq !== expected.querySeq ||
    (expected.expectedTargetPostId !== undefined && targetPostId !== expected.expectedTargetPostId)
  ) {
    return {
      ok: false,
      code: 'STALE_CURSOR',
      error: '分页或续读游标已跨日、切区、变更版本或权限失效，请从起点重新读取',
    };
  }

  return {
    ok: true,
    targetPostId,
    offsetOrIndex,
    anchorDate,
    anchorAtMs,
  };
}

/**
 * Builds the canonical base `RecallReplySuccess` (`items: []`) shared by `service.ts` and `delivery.ts`.
 */
export function makeRecallReply(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
): Extract<RecallReply, { ok: true }> {
  const { ledger, request } = input;
  if (!isValidRecallState(state)) {
    return {
      ok: true,
      partitionId: ledger.partitionId,
      authorityEpoch: ledger.authorityEpoch,
      querySeq: request.querySeq,
      recallRev: 0,
      localDate,
      enabled: false,
      timelineEnabled: false,
      passiveEnabled: false,
      ownerAccountId: null,
      seen: false,
      dismissed: false,
      muted: false,
      hasHistory: false,
      yearCount: 0,
      totalCount: 0,
      years: [],
      items: [],
      emptyReason: 'corrupt_recall_state',
    };
  }
  const today = parseGregorianDate(localDate);
  const ownerResolution = resolvePartitionOwnerAccount(ledger.stableAccountId, state.ownerAccountId);
  const effectiveOwner = ownerResolution.ok ? ownerResolution.ownerAccountId : null;

  const seen = state.lastSeenDate === localDate;
  const dismissed =
    state.dismissal !== null &&
    state.dismissal.localDate === localDate &&
    state.dismissal.dismissed === true;
  const muted = today !== null && state.mutedMonthDays.includes(today.monthDay);

  if (!state.timelineEnabled) {
    return {
      ok: true,
      partitionId: ledger.partitionId,
      authorityEpoch: ledger.authorityEpoch,
      querySeq: request.querySeq,
      recallRev: state.recallRev,
      localDate,
      enabled: state.enabled,
      timelineEnabled: false,
      passiveEnabled: state.passiveEnabled,
      ownerAccountId: effectiveOwner,
      seen,
      dismissed,
      muted,
      hasHistory: false,
      yearCount: 0,
      totalCount: 0,
      years: [],
      items: [],
      emptyReason: 'timeline_disabled',
    };
  }

  const { verified } = collectVerifiedPartitionPosts({
    partitionId: ledger.partitionId,
    ownerAccountId: effectiveOwner,
    posts: input.posts,
  });
  const hasHistory = verified.length > 0;

  if (!state.enabled || today === null) {
    return {
      ok: true,
      partitionId: ledger.partitionId,
      authorityEpoch: ledger.authorityEpoch,
      querySeq: request.querySeq,
      recallRev: state.recallRev,
      localDate,
      enabled: state.enabled,
      timelineEnabled: state.timelineEnabled,
      passiveEnabled: state.passiveEnabled,
      ownerAccountId: effectiveOwner,
      seen,
      dismissed,
      muted,
      hasHistory,
      yearCount: 0,
      totalCount: 0,
      years: [],
      items: [],
      emptyReason: 'recall_disabled',
    };
  }

  const hiddenSet = new Set(state.hiddenPostIds);
  const sameDayPast = verified.filter(
    item => item.year < today.year && item.monthDay === today.monthDay,
  );
  const visible = muted ? [] : sameDayPast.filter(item => !hiddenSet.has(item.record.postId));
  visible.sort((a, b) =>
    compareRecallItems(
      { year: a.year, publishedAtMs: a.publishedAtMs, postId: a.record.postId },
      { year: b.year, publishedAtMs: b.publishedAtMs, postId: b.record.postId },
    ),
  );

  const yearCountMap = new Map<number, number>();
  for (const item of visible) {
    yearCountMap.set(item.year, (yearCountMap.get(item.year) ?? 0) + 1);
  }
  const years = [...yearCountMap.entries()].map(([year, count]) => ({ year, count }));

  let emptyReason: string | undefined;
  if (visible.length === 0) {
    emptyReason = !hasHistory
      ? 'no_timeline_history'
      : sameDayPast.length === 0
        ? 'no_match_today'
        : 'all_hidden';
  }

  return {
    ok: true,
    partitionId: ledger.partitionId,
    authorityEpoch: ledger.authorityEpoch,
    querySeq: request.querySeq,
    recallRev: state.recallRev,
    localDate,
    enabled: state.enabled,
    timelineEnabled: state.timelineEnabled,
    passiveEnabled: state.passiveEnabled,
    ownerAccountId: effectiveOwner,
    seen,
    dismissed,
    muted,
    hasHistory,
    yearCount: years.length,
    totalCount: visible.length,
    years,
    items: [],
    ...(emptyReason !== undefined ? { emptyReason } : {}),
  };
}

export function isRecallReceiptSuperseded(
  state: RecallState,
  receipt: RecallReceipt,
): boolean {
  if (state.recallRev <= receipt.recallRev) return false;
  if (state.clearedRev !== undefined && state.clearedRev > receipt.recallRev) return true;

  if (receipt.op === 'import') {
    return false;
  }

  const parsedTarget = parseReceiptTarget(receipt.target);

  switch (receipt.action) {
    case 'enable':
      return !state.enabled;
    case 'disable':
      return state.enabled;
    case 'enableTimeline':
      return !state.timelineEnabled;
    case 'disableTimeline':
      return state.timelineEnabled;
    case 'enablePassive':
      return !state.passiveEnabled;
    case 'disablePassive':
      return state.passiveEnabled;
    case 'seen': {
      if (state.lastSeenDate === null) return true;
      if (parsedTarget.isHashed) {
        return (
          parsedTarget.targetDigest === null ||
          hashTargetToken('day', state.lastSeenDate) !== parsedTarget.targetDigest
        );
      }
      return parsedTarget.raw !== undefined && state.lastSeenDate !== parsedTarget.raw;
    }
    case 'dismiss': {
      if (state.dismissal === null || !state.dismissal.dismissed) return true;
      if (parsedTarget.isHashed) {
        return (
          parsedTarget.targetDigest === null ||
          hashTargetToken('day', state.dismissal.localDate) !== parsedTarget.targetDigest
        );
      }
      return state.dismissal.localDate !== parsedTarget.raw;
    }
    case 'restoreToday': {
      if (state.dismissal === null || state.dismissal.dismissed) return true;
      if (parsedTarget.isHashed) {
        return (
          parsedTarget.targetDigest === null ||
          hashTargetToken('day', state.dismissal.localDate) !== parsedTarget.targetDigest
        );
      }
      return state.dismissal.localDate !== parsedTarget.raw;
    }
    case 'hidePost': {
      if (parsedTarget.isHashed) {
        return (
          parsedTarget.targetDigest === null ||
          !state.hiddenPostIds.some(id => hashTargetToken('post', id) === parsedTarget.targetDigest)
        );
      }
      return parsedTarget.raw === undefined || !state.hiddenPostIds.includes(parsedTarget.raw);
    }
    case 'showPost': {
      if (parsedTarget.isHashed) {
        return (
          parsedTarget.targetDigest !== null &&
          state.hiddenPostIds.some(id => hashTargetToken('post', id) === parsedTarget.targetDigest)
        );
      }
      return parsedTarget.raw !== undefined && state.hiddenPostIds.includes(parsedTarget.raw);
    }
    case 'muteDate': {
      if (parsedTarget.isHashed) {
        return (
          parsedTarget.targetDigest === null ||
          !state.mutedMonthDays.some(md => hashTargetToken('md', md) === parsedTarget.targetDigest)
        );
      }
      return parsedTarget.raw === undefined || !state.mutedMonthDays.includes(parsedTarget.raw);
    }
    case 'unmuteDate': {
      if (parsedTarget.isHashed) {
        return (
          parsedTarget.targetDigest !== null &&
          state.mutedMonthDays.some(md => hashTargetToken('md', md) === parsedTarget.targetDigest)
        );
      }
      return parsedTarget.raw !== undefined && state.mutedMonthDays.includes(parsedTarget.raw);
    }
    case 'clear':
      return state.recallRev > receipt.recallRev;
    default:
      return state.recallRev > receipt.recallRev;
  }
}

/**
 * Read-only reconciliation helper for `store.reconcileMutation(partitionId, mutationId)` (`DATA-AND-CONTRACTS.md §4.2.1`).
 * Verifies original actor and required recall management / import capability before disclosing receipt state.
 */
export function reconcileRecallMutation(
  state: RecallState | undefined,
  mutationId: string,
  context: Pick<RecallContext, 'actorId' | 'canManage' | 'canImport'>,
): {
  readonly mutationId: string;
  readonly op: 'update' | 'import';
  readonly action?: RecallUpdateAction;
  readonly recallRev: number;
  readonly imported?: number;
  readonly superseded: boolean;
} | null {
  if (!state || !isValidRecallState(state) || !isValidRecallMutationId(mutationId)) return null;
  const receipt = state.receipts.find(r => r.mutationId === mutationId);
  if (!receipt) return null;
  if (receipt.actorId !== context.actorId) return null;
  if (receipt.op === 'update') {
    if (!context.canManage) return null;
    if (receipt.action === 'clear' && !context.canImport) return null;
  } else if (!context.canImport) {
    return null;
  }
  return {
    mutationId: receipt.mutationId,
    op: receipt.op,
    ...(receipt.action !== undefined ? { action: receipt.action } : {}),
    recallRev: receipt.recallRev,
    ...(receipt.imported !== undefined ? { imported: receipt.imported } : {}),
    superseded: isRecallReceiptSuperseded(state, receipt),
  };
}

function fitPageReplyToFrameBudget<T>(params: {
  baseReply: RecallReplySuccess;
  entries: readonly T[];
  toWireItem: (entry: T) => StoredTimelineRecord;
  encodeCursorForLastEntry: (entry: T, indexInEntries: number) => string;
  hasRemainingAfterSlice: boolean;
}): RecallReplySuccess {
  let count = params.entries.length;
  while (count >= 1) {
    const sliced = params.entries.slice(0, count);
    const items = sliced.map(params.toWireItem);
    const hasMore = params.hasRemainingAfterSlice || count < params.entries.length;
    const nextCursor = hasMore
      ? params.encodeCursorForLastEntry(sliced[sliced.length - 1]!, count - 1)
      : null;
    const candidate: RecallReplySuccess = {
      ...params.baseReply,
      items,
      nextCursor,
    };
    const byteLen = recallUtf8ByteLength(JSON.stringify(candidate));
    if (byteLen <= SAFE_RECALL_WIRE_BYTES || count === 1) {
      if (byteLen > SAFE_RECALL_WIRE_BYTES && count === 1 && items[0]) {
        const tighter = toWirePreviewRecord(items[0], RECALL_LIST_PREVIEW_MAX_CHARS, 200);
        return {
          ...candidate,
          items: [tighter],
        };
      }
      return candidate;
    }
    count -= 1;
  }
  return { ...params.baseReply, items: [], nextCursor: null };
}

function buildSegmentedDetailReply(params: {
  baseReply: RecallReplySuccess;
  record: StoredTimelineRecord;
  op: 'detail' | 'hidden';
  filter: string;
  cursorRaw: string | undefined;
  context: RecallContext;
}): RecallCommandResult {
  const { baseReply, record, op, filter, cursorRaw, context } = params;
  const fullText = record.text;

  let startOffset = 0;
  if (cursorRaw !== undefined) {
    const decoded = decodeAndCheckBoundCursor(cursorRaw, {
      partitionId: baseReply.partitionId,
      actorId: context.actorId,
      authRev: context.authRev,
      canManage: context.canManage,
      authorityEpoch: baseReply.authorityEpoch,
      localDate: baseReply.localDate,
      recallRev: baseReply.recallRev,
      op,
      filter,
      querySeq: baseReply.querySeq,
      expectedTargetPostId: record.postId,
    });
    if (!decoded.ok) return failReply(decoded.code);
    startOffset = decoded.offsetOrIndex;
    if (startOffset <= 0 || startOffset >= fullText.length) {
      return failReply('INVALID_CURSOR');
    }
    const code = fullText.charCodeAt(startOffset);
    if (code >= 0xdc00 && code <= 0xdfff) {
      const prev = fullText.charCodeAt(startOffset - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        return failReply('INVALID_CURSOR');
      }
    }
  }

  let safeRecord = record;
  if (safeRecord.codeSnippet && recallUtf8ByteLength(safeRecord.codeSnippet) > 256 * 1024) {
    safeRecord = {
      ...safeRecord,
      codeSnippet: sliceSegmentByJsonBytes(safeRecord.codeSnippet, 0, 128 * 1024).text,
    };
  }

  const shellReply: RecallReplySuccess = {
    ...baseReply,
    items: [{ ...safeRecord, text: '', isPreviewTruncated: true }],
    nextCursor: 'x'.repeat(220),
  };
  const shellBytes = recallUtf8ByteLength(JSON.stringify(shellReply));
  const availableBudget = Math.max(
    32 * 1024,
    Math.min(MAX_DETAIL_SEGMENT_JSON_BYTES, SAFE_RECALL_WIRE_BYTES - shellBytes),
  );

  const segment = sliceSegmentByJsonBytes(fullText, startOffset, availableBudget);
  const nextCursor = segment.hasMore
    ? encodeBoundCursor({
        partitionId: baseReply.partitionId,
        actorId: context.actorId,
        authRev: context.authRev,
        canManage: context.canManage,
        authorityEpoch: baseReply.authorityEpoch,
        localDate: baseReply.localDate,
        recallRev: baseReply.recallRev,
        op,
        filter,
        querySeq: baseReply.querySeq,
        targetPostId: record.postId,
        offsetOrIndex: segment.nextOffset,
        anchorDate: record.publishedDate,
        anchorAtMs: record.publishedAtMs ?? null,
      })
    : null;

  const wireItem: StoredTimelineRecord = {
    ...safeRecord,
    text: segment.text,
    isPreviewTruncated: segment.hasMore,
  };

  return {
    reply: {
      ...baseReply,
      items: [wireItem],
      nextCursor,
    },
  };
}

function isRecallEligible(reply: RecallReplySuccess, state: RecallState): boolean {
  return (
    state.timelineEnabled &&
    state.enabled &&
    !reply.seen &&
    !reply.dismissed &&
    !reply.muted &&
    reply.totalCount > 0
  );
}

function recordsSubstantivelyEqual(a: StoredTimelineRecord, b: StoredTimelineRecord): boolean {
  if (
    a.partitionId !== b.partitionId ||
    a.postId !== b.postId ||
    a.authorHandle !== b.authorHandle ||
    a.authorName !== b.authorName ||
    a.publishedDate !== b.publishedDate ||
    a.publishedMonth !== b.publishedMonth ||
    a.text !== b.text ||
    a.isExcerpt !== b.isExcerpt ||
    (a.codeSnippet ?? undefined) !== (b.codeSnippet ?? undefined) ||
    a.source !== b.source ||
    (a.publishedAtMs ?? null) !== (b.publishedAtMs ?? null) ||
    (a.authorAccountId ?? null) !== (b.authorAccountId ?? null) ||
    (a.postKind ?? undefined) !== (b.postKind ?? undefined) ||
    Boolean(a.isRepost) !== Boolean(b.isRepost) ||
    Boolean(a.isQuote) !== Boolean(b.isQuote) ||
    Boolean(a.isReply) !== Boolean(b.isReply) ||
    (a.inReplyToPostId ?? null) !== (b.inReplyToPostId ?? null) ||
    (a.inReplyToAccountId ?? null) !== (b.inReplyToAccountId ?? null) ||
    Boolean(a.isConfirmedSelfThread) !== Boolean(b.isConfirmedSelfThread) ||
    a.externalLinks.length !== b.externalLinks.length
  ) {
    return false;
  }
  for (let i = 0; i < a.externalLinks.length; i += 1) {
    const la = a.externalLinks[i]!;
    const lb = b.externalLinks[i]!;
    if (
      la.url !== lb.url ||
      la.label !== lb.label ||
      Boolean(la.isShortLink) !== Boolean(lb.isShortLink)
    ) {
      return false;
    }
  }
  return true;
}

function runRecallList(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
  baseReply: RecallReplySuccess,
): RecallCommandResult {
  const { request, ledger, context } = input;
  if (!state.timelineEnabled || !state.enabled) {
    return { reply: { ...baseReply, nextCursor: null } };
  }

  let selectedYear: number | null = null;
  if (request.year !== undefined) {
    if (!Number.isSafeInteger(request.year) || request.year < 1 || request.year > 9999) {
      return failReply('INVALID_YEAR_FILTER');
    }
    selectedYear = request.year;
  }

  const limit = request.limit ?? DEFAULT_RECALL_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECALL_PAGE_LIMIT) {
    return failReply('INVALID_LIMIT');
  }

  const filterKey = selectedYear === null ? '*' : String(selectedYear);
  let anchor: { year: number; publishedAtMs: number | null; postId: string } | null = null;
  if (request.cursor !== undefined) {
    const decoded = decodeAndCheckBoundCursor(request.cursor, {
      partitionId: ledger.partitionId,
      actorId: context.actorId,
      authRev: context.authRev,
      canManage: context.canManage,
      authorityEpoch: ledger.authorityEpoch,
      localDate,
      recallRev: state.recallRev,
      op: 'list',
      filter: filterKey,
      querySeq: request.querySeq,
    });
    if (!decoded.ok) return failReply(decoded.code);
    const parsedAnchorDate = parseGregorianDate(decoded.anchorDate);
    const today = parseGregorianDate(localDate)!;
    if (!parsedAnchorDate || parsedAnchorDate.year >= today.year) {
      return failReply('INVALID_CURSOR');
    }
    anchor = {
      year: parsedAnchorDate.year,
      publishedAtMs: decoded.anchorAtMs,
      postId: decoded.targetPostId,
    };
  }

  const ownerRes = resolvePartitionOwnerAccount(ledger.stableAccountId, state.ownerAccountId);
  const effectiveOwner = ownerRes.ok ? ownerRes.ownerAccountId : null;
  const today = parseGregorianDate(localDate)!;
  const { verified } = collectVerifiedPartitionPosts({
    partitionId: ledger.partitionId,
    ownerAccountId: effectiveOwner,
    posts: input.posts,
  });

  const hiddenSet = new Set(state.hiddenPostIds);
  const isMuted = state.mutedMonthDays.includes(today.monthDay);
  const visibleAllYears = isMuted
    ? []
    : verified.filter(
        item =>
          item.year < today.year &&
          item.monthDay === today.monthDay &&
          !hiddenSet.has(item.record.postId),
      );
  visibleAllYears.sort((a, b) =>
    compareRecallItems(
      { year: a.year, publishedAtMs: a.publishedAtMs, postId: a.record.postId },
      { year: b.year, publishedAtMs: b.publishedAtMs, postId: b.record.postId },
    ),
  );

  const yearFiltered =
    selectedYear === null
      ? visibleAllYears
      : visibleAllYears.filter(item => item.year === selectedYear);

  let emptyReason = baseReply.emptyReason;
  if (yearFiltered.length === 0 && visibleAllYears.length > 0) {
    emptyReason = 'year_no_match';
  }

  const afterCursor = anchor
    ? yearFiltered.filter(
        item =>
          compareRecallItems(
            { year: item.year, publishedAtMs: item.publishedAtMs, postId: item.record.postId },
            anchor,
          ) > 0,
      )
    : yearFiltered;

  const pageCandidates = afterCursor.slice(0, limit);
  const hasRemainingAfterSlice = afterCursor.length > limit;

  const replyWithReason: RecallReplySuccess = {
    ...baseReply,
    ...(emptyReason !== undefined ? { emptyReason } : {}),
  };

  const fitted = fitPageReplyToFrameBudget({
    baseReply: replyWithReason,
    entries: pageCandidates,
    toWireItem: entry => toWirePreviewRecord(entry.record, RECALL_LIST_PREVIEW_MAX_CHARS),
    encodeCursorForLastEntry: (entry, idx) =>
      encodeBoundCursor({
        partitionId: ledger.partitionId,
        actorId: context.actorId,
        authRev: context.authRev,
        canManage: context.canManage,
        authorityEpoch: ledger.authorityEpoch,
        localDate,
        recallRev: state.recallRev,
        op: 'list',
        filter: filterKey,
        querySeq: request.querySeq,
        targetPostId: entry.record.postId,
        offsetOrIndex: idx,
        anchorDate: entry.record.publishedDate,
        anchorAtMs: entry.publishedAtMs,
      }),
    hasRemainingAfterSlice,
  });

  return { reply: fitted };
}

function runRecallDetail(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
  baseReply: RecallReplySuccess,
): RecallCommandResult {
  const { request, ledger, context } = input;
  if (!state.timelineEnabled || !state.enabled) {
    return failReply('FORBIDDEN');
  }
  if (!isValidPostId(request.postId)) {
    return failReply('INVALID_POST_ID');
  }

  const today = parseGregorianDate(localDate)!;
  if (state.mutedMonthDays.includes(today.monthDay) || state.hiddenPostIds.includes(request.postId)) {
    return failReply('POST_NOT_VISIBLE');
  }

  const ownerRes = resolvePartitionOwnerAccount(ledger.stableAccountId, state.ownerAccountId);
  const effectiveOwner = ownerRes.ok ? ownerRes.ownerAccountId : null;
  const { verifiedById } = collectVerifiedPartitionPosts({
    partitionId: ledger.partitionId,
    ownerAccountId: effectiveOwner,
    posts: input.posts,
  });

  const found = verifiedById.get(request.postId);
  if (!found || found.year >= today.year || found.monthDay !== today.monthDay) {
    return failReply('POST_NOT_VISIBLE');
  }

  return buildSegmentedDetailReply({
    baseReply,
    record: found.record,
    op: 'detail',
    filter: '*',
    cursorRaw: request.cursor,
    context,
  });
}

function runRecallHidden(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
  baseReply: RecallReplySuccess,
): RecallCommandResult {
  const { request, ledger, context } = input;
  if (!context.canManage) {
    return failReply('FORBIDDEN');
  }
  if (!state.timelineEnabled) {
    return failReply('FORBIDDEN');
  }

  const ownerRes = resolvePartitionOwnerAccount(ledger.stableAccountId, state.ownerAccountId);
  const effectiveOwner = ownerRes.ok ? ownerRes.ownerAccountId : null;
  const { verified, verifiedById } = collectVerifiedPartitionPosts({
    partitionId: ledger.partitionId,
    ownerAccountId: effectiveOwner,
    posts: input.posts,
  });

  const candidatePosts: RecallCandidatePost[] = verified.map(v => ({
    partitionId: v.record.partitionId,
    postId: v.record.postId,
    publishedDate: v.record.publishedDate,
    publishedAtMs: v.publishedAtMs,
    text: v.record.text,
    isExcerpt: v.record.isExcerpt,
    ...(v.record.codeSnippet !== undefined ? { codeSnippet: v.record.codeSnippet } : {}),
    externalLinks: v.record.externalLinks,
    source: v.record.source,
    isSelfAuthor: true,
    authorAccountId: effectiveOwner,
  }));

  const hiddenEval = evaluateHiddenRecallView({
    partitionId: ledger.partitionId,
    localDate,
    ownerAccountId: effectiveOwner,
    posts: candidatePosts,
    suppression: {
      hiddenPostIds: state.hiddenPostIds,
      mutedMonthDays: state.mutedMonthDays,
    },
    ...(request.monthDay !== undefined ? { monthDay: request.monthDay } : {}),
    ...(request.postId !== undefined ? { postId: request.postId } : {}),
  });

  if (!hiddenEval.ok) {
    return failReply(hiddenEval.code);
  }

  const hiddenDates = hiddenEval.hiddenDates.map(d => ({
    monthDay: d.monthDay,
    count: d.hiddenPostCount,
    muted: d.isDateMuted,
  }));
  const replyWithDates: RecallReplySuccess = {
    ...baseReply,
    hiddenDates,
  };

  // Mode 1: Summary of hidden dates & counts only (zero post content exposed by default)
  if (request.monthDay === undefined && request.postId === undefined) {
    return {
      reply: {
        ...replyWithDates,
        items: [],
        nextCursor: null,
      },
    };
  }

  // Mode 3: Single hidden post segmented full-text detail (explicit monthDay + postId required)
  if (request.monthDay !== undefined && request.postId !== undefined) {
    const matchedItem = hiddenEval.items[0];
    const verifiedEntry = matchedItem ? verifiedById.get(matchedItem.postId) : undefined;
    if (!matchedItem || !verifiedEntry) {
      return failReply('POST_NOT_VISIBLE');
    }
    return buildSegmentedDetailReply({
      baseReply: replyWithDates,
      record: verifiedEntry.record,
      op: 'hidden',
      filter: request.monthDay,
      cursorRaw: request.cursor,
      context,
    });
  }

  // Mode 2: Paginated preview list of hidden posts for a specific monthDay
  const limit = request.limit ?? DEFAULT_RECALL_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECALL_PAGE_LIMIT) {
    return failReply('INVALID_LIMIT');
  }

  const monthDay = request.monthDay!;
  let anchor: { year: number; publishedAtMs: number | null; postId: string } | null = null;
  if (request.cursor !== undefined) {
    const decoded = decodeAndCheckBoundCursor(request.cursor, {
      partitionId: ledger.partitionId,
      actorId: context.actorId,
      authRev: context.authRev,
      canManage: context.canManage,
      authorityEpoch: ledger.authorityEpoch,
      localDate,
      recallRev: state.recallRev,
      op: 'hidden',
      filter: monthDay,
      querySeq: request.querySeq,
    });
    if (!decoded.ok) return failReply(decoded.code);
    const parsedAnchor = parseGregorianDate(decoded.anchorDate);
    if (!parsedAnchor) return failReply('INVALID_CURSOR');
    anchor = {
      year: parsedAnchor.year,
      publishedAtMs: decoded.anchorAtMs,
      postId: decoded.targetPostId,
    };
  }

  const dayEntries = hiddenEval.items
    .map(i => verifiedById.get(i.postId))
    .filter((v): v is VerifiedSelfTimelinePost => v !== undefined);

  const afterCursor = anchor
    ? dayEntries.filter(
        entry =>
          compareRecallItems(
            { year: entry.year, publishedAtMs: entry.publishedAtMs, postId: entry.record.postId },
            anchor,
          ) > 0,
      )
    : dayEntries;

  const pageCandidates = afterCursor.slice(0, limit);
  const fitted = fitPageReplyToFrameBudget({
    baseReply: replyWithDates,
    entries: pageCandidates,
    toWireItem: entry => toWirePreviewRecord(entry.record, RECALL_LIST_PREVIEW_MAX_CHARS),
    encodeCursorForLastEntry: (entry, idx) =>
      encodeBoundCursor({
        partitionId: ledger.partitionId,
        actorId: context.actorId,
        authRev: context.authRev,
        canManage: context.canManage,
        authorityEpoch: ledger.authorityEpoch,
        localDate,
        recallRev: state.recallRev,
        op: 'hidden',
        filter: monthDay,
        querySeq: request.querySeq,
        targetPostId: entry.record.postId,
        offsetOrIndex: idx,
        anchorDate: entry.record.publishedDate,
        anchorAtMs: entry.publishedAtMs,
      }),
    hasRemainingAfterSlice: afterCursor.length > limit,
  });

  return { reply: fitted };
}

function runRecallMonth(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
  baseReply: RecallReplySuccess,
): RecallCommandResult {
  const { request, ledger, context } = input;
  if (!state.timelineEnabled) {
    return { reply: { ...baseReply, items: [], nextCursor: null } };
  }

  if (request.postId !== undefined && !isValidPostId(request.postId)) {
    return failReply('INVALID_POST_ID');
  }

  const ownerRes = resolvePartitionOwnerAccount(ledger.stableAccountId, state.ownerAccountId);
  const effectiveOwner = ownerRes.ok ? ownerRes.ownerAccountId : null;
  const { verified, verifiedById } = collectVerifiedPartitionPosts({
    partitionId: ledger.partitionId,
    ownerAccountId: effectiveOwner,
    posts: input.posts,
  });

  let targetMonth: string;
  if (request.month !== undefined) {
    if (!isValidRecallYearMonth(request.month)) {
      return failReply('INVALID_INPUT');
    }
    targetMonth = request.month;
  } else if (request.postId !== undefined && verifiedById.has(request.postId)) {
    targetMonth = verifiedById.get(request.postId)!.publishedMonth;
  } else {
    targetMonth = localDate.slice(0, 7);
  }

  const limit = request.limit ?? DEFAULT_RECALL_MONTH_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECALL_MONTH_LIMIT) {
    return failReply('INVALID_LIMIT');
  }

  const distinctMonths = [...new Set(verified.map(v => v.publishedMonth))].sort(compareAscii);
  let prevMonth: string | null = null;
  let nextMonth: string | null = null;
  for (const m of distinctMonths) {
    if (m < targetMonth) prevMonth = m;
    else if (m > targetMonth) {
      nextMonth = m;
      break;
    }
  }

  // Note: Recall suppression (`hiddenPostIds`, `mutedMonthDays`, `dismissal`, `enabled=false`)
  // intentionally does NOT hide posts from normal monthly timeline browsing (`FEATURES.md` F05).
  const monthPosts = verified
    .filter(v => v.publishedMonth === targetMonth)
    .sort(compareMonthPostsChronologically);

  let afterCursor = monthPosts;
  let effectiveSliceLen = limit;

  if (request.cursor !== undefined) {
    const decoded = decodeAndCheckBoundCursor(request.cursor, {
      partitionId: ledger.partitionId,
      actorId: context.actorId,
      authRev: context.authRev,
      canManage: context.canManage,
      authorityEpoch: ledger.authorityEpoch,
      localDate,
      recallRev: state.recallRev,
      op: 'month',
      filter: targetMonth,
      querySeq: request.querySeq,
    });
    if (!decoded.ok) return failReply(decoded.code);
    const anchorStub = {
      record: { publishedDate: decoded.anchorDate, postId: decoded.targetPostId } as StoredTimelineRecord,
      publishedAtMs: decoded.anchorAtMs,
    } as VerifiedSelfTimelinePost;
    afterCursor = monthPosts.filter(entry => compareMonthPostsChronologically(entry, anchorStub) > 0);
  } else if (request.postId !== undefined) {
    const targetIdx = monthPosts.findIndex(entry => entry.record.postId === request.postId);
    if (targetIdx >= effectiveSliceLen) {
      if (request.limit === undefined && targetIdx + 1 <= MAX_RECALL_MONTH_LIMIT) {
        effectiveSliceLen = targetIdx + 1;
      } else {
        const windowStart = Math.max(0, targetIdx - Math.floor(effectiveSliceLen / 2));
        afterCursor = monthPosts.slice(windowStart);
      }
    }
  }

  const monthEmptyReason =
    monthPosts.length === 0
      ? verified.length === 0
        ? 'no_timeline_history'
        : 'month_empty'
      : undefined;

  const monthBaseReply: RecallReplySuccess = {
    ...baseReply,
    hasHistory: verified.length > 0,
    month: targetMonth,
    prevMonth,
    nextMonth,
    ...(monthEmptyReason !== undefined ? { emptyReason: monthEmptyReason } : {}),
  };
  if (monthEmptyReason === undefined) {
    delete monthBaseReply.emptyReason;
  }

  const pageCandidates = afterCursor.slice(0, effectiveSliceLen);
  const fitted = fitPageReplyToFrameBudget({
    baseReply: monthBaseReply,
    entries: pageCandidates,
    toWireItem: entry => toWirePreviewRecord(entry.record, RECALL_MONTH_PREVIEW_MAX_CHARS, 4_000),
    encodeCursorForLastEntry: (entry, idx) =>
      encodeBoundCursor({
        partitionId: ledger.partitionId,
        actorId: context.actorId,
        authRev: context.authRev,
        canManage: context.canManage,
        authorityEpoch: ledger.authorityEpoch,
        localDate,
        recallRev: state.recallRev,
        op: 'month',
        filter: targetMonth,
        querySeq: request.querySeq,
        targetPostId: entry.record.postId,
        offsetOrIndex: idx,
        anchorDate: entry.record.publishedDate,
        anchorAtMs: entry.publishedAtMs,
      }),
    hasRemainingAfterSlice: afterCursor.length > effectiveSliceLen,
  });

  return { reply: fitted };
}

function resolveUpdateActionTarget(
  action: RecallUpdateAction,
  request: RecallCommandInput['request'],
  localDate: string,
): { readonly ok: true; readonly target: string } | { readonly ok: false; readonly error: string; readonly code: string } {
  switch (action) {
    case 'seen':
    case 'dismiss':
    case 'restoreToday': {
      if (!request.localDate || !isValidRecallIsoDate(request.localDate)) {
        return { ok: false, code: 'INVALID_LOCAL_DATE', error: '今日状态操作必须携带有效日期' };
      }
      if (request.localDate !== localDate) {
        return {
          ok: false,
          code: 'STALE_LOCAL_DATE',
          error: '客户端日期已跨日过期，请重新读取今日回顾后再操作',
        };
      }
      return { ok: true, target: localDate };
    }
    case 'hidePost':
    case 'showPost': {
      if (!isValidPostId(request.postId)) {
        return { ok: false, code: 'INVALID_POST_ID', error: '目标帖子 ID 格式无效' };
      }
      return { ok: true, target: request.postId };
    }
    case 'muteDate':
    case 'unmuteDate': {
      if (!isValidMonthDay(request.monthDay)) {
        return { ok: false, code: 'INVALID_MONTH_DAY', error: '月日参数须为合法公历 MM-DD' };
      }
      return { ok: true, target: request.monthDay };
    }
    case 'enable':
    case 'disable':
    case 'clear':
    case 'enableTimeline':
    case 'disableTimeline':
    case 'enablePassive':
    case 'disablePassive':
      return { ok: true, target: '*' };
  }
}

function appendReceipt(receipts: readonly RecallReceipt[], receipt: RecallReceipt): RecallReceipt[] {
  const next = [...receipts, receipt];
  return next.length > MAX_RECALL_RECEIPTS ? next.slice(next.length - MAX_RECALL_RECEIPTS) : next;
}

function runRecallUpdate(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
): RecallCommandResult {
  const { request, ledger, context } = input;
  if (!context.canManage) {
    return failReply('FORBIDDEN');
  }
  if (
    typeof request.action !== 'string' ||
    !(RECALL_UPDATE_ACTIONS as readonly string[]).includes(request.action)
  ) {
    return failReply('INVALID_INPUT');
  }
  const action = request.action;
  if (action === 'clear' && !context.canImport) {
    return failReply('FORBIDDEN');
  }

  if (!isValidRecallMutationId(request.mutationId)) {
    return failReply('INVALID_INPUT');
  }
  if (input.usedMutationIds?.has(request.mutationId)) {
    return failReply('INVALID_INPUT');
  }

  const requestDigest = computeUpdateRequestDigest(request);

  // Idempotent replay check MUST precede `expectedRev` conflict check (`DATA-AND-CONTRACTS.md §4.2.1`),
  // and must verify actor, op, and full canonical request digest even after cross-day rollover or `clear`.
  const existingReceipt = state.receipts.find(r => r.mutationId === request.mutationId);
  if (existingReceipt) {
    const parsedExisting = parseReceiptTarget(existingReceipt.target);
    let matchesOriginal = false;
    if (existingReceipt.op === 'update' && existingReceipt.actorId === context.actorId) {
      if (parsedExisting.isHashed) {
        matchesOriginal = parsedExisting.requestDigest === requestDigest;
      } else {
        const candidateTarget =
          action === 'seen' || action === 'dismiss' || action === 'restoreToday'
            ? (request.localDate ?? '')
            : action === 'hidePost' || action === 'showPost'
              ? (request.postId ?? '')
              : action === 'muteDate' || action === 'unmuteDate'
                ? (request.monthDay ?? '')
                : '*';
        matchesOriginal =
          existingReceipt.action === action &&
          existingReceipt.target === candidateTarget &&
          (existingReceipt.expectedRev === undefined ||
            request.expectedRev === undefined ||
            existingReceipt.expectedRev === request.expectedRev);
      }
    }
    if (!matchesOriginal) {
      return failReply('INVALID_INPUT');
    }
    const superseded = isRecallReceiptSuperseded(state, existingReceipt);
    const replayReply = makeRecallReply(input, state, localDate);
    return {
      reply: superseded ? { ...replayReply, superseded: true } : replayReply,
    };
  }

  const targetRes = resolveUpdateActionTarget(action, request, localDate);
  if (!targetRes.ok) return failReply(targetRes.code);

  if (
    typeof request.expectedRev !== 'number' ||
    !Number.isSafeInteger(request.expectedRev) ||
    request.expectedRev < 0
  ) {
    return failReply('INVALID_INPUT');
  }
  if (request.expectedRev !== state.recallRev) {
    return failReply('REV_CONFLICT');
  }

  const ownerRes = resolvePartitionOwnerAccount(ledger.stableAccountId, state.ownerAccountId);
  if (!ownerRes.ok) {
    return failReply('ACCOUNT_MISMATCH');
  }
  const effectiveOwner = ownerRes.ownerAccountId;
  const { verifiedById } = collectVerifiedPartitionPosts({
    partitionId: ledger.partitionId,
    ownerAccountId: effectiveOwner,
    posts: input.posts,
  });

  const nextState = cloneRecallState(state);
  if (effectiveOwner !== null && nextState.ownerAccountId === null) {
    nextState.ownerAccountId = effectiveOwner;
  }

  let shouldIncrementRev = true;
  let shouldClearTimeline = false;
  let hostInvalidateMode: 'none' | 'token_only' | 'disable_plan' = 'none';

  switch (action) {
    case 'enable': {
      nextState.enabled = true;
      break;
    }
    case 'disable': {
      nextState.enabled = false;
      hostInvalidateMode = 'disable_plan';
      break;
    }
    case 'enableTimeline': {
      nextState.timelineEnabled = true;
      break;
    }
    case 'disableTimeline': {
      nextState.timelineEnabled = false;
      hostInvalidateMode = 'disable_plan';
      break;
    }
    case 'enablePassive': {
      nextState.passiveEnabled = true;
      break;
    }
    case 'disablePassive': {
      nextState.passiveEnabled = false;
      break;
    }
    case 'seen': {
      if (!nextState.timelineEnabled || !nextState.enabled) {
        return failReply('FORBIDDEN');
      }
      if (nextState.lastSeenDate === localDate) {
        // `DATA-AND-CONTRACTS.md §4.2.1`: 已看同日的重复 `seen` 不再递增
        shouldIncrementRev = false;
      } else {
        nextState.lastSeenDate = localDate;
        hostInvalidateMode = 'token_only';
      }
      break;
    }
    case 'dismiss': {
      if (!nextState.timelineEnabled || !nextState.enabled) {
        return failReply('FORBIDDEN');
      }
      nextState.dismissal = { localDate, dismissed: true };
      hostInvalidateMode = 'token_only';
      break;
    }
    case 'restoreToday': {
      if (!nextState.timelineEnabled || !nextState.enabled) {
        return failReply('FORBIDDEN');
      }
      // `DATA-AND-CONTRACTS.md §4.2.1`: `restoreToday` 显式写入 `dismissed=false`，不删状态
      nextState.dismissal = { localDate, dismissed: false };
      break;
    }
    case 'hidePost': {
      const postId = targetRes.target;
      if (!verifiedById.has(postId)) {
        return failReply('INVALID_POST_ID');
      }
      if (!nextState.hiddenPostIds.includes(postId)) {
        nextState.hiddenPostIds = [...nextState.hiddenPostIds, postId].sort(compareAscii);
      }
      break;
    }
    case 'showPost': {
      const postId = targetRes.target;
      if (!nextState.hiddenPostIds.includes(postId) && !verifiedById.has(postId)) {
        return failReply('INVALID_POST_ID');
      }
      nextState.hiddenPostIds = nextState.hiddenPostIds.filter(id => id !== postId);
      break;
    }
    case 'muteDate': {
      const monthDay = targetRes.target;
      if (!nextState.mutedMonthDays.includes(monthDay)) {
        nextState.mutedMonthDays = [...nextState.mutedMonthDays, monthDay].sort(compareAscii);
      }
      break;
    }
    case 'unmuteDate': {
      const monthDay = targetRes.target;
      nextState.mutedMonthDays = nextState.mutedMonthDays.filter(md => md !== monthDay);
      break;
    }
    case 'clear': {
      shouldClearTimeline = true;
      hostInvalidateMode = 'disable_plan';
      // Preserve bound immutable ownerAccountId to prevent cross-account reuse after clear,
      // do NOT implicitly restart user-disabled collection/timeline/recall switches,
      // scrub sensitive target/action keys from prior receipts while keeping minimal anti-replay digests,
      // and preserve `occupiedDay` strictly for same-day notification anti-spam.
      nextState.ownerAccountId = effectiveOwner;
      nextState.hiddenPostIds = [];
      nextState.mutedMonthDays = [];
      nextState.lastSeenDate = null;
      nextState.dismissal = null;
      nextState.receipts = nextState.receipts.map(r => {
        const parsed = parseReceiptTarget(r.target);
        const scrubbedTarget = parsed.isHashed
          ? formatReceiptTarget(parsed.requestDigest)
          : formatReceiptTarget(
              recallSha256Hex(
                JSON.stringify({
                  legacyMutationId: r.mutationId,
                  op: r.op,
                  action: r.action ?? null,
                  expectedRev: r.expectedRev ?? null,
                  target: r.target ?? null,
                }),
              ),
            );
        return {
          mutationId: r.mutationId,
          op: r.op,
          target: scrubbedTarget,
          actorId: r.actorId,
          authRev: r.authRev,
          recallRev: r.recallRev,
          appliedAtMs: r.appliedAtMs,
        };
      });
      break;
    }
  }

  if (shouldIncrementRev) {
    nextState.recallRev = state.recallRev + 1;
  }
  if (shouldClearTimeline) {
    nextState.clearedRev = nextState.recallRev;
  }

  const targetDigest =
    action === 'hidePost' || action === 'showPost'
      ? hashTargetToken('post', targetRes.target)
      : action === 'muteDate' || action === 'unmuteDate'
        ? hashTargetToken('md', targetRes.target)
        : action === 'seen' || action === 'dismiss' || action === 'restoreToday'
          ? hashTargetToken('day', targetRes.target)
          : undefined;

  nextState.receipts = appendReceipt(nextState.receipts, {
    mutationId: request.mutationId,
    op: 'update',
    action,
    target: formatReceiptTarget(requestDigest, shouldClearTimeline ? undefined : targetDigest),
    ...(shouldClearTimeline ? {} : { expectedRev: request.expectedRev }),
    actorId: context.actorId,
    authRev: context.authRev,
    recallRev: nextState.recallRev,
    appliedAtMs: context.nowMs,
  });

  const effectiveInputForReply: RecallCommandInput = shouldClearTimeline
    ? { ...input, posts: [] }
    : input;
  const reply = makeRecallReply(effectiveInputForReply, nextState, localDate);
  const nextEligible = isRecallEligible(reply, nextState);

  if (
    hostInvalidateMode === 'none' &&
    (action === 'hidePost' || action === 'muteDate') &&
    !nextEligible
  ) {
    hostInvalidateMode = 'token_only';
  }

  let updatedHost = input.host;
  let withdrawToken: string | undefined;
  if (hostInvalidateMode !== 'none' && input.host !== undefined) {
    const invalidated = invalidateRecallHost(
      input.host,
      ledger.partitionId,
      hostInvalidateMode === 'disable_plan',
    );
    if (invalidated !== undefined) {
      if (invalidated.pendingWithdrawToken) {
        withdrawToken = invalidated.pendingWithdrawToken;
        updatedHost = { ...invalidated, pendingWithdrawToken: null };
      } else {
        updatedHost = invalidated;
      }
    }
  }

  return {
    reply: withdrawToken ? { ...reply, withdrawToken } : reply,
    state: nextState,
    ...(updatedHost !== undefined && updatedHost !== input.host ? { host: updatedHost } : {}),
    ...(shouldClearTimeline ? { clear: true } : {}),
  };
}

function runRecallImport(
  input: RecallCommandInput,
  state: RecallState,
  localDate: string,
): RecallCommandResult {
  const { request, ledger, context } = input;
  if (!context.canImport) {
    return failReply('FORBIDDEN');
  }
  if (!Array.isArray(request.posts)) {
    return failReply('INVALID_INPUT');
  }

  const requestDigest = computeImportRequestDigest(request);

  // Full-payload idempotent replay check MUST precede `expectedRev` and switch checks so exact retries
  // of an already-committed import never fail with `REV_CONFLICT` or re-apply after `clear`,
  // while ANY tampered body, middle postId, ownerAccountId, or expectedRev is rejected (`INVALID_INPUT`).
  if (request.mutationId !== undefined) {
    if (!isValidRecallMutationId(request.mutationId)) {
      return failReply('INVALID_INPUT');
    }
    if (input.usedMutationIds?.has(request.mutationId)) {
      return failReply('INVALID_INPUT');
    }
    const existingReceipt = state.receipts.find(r => r.mutationId === request.mutationId);
    if (existingReceipt) {
      const parsedExisting = parseReceiptTarget(existingReceipt.target);
      const matchesOriginal =
        existingReceipt.op === 'import' &&
        existingReceipt.actorId === context.actorId &&
        parsedExisting.isHashed &&
        parsedExisting.requestDigest === requestDigest;
      if (!matchesOriginal) {
        return failReply('INVALID_INPUT');
      }
      const superseded = isRecallReceiptSuperseded(state, existingReceipt);
      const replayReply = makeRecallReply(input, state, localDate);
      return {
        reply: {
          ...replayReply,
          imported: superseded ? 0 : (existingReceipt.imported ?? 0),
          ...(superseded ? { superseded: true } : {}),
        },
      };
    }
  }

  if (!state.timelineEnabled) {
    return failReply('FORBIDDEN');
  }

  const hasPassivePosts = request.posts.some(p => p?.source === 'web_passive');
  if (hasPassivePosts && !state.passiveEnabled) {
    return failReply('FORBIDDEN');
  }

  if (request.localDate !== undefined) {
    if (!isValidRecallIsoDate(request.localDate)) {
      return failReply('INVALID_LOCAL_DATE');
    }
    if (request.localDate !== localDate) {
      return failReply('STALE_LOCAL_DATE');
    }
  }

  if (request.expectedRev !== undefined) {
    if (
      typeof request.expectedRev !== 'number' ||
      !Number.isSafeInteger(request.expectedRev) ||
      request.expectedRev < 0
    ) {
      return failReply('INVALID_INPUT');
    }
    if (request.expectedRev !== state.recallRev) {
      return failReply('REV_CONFLICT');
    }
  }

  const ownerRes = resolvePartitionOwnerAccount(ledger.stableAccountId, state.ownerAccountId);
  if (!ownerRes.ok) {
    return failReply('ACCOUNT_MISMATCH');
  }

  let resolvedOwner = ownerRes.ownerAccountId;
  if (resolvedOwner !== null) {
    if (request.ownerAccountId !== undefined && request.ownerAccountId !== resolvedOwner) {
      return failReply('ACCOUNT_MISMATCH');
    }
  } else {
    if (!isValidRecallAccountId(request.ownerAccountId)) {
      return failReply('INVALID_OWNER_ACCOUNT_ID');
    }
    if (request.confirmOwner !== true) {
      return failReply('FORBIDDEN');
    }
    resolvedOwner = request.ownerAccountId;
  }

  // Validate every incoming post's partitionId, trusted source, and immutable authorAccountId upfront.
  for (const raw of request.posts) {
    if (!raw || typeof raw !== 'object') {
      return failReply('INVALID_INPUT');
    }
    if (raw.partitionId !== ledger.partitionId) {
      return failReply('FORBIDDEN');
    }
    if (!isValidPostId(raw.postId) || !isTrustedTimelineSource(raw.source)) {
      return failReply('INVALID_INPUT');
    }
    const rawWithFlag = raw as StoredTimelineRecord & { readonly isSelfAuthor?: unknown };
    if (
      rawWithFlag.isSelfAuthor === false ||
      !isValidRecallAccountId(raw.authorAccountId) ||
      raw.authorAccountId !== resolvedOwner
    ) {
      return failReply('FORBIDDEN');
    }
  }

  const existingById = new Map<string, StoredTimelineRecord>();
  const existingVerifiedById = new Map<string, StoredTimelineRecord>();
  const hardExcludedIds = new Set<string>();

  for (const prev of input.posts) {
    if (!prev || prev.partitionId !== ledger.partitionId || !isValidPostId(prev.postId)) continue;
    existingById.set(prev.postId, prev);
    const prevWithFlag = prev as StoredTimelineRecord & { readonly isSelfAuthor?: unknown };
    if (
      prevWithFlag.isSelfAuthor === false ||
      !isTrustedTimelineSource(prev.source) ||
      prev.isRepost === true ||
      (isValidRecallAccountId(prev.authorAccountId) && prev.authorAccountId !== resolvedOwner)
    ) {
      hardExcludedIds.add(prev.postId);
      continue;
    }
    if (prev.authorAccountId === resolvedOwner) {
      const prevClean = sanitizeStoredRecord(prev);
      const dup = existingVerifiedById.get(prev.postId);
      existingVerifiedById.set(prev.postId, dup ? mergeRecallRecord(dup, prevClean) : prevClean);
    }
  }

  const normalizedIncomingById = new Map<string, StoredTimelineRecord>();
  for (const raw of request.posts) {
    if (raw.isRepost === true) {
      hardExcludedIds.add(raw.postId);
      normalizedIncomingById.delete(raw.postId);
      continue;
    }
    if (
      isValidRecallAccountId(raw.inReplyToAccountId) &&
      raw.inReplyToAccountId !== resolvedOwner
    ) {
      hardExcludedIds.add(raw.postId);
      normalizedIncomingById.delete(raw.postId);
      continue;
    }

    const pubMs = normalizePublishedAtMs(raw.publishedAtMs);
    let publishedDate = raw.publishedDate;
    if (!isValidGregorianDate(publishedDate) && pubMs !== null) {
      const derived = resolveRecallLocalDate(pubMs, context.timeZone);
      if (derived) publishedDate = derived;
    }
    const parsedDate = parseGregorianDate(publishedDate);
    if (!parsedDate) continue;

    const prepared: StoredTimelineRecord = sanitizeStoredRecord({
      ...raw,
      publishedDate: parsedDate.isoDate,
      publishedMonth: parsedDate.publishedMonth,
      publishedAtMs: pubMs,
      authorAccountId: resolvedOwner,
      updatedAtMs: context.nowMs,
    });
    if (!hasRenderableContent(prepared)) continue;

    const prevInBatch = normalizedIncomingById.get(prepared.postId);
    normalizedIncomingById.set(
      prepared.postId,
      prevInBatch ? mergeRecallRecord(prevInBatch, prepared) : prepared,
    );
  }

  for (const badId of hardExcludedIds) {
    normalizedIncomingById.delete(badId);
    existingVerifiedById.delete(badId);
  }

  const combinedCandidates = new Map<string, RecallCandidatePost>();
  const combinedMergedRecords = new Map<string, StoredTimelineRecord>();

  for (const [postId, exRec] of existingVerifiedById) {
    combinedMergedRecords.set(postId, exRec);
  }
  for (const [postId, incRec] of normalizedIncomingById) {
    const base = combinedMergedRecords.get(postId);
    combinedMergedRecords.set(postId, base ? mergeRecallRecord(base, incRec) : incRec);
  }

  for (const [postId, rec] of combinedMergedRecords) {
    const replyToPostId = isValidPostId(rec.inReplyToPostId) ? rec.inReplyToPostId : null;
    const replyToAcct = isValidRecallAccountId(rec.inReplyToAccountId)
      ? rec.inReplyToAccountId
      : null;
    const confirmedThread =
      rec.isConfirmedSelfThread === true && replyToAcct === resolvedOwner ? true : undefined;

    combinedCandidates.set(postId, {
      partitionId: rec.partitionId,
      postId: rec.postId,
      publishedDate: rec.publishedDate,
      publishedAtMs: rec.publishedAtMs ?? null,
      text: rec.text,
      isExcerpt: rec.isExcerpt,
      ...(rec.codeSnippet !== undefined ? { codeSnippet: rec.codeSnippet } : {}),
      externalLinks: rec.externalLinks,
      source: rec.source,
      isSelfAuthor: true,
      authorAccountId: resolvedOwner,
      ...(rec.isQuote === true ? { isQuote: true } : {}),
      ...(rec.isReply === true ? { isReply: true } : {}),
      inReplyToPostId: replyToPostId,
      inReplyToAccountId: replyToAcct,
      ...(confirmedThread ? { isConfirmedSelfThread: true } : {}),
    });
  }

  const { confirmedKinds } = resolvePartitionSelfThreads({
    ownerAccountId: resolvedOwner,
    candidatesById: combinedCandidates,
    hardExcludedIds,
  });

  const upserts: StoredTimelineRecord[] = [];
  let accepted = 0;
  for (const [postId] of normalizedIncomingById) {
    const kind = confirmedKinds.get(postId);
    if (!kind) continue;
    // The authority can acknowledge a previously delivered post without changing
    // its saved content, revision or the number of actual writes.
    accepted++;
    const mergedRec = combinedMergedRecords.get(postId)!;
    const candidateFinal: StoredTimelineRecord = {
      ...mergedRec,
      postKind: kind,
      updatedAtMs: context.nowMs,
    };
    const prevStored = existingById.get(postId);
    if (!prevStored || !recordsSubstantivelyEqual(sanitizeStoredRecord(prevStored), candidateFinal)) {
      upserts.push(candidateFinal);
    }
  }

  const ownerChanged = state.ownerAccountId !== resolvedOwner;
  const hasDataChange = upserts.length > 0 || ownerChanged;
  const hasNewReceipt = request.mutationId !== undefined;

  const nextState = cloneRecallState(state);
  nextState.ownerAccountId = resolvedOwner;
  if (hasDataChange) {
    nextState.recallRev = state.recallRev + 1;
  }
  if (hasNewReceipt && request.mutationId !== undefined) {
    nextState.receipts = appendReceipt(nextState.receipts, {
      mutationId: request.mutationId,
      op: 'import',
      target: formatReceiptTarget(requestDigest),
      ...(request.expectedRev !== undefined ? { expectedRev: request.expectedRev } : {}),
      actorId: context.actorId,
      authRev: context.authRev,
      recallRev: nextState.recallRev,
      imported: upserts.length,
      appliedAtMs: context.nowMs,
    });
  }

  let updatedPosts = input.posts;
  if (upserts.length > 0) {
    const byId = new Map<string, StoredTimelineRecord>();
    for (const p of input.posts) {
      if (p && p.partitionId === ledger.partitionId) byId.set(p.postId, p);
    }
    for (const u of upserts) {
      byId.set(u.postId, u);
    }
    updatedPosts = [...byId.values()];
  }

  const reply = makeRecallReply({ ...input, posts: updatedPosts }, nextState, localDate);
  return {
    reply: {
      ...reply,
      imported: upserts.length,
      ...(hasPassivePosts ? { accepted } : {}),
    },
    ...(hasDataChange || hasNewReceipt ? { state: nextState } : {}),
    ...(upserts.length > 0 ? { upserts } : {}),
  };
}

/**
 * Main pure deterministic entry point for F05 On-This-Day Recall & Personal Timeline commands (`BASE.md`).
 */
export function runRecallCommand(input: RecallCommandInput): RecallCommandResult {
  if (!input || !input.request || !input.ledger || !input.context) {
    return failReply('INVALID_INPUT');
  }
  const { request, ledger, context } = input;

  if (
    typeof request.op !== 'string' ||
    !(RECALL_OPS as readonly string[]).includes(request.op) ||
    typeof request.querySeq !== 'number' ||
    !Number.isSafeInteger(request.querySeq)
  ) {
    return failReply('INVALID_INPUT');
  }

  try {
    if (recallUtf8ByteLength(JSON.stringify(request)) > MAX_RECALL_PAYLOAD_BYTES) {
      return failReply('FRAME_TOO_LARGE');
    }
  } catch {
    return failReply('INVALID_INPUT');
  }

  if (
    typeof context.actorId !== 'string' ||
    context.actorId.trim().length === 0 ||
    typeof context.authRev !== 'number' ||
    !Number.isSafeInteger(context.authRev) ||
    context.authRev < 0
  ) {
    return failReply('FORBIDDEN');
  }

  const localDate = resolveRecallLocalDate(context.nowMs, context.timeZone);
  if (!localDate) {
    return failReply('INVALID_LOCAL_DATE');
  }

  const fallbackOwner = isValidRecallAccountId(ledger.stableAccountId)
    ? ledger.stableAccountId
    : null;
  const stateRes = normalizeExistingOrEmptyState(ledger.recall, fallbackOwner);
  if (!stateRes.ok) {
    // Corrupted or incompatible non-empty `ledger.recall` MUST fail closed without defaulting to enabled or exposing hidden posts.
    return failReply('CORRUPT_RECALL_STATE');
  }
  const state = stateRes.state;

  const ownerConflictCheck = resolvePartitionOwnerAccount(
    ledger.stableAccountId,
    state.ownerAccountId,
  );
  if (!ownerConflictCheck.ok) {
    return request.op === 'click'
      ? failReply('FORBIDDEN', '请重新选择有权查看的本机账号')
      : failReply('ACCOUNT_MISMATCH');
  }

  if (input.host !== undefined && !isRecallHostState(input.host)) {
    return failReply('CORRUPT_RECALL_HOST');
  }

  // Delegate delivery ops (`plan/schedule/tick/verify/settle/click`) directly so `click`
  // executes its privacy-preserving token/permission checks before disclosing partition errors.
  if (isRecallDeliveryOp(request.op)) {
    const baseReply = makeRecallReply(input, state, localDate);
    const eligible = isRecallEligible(baseReply, state);
    return runRecallDelivery(input, state, localDate, eligible);
  }

  if (typeof request.partitionId !== 'string' || request.partitionId.trim().length === 0) {
    return failReply('PARTITION_REQUIRED');
  }
  if (!isValidPartitionId(request.partitionId) || request.partitionId !== ledger.partitionId) {
    return failReply('INVALID_PARTITION');
  }
  if (
    typeof request.authorityEpoch !== 'number' ||
    !Number.isSafeInteger(request.authorityEpoch) ||
    request.authorityEpoch !== ledger.authorityEpoch
  ) {
    return failReply('EPOCH_MISMATCH');
  }
  if (ledger.migrationPhase !== 'IDLE') {
    return failReply('MIGRATION_FROZEN');
  }

  switch (request.op) {
    case 'summary':
      return { reply: makeRecallReply(input, state, localDate) };
    case 'list':
      return runRecallList(input, state, localDate, makeRecallReply(input, state, localDate));
    case 'detail':
      return runRecallDetail(input, state, localDate, makeRecallReply(input, state, localDate));
    case 'hidden':
      return runRecallHidden(input, state, localDate, makeRecallReply(input, state, localDate));
    case 'month':
      return runRecallMonth(input, state, localDate, makeRecallReply(input, state, localDate));
    case 'update':
      return runRecallUpdate(input, state, localDate);
    case 'import':
      return runRecallImport(input, state, localDate);
  }
}

export {
  cloneRecallState,
  createDefaultRecallState,
  hasRecallState,
  isRecallDeliveryOp,
  isRecallRequest,
  isValidRecallState,
};
