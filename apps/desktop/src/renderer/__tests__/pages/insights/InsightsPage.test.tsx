// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PartitionSummary } from '@xh/contracts';
import { computeFixed30DayBookmarkRates } from '@xh/domain';
import type {
  DesktopBookmarkLiveInsightsOutput,
  DesktopInsightsQueryInput,
} from '../../../../ipc/registry';
import { InsightsPage } from '../../../pages/insights/InsightsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PARTITIONS: readonly PartitionSummary[] = [
  {
    partitionId: 'part_01mori',
    displayHandle: 'mori',
    displayName: 'Mori',
    footprintState: 'active',
    dailyDigestEnabled: true,
  },
  {
    partitionId: 'part_02alice',
    displayHandle: 'alice',
    displayName: 'Alice',
    footprintState: 'off',
    dailyDigestEnabled: true,
  },
];

const NOW_MS = Date.parse('2027-01-30T04:00:00.000Z');

function buildOkOutput(
  partitionId: string,
  querySeq: number,
  counts: { read: number; archived: number; unread: number },
  timeZone = 'Asia/Shanghai',
): DesktopBookmarkLiveInsightsOutput {
  const bookmarks = [
    ...Array.from({ length: counts.read }, (_, i) => ({
      savedAtMs: NOW_MS - (i + 1) * 1000,
      status: 'read' as const,
    })),
    ...Array.from({ length: counts.archived }, (_, i) => ({
      savedAtMs: NOW_MS - (i + 101) * 1000,
      status: 'archived' as const,
    })),
    ...Array.from({ length: counts.unread }, (_, i) => ({
      savedAtMs: NOW_MS - (i + 201) * 1000,
      status: 'unread' as const,
    })),
  ];
  const res = computeFixed30DayBookmarkRates({ bookmarks, nowMs: NOW_MS, timeZone });
  if (!res.ok) throw new Error(res.reason);
  return {
    ok: true,
    partitionId,
    querySeq,
    authorityEpoch: 2,
    partitionRevision: 1,
    summary: res.summary,
  };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('InsightsPage (Desktop Usage Insights F08 UI & anti-backfill state machine)', () => {
  it('renders 30-day live bookmark metrics, dates, breakdown, denominator meaning, local-only notice, and supports manual + revision refresh', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    let counts = { read: 3, archived: 2, unread: 3 };
    const queryInsights = vi.fn(async (input: DesktopInsightsQueryInput) =>
      buildOkOutput(input.partitionId, input.querySeq, counts),
    );

    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_01mori"
          storageStatus="ready"
          revision={1}
          queryInsights={queryInsights}
          onSelectPartition={() => {}}
        />,
      );
    });

    // Non-zero initial revision=1 MUST trigger exactly 1 query (no duplicate effect fetch)
    expect(queryInsights).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('使用洞察');
    expect(container.textContent).toContain('近 30 天新增且仍保留的收藏');
    expect(container.textContent).toContain('仅在本机即时计算，未记录使用历史');
    expect(container.textContent).not.toMatch(/权威|720|伪数|模拟/);
    expect(container.querySelector('[data-testid="insights-date-range"]')?.textContent).toContain(
      '2027-01-01 至 2027-01-30',
    );
    expect(
      container.querySelector('[data-testid="insights-host-timezone"]')?.textContent,
    ).toBe('本机时区 Asia/Shanghai');
    const noteText =
      container.querySelector('[data-testid="insights-denominator-note"]')?.textContent ?? '';
    expect(noteText).toContain('统计分母为近 30 个自然日内新增且当前未删除的收藏数');
    expect(noteText).toContain('直接归档计入「已处理」，不算读完');
    expect(noteText).toContain('日期按本机时区（Asia/Shanghai）计算');
    expect(container.querySelector('[data-testid="insights-total-active"]')?.textContent).toBe('8条');
    expect(container.querySelector('[data-testid="insights-count-read"]')?.textContent).toContain('已读3');
    expect(container.querySelector('[data-testid="insights-count-archived"]')?.textContent).toContain('已归档2');
    expect(container.querySelector('[data-testid="insights-count-unread"]')?.textContent).toContain('未读3');

    const readRateText =
      container.querySelector('[data-testid="insights-reading-completion-rate"]')?.textContent ?? '';
    expect(readRateText).toContain('37.5%');
    expect(readRateText).toContain('3/8');

    const processedRateText =
      container.querySelector('[data-testid="insights-processed-rate"]')?.textContent ?? '';
    expect(processedRateText).toContain('62.5%');
    expect(processedRateText).toContain('5/8');

    // Manual refresh button triggers exactly 1 fresh monotonic querySeq
    counts = { read: 4, archived: 2, unread: 2 };
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="insights-refresh-btn"]',
    )!;
    expect(refreshBtn.disabled).toBe(false);
    await act(async () => {
      refreshBtn.click();
    });
    expect(queryInsights).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="insights-reading-completion-rate"]')?.textContent,
    ).toContain('50.0%');

    // Revision bump from database mutation triggers exactly 1 automatic refresh
    counts = { read: 6, archived: 2, unread: 0 };
    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_01mori"
          storageStatus="ready"
          revision={2}
          queryInsights={queryInsights}
          onSelectPartition={() => {}}
        />,
      );
    });
    expect(queryInsights).toHaveBeenCalledTimes(3);
    expect(
      container.querySelector('[data-testid="insights-reading-completion-rate"]')?.textContent,
    ).toContain('75.0%');
    expect(
      container.querySelector('[data-testid="insights-processed-rate"]')?.textContent,
    ).toContain('100.0%');

    await act(async () => root.unmount());
  });

  it('displays 暂无样本 (0/0) when denominator is 0 without treating it as 0.0%', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    const queryInsights = vi.fn(async (input: DesktopInsightsQueryInput) =>
      buildOkOutput(input.partitionId, input.querySeq, { read: 0, archived: 0, unread: 0 }),
    );

    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_02alice"
          storageStatus="ready"
          queryInsights={queryInsights}
          onSelectPartition={() => {}}
        />,
      );
    });

    expect(container.querySelector('[data-testid="insights-total-active"]')?.textContent).toBe('0条');
    const panel = container.querySelector('[data-testid="insights-live-bookmark-section"]')!;
    const readRate = container.querySelector('[data-testid="insights-reading-completion-rate"]')!;
    const procRate = container.querySelector('[data-testid="insights-processed-rate"]')!;
    expect(readRate.textContent).toContain('暂无样本（0/0）');
    expect(readRate.querySelector('.xh-insights-metric-value')).toBeNull();
    expect(readRate.textContent).not.toContain('%');

    expect(procRate.textContent).toContain('暂无样本（0/0）');
    expect(procRate.querySelector('.xh-insights-metric-value')).toBeNull();
    expect(procRate.textContent).not.toContain('%');
    expect(panel.textContent).not.toContain('%');

    await act(async () => root.unmount());
  });

  it('requires explicit partition selection without background auto-query, and clears synchronously on switch, lock, freeze, or unavailability while dropping late A -> B -> A responses', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    const pending = new Map<
      number,
      (res: DesktopBookmarkLiveInsightsOutput) => void
    >();
    const queryInsights = vi.fn(
      (input: DesktopInsightsQueryInput) =>
        new Promise<DesktopBookmarkLiveInsightsOutput>(resolve => {
          pending.set(input.querySeq, resolve);
        }),
    );
    const onSelectPartition = vi.fn();

    // 1. Unselected multi-account state -> zero background queries!
    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId={null}
          storageStatus="ready"
          queryInsights={queryInsights}
          onSelectPartition={onSelectPartition}
        />,
      );
    });
    expect(queryInsights).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="insights-state-unselected"]')?.textContent).toContain(
      '请选择资料库后查看使用洞察',
    );
    const pickMori = container.querySelector<HTMLButtonElement>(
      '[data-testid="insights-pick-part_01mori"]',
    )!;
    await act(async () => {
      pickMori.click();
    });
    expect(onSelectPartition).toHaveBeenCalledWith('part_01mori');

    // 2. Select A -> remains pending (loading)
    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_01mori"
          storageStatus="ready"
          queryInsights={queryInsights}
          onSelectPartition={onSelectPartition}
        />,
      );
    });
    const seqFirstA = queryInsights.mock.lastCall![0].querySeq;
    expect(queryInsights).toHaveBeenLastCalledWith({
      partitionId: 'part_01mori',
      querySeq: seqFirstA,
    });
    expect(container.querySelector('[data-testid="insights-state-loading"]')).not.toBeNull();

    // 3. Switch to B and resolve B (1/4 = 25.0%)
    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_02alice"
          storageStatus="ready"
          queryInsights={queryInsights}
          onSelectPartition={onSelectPartition}
        />,
      );
    });
    const seqB = queryInsights.mock.lastCall![0].querySeq;
    expect(seqB).toBeGreaterThan(seqFirstA);
    await act(async () => {
      pending.get(seqB)!(buildOkOutput('part_02alice', seqB, { read: 1, archived: 0, unread: 3 }));
    });
    expect(
      container.querySelector('[data-testid="insights-reading-completion-rate"]')?.textContent,
    ).toContain('25.0%');

    // 4. Switch back to A: B's 25.0% MUST be cleared synchronously before second A resolves!
    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_01mori"
          storageStatus="ready"
          queryInsights={queryInsights}
          onSelectPartition={onSelectPartition}
        />,
      );
    });
    const seqSecondA = queryInsights.mock.lastCall![0].querySeq;
    expect(seqSecondA).toBeGreaterThan(seqB);
    expect(container.textContent).not.toContain('25.0%');
    expect(container.querySelector('[data-testid="insights-state-loading"]')).not.toBeNull();

    // 5. Late first A (also for part_01mori, with stale 50.0%) resolves out-of-order -> MUST be dropped!
    await act(async () => {
      pending.get(seqFirstA)!(
        buildOkOutput('part_01mori', seqFirstA, { read: 1, archived: 0, unread: 1 }),
      );
    });
    expect(container.textContent).not.toContain('50.0%');
    expect(container.querySelector('[data-testid="insights-state-loading"]')).not.toBeNull();

    // 6. Current second A resolves (3/4 = 75.0%) -> accepted!
    await act(async () => {
      pending.get(seqSecondA)!(
        buildOkOutput('part_01mori', seqSecondA, { read: 3, archived: 0, unread: 1 }),
      );
    });
    expect(
      container.querySelector('[data-testid="insights-reading-completion-rate"]')?.textContent,
    ).toContain('75.0%');

    // 7. Partition freezes on revision refresh -> immediately clears stale 75.0%
    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_01mori"
          storageStatus="ready"
          revision={2}
          queryInsights={queryInsights}
          onSelectPartition={onSelectPartition}
        />,
      );
    });
    const seqRefreshFreeze = queryInsights.mock.lastCall![0].querySeq;
    await act(async () => {
      pending.get(seqRefreshFreeze)!({
        ok: false,
        partitionId: 'part_01mori',
        querySeq: seqRefreshFreeze,
        code: 'MIGRATION_FROZEN',
        error: '资料库正在迁移冻结中，暂时无法读取统计',
      });
    });
    expect(container.textContent).not.toContain('75.0%');
    expect(container.querySelector('[data-testid="insights-state-error"]')?.textContent).toContain(
      '迁移冻结中',
    );

    // 8. Core unavailability clears everything immediately
    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_01mori"
          storageStatus="core_unavailable"
          revision={2}
          queryInsights={queryInsights}
          onSelectPartition={onSelectPartition}
        />,
      );
    });
    expect(
      container.querySelector('[data-testid="insights-state-unavailable"]')?.textContent,
    ).toContain('本地数据服务不可用');

    await act(async () => root.unmount());
  });

  it('never paints invalidated old-partition stats onto a newly selected partition and converges via 1-shot retry on same-partition STALE_CONTEXT', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    const pending = new Map<number, (res: DesktopBookmarkLiveInsightsOutput) => void>();
    const queryInsights = vi.fn(
      (input: DesktopInsightsQueryInput) =>
        new Promise<DesktopBookmarkLiveInsightsOutput>(resolve => {
          pending.set(input.querySeq, resolve);
        }),
    );

    // 1. Load part_01mori at revision 1 (3/8 = 37.5%)
    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_01mori"
          storageStatus="ready"
          revision={1}
          queryInsights={queryInsights}
          onSelectPartition={() => {}}
        />,
      );
    });
    const seqInitA = queryInsights.mock.lastCall![0].querySeq;
    await act(async () => {
      pending.get(seqInitA)!(
        buildOkOutput('part_01mori', seqInitA, { read: 3, archived: 2, unread: 3 }),
      );
    });
    expect(container.textContent).toContain('37.5%');

    // 2. Invalidation bumps revision to 2 on part_01mori -> clears 37.5% synchronously while re-fetching
    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_01mori"
          storageStatus="ready"
          revision={2}
          queryInsights={queryInsights}
          onSelectPartition={() => {}}
        />,
      );
    });
    const seqInvalidatedA = queryInsights.mock.lastCall![0].querySeq;
    expect(container.textContent).not.toContain('37.5%');

    // 3. Before seqInvalidatedA finishes, user switches to part_02alice while revision=2 (non-zero) -> fires ONLY 1 request!
    const callsBeforeSwitch = queryInsights.mock.calls.length;
    await act(async () => {
      root.render(
        <InsightsPage
          partitions={PARTITIONS}
          selectedPartitionId="part_02alice"
          storageStatus="ready"
          revision={2}
          queryInsights={queryInsights}
          onSelectPartition={() => {}}
        />,
      );
    });
    expect(queryInsights.mock.calls.length).toBe(callsBeforeSwitch + 1);
    const seqAliceFirst = queryInsights.mock.lastCall![0].querySeq;

    // 4. Old partition's invalidated query (seqInvalidatedA -> 9/10 = 90.0%) resolves late -> MUST NOT paint onto part_02alice!
    await act(async () => {
      pending.get(seqInvalidatedA)!(
        buildOkOutput('part_01mori', seqInvalidatedA, { read: 9, archived: 0, unread: 1 }),
      );
    });
    expect(container.textContent).not.toContain('90.0%');
    expect(container.querySelector('[data-testid="insights-state-loading"]')).not.toBeNull();

    // 5. part_02alice encounters a transient mid-write STALE_CONTEXT once, then succeeds (1/5 = 20.0%) on 1-shot retry
    await act(async () => {
      pending.get(seqAliceFirst)!({
        ok: false,
        partitionId: 'part_02alice',
        querySeq: seqAliceFirst,
        code: 'STALE_CONTEXT',
        error: '资料库统计快照已失效，请按最新版本重新读取',
      });
    });
    const seqAliceRetry = queryInsights.mock.lastCall![0].querySeq;
    expect(seqAliceRetry).toBeGreaterThan(seqAliceFirst);

    await act(async () => {
      pending.get(seqAliceRetry)!(
        buildOkOutput('part_02alice', seqAliceRetry, { read: 1, archived: 1, unread: 3 }),
      );
    });
    expect(
      container.querySelector('[data-testid="insights-reading-completion-rate"]')?.textContent,
    ).toContain('20.0%');
    expect(container.textContent).not.toContain('90.0%');

    await act(async () => root.unmount());
  });
});
