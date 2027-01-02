import {
  MAX_REF_CARD_LINKS,
  isValidNumericPostId,
  isValidPartitionId,
  isValidPostId,
  isValidSafeHttpsUrl,
  type ExternalLink,
  type StoredTimelineRecord,
} from '@xh/contracts';
import { mergeTimelineContent } from '@xh/domain/timeline';
import { PASSIVE_WATCH_PORT_NAME } from '../../messaging/registry';

export const PASSIVE_TIMELINE_MESSAGE_TYPE = 'xh:passiveTimeline' as const;
export const PASSIVE_PLACEHOLDER_PARTITION_ID = 'part_web_passive_untrusted' as const;

export const MAX_PASSIVE_BATCH_POSTS = 20;
export const MAX_PASSIVE_FRAME_BYTES = 256 * 1024;
export const MAX_PASSIVE_TEXT_CHARS = 32_000;
export const MAX_PASSIVE_CODE_CHARS = 8_000;
export const DEFAULT_PASSIVE_FLUSH_INTERVAL_MS = 400;
export const DEFAULT_PASSIVE_WINDOW_MS = 60_000;
export const DEFAULT_PASSIVE_MAX_MESSAGES_PER_WINDOW = 30;
export const DEFAULT_PASSIVE_MAX_POSTS_PER_WINDOW = 400;
export const DEFAULT_PASSIVE_MAX_PENDING_POSTS = 100;

const STABLE_NUMERIC_ACCOUNT_ID_PATTERN = /^[1-9][0-9]{0,31}$/;
const NORMALIZED_HANDLE_PATTERN = /^[a-z0-9_]{1,15}$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export type PassiveTimelineRecord = StoredTimelineRecord & {
  readonly publishedAtMs?: number | null;
  readonly authorAccountId?: string | null;
  readonly isPreviewTruncated?: boolean;
  readonly postKind?: 'self_original' | 'self_thread' | 'self_quote';
  readonly isRepost?: boolean;
  readonly isQuote?: boolean;
  readonly isReply?: boolean;
  readonly inReplyToPostId?: string | null;
  readonly inReplyToAccountId?: string | null;
  readonly isConfirmedSelfThread?: boolean;
};

export interface PassiveTimelineMessage {
  readonly type: typeof PASSIVE_TIMELINE_MESSAGE_TYPE;
  readonly posts: StoredTimelineRecord[];
}

export interface PassiveTimelineSendResult {
  readonly ok: boolean;
  readonly sent: number;
}

export type RuntimeMessageTransport = (message: PassiveTimelineMessage) => Promise<unknown>;

