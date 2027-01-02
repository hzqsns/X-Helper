// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthorityLedgerRecord } from '@xh/contracts';
import {
  applyInsightsClear,
  applyInsightsSetEnabled,
  createInsightsPartitionState,
  inspectInsightsPayloadPrivacy,
  queryPartitionInsightsHistory,
  type HistoryCommand,
  type HistoryReply,
  type HistoryReport,
  type InsightsActorContext,
  type InsightsPartitionDailyBucket,
  type InsightsPartitionState,
} from '@xh/domain';
import { HistoryDashboard } from '@xh/ui/insights';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TZ = 'Asia/Shanghai';
const DEFAULT_NOW_MS = Date.parse('2026-12-28T04:00:00.000Z'); // Monday 2026-12-28 12:00 CST

let activeRoots: Root[] = [];

afterEach(async () => {
  for (const root of activeRoots) {
    await act(async () => {
      root.unmount();
    });
  }
  activeRoots = [];
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function flushUi(ticks = 24) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  });
}

function makeLedger(
  partitionId = 'part_01mori',
  authorityEpoch = 2,
  overrides?: Partial<AuthorityLedgerRecord>,
): AuthorityLedgerRecord {
  return {
    partitionId,
    displayHandle: 'mori',
    displayName: 'Mori',
    stableAccountId: '10001',
    mode: 'EXT_IDB',
    authorityEpoch,
    activeMigrationId: null,
    migrationPhase: 'IDLE',
    footprintState: 'off',
    dailyDigestEnabled: false,
    clearEpoch: 0,
    footprintMutationRev: 0,
    updatedAtMs: DEFAULT_NOW_MS,
    ...overrides,
  };
}

interface SyntheticHistoryService {
  readonly commands: HistoryCommand[];
  readonly run: (command: HistoryCommand) => Promise<HistoryReply>;
  getState: () => InsightsPartitionState;
  getBuckets: () => readonly InsightsPartitionDailyBucket[];
}

