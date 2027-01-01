// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import {
  PHASE1_SYNTHETIC_PARTITIONS,
  PHASE1_SYNTHETIC_RECORDS,
  SYNTHETIC_BASE_NOW_MS,
} from '../../../../../../../tests/fixtures/demo';
import { QuickPaletteView } from '../../../pages/palette/PalettePage';

afterEach(() => {
  document.body.replaceChildren();
});

describe('single-partition search, repo recall & UI-02 shared components (F04/F05/DT-02)', () => {
  it('guards Chinese IME isComposing, unified Enter/Cmd+Enter/Cmd+O/Esc keys, and renders XSS literally (AC-F04-02)', async () => {
    const copyText = vi.fn(async () => {});
    const openExternalHttps = vi.fn(async () => ({ ok: true }));
    const dismissAndRestoreFocus = vi.fn(async () => {});
    const onSelectPartition = vi.fn();

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QuickPaletteView
          theme="light"
          partitions={PHASE1_SYNTHETIC_PARTITIONS}
          records={PHASE1_SYNTHETIC_RECORDS}
          selectedPartitionId="part_01mori"
          onSelectPartition={onSelectPartition}
          nowMs={SYNTHETIC_BASE_NOW_MS}
          host={{ copyText, openExternalHttps, dismissAndRestoreFocus }}
        />,
      );
    });

    // XSS payload in postId 900109 is rendered literally, zero injected <img> tag!
    expect(container.querySelectorAll('img')).toHaveLength(0);

    const input = container.querySelector('input')!;
    // Simulate Chinese IME composition Enter -> must NOT copy or dismiss!
    const imeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(imeEnter, 'isComposing', { value: true });
    await act(async () => {
      input.dispatchEvent(imeEnter);
    });
    expect(copyText).not.toHaveBeenCalled();
    expect(dismissAndRestoreFocus).not.toHaveBeenCalled();

    // Real Enter on first row (900101 single clear external link) -> copies external link & dismisses!
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(copyText).toHaveBeenCalledWith('https://github.com/electron/fuses');
    expect(dismissAndRestoreFocus).toHaveBeenCalledWith('copy_complete');

    // Cmd+Enter -> copies X original post URL!
    copyText.mockClear();
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(copyText).toHaveBeenCalledWith('https://x.com/linmo_dev/status/900101');

    // Cmd+O -> opens X original post URL in browser!
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'o', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(openExternalHttps).toHaveBeenCalledWith('https://x.com/linmo_dev/status/900101');

    // Esc on empty query -> dismisses with escape_cancel
    dismissAndRestoreFocus.mockClear();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(dismissAndRestoreFocus).toHaveBeenCalledWith('escape_cancel');

    await act(async () => root.unmount());
  });

  it('shows exact 那年今日 command without searching post text, jumps to recall workbench, and requires partition selection first when multi-account unselected', async () => {
    const search = vi.fn(async () => ({
      status: 'ok' as const,
      selectedPartition: PHASE1_SYNTHETIC_PARTITIONS[0]!,
      normalizedRepoQuery: null,
      commands: [],
      dailyDigest: [],
      items: [],
      emptyReason: 'checked_no_match' as const,
    }));
    const openWorkbenchSection = vi.fn(async () => {});
    const onSelectPartition = vi.fn();

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    // 1. Multi-account unselected: requires selecting partition first, zero command/post preview
    await act(async () => {
      root.render(
        <QuickPaletteView
          theme="light"
          storageStatus="ready"
          search={search}
          partitions={PHASE1_SYNTHETIC_PARTITIONS}
          records={PHASE1_SYNTHETIC_RECORDS}
          selectedPartitionId={null}
          onSelectPartition={onSelectPartition}
          initialQueryBuffer="那年今日"
          host={{
            copyText: vi.fn(),
            openExternalHttps: vi.fn(),
            openWorkbenchSection,
            dismissAndRestoreFocus: vi.fn(),
          }}
        />,
      );
    });

    expect(container.querySelector('[data-testid="partition-gate"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="palette-cmd-open_recall"]')).toBeNull();
    expect(search).not.toHaveBeenCalled();

    // 2. Partition selected + exact query "那年今日": 1 local command row, 0 searchPartition calls, 0 post rows
    await act(async () => {
      root.render(
        <QuickPaletteView
          theme="light"
          storageStatus="ready"
          search={search}
          partitions={PHASE1_SYNTHETIC_PARTITIONS}
          records={PHASE1_SYNTHETIC_RECORDS}
          selectedPartitionId="part_01mori"
          onSelectPartition={onSelectPartition}
          initialQueryBuffer="那年今日"
          host={{
            copyText: vi.fn(),
            openExternalHttps: vi.fn(),
            openWorkbenchSection,
            dismissAndRestoreFocus: vi.fn(),
          }}
        />,
      );
    });

    expect(search).not.toHaveBeenCalled();
    const cmdRow = container.querySelector('[data-testid="palette-cmd-open_recall"]');
    expect(cmdRow).not.toBeNull();
    expect(cmdRow?.textContent).toContain('那年今日');
    expect(container.querySelectorAll('[data-testid^="result-row-"]')).toHaveLength(0);

    const input = container.querySelector('input')!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(openWorkbenchSection).toHaveBeenCalledWith('recall');

    await act(async () => root.unmount());
  });
});

