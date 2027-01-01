// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import {
  buildInsightsTrend,
  type HistoryReport,
  type InsightsDailySampleInput,
  type InsightsWindowDays,
} from '@xh/domain';
import {
  INSIGHTS_IDB_BROADCAST_CHANNEL,
  INSIGHTS_WATCH_PORT_NAME,
  LIBRARY_WATCH_PORT_NAME,
  type InsightsBookmarkRatesReply,
  type InsightsBookmarkRatesRequest,
  type InsightsHistoryRequest,
  type InsightsListPartitionsReply,
  type InsightsListPartitionsRequest,
} from '../../../messaging/registry';
import { UsageInsights } from '../../popup/UsageInsights';
import { Popup } from '../../popup/Popup';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function sampleSummary(overrides?: {
  startDate?: string;
  endDate?: string;
  timeZone?: string;
  readCount?: number;
  archivedCount?: number;
  unreadCount?: number;
}) {
  const readCount = overrides?.readCount ?? 3;
  const archivedCount = overrides?.archivedCount ?? 2;
  const unreadCount = overrides?.unreadCount ?? 3;
  const totalActiveCount = readCount + archivedCount + unreadCount;
  const processedCount = readCount + archivedCount;
  const fmtRate = (num: number, den: number) =>
    den === 0
      ? {
          fractionText: '0/0',
          percentageText: null,
        }
      : {
          fractionText: `${num}/${den}`,
          percentageText: `${(Math.round((num / den) * 1000) / 10).toFixed(1)}%`,
        };
  return {
    timeZone: overrides?.timeZone ?? 'Asia/Shanghai',
    startDate: overrides?.startDate ?? '2026-11-29',
    endDate: overrides?.endDate ?? '2026-12-28',
    totalActiveCount,
    readCount,
    archivedCount,
    unreadCount,
    processedCount,
    readingCompletionRate: fmtRate(readCount, totalActiveCount),
    processedRate: fmtRate(processedCount, totalActiveCount),
  };
}

function sampleHistoryReport(params: {
  partitionId: string;
  authorityEpoch: number;
  querySeq: number;
  windowDays: InsightsWindowDays;
  insightsEnabled?: boolean;
  insightsRev?: number;
  timeZone?: string;
  nowMs?: number;
  bookmarksSamples?: readonly InsightsDailySampleInput[];
  rereadsSamples?: readonly InsightsDailySampleInput[];
}): HistoryReport {
  const timeZone = params.timeZone ?? 'Asia/Shanghai';
  const nowMs = params.nowMs ?? Date.parse('2026-12-28T15:30:00+08:00');
  const bmTrend = buildInsightsTrend({
    nowMs,
    timeZone,
    windowDays: params.windowDays,
    samples: params.bookmarksSamples ?? [],
  });
  const rrTrend = buildInsightsTrend({
    nowMs,
    timeZone,
    windowDays: params.windowDays,
    samples: params.rereadsSamples ?? [],
  });
  if (!bmTrend.ok || !rrTrend.ok) {
    throw new Error('Failed to build sample history trend');
  }
  return {
    partitionId: params.partitionId,
    authorityEpoch: params.authorityEpoch,
    querySeq: params.querySeq,
    insightsEnabled: params.insightsEnabled ?? true,
    insightsRev: params.insightsRev ?? 1,
    insightsTimeZone: timeZone,
    windowDays: params.windowDays,
    metrics: {
      bookmarks_added_count: bmTrend.report,
      rereads_completed_count: rrTrend.report,
    },
    searchZeroResultRate: null,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  delete (globalThis as { chrome?: unknown }).chrome;
  vi.restoreAllMocks();
});