function createSyntheticHistoryService(options?: {
  readonly partitionId?: string;
  readonly authorityEpoch?: number;
  readonly nowMs?: number;
  readonly enabled?: boolean;
  readonly rev?: number;
  readonly buckets?: readonly InsightsPartitionDailyBucket[];
}): SyntheticHistoryService {
  const partitionId = options?.partitionId ?? 'part_01mori';
  const authorityEpoch = options?.authorityEpoch ?? 2;
  const nowMs = options?.nowMs ?? DEFAULT_NOW_MS;
  const ledger = makeLedger(partitionId, authorityEpoch);
  const actor: InsightsActorContext = {
    kind: 'local_trusted',
    hostRole: 'workbench',
  };

  const stateRes = createInsightsPartitionState({
    partitionId,
    timeZone: TZ,
    enabled: options?.enabled ?? true,
    insightsRev: options?.rev ?? 1,
  });
  if (!stateRes.ok) {
    throw new Error(`Invalid test state: ${stateRes.reason}`);
  }

  let state: InsightsPartitionState = stateRes.state;
  let buckets: readonly InsightsPartitionDailyBucket[] = options?.buckets ?? [];
  const commands: HistoryCommand[] = [];

  function buildReply(command: HistoryCommand): HistoryReply {
    const queryRes = queryPartitionInsightsHistory({
      ledger,
      expectedMode: 'EXT_IDB',
      state,
      buckets,
      actor,
      partitionId: command.partitionId,
      authorityEpoch: command.authorityEpoch,
      querySeq: command.querySeq,
      windowDays: command.windowDays,
      nowMs,
      metrics: ['bookmarks_added_count', 'rereads_completed_count'],
    });
    if (!queryRes.ok) {
      return { ok: false, code: queryRes.code };
    }
    const report: HistoryReport = {
      partitionId: queryRes.report.partitionId,
      authorityEpoch: queryRes.report.authorityEpoch,
      querySeq: queryRes.report.querySeq,
      insightsEnabled: queryRes.report.insightsEnabled,
      insightsRev: queryRes.report.insightsRev,
      insightsTimeZone: queryRes.report.insightsTimeZone,
      windowDays: queryRes.report.windowDays,
      metrics: queryRes.report.metrics,
      searchZeroResultRate: queryRes.report.searchZeroResultRate,
    };
    return { ok: true, report };
  }

  const allowedCommandKeys = new Set([
    'partitionId',
    'authorityEpoch',
    'querySeq',
    'windowDays',
    'op',
    'expectedRev',
    'enabled',
    'mutationId',
  ]);

  const run = async (command: HistoryCommand): Promise<HistoryReply> => {
    commands.push(command);
    for (const key of Object.keys(command)) {
      if (!allowedCommandKeys.has(key)) {
        throw new Error(`Unexpected HistoryCommand key: ${key}`);
      }
    }
    const privacy = inspectInsightsPayloadPrivacy({
      partitionId: command.partitionId,
      authorityEpoch: command.authorityEpoch,
      windowDays: command.windowDays,
      op: command.op,
      expectedRev: command.expectedRev,
      enabled: command.enabled,
    });
    if (!privacy.ok) {
      throw new Error(`Privacy violation in command: ${privacy.offendingKey}`);
    }

    if (command.op === 'read') {
      return buildReply(command);
    }

    if (command.op === 'setEnabled') {
      const res = applyInsightsSetEnabled({
        ledger,
        expectedMode: 'EXT_IDB',
        state,
        buckets,
        actor,
        partitionId: command.partitionId,
        authorityEpoch: command.authorityEpoch,
        expectedInsightsRev: command.expectedRev ?? 0,
        enabled: Boolean(command.enabled),
        mutationId: command.mutationId ?? '',
        nowMs,
      });
      if (!res.ok) {
        return {
          ok: false,
          code: res.code === 'INSIGHTS_REV_CONFLICT' ? 'REV_CONFLICT' : res.code,
        };
      }
      state = res.state;
      buckets = res.buckets;
      return buildReply(command);
    }

    const clearRes = applyInsightsClear({
      ledger,
      expectedMode: 'EXT_IDB',
      state,
      buckets,
      actor,
      partitionId: command.partitionId,
      authorityEpoch: command.authorityEpoch,
      expectedInsightsRev: command.expectedRev ?? 0,
      mutationId: command.mutationId ?? '',
      userConfirmed: true,
    });
    if (!clearRes.ok) {
      return {
        ok: false,
        code: clearRes.code === 'INSIGHTS_REV_CONFLICT' ? 'REV_CONFLICT' : clearRes.code,
      };
    }
    state = clearRes.state;
    buckets = clearRes.buckets;
    return buildReply(command);
  };

  return {
    commands,
    run,
    getState: () => state,
    getBuckets: () => buckets,
  };
}

async function mountDashboard(props: {
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly canManage: boolean;
  readonly run: (command: HistoryCommand) => Promise<HistoryReply>;
  readonly instanceKey?: string;
}) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  activeRoots.push(root);

  const renderWith = async (nextProps: typeof props) => {
    await act(async () => {
      root.render(
        <HistoryDashboard
          key={nextProps.instanceKey}
          partitionId={nextProps.partitionId}
          authorityEpoch={nextProps.authorityEpoch}
          canManage={nextProps.canManage}
          run={nextProps.run}
        />,
      );
    });
    await flushUi();
  };

  await renderWith(props);
  return { container, root, rerender: renderWith };
}

function clickElement(el: Element | null) {
  if (!(el instanceof HTMLElement)) {
    throw new Error('Expected HTMLElement to click');
  }
  el.click();
}

