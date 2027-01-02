// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { isRecallRequest } from '@xh/contracts';
import { validPassiveTimelineMessage } from '../../../messaging/registry';
import {
  MAX_PASSIVE_BATCH_POSTS,
  PASSIVE_PLACEHOLDER_PARTITION_ID,
  PASSIVE_TIMELINE_MESSAGE_TYPE,
  chunkPassiveTimelinePosts,
  createPassiveTimelineSender,
  isValidPassiveTimelineRecord,
  isValidStableNumericAccountId,
  readPassivePermission,
  sendPassiveTimeline,
  watchPassivePermission,
  type PassiveTimelineMessage,
  type PassiveTimelineRecord,
} from '../../runtime/passive';

const ACCT_MORI = '1874000000000000042';

function makeRecord(overrides: Partial<PassiveTimelineRecord> = {}): PassiveTimelineRecord {
  return {
    partitionId: PASSIVE_PLACEHOLDER_PARTITION_ID,
    postId: '1874123456789012345',
    authorAccountId: ACCT_MORI,
    authorHandle: 'mori',
    authorName: 'Mori',
    publishedDate: '2025-12-31',
    publishedMonth: '2025-12',
    publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
    text: '年末技术复盘正文',
    isExcerpt: false,
    externalLinks: [{ url: 'https://github.com/nodejs/node', label: 'github.com/nodejs/node' }],
    source: 'web_passive',
    updatedAtMs: 1_767_171_600_000,
    postKind: 'self_original',
    ...overrides,
  };
}