describe('UsageInsights Workbench UI (F08 · AC-F08-04/07/08)', () => {
  it('never auto-selects a partition even when only 1 exists, uses plain jargon-free copy with honest local timeZone, and preserves focus on manual refresh', async () => {
    const sentMessages: unknown[] = [];
    const connectedPortNames: string[] = [];
    const partA = 'part_01alice_aaaa1111';
    let readCount = 3;

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        connect: vi.fn(({ name }: { name: string }) => {
          connectedPortNames.push(name);
          return {
            postMessage: vi.fn(),
            disconnect: vi.fn(),
            onMessage: { addListener: vi.fn() },
            onDisconnect: { addListener: vi.fn() },
          };
        }),
        sendMessage: vi.fn(async (msg: unknown) => {
          sentMessages.push(msg);
          const req = msg as
            | InsightsListPartitionsRequest
            | InsightsBookmarkRatesRequest
            | InsightsHistoryRequest;
          if (req.type === 'insights.listPartitions') {
            return {
              ok: true,
              partitions: [
                {
                  partitionId: partA,
                  mode: 'EXT_IDB',
                  authorityEpoch: 1,
                },
              ],
            };
          }
          if (req.type === 'insights.history') {
            return {
              ok: true,
              report: sampleHistoryReport({
                partitionId: req.command.partitionId,
                authorityEpoch: req.command.authorityEpoch,
                querySeq: req.command.querySeq,
                windowDays: req.command.windowDays,
              }),
            };
          }
          return {
            ok: true,
            querySeq: req.querySeq,
            authorityEpoch: 1,
            summary: sampleSummary({ readCount, archivedCount: 2, unreadCount: 8 - 2 - readCount }),
          };
        }),
      },
    };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<UsageInsights viewer="alice" sourceTabId={9} />);
    });
    await flush();

    // Never connects Native Host library watch port
    expect(connectedPortNames).not.toContain(LIBRARY_WATCH_PORT_NAME);
    expect(connectedPortNames).toEqual([INSIGHTS_WATCH_PORT_NAME]);

    const select = container.querySelector<HTMLSelectElement>('[data-testid="xh-insights-partition-select"]')!;
    expect(select.value).toBe('');
    expect(container.querySelector('[data-testid="xh-insights-select-prompt"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeNull();
    expect(sentMessages).toEqual([
      { type: 'insights.listPartitions', viewer: 'alice', sourceTabId: 9 },
    ]);

    await act(async () => {
      select.value = partA;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    expect(container.textContent).toContain('使用洞察');
    expect(container.textContent).toContain('近 30 天新增且仍保留的收藏');
    expect(container.textContent).toContain('本机使用历史');
    expect(container.textContent).toContain('默认暂停');
    expect(container.textContent).not.toContain('验收版');
    expect(container.querySelector('[data-testid="xh-insights-date-range"]')!.textContent).toContain(
      '2026-11-29 至 2026-12-28',
    );
    expect(container.querySelector('[data-testid="xh-insights-date-range"]')!.textContent).toContain(
      '本机时区 Asia/Shanghai',
    );
    expect(container.querySelector('[data-testid="xh-insights-total-count"]')!.textContent).toContain('8');
    expect(container.querySelector('[data-testid="xh-insights-read-count"]')!.textContent).toContain('3');
    expect(container.querySelector('[data-testid="xh-insights-archived-count"]')!.textContent).toContain('2');
    expect(container.querySelector('[data-testid="xh-insights-unread-count"]')!.textContent).toContain('3');
    expect(container.querySelector('[data-testid="xh-insights-reading-rate"]')!.textContent).toContain('37.5%');
    expect(container.querySelector('[data-testid="xh-insights-reading-rate"]')!.textContent).toContain('3/8');
    expect(container.querySelector('[data-testid="xh-insights-processed-rate"]')!.textContent).toContain('62.5%');
    expect(container.querySelector('[data-testid="xh-insights-processed-rate"]')!.textContent).toContain('5/8');

    // No internal engineering jargon in UsageInsights chrome & live 30-day card copy
    const ownCopy = [
      container.querySelector('.xh-ext-insights-head')?.textContent ?? '',
      container.querySelector('[data-testid="xh-insights-toolbar"]')?.textContent ?? '',
      container.querySelector('[data-testid="xh-insights-card"]')?.textContent ?? '',
    ].join(' ');
    for (const jargon of ['SHARED_SQLITE', 'EXT_IDB', '权威', '日桶', '720']) {
      expect(ownCopy).not.toContain(jargon);
    }

    // Manual refresh keeps button focusable (never disabled) and updates snapshot
    readCount = 4;
    const refreshBtn = container.querySelector<HTMLButtonElement>('[data-testid="xh-insights-refresh"]')!;
    refreshBtn.focus();
    expect(document.activeElement).toBe(refreshBtn);
    await act(async () => {
      refreshBtn.click();
    });
    expect(refreshBtn.disabled).toBe(false);
    await flush();
    expect(document.activeElement).toBe(refreshBtn);

    expect(container.querySelector('[data-testid="xh-insights-reading-rate"]')!.textContent).toContain('50.0%');
    expect(container.querySelector('[data-testid="xh-insights-reading-rate"]')!.textContent).toContain('4/8');
    expect(container.querySelector('[data-testid="xh-insights-processed-rate"]')!.textContent).toContain('75.0%');
    expect(container.querySelector('[data-testid="xh-insights-processed-rate"]')!.textContent).toContain('6/8');

    await act(async () => root.unmount());
  });

  it('displays explicit 0/0 with zero percentage sign when denominator is zero, and plain desktop guidance for SHARED_SQLITE', async () => {
    const partEmpty = 'part_01alice_empty001';
    const partShared = 'part_02alice_share002';

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: unknown): Promise<InsightsListPartitionsReply | InsightsBookmarkRatesReply> => {
          const req = msg as InsightsListPartitionsRequest | InsightsBookmarkRatesRequest;
          if (req.type === 'insights.listPartitions') {
            return {
              ok: true,
              partitions: [
                { partitionId: partEmpty, mode: 'EXT_IDB', authorityEpoch: 1 },
                { partitionId: partShared, mode: 'SHARED_SQLITE', authorityEpoch: 2 },
              ],
            };
          }
          if (req.partitionId === partShared) {
            return {
              ok: false,
              code: 'SHARED_DESKTOP_ONLY',
              message: '请在桌面工作台查看',
              querySeq: req.querySeq,
            };
          }
          return {
            ok: true,
            querySeq: req.querySeq,
            authorityEpoch: 1,
            summary: sampleSummary({ readCount: 0, archivedCount: 0, unreadCount: 0 }),
          };
        }),
      },
    };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<UsageInsights viewer="alice" sourceTabId={3} />);
    });
    await flush();

    const select = container.querySelector<HTMLSelectElement>('[data-testid="xh-insights-partition-select"]')!;
    await act(async () => {
      select.value = partEmpty;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    const card = container.querySelector('[data-testid="xh-insights-card"]')!;
    expect(card.textContent).toContain('暂无样本');
    expect(card.textContent).toContain('0/0');
    expect(card.textContent).not.toContain('%');

    await act(async () => {
      select.value = partShared;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeNull();
    const sharedNotice = container.querySelector('[data-testid="xh-insights-shared-notice"]')!;
    expect(sharedNotice.textContent).toContain('请在桌面工作台查看');
    expect(sharedNotice.textContent).not.toContain('SHARED_SQLITE');
    expect(sharedNotice.textContent).not.toContain('权威');

    await act(async () => root.unmount());
  });

  it('automatically clears stale stats and rechecks the same selected partition on cross-window forward/reverse migration and recovers from EPOCH_MISMATCH on first refresh', async () => {
    const partA = 'part_01alice_aaaa1111';
    let currentMode: 'EXT_IDB' | 'SHARED_SQLITE' = 'EXT_IDB';
    let currentEpoch = 1;
    let currentReadCount = 3;
    const portListeners: ((msg: unknown) => void)[] = [];

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        connect: vi.fn(({ name }: { name: string }) => {
          expect(name).toBe(INSIGHTS_WATCH_PORT_NAME);
          return {
            postMessage: vi.fn(),
            disconnect: vi.fn(),
            onMessage: { addListener: (fn: (msg: unknown) => void) => portListeners.push(fn) },
            onDisconnect: { addListener: vi.fn() },
          };
        }),
        sendMessage: vi.fn(async (msg: unknown): Promise<InsightsListPartitionsReply | InsightsBookmarkRatesReply> => {
          const req = msg as InsightsListPartitionsRequest | InsightsBookmarkRatesRequest;
          if (req.type === 'insights.listPartitions') {
            return {
              ok: true,
              partitions: [{ partitionId: partA, mode: currentMode, authorityEpoch: currentEpoch }],
            };
          }
          if (currentMode === 'SHARED_SQLITE') {
            return {
              ok: false,
              code: 'SHARED_DESKTOP_ONLY',
              message: '请在桌面工作台查看',
              querySeq: req.querySeq,
            };
          }
          if (req.expectedAuthorityEpoch !== undefined && req.expectedAuthorityEpoch !== currentEpoch) {
            return {
              ok: false,
              code: 'EPOCH_MISMATCH',
              message: '资料库状态已更新，正在重新核对',
              querySeq: req.querySeq,
            };
          }
          return {
            ok: true,
            querySeq: req.querySeq,
            authorityEpoch: currentEpoch,
            summary: sampleSummary({
              readCount: currentReadCount,
              archivedCount: 2,
              unreadCount: 8 - 2 - currentReadCount,
            }),
          };
        }),
      },
    };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<UsageInsights viewer="alice" sourceTabId={5} />);
    });
    await flush();

    const select = container.querySelector<HTMLSelectElement>('[data-testid="xh-insights-partition-select"]')!;
    await act(async () => {
      select.value = partA;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(container.textContent).toContain('37.5%');

    // 1. Another window migrates partA to SHARED_SQLITE (epoch 2) and fires intra-extension invalidation
    currentMode = 'SHARED_SQLITE';
    currentEpoch = 2;
    await act(async () => {
      for (const fn of portListeners) fn({ type: 'insights.changed' });
    });
    await flush();

    expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeNull();
    expect(container.textContent).not.toContain('37.5%');
    expect(container.querySelector('[data-testid="xh-insights-shared-notice"]')!.textContent).toContain(
      '请在桌面工作台查看',
    );
    expect(select.textContent).toContain('桌面共享');

    // 2. Another window reverse-migrates partA back to EXT_IDB (epoch 3, readCount = 4) WITHOUT firing event first,
    //    and user clicks "刷新" -> must NOT get stuck on "资料库版本已变更", must auto-recheck and render 50.0%!
    currentMode = 'EXT_IDB';
    currentEpoch = 3;
    currentReadCount = 4;
    const refreshBtn = container.querySelector<HTMLButtonElement>('[data-testid="xh-insights-refresh"]')!;
    await act(async () => {
      refreshBtn.click();
    });
    await flush();

    expect(container.querySelector('[data-testid="xh-insights-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeTruthy();
    expect(container.textContent).toContain('50.0%');
    expect(select.textContent).toContain('本地存储');

    // 3. BroadcastChannel IDB mutation event from another tab also triggers immediate clear & recheck (epoch 4, readCount = 5)
    currentEpoch = 4;
    currentReadCount = 5;
    if (typeof BroadcastChannel !== 'undefined') {
      await act(async () => {
        const writer = new BroadcastChannel(INSIGHTS_IDB_BROADCAST_CHANNEL);
        writer.postMessage({ type: 'insights.changed' });
        writer.close();
        await new Promise(r => setTimeout(r, 20));
      });
      await flush();
      expect(container.textContent).toContain('62.5%');
      expect(container.textContent).toContain('5/8');
    }

    await act(async () => root.unmount());
  });

  it('synchronously clears sensitive data on A -> B -> A switch or viewer change and drops late out-of-order responses (AC-F08-04)', async () => {
    const partA = 'part_01alice_aaaa1111';
    const partB = 'part_02alice_bbbb2222';
    const pendingReads: { req: InsightsBookmarkRatesRequest; deferred: Deferred<InsightsBookmarkRatesReply> }[] = [];

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn((msg: unknown) => {
          const req = msg as
            | InsightsListPartitionsRequest
            | InsightsBookmarkRatesRequest
            | InsightsHistoryRequest;
          if (req.type === 'insights.listPartitions') {
            return Promise.resolve<InsightsListPartitionsReply>({
              ok: true,
              partitions:
                req.viewer === 'alice'
                  ? [
                      { partitionId: partA, mode: 'EXT_IDB', authorityEpoch: 1 },
                      { partitionId: partB, mode: 'EXT_IDB', authorityEpoch: 1 },
                    ]
                  : [],
            });
          }
          if (req.type === 'insights.history') {
            return Promise.resolve({
              ok: true,
              report: sampleHistoryReport({
                partitionId: req.command.partitionId,
                authorityEpoch: req.command.authorityEpoch,
                querySeq: req.command.querySeq,
                windowDays: req.command.windowDays,
              }),
            });
          }
          const deferred = createDeferred<InsightsBookmarkRatesReply>();
          pendingReads.push({ req, deferred });
          return deferred.promise;
        }),
      },
    };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<UsageInsights viewer="alice" sourceTabId={5} />);
    });
    await flush();

    const select = container.querySelector<HTMLSelectElement>('[data-testid="xh-insights-partition-select"]')!;

    await act(async () => {
      select.value = partA;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(pendingReads).toHaveLength(1);
    const seqA1 = pendingReads[0]!.req.querySeq;

    await act(async () => {
      select.value = partB;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(pendingReads).toHaveLength(2);
    const seqB2 = pendingReads[1]!.req.querySeq;
    await act(async () => {
      pendingReads[1]!.deferred.resolve({
        ok: true,
        querySeq: seqB2,
        authorityEpoch: 1,
        summary: sampleSummary({ readCount: 1, archivedCount: 1, unreadCount: 2 }),
      });
    });
    await flush();
    expect(container.textContent).toContain('25.0%');

    await act(async () => {
      select.value = partA;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).not.toContain('25.0%');
    expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeNull();
    expect(pendingReads).toHaveLength(3);
    const seqA3 = pendingReads[2]!.req.querySeq;

    await act(async () => {
      pendingReads[0]!.deferred.resolve({
        ok: true,
        querySeq: seqA1,
        authorityEpoch: 1,
        summary: sampleSummary({ readCount: 9, archivedCount: 0, unreadCount: 1 }),
      });
    });
    await flush();
    expect(container.textContent).not.toContain('90.0%');

    await act(async () => {
      pendingReads[2]!.deferred.resolve({
        ok: true,
        querySeq: seqA3,
        authorityEpoch: 1,
        summary: sampleSummary({ readCount: 3, archivedCount: 2, unreadCount: 3 }),
      });
    });
    await flush();
    expect(container.textContent).toContain('37.5%');

    await act(async () => {
      root.render(<UsageInsights viewer="mori" sourceTabId={6} />);
    });
    expect(container.textContent).not.toContain('37.5%');
    expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeNull();
    await flush();
    expect(container.querySelector('[data-testid="xh-insights-no-partitions"]')).toBeTruthy();

    await act(async () => root.unmount());
  });

  it('auto-recovers on single EPOCH_MISMATCH during selection, renders MIGRATION_FROZEN cleanly, and keeps Popup without any direct insights entry', async () => {
    const partFrozen = 'part_01alice_froz1111';
    const partEpoch = 'part_02alice_epoc2222';
    const sentTypes: string[] = [];
    let backendEpochForPart2 = 3;
    let listReturnedEpochForPart2 = 1;
    let keepAdvancingEpoch = false;

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        getURL: (page: string) => `chrome-extension://testext/${page}`,
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as {
            type?: string;
            partitionId?: string;
            querySeq?: number;
            expectedAuthorityEpoch?: number;
          };
          if (req.type) sentTypes.push(req.type);
          if (req.type === 'insights.listPartitions') {
            const ep = keepAdvancingEpoch ? backendEpochForPart2++ : listReturnedEpochForPart2;
            if (!keepAdvancingEpoch) {
              listReturnedEpochForPart2 = backendEpochForPart2;
            }
            return {
              ok: true,
              partitions: [
                { partitionId: partFrozen, mode: 'EXT_IDB', authorityEpoch: 1 },
                { partitionId: partEpoch, mode: 'EXT_IDB', authorityEpoch: ep },
              ],
            };
          }
          if (req.type === 'insights.readBookmarkRates') {
            if (req.partitionId === partFrozen) {
              return {
                ok: false,
                code: 'MIGRATION_FROZEN',
                message: '该资料库正在切换存储位置，请完成后再查看',
                querySeq: req.querySeq,
              };
            }
            if (req.expectedAuthorityEpoch !== backendEpochForPart2) {
              return {
                ok: false,
                code: 'EPOCH_MISMATCH',
                message: '资料库状态已更新，正在重新核对',
                querySeq: req.querySeq,
              };
            }
            return {
              ok: true,
              querySeq: req.querySeq ?? 1,
              authorityEpoch: backendEpochForPart2,
              summary: sampleSummary({ readCount: 3, archivedCount: 2, unreadCount: 3 }),
            };
          }
          return { ok: true, message: 'ok', partitions: [] };
        }),
      },
      storage: {
        local: { get: vi.fn(async () => ({})) },
      },
      tabs: {
        query: vi.fn(async () => [{ id: 7, url: 'https://x.com/home' }]),
        sendMessage: vi.fn(async (_tabId: number, msg: { type?: string }) => {
          if (msg.type === 'filter.viewer') return 'alice';
          if (msg.type === 'filter.visibility') return { showing: false, count: 0 };
          return null;
        }),
      },
    };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Popup />);
    });
    await flush();
    expect(container.textContent).not.toContain('使用洞察');
    expect(sentTypes.filter(t => t.startsWith('insights.'))).toHaveLength(0);

    await act(async () => {
      root.render(<UsageInsights viewer="alice" sourceTabId={7} />);
    });
    await flush();

    const select = container.querySelector<HTMLSelectElement>('[data-testid="xh-insights-partition-select"]')!;
    await act(async () => {
      select.value = partFrozen;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="xh-insights-error"]')!.textContent).toContain('正在切换存储位置');

    // Selecting partEpoch initially sends stale epoch 1 -> gets EPOCH_MISMATCH -> auto-reloads list (epoch 3) & succeeds!
    await act(async () => {
      select.value = partEpoch;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="xh-insights-error"]')).toBeNull();
    expect(container.textContent).toContain('37.5%');

    // If epoch keeps jumping concurrently even during the retry, bounded single-retry stops cleanly without infinite loop
    keepAdvancingEpoch = true;
    const refreshBtn = container.querySelector<HTMLButtonElement>('[data-testid="xh-insights-refresh"]')!;
    await act(async () => {
      refreshBtn.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeNull();
    expect(container.querySelector('[data-testid="xh-insights-error"]')).toBeTruthy();

    await act(async () => root.unmount());
  });

  it('keeps an unbound library snapshot visible without opening or querying history', async () => {
    const partitionId = 'part_01alice_legacy';
    const sendMessage = vi.fn(async (req: InsightsListPartitionsRequest | InsightsBookmarkRatesRequest) =>
      req.type === 'insights.listPartitions'
        ? { ok: true, partitions: [{ partitionId, authorityEpoch: 1, mode: 'EXT_IDB' }] }
        : { ok: true, querySeq: req.querySeq, authorityEpoch: 1, historyEligible: false, summary: sampleSummary() });
    (globalThis as { chrome?: unknown }).chrome = { runtime: { sendMessage } };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<UsageInsights viewer="alice" sourceTabId={9} />));
    try {
      const select = container.querySelector<HTMLSelectElement>('[data-testid="xh-insights-partition-select"]')!;
      await act(async () => {
        select.value = partitionId;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flush();
      expect(container.querySelector('[data-testid="xh-insights-history-unbound"]')?.textContent)
        .toContain('使用历史需要核实账号');
      expect(container.querySelector('[data-testid="xh-insights-card"]')?.textContent).toContain('37.5%');
      expect(container.querySelector('[data-testid="xh-history-dashboard"]')).toBeNull();
      expect(sendMessage.mock.calls.map(([req]) => req.type))
        .toEqual(['insights.listPartitions', 'insights.readBookmarkRates']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps the refusal visible, ignores a mismatched snapshot, and ends refresh if revalidation disconnects', async () => {
    const partitionId = 'part_01alice_aaaa1111';
    let response: 'forbidden' | 'epoch' | 'disconnect' = 'forbidden';
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async (req: InsightsListPartitionsRequest | InsightsBookmarkRatesRequest) => {
          if (req.type === 'insights.listPartitions') {
            if (response === 'disconnect') throw Error('Unavailable');
            return { ok: true, partitions: [{ partitionId, authorityEpoch: 1, mode: 'EXT_IDB' }] };
          }
          if (response === 'epoch') {
            return { ok: true, querySeq: req.querySeq, authorityEpoch: 4, summary: sampleSummary() };
          }
          return response === 'forbidden'
            ? { ok: false, code: 'FORBIDDEN', message: '无法核实当前账号', querySeq: req.querySeq }
            : { ok: false, code: 'EPOCH_MISMATCH', message: '重新核对', querySeq: req.querySeq };
        }),
      },
    };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<UsageInsights viewer="alice" sourceTabId={9} historyExperimentEnabled={false} />));
    try {
      const select = container.querySelector<HTMLSelectElement>('[data-testid="xh-insights-partition-select"]')!;
      const choose = async () => {
        await act(async () => {
          select.value = partitionId;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await flush();
      };
      await choose();
      expect(container.textContent).toContain('无法核实当前账号');
      expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeNull();
      response = 'epoch';
      await choose();
      expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeNull();
      expect(container.querySelector('[data-testid="xh-insights-error"]')).toBeTruthy();
      response = 'disconnect';
      await choose();
      expect(container.textContent).toContain('连接中断');
      expect(container.querySelector('[data-testid="xh-insights-refresh"]')?.hasAttribute('aria-busy')).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('wires HistoryDashboard in EXT_IDB mode (pause, clear with focus preservation, stale receipt rejection, SHARED_SQLITE disable) and completely hides history when explicitly disabled (AC-F08-04/05/07/08/11)', async () => {
    const partExt = 'part_01alice_hist1111';
    const partShared = 'part_02alice_shrd2222';
    let currentMode: 'EXT_IDB' | 'SHARED_SQLITE' = 'EXT_IDB';
    let insightsEnabled = true;
    let insightsRev = 1;
    let bookmarksSamples: InsightsDailySampleInput[] = [
      { localDate: '2026-12-28', coverage: 'observed', value: 10 },
    ];
    let rereadsSamples: InsightsDailySampleInput[] = [
      { localDate: '2026-12-28', coverage: 'observed', value: 3 },
    ];
    let holdNextHistoryRead = false;
    const heldHistoryReads: {
      req: InsightsHistoryRequest;
      deferred: Deferred<{ ok: true; report: HistoryReport }>;
    }[] = [];
    const portListeners: ((msg: unknown) => void)[] = [];
    const sentHistoryOps: string[] = [];

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        connect: vi.fn(({ name }: { name: string }) => {
          expect(name).toBe(INSIGHTS_WATCH_PORT_NAME);
          return {
            postMessage: vi.fn(),
            disconnect: vi.fn(),
            onMessage: { addListener: (fn: (msg: unknown) => void) => portListeners.push(fn) },
            onDisconnect: { addListener: vi.fn() },
          };
        }),
        sendMessage: vi.fn((msg: unknown) => {
          const req = msg as
            | InsightsListPartitionsRequest
            | InsightsBookmarkRatesRequest
            | InsightsHistoryRequest;
          if (req.type === 'insights.listPartitions') {
            return Promise.resolve<InsightsListPartitionsReply>({
              ok: true,
              partitions: [
                { partitionId: partExt, mode: currentMode, authorityEpoch: 1 },
                { partitionId: partShared, mode: 'SHARED_SQLITE', authorityEpoch: 2 },
              ],
            });
          }
          if (req.type === 'insights.readBookmarkRates') {
            if (req.partitionId === partShared || currentMode === 'SHARED_SQLITE') {
              return Promise.resolve<InsightsBookmarkRatesReply>({
                ok: false,
                code: 'SHARED_DESKTOP_ONLY',
                message: '请在桌面工作台查看',
                querySeq: req.querySeq,
              });
            }
            return Promise.resolve<InsightsBookmarkRatesReply>({
              ok: true,
              querySeq: req.querySeq,
              authorityEpoch: 1,
              summary: sampleSummary({ readCount: 3, archivedCount: 2, unreadCount: 3 }),
            });
          }
          sentHistoryOps.push(`${req.command.op}:${req.command.windowDays}`);
          if (req.command.op === 'read' && holdNextHistoryRead) {
            holdNextHistoryRead = false;
            const deferred = createDeferred<{ ok: true; report: HistoryReport }>();
            heldHistoryReads.push({ req, deferred });
            return deferred.promise;
          }
          if (req.command.op === 'setEnabled') {
            insightsEnabled = req.command.enabled!;
            insightsRev += 1;
            // Simulate intra-extension watch echo during mutation
            for (const fn of portListeners) fn({ type: 'insights.changed' });
          } else if (req.command.op === 'clear') {
            insightsRev += 1;
            bookmarksSamples = [];
            rereadsSamples = [];
            for (const fn of portListeners) fn({ type: 'insights.changed' });
          }
          return Promise.resolve({
            ok: true,
            report: sampleHistoryReport({
              partitionId: req.command.partitionId,
              authorityEpoch: req.command.authorityEpoch,
              querySeq: req.command.querySeq,
              windowDays: req.command.windowDays,
              insightsEnabled,
              insightsRev,
              bookmarksSamples,
              rereadsSamples,
            }),
          });
        }),
      },
    };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    // 1. Disabled history (`historyExperimentEnabled={false}`): keeps original disclosure, mounts 0 HistoryDashboard, sends 0 `insights.history`
    await act(async () => {
      root.render(
        <UsageInsights viewer="alice" sourceTabId={9} historyExperimentEnabled={false} />,
      );
    });
    await flush();
    const selectProd = container.querySelector<HTMLSelectElement>(
      '[data-testid="xh-insights-partition-select"]',
    )!;
    await act(async () => {
      selectProd.value = partExt;
      selectProd.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(container.textContent).toContain('仅在本机即时计算，未记录使用历史');
    expect(container.querySelector('[data-testid="xh-history-local-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeTruthy();
    expect(sentHistoryOps).toEqual([]);
    for (const jargon of ['SHARED_SQLITE', 'EXT_IDB', '权威', '日桶', '720']) {
      expect(container.textContent).not.toContain(jargon);
    }

    // 2. Local history enabled: mounts HistoryDashboard above preserved fixed 30-day live card
    await act(async () => {
      root.render(<UsageInsights viewer="alice" sourceTabId={9} />);
    });
    await flush();
    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="xh-insights-partition-select"]',
    )!;
    await act(async () => {
      select.value = partExt;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    expect(container.textContent).toContain('本机使用历史');
    expect(container.textContent).toContain('默认暂停');
    expect(container.textContent).not.toContain('验收版');
    expect(container.querySelector('[data-testid="xh-history-local-badge"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="xh-history-recording-badge"]')!.textContent).toContain(
      '统计中',
    );
    expect(container.textContent).toContain('10 条');
    expect(container.querySelector('[data-testid="xh-insights-reading-rate"]')!.textContent).toContain(
      '37.5%',
    );

    // 3. Hold a 7-day read in flight, then pause & clear history -> focus returns to manage button,
    //    history clears, live 30-day card stays 37.5% (3/8), and releasing the pre-clear read NEVER restores 10 条!
    holdNextHistoryRead = true;
    const btn7d = container.querySelector<HTMLButtonElement>('[data-testid="xh-history-window-7"]')!;
    await act(async () => {
      btn7d.click();
    });
    expect(heldHistoryReads).toHaveLength(1);

    // Switch back to 30d so activeReport is visible for management actions
    const btn30d = container.querySelector<HTMLButtonElement>('[data-testid="xh-history-window-30"]')!;
    await act(async () => {
      btn30d.click();
    });
    await flush();

    const manageBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-manage-btn"]',
    )!;
    await act(async () => {
      manageBtn.click();
    });
    const toggleSwitch = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-enabled-switch"]',
    )!;
    await act(async () => {
      toggleSwitch.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="xh-history-recording-badge"]')!.textContent).toContain(
      '已暂停记录',
    );

    const clearTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-clear-trigger"]',
    )!;
    await act(async () => {
      clearTrigger.click();
    });
    await flush();
    const confirmClearBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-clear-confirm"]',
    )!;
    await act(async () => {
      confirmClearBtn.click();
    });
    await flush();

    // Focus returns to management entry button (not destroyed by self-mutation invalidation echo!)
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="xh-history-manage-btn"]'),
    );
    expect(container.textContent).not.toContain('10 条');
    expect(container.querySelector('[data-testid="xh-insights-reading-rate"]')!.textContent).toContain(
      '37.5%',
    );
    expect(container.querySelector('[data-testid="xh-insights-reading-rate"]')!.textContent).toContain(
      '3/8',
    );

    // Release the slow pre-clear 7d read carrying old 10 条 -> rejected by mutation barrier, never re-displayed!
    await act(async () => {
      heldHistoryReads[0]!.deferred.resolve({
        ok: true,
        report: sampleHistoryReport({
          partitionId: partExt,
          authorityEpoch: 1,
          querySeq: heldHistoryReads[0]!.req.command.querySeq,
          windowDays: 7,
          insightsEnabled: true,
          insightsRev: 1,
          bookmarksSamples: [{ localDate: '2026-12-28', coverage: 'observed', value: 10 }],
        }),
      });
    });
    await flush();
    expect(container.textContent).not.toContain('10 条');

    // 4. Selecting SHARED_SQLITE partition unmounts HistoryDashboard and sends 0 history ops for partShared
    const opsBeforeShared = sentHistoryOps.length;
    await act(async () => {
      select.value = partShared;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="xh-history-local-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="xh-insights-shared-notice"]')).toBeTruthy();
    expect(sentHistoryOps.length).toBe(opsBeforeShared);

    // 5. Re-select EXT_IDB partition, then another window migrates it to SHARED_SQLITE -> unmounts HistoryDashboard immediately
    await act(async () => {
      select.value = partExt;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="xh-history-local-badge"]')).toBeTruthy();

    currentMode = 'SHARED_SQLITE';
    await act(async () => {
      for (const fn of portListeners) fn({ type: 'insights.changed' });
    });
    await flush();
    expect(container.querySelector('[data-testid="xh-history-local-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="xh-insights-shared-notice"]')).toBeTruthy();

    await act(async () => root.unmount());
  });
});
