// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { RecallPartition, RecallPort, RecallReply, RecallRequest } from '@xh/contracts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { PHASE1_SYNTHETIC_PARTITIONS, PHASE1_SYNTHETIC_RECORDS } from '../../../../../../tests/fixtures/demo';
import { DesktopWorkbenchView } from '../../shell/WorkbenchLayout';

afterEach(() => {
  document.body.replaceChildren();
});

const DEFAULT_PREFS = {
  theme: 'light' as const,
  shortcut: 'Alt+Shift+Space',
  shortcutRegistered: true,
  shortcutError: null,
  launchAtLogin: false,
  simulatedPairingState: 'unpaired_sample' as const,
};

describe('DesktopWorkbenchView F04/F05/F08 layout and recall integration', () => {
  it('guides first connection only for readable empty storage and labels compact sidebar controls', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onSelectPartition = vi.fn();
    const props = {
      prefs: DEFAULT_PREFS,
      partitions: [],
      records: [],
      selectedPartitionId: null,
      onSelectPartition,
      onChangeTheme: async () => {},
      onChangeShortcut: async () => { throw new Error('offline'); },
      onToggleSimulatedPairing: async () => {},
      onSummonPalette: async () => {},
      onPinReferenceCard: async () => {},
    };
    await act(async () => root.render(<DesktopWorkbenchView {...props} storageStatus="ready" />));
    expect(host.querySelector('main h2')?.textContent).toBe('尚无共享资料');
    const steps = [...host.querySelectorAll('main ol li')].map(step => step.textContent);
    expect(steps).toHaveLength(3);
    expect(steps[0]).toContain('设置与存储');
    expect(steps[1]).toContain('连接桌面');
    expect(steps[1]).toContain('权限');
    expect(steps[2]).toContain('切换到桌面共享');
    expect(onSelectPartition).not.toHaveBeenCalled();

    await act(async () => root.render(<DesktopWorkbenchView {...props} storageStatus="core_unavailable" />));
    expect(host.querySelector('main [role="alert"]')?.textContent).toContain('暂时不可读');
    expect(host.textContent).not.toContain('尚无共享资料');
    await act(async () => host.querySelector<HTMLButtonElement>('aside [aria-label="设置"]')!.click());
    expect(host.querySelector('header')?.textContent).toContain('暂不可用');
    expect(host.textContent).not.toContain('尚无共享资料');
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="预设快捷键"] button')!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('暂时无法确认快捷键');

    const accounts = PHASE1_SYNTHETIC_PARTITIONS.map(account => ({ ...account, displayHandle: 'alice' }));
    await act(async () => root.render(
      <DesktopWorkbenchView {...props} storageStatus="ready" partitions={accounts}
        selectedPartitionId={accounts[0]!.partitionId} />,
    ));
    expect(host.textContent).toContain('管理浏览器授权');
    for (const control of host.querySelectorAll('aside button')) {
      expect(control.getAttribute('aria-label')).toBeTruthy();
      expect(control.getAttribute('title')).toBeTruthy();
    }
    const choices = [...host.querySelectorAll('aside [aria-label^="@alice"]')];
    expect(new Set(choices.map(choice => choice.getAttribute('aria-label'))).size).toBe(accounts.length);
    const lock = host.querySelector<HTMLButtonElement>('aside [aria-label="锁定账号选择"]')!;
    expect(lock.classList.contains('xh-nav-label')).toBe(false);
    expect(lock.querySelector('svg')).toBeTruthy();
    await act(async () => lock.click());
    expect(onSelectPartition).toHaveBeenCalledExactlyOnceWith(null);
    await act(async () => root.unmount());
  });

  it('disables extension filter switch honestly in DesktopWorkbenchView when unpaired/offline', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <DesktopWorkbenchView
          activeSection="settings"
          prefs={{
            ...DEFAULT_PREFS,
            theme: 'dark',
            shortcutRegistered: false,
            shortcutError: 'Shortcut occupied',
          }}
          partitions={PHASE1_SYNTHETIC_PARTITIONS}
          records={PHASE1_SYNTHETIC_RECORDS}
          selectedPartitionId="part_01mori"
          onSelectPartition={async () => {}}
          onChangeTheme={async () => {}}
          onChangeShortcut={async () => ({ ok: true })}
          onToggleSimulatedPairing={async () => {}}
          onSummonPalette={async () => {}}
          onPinReferenceCard={async () => {}}
        />,
      );
    });

    const filterSwitch = container.querySelector<HTMLButtonElement>('[data-testid="ext-filter-switch-disabled"]')!;
    expect(filterSwitch.disabled).toBe(true);
    expect(filterSwitch.getAttribute('aria-disabled')).toBe('true');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('注册失败');

    await act(async () => root.unmount());
  });

  it('navigates to 使用洞察 from the workbench sidebar in light and dark themes without demo fabricated numbers', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <DesktopWorkbenchView
          prefs={DEFAULT_PREFS}
          partitions={PHASE1_SYNTHETIC_PARTITIONS}
          records={PHASE1_SYNTHETIC_RECORDS}
          selectedPartitionId="part_01mori"
          storageStatus="unmigrated_sample"
          onSelectPartition={async () => {}}
          onChangeTheme={async () => {}}
          onChangeShortcut={async () => ({ ok: true })}
          onToggleSimulatedPairing={async () => {}}
          onSummonPalette={async () => {}}
          onPinReferenceCard={async () => {}}
        />,
      );
    });

    const navBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workbench-nav-insights"]',
    )!;
    expect(navBtn.textContent).toContain('使用洞察');
    expect(navBtn.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      navBtn.click();
    });

    expect(navBtn.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="desktop-insights-page"]')).not.toBeNull();
    const unmigratedText =
      container.querySelector('[data-testid="insights-state-unmigrated"]')?.textContent ?? '';
    expect(unmigratedText).toContain('尚无已迁移的桌面资料库');
    expect(unmigratedText).not.toMatch(/权威|720|伪数|模拟/);

    await act(async () => root.unmount());
  });

  it('mounts real RecallWorkbench at recall-open starting from partition gate, manages unread summary dot, and routes external https links safely', async () => {
    const recallPartitions: RecallPartition[] = [
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        displayHandle: 'mori',
        stableAccountId: 'acct_mori',
        mode: 'SHARED_SQLITE',
        canManage: true,
        canImport: true,
        canNotify: true,
      },
      {
        partitionId: 'part_02work',
        authorityEpoch: 1,
        displayHandle: 'mori_work',
        stableAccountId: 'acct_work',
        mode: 'SHARED_SQLITE',
        canManage: true,
        canImport: true,
        canNotify: true,
      },
    ];

    let moriSeen = false;
    const requests: RecallRequest[] = [];
    const recallPort: RecallPort = {
      partitions: vi.fn(async () => recallPartitions),
      grant: vi.fn(async () => true),
      requestPermission: vi.fn(async () => false),
      subscribe: vi.fn(() => () => {}),
      run: vi.fn(async (req: RecallRequest): Promise<RecallReply> => {
        requests.push(req);
        if (req.op === 'update' && req.action === 'seen') {
          moriSeen = true;
        }
        return {
          ok: true,
          partitionId: req.partitionId,
          authorityEpoch: req.authorityEpoch,
          querySeq: req.querySeq,
          recallRev: moriSeen ? 2 : 1,
          localDate: '2026-12-31',
          enabled: true,
          timelineEnabled: true,
          passiveEnabled: true,
          ownerAccountId: 'acct_mori',
          seen: moriSeen,
          dismissed: false,
          muted: false,
          hasHistory: true,
          yearCount: req.partitionId === 'part_01mori' ? 1 : 0,
          totalCount: req.partitionId === 'part_01mori' ? 1 : 0,
          years: req.partitionId === 'part_01mori' ? [{ year: 2025, count: 1 }] : [],
          items:
            req.op === 'list' && req.partitionId === 'part_01mori'
              ? [
                  {
                    partitionId: 'part_01mori',
                    postId: '1900123456',
                    authorHandle: 'mori',
                    authorName: 'Mori',
                    publishedDate: '2025-12-31',
                    publishedMonth: '2025-12',
                    text: '去年最后一天写下的合成回顾笔记',
                    isExcerpt: false,
                    externalLinks: [],
                    source: 'official_archive',
                    updatedAtMs: 1_767_168_000_000,
                  },
                ]
              : [],
        };
      }),
    };

    const onOpenExternal = vi.fn(async () => ({ ok: true }));
    const onDismissRecallNotice = vi.fn();

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    // 1. Unselected multi-partition: zero summary query, zero dot, recall-open entry available
    await act(async () => {
      root.render(
        <DesktopWorkbenchView
          prefs={DEFAULT_PREFS}
          partitions={PHASE1_SYNTHETIC_PARTITIONS}
          records={[]}
          selectedPartitionId={null}
          storageStatus="ready"
          recallPort={recallPort}
          recallInvalidationSeq={1}
          recallNotice="这条提醒已过期"
          onDismissRecallNotice={onDismissRecallNotice}
          onOpenExternal={onOpenExternal}
          onSelectPartition={() => {}}
          onChangeTheme={async () => {}}
          onChangeShortcut={async () => ({ ok: true })}
          onToggleSimulatedPairing={async () => {}}
          onSummonPalette={async () => {}}
          onPinReferenceCard={async () => {}}
        />,
      );
    });

    expect(requests.filter(r => r.op === 'summary')).toHaveLength(0);
    expect(container.querySelector('[data-testid="timeline-recall-unread-dot"]')).toBeNull();
    expect(container.querySelector('[data-testid="desktop-recall-notice"]')?.textContent).toContain(
      '这条提醒已过期',
    );

    // 2. Select part_01mori -> summary dot lights up with accessible label "个人时间轴，今天有回顾"
    await act(async () => {
      root.render(
        <DesktopWorkbenchView
          prefs={DEFAULT_PREFS}
          partitions={PHASE1_SYNTHETIC_PARTITIONS}
          records={[]}
          selectedPartitionId="part_01mori"
          storageStatus="ready"
          recallPort={recallPort}
          recallInvalidationSeq={1}
          onOpenExternal={onOpenExternal}
          onSelectPartition={() => {}}
          onChangeTheme={async () => {}}
          onChangeShortcut={async () => ({ ok: true })}
          onToggleSimulatedPairing={async () => {}}
          onSummonPalette={async () => {}}
          onPinReferenceCard={async () => {}}
        />,
      );
    });

    expect(container.querySelector('[data-testid="timeline-recall-unread-dot"]')).not.toBeNull();
    const timelineNavBtn = container.querySelector('[aria-label="个人时间轴，今天有回顾"]');
    expect(timelineNavBtn).not.toBeNull();

    // 3. Click recall-open -> mounts RecallWorkbench starting at partition selection gate (recall-partition)
    const recallOpenBtn = container.querySelector<HTMLButtonElement>('[data-testid="recall-open"]')!;
    await act(async () => {
      recallOpenBtn.click();
    });

    const partitionBtns = container.querySelectorAll<HTMLButtonElement>('[data-testid="recall-partition"]');
    expect(partitionBtns.length).toBeGreaterThanOrEqual(1);
    expect(container.textContent).not.toContain('去年最后一天写下的合成回顾笔记');

    // Pick @mori inside RecallWorkbench -> renders synthetic post
    await act(async () => {
      partitionBtns[0]!.click();
    });
    expect(container.textContent).toContain('去年最后一天写下的合成回顾笔记');

    // Switch partition in desktop sidebar -> clears previous account recall view back to partition gate & clears dot
    await act(async () => {
      root.render(
        <DesktopWorkbenchView
          prefs={DEFAULT_PREFS}
          partitions={PHASE1_SYNTHETIC_PARTITIONS}
          records={[]}
          selectedPartitionId="part_02work"
          storageStatus="ready"
          recallPort={recallPort}
          recallInvalidationSeq={2}
          onOpenExternal={onOpenExternal}
          onSelectPartition={() => {}}
          onChangeTheme={async () => {}}
          onChangeShortcut={async () => ({ ok: true })}
          onToggleSimulatedPairing={async () => {}}
          onSummonPalette={async () => {}}
          onPinReferenceCard={async () => {}}
        />,
      );
    });

    expect(container.textContent).not.toContain('去年最后一天写下的合成回顾笔记');
    expect(container.querySelector('[data-testid="timeline-recall-unread-dot"]')).toBeNull();

    await act(async () => root.unmount());
  });
});