describe('renderer/runtime/passive transport, validation, chunking & rate limiting', () => {
  it('accepts only non-zero decimal stable numeric account IDs and rejects @handles or empty values', () => {
    expect(isValidStableNumericAccountId('1874000000000000042')).toBe(true);
    expect(isValidStableNumericAccountId('12')).toBe(true);
    expect(isValidStableNumericAccountId('')).toBe(false);
    expect(isValidStableNumericAccountId('0')).toBe(false);
    expect(isValidStableNumericAccountId('012345')).toBe(false);
    expect(isValidStableNumericAccountId('mori')).toBe(false);
    expect(isValidStableNumericAccountId('@mori')).toBe(false);
    expect(isValidStableNumericAccountId('acct_mori')).toBe(false);
    expect(isValidStableNumericAccountId(100001)).toBe(false);
  });

  it('validates passive records strictly and ensures wire compatibility with @xh/contracts isRecallRequest', () => {
    const valid = makeRecord({ partitionId: '' });
    expect(isValidPassiveTimelineRecord(valid)).toBe(true);

    // Rejects handle disguised as authorAccountId, missing authorAccountId, official_archive source, reposts, bad dates, and unsafe links
    expect(isValidPassiveTimelineRecord(makeRecord({ authorAccountId: 'mori' }))).toBe(false);
    expect(isValidPassiveTimelineRecord(makeRecord({ authorAccountId: '@mori' }))).toBe(false);
    expect(isValidPassiveTimelineRecord(makeRecord({ authorAccountId: null }))).toBe(false);
    expect(isValidPassiveTimelineRecord(makeRecord({ source: 'official_archive' }))).toBe(false);
    expect(isValidPassiveTimelineRecord(makeRecord({ isRepost: true }))).toBe(false);
    expect(isValidPassiveTimelineRecord(makeRecord({ publishedDate: '2025-02-29', publishedMonth: '2025-02' }))).toBe(
      false,
    );
    expect(
      isValidPassiveTimelineRecord(
        makeRecord({ externalLinks: [{ url: 'http://insecure.example.com', label: 'bad' }] }),
      ),
    ).toBe(false);
    expect(isValidPassiveTimelineRecord(makeRecord({ text: '   ', externalLinks: [] }))).toBe(false);

    const chunks = chunkPassiveTimelinePosts([
      valid,
      makeRecord({
        postId: '1874123456789012349',
        postKind: 'self_thread',
        isReply: true,
        inReplyToPostId: '1874123456789012345',
        inReplyToAccountId: ACCT_MORI,
        isConfirmedSelfThread: true,
      }),
    ]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.[0]?.partitionId).toBe(PASSIVE_PLACEHOLDER_PARTITION_ID);
    expect(
      validPassiveTimelineMessage({
        type: PASSIVE_TIMELINE_MESSAGE_TYPE,
        posts: chunks[0]!,
      }),
    ).toBe(true);

    // Verify SW can directly forward rewritten posts into RecallRequest op='import'
    const rewrittenForImport = {
      partitionId: 'part_verified_mori',
      authorityEpoch: 1,
      querySeq: 1,
      op: 'import' as const,
      posts: chunks[0]!.map(p => ({ ...p, partitionId: 'part_verified_mori' })),
    };
    expect(isRecallRequest(rewrittenForImport)).toBe(true);
  });

  it('chunks large post lists by count (<=20) and frame UTF-8 byte budget while stripping any recall data from SW replies', async () => {
    const manyPosts = Array.from({ length: 25 }, (_, idx) =>
      makeRecord({
        postId: String(1000 + idx),
        text: `第 ${idx} 条记录 ` + '长文本'.repeat(120),
      }),
    );

    const frames: PassiveTimelineMessage[] = [];
    const res = await sendPassiveTimeline(manyPosts, async msg => {
      frames.push(msg);
      // Even if a faulty/mock responder leaked extra fields, runtime must strip them
      return {
        ok: true,
        accepted: msg.posts.length,
        partitionId: 'part_secret',
        recallRev: 42,
        items: [{ postId: 'secret_recall_item' }],
      };
    });

    expect(res).toEqual({ ok: true, sent: 25 });
    expect('items' in res).toBe(false);
    expect('partitionId' in res).toBe(false);
    expect(frames).toHaveLength(2);
    expect(frames[0]?.type).toBe(PASSIVE_TIMELINE_MESSAGE_TYPE);
    expect(frames[0]?.posts).toHaveLength(MAX_PASSIVE_BATCH_POSTS);
    expect(frames[1]?.posts).toHaveLength(5);

    // Tight byte-limit splitting
    const byteBounded = chunkPassiveTimelinePosts(manyPosts.slice(0, 6), {
      maxBatchPosts: 20,
      maxFrameBytes: 2048,
    });
    expect(byteBounded.length).toBeGreaterThan(1);
    for (const batch of byteBounded) {
      const bytes = new TextEncoder().encode(
        JSON.stringify({ type: PASSIVE_TIMELINE_MESSAGE_TYPE, posts: batch }),
      ).byteLength;
      expect(bytes).toBeLessThanOrEqual(2048);
    }
  });

  it('coalesces queued posts, prevents short excerpts from overwriting queued full text, and enforces sliding-window rate limits', async () => {
    vi.useFakeTimers();
    try {
      let nowMs = 1_000_000;
      const sentMessages: PassiveTimelineMessage[] = [];
      const sender = createPassiveTimelineSender({
        now: () => nowMs,
        flushIntervalMs: 300,
        rateWindowMs: 60_000,
        maxMessagesPerWindow: 2,
        maxPostsPerWindow: 3,
        transport: async msg => {
          sentMessages.push(msg);
          return { ok: true, accepted: msg.posts.length };
        },
      });

      // Full post enqueued first, followed by folded short excerpt for same postId -> full text MUST survive
      sender.enqueue([
        makeRecord({
          postId: '501',
          text: '完整展开的本人原帖长文，包含全部细节与上下文',
          isExcerpt: false,
        }),
      ]);
      sender.enqueue([
        makeRecord({
          postId: '501',
          text: '完整展开的本人原帖……',
          isExcerpt: true,
        }),
      ]);
      // Folded excerpt enqueued first for 502, followed by full text before flush -> upgrades to full text
      sender.enqueue([
        makeRecord({
          postId: '502',
          text: '折叠短节选……',
          isExcerpt: true,
        }),
      ]);
      sender.enqueue([
        makeRecord({
          postId: '502',
          text: '折叠短节选展开后的完整原文内容',
          isExcerpt: false,
        }),
      ]);

      expect(sender.pendingCount()).toBe(2);
      expect(sentMessages).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(300);
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]?.posts.map(p => ({ id: p.postId, text: p.text, isExcerpt: p.isExcerpt }))).toEqual([
        {
          id: '501',
          text: '完整展开的本人原帖长文，包含全部细节与上下文',
          isExcerpt: false,
        },
        {
          id: '502',
          text: '折叠短节选展开后的完整原文内容',
          isExcerpt: false,
        },
      ]);

      // Remaining budget in this 60s window: 1 message and 1 post (since 2 posts were already sent and maxPostsPerWindow=3)
      sender.enqueue([
        makeRecord({ postId: '503', text: '第 3 条' }),
        makeRecord({ postId: '504', text: '第 4 条（超窗限流）' }),
      ]);
      nowMs += 400;
      const secondFlush = await sender.flush();
      expect(secondFlush).toEqual({ ok: true, sent: 1 });
      expect(sentMessages).toHaveLength(2);
      expect(sentMessages[1]?.posts.map(p => p.postId)).toEqual(['503']);
      expect(sender.pendingCount()).toBe(1);

      // Immediate flush inside the same 60s window hits rate limit cleanly without throwing
      const throttledFlush = await sender.flush();
      expect(throttledFlush).toEqual({ ok: false, sent: 0 });
      expect(sentMessages).toHaveLength(2);

      // No delayed delivery of stale text. A fresh encounter can retry after the window.
      expect(sender.pendingCount()).toBe(0);
      nowMs += 60_001;
      expect(await sender.flush()).toEqual({ ok: true, sent: 0 });
      sender.enqueue([makeRecord({ postId: '504', text: '再次遇到' })]);
      const afterWindowFlush = await sender.flush();
      expect(afterWindowFlush).toEqual({ ok: true, sent: 1 });
      expect(sentMessages).toHaveLength(3);
      expect(sentMessages[2]?.posts.map(p => p.postId)).toEqual(['504']);

      sender.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('probes with only the viewer and invalidates immediately on a worker restart', async () => {
    vi.useFakeTimers();
    let onMessage: (message: unknown) => void = () => {};
    let onDisconnect: () => void = () => {};
    const disconnect = vi.fn();
    const connect = vi.fn(() => ({
      onMessage: { addListener: (fn: typeof onMessage) => { onMessage = fn; } },
      onDisconnect: { addListener: (fn: typeof onDisconnect) => { onDisconnect = fn; } },
      disconnect,
    }));
    const sendMessage = vi.fn(async (): Promise<unknown> => ACCT_MORI);
    vi.stubGlobal('chrome', { runtime: { connect, sendMessage } });
    const status = vi.fn();
    const unsubscribe = watchPassivePermission(status);
    try {
      expect(connect).toHaveBeenCalledWith({ name: 'xh.passive.watch' });
      expect(await readPassivePermission('mori')).toBe(ACCT_MORI);
      expect(sendMessage).toHaveBeenCalledWith({ type: 'xh:passivePermission', viewer: 'mori' });
      sendMessage.mockResolvedValueOnce({ ownerAccountId: ACCT_MORI });
      expect(await readPassivePermission('mori')).toBeNull();
      sendMessage.mockRejectedValueOnce(new Error('no worker'));
      expect(await readPassivePermission('mori')).toBeNull();
      onMessage({ type: 'other' });
      onMessage({ type: 'recall.changed' });
      onDisconnect();
      expect(status.mock.calls).toEqual([[true], [true], [false]]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(status).toHaveBeenLastCalledWith(true);
      unsubscribe();
      expect(disconnect).toHaveBeenCalledTimes(1);
      onDisconnect();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('reports partial counts but only suppresses fully acknowledged chunks', async () => {
    const onAccepted = vi.fn();
    const sender = createPassiveTimelineSender({
      transport: async () => ({ ok: true, accepted: 1 }),
      maxBatchPosts: 2,
      onAccepted,
    });
    try {
      sender.enqueue(['201', '202', '203'].map(postId => makeRecord({ postId })));
      expect(await sender.flush()).toEqual({ ok: false, sent: 2 });
      expect(onAccepted).toHaveBeenCalledTimes(1);
      expect(onAccepted).toHaveBeenCalledWith([expect.objectContaining({ postId: '203' })]);
      expect(sender.pendingCount()).toBe(0);
    } finally {
      sender.stop();
    }
  });

  it('requires exact acknowledgement counts and fences stale in-flight work on revoke', async () => {
    for (const raw of [null, undefined, {}, { ok: true }, { ok: true, accepted: 0 }, { ok: true, accepted: 3 }]) {
      expect(await sendPassiveTimeline([makeRecord(), makeRecord({ postId: '9091' })], async () => raw))
        .toEqual({ ok: false, sent: 0 });
    }
    let ack: () => void = () => {};
    const onAccepted = vi.fn();
    const transport = vi.fn(() => new Promise(resolve => {
      ack = () => resolve({ ok: true, accepted: 1 });
    }));
    const sender = createPassiveTimelineSender({ onAccepted, transport, maxBatchPosts: 1 });
    try {
      sender.enqueue([makeRecord(), makeRecord({ postId: '9091' })]);
      const pending = sender.flush();
      expect(sender.pendingCount()).toBe(2);
      sender.clearPending();
      sender.enqueue([makeRecord()]);
      ack();
      expect(await pending).toEqual({ ok: false, sent: 0 });
      expect(transport).toHaveBeenCalledTimes(1);
      expect(sender.pendingCount()).toBe(1);
      expect(onAccepted).not.toHaveBeenCalled();
    } finally {
      sender.stop();
    }
  });

  it('contains transport throws and explicit rejections without unhandled promise rejections', async () => {
    const failedReply = await sendPassiveTimeline([makeRecord()], async () => ({
      ok: false,
      error: 'PASSIVE_DISABLED',
    }));
    expect(failedReply).toEqual({ ok: false, sent: 0 });

    const thrownReply = await sendPassiveTimeline([makeRecord()], async () => {
      throw new Error('Extension context invalidated');
    });
    expect(thrownReply).toEqual({ ok: false, sent: 0 });
  });
});