export interface PassiveTimelineSenderOptions {
  readonly transport?: RuntimeMessageTransport;
  readonly canDispatch?: () => boolean | Promise<boolean>;
  readonly onAccepted?: (posts: readonly PassiveTimelineRecord[]) => void;
  readonly now?: () => number;
  readonly flushIntervalMs?: number;
  readonly maxBatchPosts?: number;
  readonly maxFrameBytes?: number;
  readonly rateWindowMs?: number;
  readonly maxMessagesPerWindow?: number;
  readonly maxPostsPerWindow?: number;
  readonly maxPendingPosts?: number;
  readonly setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function utf8ByteLength(str: string): number {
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

function isValidGregorianIsoDate(value: string): boolean {
  const m = ISO_DATE_PATTERN.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay =
    month === 2
      ? leap
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  return day <= maxDay;
}

export function isValidStableNumericAccountId(value: unknown): value is string {
  return typeof value === 'string' && STABLE_NUMERIC_ACCOUNT_ID_PATTERN.test(value);
}

function isValidExternalLinkList(links: unknown): links is readonly ExternalLink[] {
  if (!Array.isArray(links) || links.length > MAX_REF_CARD_LINKS) return false;
  for (const item of links) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const link = item as Record<string, unknown>;
    if (!isValidSafeHttpsUrl(link.url)) return false;
    if (
      typeof link.label !== 'string' ||
      link.label.trim().length === 0 ||
      link.label.length > 512 ||
      hasControlChars(link.label)
    ) {
      return false;
    }
    if (link.isShortLink !== undefined && typeof link.isShortLink !== 'boolean') {
      return false;
    }
  }
  return true;
}

export function isValidPassiveTimelineRecord(value: unknown): value is PassiveTimelineRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec.partitionId !== '' && !isValidPartitionId(rec.partitionId)) return false;
  if (!isValidNumericPostId(rec.postId)) return false;
  if (!isValidStableNumericAccountId(rec.authorAccountId)) return false;
  if (typeof rec.authorHandle !== 'string' || !NORMALIZED_HANDLE_PATTERN.test(rec.authorHandle)) {
    return false;
  }
  if (
    typeof rec.authorName !== 'string' ||
    rec.authorName.trim().length === 0 ||
    rec.authorName.length > 80 ||
    hasControlChars(rec.authorName)
  ) {
    return false;
  }
  if (typeof rec.publishedDate !== 'string' || !isValidGregorianIsoDate(rec.publishedDate)) {
    return false;
  }
  if (
    typeof rec.publishedMonth !== 'string' ||
    rec.publishedMonth !== rec.publishedDate.slice(0, 7)
  ) {
    return false;
  }
  if (
    rec.publishedAtMs !== undefined &&
    rec.publishedAtMs !== null &&
    (typeof rec.publishedAtMs !== 'number' ||
      !Number.isSafeInteger(rec.publishedAtMs) ||
      rec.publishedAtMs < 0)
  ) {
    return false;
  }
  if (
    typeof rec.text !== 'string' ||
    rec.text.length > MAX_PASSIVE_TEXT_CHARS ||
    rec.text.includes('\u0000')
  ) {
    return false;
  }
  if (typeof rec.isExcerpt !== 'boolean') return false;
  if (
    rec.codeSnippet !== undefined &&
    (typeof rec.codeSnippet !== 'string' ||
      rec.codeSnippet.length > MAX_PASSIVE_CODE_CHARS ||
      rec.codeSnippet.includes('\u0000'))
  ) {
    return false;
  }
  if (!isValidExternalLinkList(rec.externalLinks)) return false;
  if (rec.source !== 'web_passive') return false;
  if (rec.isRepost === true) return false;
  if (
    rec.postKind !== undefined &&
    rec.postKind !== 'self_original' &&
    rec.postKind !== 'self_thread' &&
    rec.postKind !== 'self_quote'
  ) {
    return false;
  }
  if (rec.isQuote !== undefined && typeof rec.isQuote !== 'boolean') return false;
  if (rec.isReply !== undefined && typeof rec.isReply !== 'boolean') return false;
  if (
    rec.inReplyToPostId !== undefined &&
    rec.inReplyToPostId !== null &&
    !isValidPostId(rec.inReplyToPostId)
  ) {
    return false;
  }
  if (
    rec.inReplyToAccountId !== undefined &&
    rec.inReplyToAccountId !== null &&
    !isValidStableNumericAccountId(rec.inReplyToAccountId)
  ) {
    return false;
  }
  if (
    rec.isConfirmedSelfThread !== undefined &&
    typeof rec.isConfirmedSelfThread !== 'boolean'
  ) {
    return false;
  }
  if (
    typeof rec.updatedAtMs !== 'number' ||
    !Number.isSafeInteger(rec.updatedAtMs) ||
    rec.updatedAtMs < 0
  ) {
    return false;
  }
  if (
    rec.text.trim().length === 0 &&
    rec.externalLinks.length === 0 &&
    !(typeof rec.codeSnippet === 'string' && rec.codeSnippet.trim().length > 0)
  ) {
    return false;
  }
  return true;
}