function pressKey(el: Element, key: string, shiftKey = false) {
  const event = new KeyboardEvent('keydown', {
    key,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  el.dispatchEvent(event);
  return event;
}

describe('HistoryDashboard shared F08 component (@xh/ui/insights)', () => {
  it('loads default 30-day daily view, switches 7/30/90 windows (90-day natural weeks), and keeps chart & table identical', async () => {
    const service = createSyntheticHistoryService({
      nowMs: DEFAULT_NOW_MS, // Monday 2026-12-28 -> 90d window has 14 natural week groups
      buckets: [
        {
          partitionId: 'part_01mori',
          localDate: '2026-12-25',
          groupCoverage: { bookmarks: 'observed' },
          counts: {
            'bookmarks_added_count.manual_only': 0,
            rereads_completed_count: 0,
          },
        },
        {
          partitionId: 'part_01mori',
          localDate: '2026-12-27',
          groupCoverage: { bookmarks: 'partial' },
          counts: {
            'bookmarks_added_count.manual_only': 3,
            'bookmarks_added_count.native_linked': 1,
            rereads_completed_count: 2,
          },
        },
        {
          partitionId: 'part_01mori',
          localDate: '2026-12-28',
          groupCoverage: { bookmarks: 'observed' },
          counts: {
            'bookmarks_added_count.manual_only': 5,
            rereads_completed_count: 3,
          },
        },
      ],
    });

    const { container } = await mountDashboard({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      canManage: true,
      run: service.run,
    });

    expect(service.commands).toHaveLength(1);
    expect(service.commands[0]).toEqual({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      querySeq: 1,
      windowDays: 30,
      op: 'read',
    });

    // Acceptance-only badge & unconnected disclosure present without fabricated numbers
    expect(
      container.querySelector('[data-testid="xh-history-local-badge"]')?.textContent,
    ).toContain('本机资料库');
    expect(
      container.querySelector('[data-testid="xh-history-unconnected-note"]')?.textContent,
    ).toContain('暂未接入');
    expect(
      container.querySelector('[data-testid="xh-history-partial-banner"]')?.textContent,
    ).toContain('仅显示已记录的操作，部分日期缺少数据');

    // Default 30-day chart has 30 daily bars and 30 identical table rows
    const bars30 = container.querySelectorAll('[data-testid^="xh-history-bar-"]');
    const rows30 = container.querySelectorAll('[data-testid^="xh-history-row-"]');
    expect(bars30).toHaveLength(30);
    expect(rows30).toHaveLength(30);

    // Check tri-state visual and textual distinction across unobserved, confirmed zero, partial, and today
    // Index 0 (2026-11-29) is unobserved
    expect(bars30[0]!.getAttribute('data-bar-state')).toBe('unobserved');
    expect(rows30[0]!.children[1]!.textContent).toBe('无记录');
    expect(rows30[0]!.children[2]!.textContent).toBe('未覆盖');

    // Index 26 (2026-12-25) is confirmed observed 0
    expect(bars30[26]!.getAttribute('data-bar-state')).toBe('observed-zero');
    expect(rows30[26]!.children[1]!.textContent).toBe('0 条');
    expect(rows30[26]!.children[2]!.textContent).toBe('已记录');

    // Index 28 (2026-12-27) is partial with 4 bookmarks
    expect(bars30[28]!.getAttribute('data-bar-state')).toBe('partial');
    expect(rows30[28]!.children[1]!.textContent).toBe('4 条 · 部分记录');
    expect(rows30[28]!.children[2]!.textContent).toBe('部分记录');

    // Index 29 (2026-12-28) is observed today with 5 bookmarks
    expect(bars30[29]!.getAttribute('data-bar-state')).toBe('observed');
    expect(rows30[29]!.children[1]!.textContent).toBe('5 条');
    expect(rows30[29]!.children[2]!.textContent).toBe('已记录 · 截至当前');

    // Switch to 7-day window
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-window-7"]'));
    });
    await flushUi();

    expect(service.commands[1]?.windowDays).toBe(7);
    expect(container.querySelectorAll('[data-testid^="xh-history-bar-"]')).toHaveLength(7);
    expect(container.querySelectorAll('[data-testid^="xh-history-row-"]')).toHaveLength(7);

    // Switch to 90-day natural week window
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-window-90"]'));
    });
    await flushUi();

    expect(service.commands[2]?.windowDays).toBe(90);
    expect(
      container.querySelector('[data-testid="xh-history-granularity"]')?.textContent,
    ).toContain('按自然周汇总');
    const bars90 = container.querySelectorAll('[data-testid^="xh-history-bar-"]');
    const rows90 = container.querySelectorAll('[data-testid^="xh-history-row-"]');
    expect(bars90).toHaveLength(14);
    expect(rows90).toHaveLength(14);
    expect(rows90[0]!.children[0]!.textContent).toContain('2026-09-30');
    expect(rows90[13]!.children[0]!.textContent).toContain('2026-12-28');
  });

  it('links metric selector to chart & table while preserving focus and enforces single-Tab-stop roving keyboard navigation', async () => {
    const service = createSyntheticHistoryService({
      buckets: [
        {
          partitionId: 'part_01mori',
          localDate: '2026-12-27',
          groupCoverage: { bookmarks: 'observed' },
          counts: {
            'bookmarks_added_count.manual_only': 6,
            rereads_completed_count: 2,
          },
        },
        {
          partitionId: 'part_01mori',
          localDate: '2026-12-28',
          groupCoverage: { bookmarks: 'observed' },
          counts: {
            'bookmarks_added_count.manual_only': 4,
            rereads_completed_count: 5,
          },
        },
      ],
    });

    const { container } = await mountDashboard({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      canManage: true,
      run: service.run,
    });

    const rereadMetricBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-metric-rereads_completed_count"]',
    )!;
    rereadMetricBtn.focus();
    expect(document.activeElement).toBe(rereadMetricBtn);

    await act(async () => {
      rereadMetricBtn.click();
    });
    await flushUi();

    // Focus stays on metric selector and live region announces updated metric
    expect(document.activeElement).toBe(rereadMetricBtn);
    expect(rereadMetricBtn.getAttribute('aria-pressed')).toBe('true');
    expect(
      container.querySelector('[data-testid="xh-history-live-announcer"]')?.textContent,
    ).toContain('已切换至已读次数');
    expect(
      container.querySelector('[data-testid="xh-history-row-29"]')?.children[1]?.textContent,
    ).toBe('5 次');

    // Verify single-Tab-stop roving tabindex in chart
    const chart = container.querySelector('[data-testid="xh-history-chart"]')!;
    expect(chart.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
    expect(chart.querySelectorAll('button[tabindex="-1"]')).toHaveLength(29);

    const lastBar = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-bar-29"]',
    )!;
    expect(lastBar.tabIndex).toBe(0);
    await act(async () => {
      lastBar.focus();
    });

    // ArrowLeft moves focus and active tabIndex=0 to bar 28
    await act(async () => {
      pressKey(lastBar, 'ArrowLeft');
    });
    const bar28 = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-bar-28"]',
    )!;
    expect(document.activeElement).toBe(bar28);
    expect(bar28.tabIndex).toBe(0);
    expect(lastBar.tabIndex).toBe(-1);
    expect(chart.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="xh-history-row-28"]')?.getAttribute('data-active'),
    ).toBe('true');

    // Home jumps to bar 0
    await act(async () => {
      pressKey(bar28, 'Home');
    });
    const bar0 = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-bar-0"]',
    )!;
    expect(document.activeElement).toBe(bar0);
    expect(bar0.tabIndex).toBe(0);

    // ArrowRight moves to bar 1
    await act(async () => {
      pressKey(bar0, 'ArrowRight');
    });
    const bar1 = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-bar-1"]',
    )!;
    expect(document.activeElement).toBe(bar1);
    expect(bar1.tabIndex).toBe(0);

    // End jumps back to bar 29
    await act(async () => {
      pressKey(bar1, 'End');
    });
    expect(document.activeElement).toBe(lastBar);
    expect(lastBar.tabIndex).toBe(0);

    // Tab and Shift+Tab are not prevented so user exits chart in one stop
    const tabEvent = pressKey(lastBar, 'Tab');
    const shiftTabEvent = pressKey(lastBar, 'Tab', true);
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(shiftTabEvent.defaultPrevented).toBe(false);
  });

  it('supports pausing/resuming recording and secondary-confirmed clear with Cancel default focus, Esc abort, and focus return to Manage', async () => {
    const service = createSyntheticHistoryService({
      buckets: [
        {
          partitionId: 'part_01mori',
          localDate: '2026-12-28',
          groupCoverage: { bookmarks: 'observed' },
          counts: {
            'bookmarks_added_count.manual_only': 4,
            rereads_completed_count: 1,
          },
        },
      ],
    });

    const { container } = await mountDashboard({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      canManage: true,
      run: service.run,
    });

    const manageBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-manage-btn"]',
    )!;
    await act(async () => {
      manageBtn.click();
    });
    await flushUi();

    // Pause recording via explicit setEnabled=false with expectedRev=1
    const switchBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-enabled-switch"]',
    )!;
    expect(switchBtn.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      switchBtn.click();
    });
    await flushUi();

    const setCmd = service.commands.find(c => c.op === 'setEnabled')!;
    expect(setCmd.expectedRev).toBe(1);
    expect(setCmd.enabled).toBe(false);
    expect(typeof setCmd.mutationId).toBe('string');
    expect(service.getState().insightsEnabled).toBe(false);
    expect(service.getState().insightsRev).toBe(2);
    expect(
      container.querySelector('[data-testid="xh-history-paused-banner"]')?.textContent,
    ).toContain('已暂停记录，历史统计仍保留');
    // Existing count 4 is preserved and degraded to partial on today's mid-day pause
    expect(
      container.querySelector('[data-testid="xh-history-row-29"]')?.children[1]?.textContent,
    ).toBe('4 条 · 部分记录');

    // Open clear secondary confirmation dialog
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-clear-trigger"]'));
    });
    await flushUi();

    const dialog = container.querySelector('[data-testid="xh-history-clear-dialog"]')!;
    const cancelBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-clear-cancel"]',
    )!;
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    // Default focus lands on Cancel
    expect(document.activeElement).toBe(cancelBtn);

    // Pressing Escape closes dialog without calling clear and returns focus to Manage entry
    await act(async () => {
      pressKey(dialog, 'Escape');
    });
    await flushUi();

    expect(container.querySelector('[data-testid="xh-history-clear-dialog"]')).toBeNull();
    expect(service.commands.some(c => c.op === 'clear')).toBe(false);
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="xh-history-manage-btn"]'),
    );

    // Re-open management & confirm clear
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-manage-btn"]'));
    });
    await flushUi();
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-clear-trigger"]'));
    });
    await flushUi();
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-clear-confirm"]'));
    });
    await flushUi();

    const clearCmd = service.commands.find(c => c.op === 'clear')!;
    expect(clearCmd.expectedRev).toBe(2);
    expect(service.getBuckets()).toHaveLength(0);
    // Clear does not flip insightsEnabled back on
    expect(service.getState().insightsEnabled).toBe(false);
    expect(service.getState().insightsRev).toBe(3);
    expect(
      container.querySelector('[data-testid="xh-history-empty-banner"]')?.textContent,
    ).toContain('暂无统计记录');
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="xh-history-manage-btn"]'),
    );
  });

  it('enforces read-only mode when canManage is false and immediately closes confirmation dialog on revocation', async () => {
    const service = createSyntheticHistoryService({
      buckets: [
        {
          partitionId: 'part_01mori',
          localDate: '2026-12-28',
          groupCoverage: { bookmarks: 'observed' },
          counts: { 'bookmarks_added_count.manual_only': 2 },
        },
      ],
    });

    const { container, rerender } = await mountDashboard({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      canManage: true,
      run: service.run,
    });

    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-manage-btn"]'));
    });
    await flushUi();
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-clear-trigger"]'));
    });
    await flushUi();
    expect(container.querySelector('[data-testid="xh-history-clear-dialog"]')).not.toBeNull();

    // Revoke management permission while dialog is open
    await rerender({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      canManage: false,
      run: service.run,
    });

    expect(container.querySelector('[data-testid="xh-history-clear-dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="xh-history-manage-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="xh-history-manage-panel"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="xh-history-readonly-badge"]')?.textContent,
    ).toContain('仅查看（只读）');
  });

  it('synchronously clears previous view on partition switch and discards stale in-flight replies', async () => {
    const moriService = createSyntheticHistoryService({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      buckets: [
        {
          partitionId: 'part_01mori',
          localDate: '2026-12-28',
          groupCoverage: { bookmarks: 'observed' },
          counts: { 'bookmarks_added_count.manual_only': 9 },
        },
      ],
    });
    const aliceService = createSyntheticHistoryService({
      partitionId: 'part_02alice',
      authorityEpoch: 1,
      buckets: [
        {
          partitionId: 'part_02alice',
          localDate: '2026-12-28',
          groupCoverage: { bookmarks: 'observed' },
          counts: { 'bookmarks_added_count.manual_only': 2 },
        },
      ],
    });

    let resolveLateMori!: (reply: HistoryReply) => void;
    let resolveAlice!: (reply: HistoryReply) => void;
    let interceptMoriRefresh = false;

    const routedRun = (cmd: HistoryCommand): Promise<HistoryReply> => {
      if (cmd.partitionId === 'part_01mori') {
        if (interceptMoriRefresh) {
          return new Promise<HistoryReply>(resolve => {
            resolveLateMori = resolve;
          });
        }
        return moriService.run(cmd);
      }
      return new Promise<HistoryReply>(resolve => {
        resolveAlice = resolve;
      });
    };

    const { container, rerender } = await mountDashboard({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      canManage: true,
      run: routedRun,
    });

    expect(
      container.querySelector('[data-testid="xh-history-metric-bookmarks_added_count"]')
        ?.textContent,
    ).toContain('9 条');

    // Start an in-flight refresh on part_01mori, then switch immediately to part_02alice
    interceptMoriRefresh = true;
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-refresh-btn"]'));
    });

    await rerender({
      partitionId: 'part_02alice',
      authorityEpoch: 1,
      canManage: true,
      run: routedRun,
    });

    // Previous partition's 9 条 must be immediately removed while loading part_02alice
    expect(container.textContent).not.toContain('9 条');
    expect(container.querySelector('[data-testid="xh-history-loading"]')).not.toBeNull();

    // Late resolution of part_01mori must be ignored
    const staleMoriReply = await moriService.run({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      querySeq: 2,
      windowDays: 30,
      op: 'read',
    });
    await act(async () => {
      resolveLateMori(staleMoriReply);
    });
    await flushUi();
    expect(container.textContent).not.toContain('9 条');

    // Now resolve part_02alice
    const aliceReply = await aliceService.run({
      partitionId: 'part_02alice',
      authorityEpoch: 1,
      querySeq: 3,
      windowDays: 30,
      op: 'read',
    });
    await act(async () => {
      resolveAlice(aliceReply);
    });
    await flushUi();

    expect(
      container.querySelector('[data-testid="xh-history-metric-bookmarks_added_count"]')
        ?.textContent,
    ).toContain('2 条');
  });

  it('handles REV_CONFLICT via read resync, UNAVAILABLE without fake zero, and locks repeat clear on TIMEOUT_UNCONFIRMED', async () => {
    const service = createSyntheticHistoryService({
      rev: 3,
      buckets: [
        {
          partitionId: 'part_01mori',
          localDate: '2026-12-28',
          groupCoverage: { bookmarks: 'observed' },
          counts: { 'bookmarks_added_count.manual_only': 7 },
        },
      ],
    });

    let nextForcedFailure: string | null = null;
    const wrappedRun = async (cmd: HistoryCommand): Promise<HistoryReply> => {
      if (nextForcedFailure && cmd.op !== 'read') {
        const code = nextForcedFailure;
        nextForcedFailure = null;
        return { ok: false, code };
      }
      return service.run(cmd);
    };

    const { container } = await mountDashboard({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      canManage: true,
      run: wrappedRun,
    });

    // 1. REV_CONFLICT on setEnabled triggers automatic read-only resync
    nextForcedFailure = 'REV_CONFLICT';
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-manage-btn"]'));
    });
    await flushUi();
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-enabled-switch"]'));
    });
    await flushUi();

    expect(service.commands[service.commands.length - 1]?.op).toBe('read');
    expect(
      container.querySelector('[data-testid="xh-history-live-announcer"]')?.textContent,
    ).toContain('已自动同步最新状态');

    // 2. TIMEOUT_UNCONFIRMED on clear removes stale numbers without claiming cleared/0 and requires read recheck
    nextForcedFailure = 'TIMEOUT_UNCONFIRMED';
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-clear-trigger"]'));
    });
    await flushUi();
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-clear-confirm"]'));
    });
    await flushUi();

    const errorEl = container.querySelector('[data-testid="xh-history-error"]')!;
    expect(errorEl.textContent).toContain('操作结果待核对，重新连接后将检查状态');
    expect(container.textContent).not.toContain('7 条');
    expect(container.textContent).not.toContain('暂无统计记录');

    // Clicking "核对最新状态" performs read-only check and restores authoritative state
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-retry-btn"]'));
    });
    await flushUi();

    expect(
      container.querySelector('[data-testid="xh-history-metric-bookmarks_added_count"]')
        ?.textContent,
    ).toContain('7 条');

    // 3. UNAVAILABLE on manual refresh hides old chart without showing fake 0
    const offlineRun = async (): Promise<HistoryReply> => ({
      ok: false,
      code: 'UNAVAILABLE',
    });
    const { container: offlineContainer } = await mountDashboard({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      canManage: true,
      run: offlineRun,
    });
    expect(
      offlineContainer.querySelector('[data-testid="xh-history-error"]')?.textContent,
    ).toContain('本地数据服务不可用，暂时无法读取或修改统计');
    expect(offlineContainer.querySelector('[data-testid="xh-history-chart"]')).toBeNull();
  });

  it.each(['setEnabled', 'clear'] as const)(
    'submits %s once, hides a stale receipt and reconciles with a read only',
    async op => {
      const service = createSyntheticHistoryService({
        buckets: [{
          partitionId: 'part_01mori', localDate: '2026-12-28',
          groupCoverage: { bookmarks: 'observed' }, counts: { 'bookmarks_added_count.manual_only': 8 },
        }],
      });
      const run = async (command: HistoryCommand): Promise<HistoryReply> => {
        const reply = await service.run(command);
        if (!reply.ok || command.op === 'read') return reply;
        return { ok: true, report: { ...reply.report, insightsRev: command.expectedRev! } };
      };
      const { container } = await mountDashboard({ partitionId: 'part_01mori', authorityEpoch: 2, canManage: true, run });
      const get = (key: string) => container.querySelector('[data-testid="xh-history-' + key + '"]');
      await act(async () => clickElement(get('manage-btn')));
      if (op === 'clear') await act(async () => clickElement(get('clear-trigger')));
      const action = get(op === 'clear' ? 'clear-confirm' : 'enabled-switch');
      await act(async () => {
        clickElement(action);
        clickElement(action);
      });
      expect(service.commands.map(c => c.op)).toEqual(['read', op]);
      expect(get('error')?.getAttribute('data-error-code')).toBe('TIMEOUT_UNCONFIRMED');
      expect(get('recording-badge')).toBeNull();
      expect(get('live-announcer')?.textContent).toBe('');
      expect(get('chart')).toBeNull();
      expect(container.textContent).not.toContain('8 条');
      await act(async () => clickElement(get('retry-btn')));
      expect(service.commands.map(c => c.op)).toEqual(['read', op, 'read']);
      expect(get('recording-badge')?.textContent).toContain(op === 'clear' ? '统计中' : '已暂停记录');
      expect(get('error')).toBeNull();
    },
  );

  it.each(['wrong-window', 'wrong-setting', 'uncleared', 'disconnect'])(
    'does not report a successful clear after an inconsistent acknowledgement (%s)',
    async fault => {
      const service = createSyntheticHistoryService({
        buckets: [{
          partitionId: 'part_01mori', localDate: '2026-12-28',
          groupCoverage: { bookmarks: 'observed' }, counts: { 'bookmarks_added_count.manual_only': 4 },
        }],
      });
      let snapshot: HistoryReport;
      const run = async (command: HistoryCommand): Promise<HistoryReply> => {
        const reply = await service.run(command);
        if (!reply.ok) return reply;
        if (command.op === 'read') {
          snapshot = reply.report;
          return reply;
        }
        if (fault === 'disconnect') throw Error('Port closed after commit');
        const report = reply.report;
        if (fault === 'wrong-window') return { ok: true, report: { ...report, windowDays: 7 } };
        if (fault === 'wrong-setting') return { ok: true, report: { ...report, insightsEnabled: false } };
        return { ok: true, report: { ...report, metrics: snapshot.metrics } };
      };
      const { container } = await mountDashboard({ partitionId: 'part_01mori', authorityEpoch: 2, canManage: true, run });
      const get = (key: string) => container.querySelector('[data-testid="xh-history-' + key + '"]');
      for (const key of ['manage-btn', 'clear-trigger', 'clear-confirm']) await act(async () => clickElement(get(key)));
      expect(get('error')?.getAttribute('data-error-code')).toBe('TIMEOUT_UNCONFIRMED');
      expect(get('live-announcer')?.textContent).toBe('');
      expect(container.textContent).not.toContain('4 条');
      expect(document.activeElement).toBe(get('retry-btn'));
      await act(async () => clickElement(get('retry-btn')));
      expect(service.commands.map(c => c.op)).toEqual(['read', 'clear', 'read']);
      expect(get('empty-banner')).toBeTruthy();
      expect(get('recording-badge')?.textContent).toContain('统计中');
    },
  );

  it('does not announce a successful sync if a conflict is followed by a failed read', async () => {
    const service = createSyntheticHistoryService();
    let requests = 0;
    const run = async (command: HistoryCommand): Promise<HistoryReply> => {
      if (++requests === 1) return service.run(command);
      return { ok: false, code: command.op === 'read' ? 'UNAVAILABLE' : 'REV_CONFLICT' };
    };
    const { container } = await mountDashboard({ partitionId: 'part_01mori', authorityEpoch: 2, canManage: true, run });
    await act(async () => clickElement(container.querySelector('[data-testid="xh-history-manage-btn"]')));
    await act(async () => clickElement(container.querySelector('[data-testid="xh-history-enabled-switch"]')));
    expect(requests).toBe(3);
    expect(container.textContent).toContain('本地数据服务不可用');
    expect(container.textContent).not.toContain('已自动同步最新状态');
  });

  it('drops an in-flight management result on revocation and verifies current read-only state', async () => {
    const service = createSyntheticHistoryService();
    let resolve!: (reply: HistoryReply) => void;
    const delayed = new Promise<HistoryReply>(r => { resolve = r; });
    let sent: HistoryCommand | undefined;
    const run = async (command: HistoryCommand): Promise<HistoryReply> => {
      if (command.op === 'read') return service.run(command);
      sent = command;
      return delayed;
    };
    const props = { partitionId: 'part_01mori', authorityEpoch: 2, canManage: true, run };
    const { container, rerender } = await mountDashboard(props);
    await act(async () => clickElement(container.querySelector('[data-testid="xh-history-manage-btn"]')));
    await act(async () => clickElement(container.querySelector('[data-testid="xh-history-enabled-switch"]')));
    if (!sent) throw Error('No request');
    const stale = await service.run(sent);
    await rerender({ ...props, canManage: false });
    expect(service.commands.map(c => c.op)).toEqual(['read', 'setEnabled', 'read']);
    await act(async () => resolve(stale));
    expect(container.querySelector('[data-testid="xh-history-live-announcer"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="xh-history-readonly-badge"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="xh-history-manage-btn"]')).toBeNull();
  });

  it('distinguishes empty partition prompt, confirmed all-zero 7-day window, key-driven remount cleanup, and table collapse', async () => {
    const spyRun = vi.fn(async (): Promise<HistoryReply> => ({
      ok: false,
      code: 'UNAVAILABLE',
    }));

    // Empty partitionId renders selection prompt without invoking run()
    const { container, rerender } = await mountDashboard({
      partitionId: '',
      authorityEpoch: 0,
      canManage: false,
      run: spyRun,
      instanceKey: 'none',
    });
    expect(spyRun).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="xh-history-select-prompt"]')?.textContent,
    ).toContain('请选择资料库后查看使用洞察');

    // Confirmed 7-day all-zero window (all 7 days observed with 0) must display "0 条" and NOT "暂无统计记录"
    const allZeroBuckets: InsightsPartitionDailyBucket[] = [
      '2026-12-22',
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
      '2026-12-26',
      '2026-12-27',
      '2026-12-28',
    ].map(localDate => ({
      partitionId: 'part_01mori',
      localDate,
      groupCoverage: { bookmarks: 'observed' },
      counts: {
        'bookmarks_added_count.manual_only': 0,
        rereads_completed_count: 0,
      },
    }));
    const zeroService = createSyntheticHistoryService({
      buckets: allZeroBuckets,
    });

    await rerender({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      canManage: true,
      run: zeroService.run,
      instanceKey: 'mori:2',
    });
    await act(async () => {
      clickElement(container.querySelector('[data-testid="xh-history-window-7"]'));
    });
    await flushUi();

    expect(
      container.querySelector('[data-testid="xh-history-metric-bookmarks_added_count"]')
        ?.textContent,
    ).toContain('0 条');
    expect(container.querySelector('[data-testid="xh-history-empty-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="xh-history-partial-banner"]')).toBeNull();

    // Collapse & re-expand equivalent data table
    const tableToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="xh-history-table-toggle"]',
    )!;
    expect(tableToggle.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      tableToggle.click();
    });
    expect(tableToggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="xh-history-table"]')).toBeNull();
    await act(async () => {
      tableToggle.click();
    });
    expect(container.querySelector('[data-testid="xh-history-table"]')).not.toBeNull();
  });
});