it('does not show a false empty or unavailable state during a slow or stale search', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let fail!: (error: Error) => void;
  const search = () => new Promise<never>((_, reject) => { fail = reject; });
  await act(async () => root.render(<QuickPaletteView theme="light" storageStatus="ready" search={search}
    partitions={PHASE1_SYNTHETIC_PARTITIONS} records={[]} selectedPartitionId="part_01mori"
    host={{ copyText: vi.fn(), openExternalHttps: vi.fn(), dismissAndRestoreFocus: vi.fn() }}
    onSelectPartition={vi.fn()} initialQueryBuffer="bridge" />));
  expect(container.textContent).toContain('正在检索');
  expect(container.textContent).not.toContain('未找到匹配');
  await act(async () => fail(new Error('Error invoking remote method: STALE_CONTEXT')));
  expect(container.textContent).not.toContain('本地数据服务暂时不可读');
  await act(async () => root.unmount());
});

it('archives from the actions menu and guards a repeated read shortcut using the shared epoch', async () => {
  const partition = PHASE1_SYNTHETIC_PARTITIONS[0]!;
  const partitionId = partition.partitionId;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const update = vi.fn(async () => ({ ok: true }));
  await act(async () => {
    root.render(<QuickPaletteView theme="light" partitions={[partition]} records={[]} storageStatus="ready"
      selectedPartitionId={partitionId} onSelectPartition={() => {}}
      host={{ copyText: vi.fn(), openExternalHttps: vi.fn(), dismissAndRestoreFocus: vi.fn(), updateBookmarkStatus: update }}
      search={async () => ({
        status: 'ok', selectedPartition: partition, commands: [], dailyDigest: [], emptyReason: null,
        normalizedRepoQuery: null, sourceEpochSnapshot: { authorityEpoch: 2, clearEpoch: 1, footprintMutationRev: 0 },
        items: [{
          partitionId, postId: '123', saveId: 'save_123', text: '临时测试', publishedDate: '2027-01-01',
          isExcerpt: false, isSyntheticSample: false, postUrl: 'https://x.com/mori/status/123',
          authorName: 'Mori', authorHandle: 'mori', matchedRepoKeys: [], externalLinks: [],
          memoryBadges: { bookmarkSavedDate: '2027-01-01', bookmarkStatus: 'unread' },
        }],
      })}
    />);
  });
  const input = container.querySelector('input')!;
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); });
  const archive = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find(b => b.textContent?.includes('归档'));
  await act(async () => archive!.click());
  const target = { partitionId, postId: '123', saveId: 'save_123', authorityEpoch: 2, expectedStatus: 'unread' };
  expect(update).toHaveBeenCalledExactlyOnceWith({ ...target, status: 'archived' });
  update.mockClear();
  await act(async () => {
    for (const repeat of [true, false, false]) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true, metaKey: true, repeat }));
    }
  });
  expect(update).toHaveBeenCalledExactlyOnceWith({ ...target, status: 'read' });
  await act(async () => root.unmount());
});