function sanitizePassiveRecord(record: PassiveTimelineRecord): StoredTimelineRecord {
  const sanitized: PassiveTimelineRecord = {
    partitionId: PASSIVE_PLACEHOLDER_PARTITION_ID,
    postId: record.postId,
    authorAccountId: record.authorAccountId ?? null,
    authorHandle: record.authorHandle,
    authorName: record.authorName,
    publishedDate: record.publishedDate,
    publishedMonth: record.publishedMonth,
    publishedAtMs: record.publishedAtMs ?? null,
    text: record.text,
    isExcerpt: record.isExcerpt,
    ...(record.codeSnippet !== undefined ? { codeSnippet: record.codeSnippet } : {}),
    externalLinks: record.externalLinks.map(link =>
      link.isShortLink ? { url: link.url, label: link.label, isShortLink: true } : { url: link.url, label: link.label },
    ),
    source: 'web_passive',
    updatedAtMs: record.updatedAtMs,
    ...(record.postKind !== undefined ? { postKind: record.postKind } : {}),
    ...(record.isQuote === true ? { isQuote: true } : {}),
    ...(record.isReply === true ? { isReply: true } : {}),
    ...(record.inReplyToPostId !== undefined ? { inReplyToPostId: record.inReplyToPostId } : {}),
    ...(record.inReplyToAccountId !== undefined
      ? { inReplyToAccountId: record.inReplyToAccountId }
      : {}),
    ...(record.isConfirmedSelfThread === true ? { isConfirmedSelfThread: true } : {}),
  };
  return sanitized;
}

