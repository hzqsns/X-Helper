// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InsightsHistoryRequest } from '../../../messaging/registry';
import { runInsightsHistoryRequest } from '../../runtime/popup';

afterEach(() => {
  delete (globalThis as { chrome?: unknown }).chrome;
  vi.restoreAllMocks();
});

describe('popup runtime runInsightsHistoryRequest (F08 connect)', () => {
  const validReq: InsightsHistoryRequest = {
    type: 'insights.history',
    viewer: 'alice',
    sourceTabId: 7,
    command: {
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      querySeq: 3,
      windowDays: 30,
      op: 'read',
    },
  };

  it('blocks requests before IPC when production gate is off or command payload violates contract', async () => {
    const sendMessage = vi.fn();
    Reflect.set(globalThis, 'chrome', { runtime: { sendMessage } });

    expect(
      await runInsightsHistoryRequest(validReq, { historyExperimentEnabled: false }),
    ).toEqual({ ok: false, code: 'UNAVAILABLE' });

    expect(
      await Reflect.apply(runInsightsHistoryRequest, undefined, [
        {
          ...validReq,
          command: { ...validReq.command, op: 'accumulate' },
        },
      ]),
    ).toEqual({ ok: false, code: 'INVALID_INPUT' });

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('sanitizes valid reports and normalizes disconnected or mismatched echo replies to UNAVAILABLE', async () => {
    let mode: 'ok' | 'mismatch_seq' | 'throw' | 'error_code' = 'ok';
    const sendMessage = vi.fn(async () => {
      if (mode === 'throw') throw new Error('Receiving end does not exist');
      if (mode === 'error_code') return { ok: false, code: 'REV_CONFLICT' };
      return {
        ok: true,
        report: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          querySeq: mode === 'mismatch_seq' ? 1 : 3,
          insightsEnabled: true,
          insightsRev: 2,
          insightsTimeZone: 'Asia/Shanghai',
          windowDays: 30,
          metrics: {
            bookmarks_added_count: { granularity: 'day', summary: { total: 4, coverage: 'observed' }, points: [] },
            searches_count: { granularity: 'day', summary: { total: 9, coverage: 'observed' }, points: [] },
          },
          searchZeroResultRate: null,
          prunedPartitionBuckets: [],
        },
      };
    });
    Reflect.set(globalThis, 'chrome', { runtime: { sendMessage } });

    const okRes = await runInsightsHistoryRequest(validReq);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(Object.keys(okRes.report.metrics)).toEqual(['bookmarks_added_count']);
      expect('prunedPartitionBuckets' in okRes.report).toBe(false);
    }

    mode = 'mismatch_seq';
    expect(await runInsightsHistoryRequest(validReq)).toEqual({
      ok: false,
      code: 'UNAVAILABLE',
    });

    mode = 'error_code';
    expect(await runInsightsHistoryRequest(validReq)).toEqual({
      ok: false,
      code: 'REV_CONFLICT',
    });

    mode = 'throw';
    expect(await runInsightsHistoryRequest(validReq)).toEqual({
      ok: false,
      code: 'UNAVAILABLE',
    });
  });
});