export function chunkPassiveTimelinePosts(
  posts: readonly PassiveTimelineRecord[],
  limits: {
    readonly maxBatchPosts?: number;
    readonly maxFrameBytes?: number;
  } = {},
): StoredTimelineRecord[][] {
  const maxBatchPosts = Math.max(
    1,
    Math.min(MAX_PASSIVE_BATCH_POSTS, limits.maxBatchPosts ?? MAX_PASSIVE_BATCH_POSTS),
  );
  const maxFrameBytes = Math.max(
    1024,
    Math.min(MAX_PASSIVE_FRAME_BYTES, limits.maxFrameBytes ?? MAX_PASSIVE_FRAME_BYTES),
  );

  const chunks: StoredTimelineRecord[][] = [];
  let current: StoredTimelineRecord[] = [];

  for (const raw of posts) {
    if (!isValidPassiveTimelineRecord(raw)) continue;
    const item = sanitizePassiveRecord(raw);
    const singleFrame: PassiveTimelineMessage = {
      type: PASSIVE_TIMELINE_MESSAGE_TYPE,
      posts: [item],
    };
    let singleBytes: number;
    try {
      singleBytes = utf8ByteLength(JSON.stringify(singleFrame));
    } catch {
      continue;
    }
    if (singleBytes > maxFrameBytes) continue;

    if (current.length >= maxBatchPosts) {
      chunks.push(current);
      current = [item];
      continue;
    }

    const candidateFrame: PassiveTimelineMessage = {
      type: PASSIVE_TIMELINE_MESSAGE_TYPE,
      posts: [...current, item],
    };
    const candidateBytes = utf8ByteLength(JSON.stringify(candidateFrame));
    if (current.length > 0 && candidateBytes > maxFrameBytes) {
      chunks.push(current);
      current = [item];
    } else {
      current.push(item);
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function defaultRuntimeTransport(message: PassiveTimelineMessage): Promise<unknown> {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
    return Promise.resolve({ ok: false });
  }
  try {
    return chrome.runtime.sendMessage(message);
  } catch {
    return Promise.resolve({ ok: false });
  }
}

export async function readPassivePermission(viewer: string): Promise<string | null> {
  try {
    const owner: unknown = await chrome.runtime.sendMessage({ type: 'xh:passivePermission', viewer });
    return isValidStableNumericAccountId(owner) ? owner : null;
  } catch {
    return null;
  }
}

// SW restarts revoke the old grant. Reconnect and query before any further collection.
export function watchPassivePermission(onChange: (connected: boolean) => void): () => void {
  let stopped = false;
  let port: chrome.runtime.Port | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function connect() {
    if (stopped) return;
    try {
      const current = chrome.runtime.connect({ name: PASSIVE_WATCH_PORT_NAME });
      port = current;
      current.onMessage.addListener(message => {
        if (!stopped && current === port && message?.type === 'recall.changed') onChange(true);
      });
      current.onDisconnect.addListener(() => {
        if (current === port) disconnected();
      });
      onChange(true);
    } catch {
      disconnected();
    }
  }
  function disconnected() {
    if (stopped) return;
    port = undefined;
    onChange(false);
    retry = setTimeout(connect, 2_000);
  }
  connect();
  return () => {
    stopped = true;
    if (retry !== undefined) clearTimeout(retry);
    port?.disconnect();
  };
}

function acceptedCount(raw: unknown, expected: number): number | null {
  if (!raw || typeof raw !== 'object' || !('ok' in raw) || raw.ok !== true ||
      !('accepted' in raw) || typeof raw.accepted !== 'number' || !Number.isSafeInteger(raw.accepted) ||
      raw.accepted < 0 || raw.accepted > expected) return null;
  return raw.accepted;
}

function mergePendingRecord(
  existing: PassiveTimelineRecord,
  incoming: PassiveTimelineRecord,
): PassiveTimelineRecord {
  const content = mergeTimelineContent(existing, incoming);
  if (!content && (existing.publishedAtMs != null || incoming.publishedAtMs == null)) return existing;
  return {
    ...existing,
    ...content,
    publishedAtMs: existing.publishedAtMs ?? incoming.publishedAtMs ?? null,
    updatedAtMs: Math.max(existing.updatedAtMs, incoming.updatedAtMs),
  };
}

/**
 * Sends validated passive self-timeline records to the background Service Worker.
 * Strictly strips any response payload so zero recall state or stored history ever reaches content scripts.
 */
export async function sendPassiveTimeline(
  posts: readonly PassiveTimelineRecord[],
  transport: RuntimeMessageTransport = defaultRuntimeTransport,
): Promise<PassiveTimelineSendResult> {
  const chunks = chunkPassiveTimelinePosts(posts);
  if (chunks.length === 0) {
    return { ok: true, sent: 0 };
  }
  let sent = 0;
  let complete = true;
  for (const chunk of chunks) {
    try {
      const reply = await transport({
        type: PASSIVE_TIMELINE_MESSAGE_TYPE,
        posts: chunk,
      });
      const count = acceptedCount(reply, chunk.length);
      if (count === null) return { ok: false, sent };
      sent += count;
      if (count !== chunk.length) complete = false;
    } catch {
      return { ok: false, sent };
    }
  }
  return { ok: complete, sent };
}

export interface PassiveTimelineSender {
  enqueue(posts: readonly PassiveTimelineRecord[]): number;
  flush(): Promise<PassiveTimelineSendResult>;
  clearPending(): void;
  stop(): void;
  pendingCount(): number;
}

export function createPassiveTimelineSender(
  options: PassiveTimelineSenderOptions = {},
): PassiveTimelineSender {
  const transport = options.transport ?? defaultRuntimeTransport;
  const now = options.now ?? (() => Date.now());
  const flushIntervalMs = Math.max(0, options.flushIntervalMs ?? DEFAULT_PASSIVE_FLUSH_INTERVAL_MS);
  const maxBatchPosts = options.maxBatchPosts ?? MAX_PASSIVE_BATCH_POSTS;
  const maxFrameBytes = options.maxFrameBytes ?? MAX_PASSIVE_FRAME_BYTES;
  const rateWindowMs = Math.max(1000, options.rateWindowMs ?? DEFAULT_PASSIVE_WINDOW_MS);
  const maxMessagesPerWindow = Math.max(
    1,
    options.maxMessagesPerWindow ?? DEFAULT_PASSIVE_MAX_MESSAGES_PER_WINDOW,
  );
  const maxPostsPerWindow = Math.max(
    1,
    options.maxPostsPerWindow ?? DEFAULT_PASSIVE_MAX_POSTS_PER_WINDOW,
  );
  const maxPendingPosts = Math.max(
    1,
    options.maxPendingPosts ?? DEFAULT_PASSIVE_MAX_PENDING_POSTS,
  );
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));

  const pendingByKey = new Map<string, PassiveTimelineRecord>();
  const dispatchHistory: { atMs: number; posts: number }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastSendAtMs: number | null = null;
  let inFlight: Promise<PassiveTimelineSendResult> | null = null;
  let generation = 0;
  let stopped = false;

  function pruneWindow(nowMs: number) {
    const cutoff = nowMs - rateWindowMs;
    while (dispatchHistory.length > 0 && dispatchHistory[0]!.atMs <= cutoff) {
      dispatchHistory.shift();
    }
  }

  function scheduleFlush(delayMs: number) {
    if (stopped || timer !== undefined || pendingByKey.size === 0) return;
    timer = setTimer(() => {
      timer = undefined;
      void flush();
    }, Math.max(0, delayMs));
  }

  function enqueue(posts: readonly PassiveTimelineRecord[]): number {
    if (stopped) return 0;
    let accepted = 0;
    for (const post of posts) {
      if (!isValidPassiveTimelineRecord(post)) continue;
      const key = `${post.authorAccountId}:${post.postId}`;
      const prev = pendingByKey.get(key);
      if (prev) {
        pendingByKey.set(key, mergePendingRecord(prev, post));
        accepted += 1;
        continue;
      }
      if (pendingByKey.size >= maxPendingPosts) {
        break;
      }
      pendingByKey.set(key, post);
      accepted += 1;
    }

    if (pendingByKey.size > 0 && timer === undefined) {
      const nowMs = now();
      const elapsed = lastSendAtMs === null ? flushIntervalMs : nowMs - lastSendAtMs;
      const waitMs = flushIntervalMs === 0 ? 0 : Math.max(flushIntervalMs, flushIntervalMs - elapsed);
      scheduleFlush(waitMs);
    }
    return accepted;
  }

  async function runFlush(): Promise<PassiveTimelineSendResult> {
    if (stopped || pendingByKey.size === 0) {
      return { ok: true, sent: 0 };
    }
    const nowMs = now();
    pruneWindow(nowMs);

    const usedMessages = dispatchHistory.length;
    const usedPosts = dispatchHistory.reduce((sum, item) => sum + item.posts, 0);
    const remainingMessages = maxMessagesPerWindow - usedMessages;
    const remainingPosts = maxPostsPerWindow - usedPosts;
    if (remainingMessages <= 0 || remainingPosts <= 0) {
      // Do not retain raw text for a later window under an obsolete grant.
      // An encounter after throttling will recheck permission and re-extract.
      clearPending();
      return { ok: false, sent: 0 };
    }

    const session = generation;
    const candidates = [...pendingByKey.values()].slice(0, remainingPosts);
    const snapshot = new Map(candidates.map(p => [`${p.authorAccountId}:${p.postId}`, p]));
    const chunks = chunkPassiveTimelinePosts(candidates, {
      maxBatchPosts,
      maxFrameBytes,
    }).slice(0, remainingMessages);

    if (chunks.length === 0) {
      pendingByKey.clear();
      return { ok: false, sent: 0 };
    }

    let sent = 0;
    let complete = true;
    for (const chunk of chunks) {
      if (stopped || session !== generation) return { ok: false, sent };
      if (options.canDispatch && !await options.canDispatch()) {
        if (session === generation) clearPending();
        return { ok: false, sent };
      }
      if (stopped || session !== generation) return { ok: false, sent };
      const sendTs = now();
      lastSendAtMs = sendTs;
      dispatchHistory.push({ atMs: sendTs, posts: chunk.length });
      try {
        const reply = await transport({ type: PASSIVE_TIMELINE_MESSAGE_TYPE, posts: chunk });
        // A partial count does not identify the successful posts. Never guess which
        // ones to suppress. Later encounters can safely retry the idempotent import.
        const count = acceptedCount(reply, chunk.length);
        if (stopped || session !== generation || count === null) return { ok: false, sent };
        sent += count;
        if (count === chunk.length) options.onAccepted?.(chunk);
        else complete = false;
      } catch {
        return { ok: false, sent };
      } finally {
        // Do not retain failed text for background retry, or discard a better
        // version queued during transport. Revoked sessions never touch new data.
        if (session === generation) {
          for (const item of chunk) {
            const key = `${item.authorAccountId}:${item.postId}`;
            if (pendingByKey.get(key) === snapshot.get(key)) pendingByKey.delete(key);
          }
        }
      }
    }

    if (!stopped && pendingByKey.size > 0) {
      scheduleFlush(flushIntervalMs);
    }
    return { ok: complete, sent };
  }

  function flush(): Promise<PassiveTimelineSendResult> {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
    if (inFlight) {
      return inFlight.then(() => flush());
    }
    const task = runFlush().finally(() => {
      if (inFlight === task) inFlight = null;
    });
    inFlight = task;
    return task;
  }

  function clearPending() {
    generation++;
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
    pendingByKey.clear();
  }

  function stop() {
    stopped = true;
    clearPending();
  }

  return {
    enqueue,
    flush,
    clearPending,
    stop,
    pendingCount: () => pendingByKey.size,
  };
}
