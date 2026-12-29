// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { LibraryReply, LibraryRequest } from '../../../messaging/registry';
import { Library } from '../../popup/Library';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('Library first-migration disclosure & confirmation dialog (P1-05)', () => {
  it('displays verified scope disclosure before first migration, makes zero migrate calls on cancel, and sends confirmMigration:true on confirm', async () => {
    const requests: LibraryRequest[] = [];
    const partA = 'part_01alice_aaaa1111';
    const partB = 'part_02alice_bbbb2222';

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: unknown): Promise<LibraryReply> => {
          const req = msg as LibraryRequest;
          requests.push(req);
          if (req.action === 'list') {
            return {
              ok: true,
              message: 'ok',
              partitions: [
                { partitionId: partA, displayHandle: 'alice', mode: 'EXT_IDB' },
                { partitionId: partB, displayHandle: 'alice', mode: 'EXT_IDB' },
              ],
            };
          }
          if (req.action === 'previewMigrate') {
            return {
              ok: true,
              message: 'preview',
              migrationPreview: {
                partitionId: req.partitionId!,
                displayHandle: 'alice',
                bookmarkCount: 12,
                timelineCount: 45,
                footprintState: 'active',
                validFootprintCount: 7,
                archivedMediaCount: 3,
                inFlight: false,
              },
            };
          }
          if (req.action === 'migrate') {
            return {
              ok: Boolean(req.confirmMigration),
              pendingMedia: 3,
              message: '已迁移至桌面共享库，待迁移媒体 3 项',
            };
          }
          return { ok: false, message: 'unexpected' };
        }),
      },
    };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Library viewer="alice" sourceTabId={5} mode="pairing" />);
    });
    await flush();

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="资料库选择"]')!;
    expect(select.textContent).toContain('尾号 aaaa1111');
    expect(select.textContent).toContain('尾号 bbbb2222');

    await act(async () => {
      select.value = partA;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    // Click "切换到桌面共享" -> fetches previewMigrate ONLY, does NOT call migrate yet!
    const startBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '切换到桌面共享')!;
    await act(async () => {
      startBtn.click();
    });
    await flush();

    expect(requests.filter(r => r.action === 'migrate')).toHaveLength(0);
    const dialog = container.querySelector('[aria-label="首次切换到桌面共享确认"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('aaaa1111');
    expect(dialog.textContent).toContain('12');
    expect(dialog.textContent).toContain('45');
    expect(dialog.textContent).toContain('7');
    expect(dialog.textContent).toContain('7 天自动到期');
    expect(dialog.textContent).toContain('清除旧扩展足迹副本');
    expect(dialog.textContent).toContain('暂停新增网页共享收藏与足迹');

    // Cancel -> closes disclosure with 0 migrate calls
    const cancelBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === '取消')!;
    await act(async () => {
      cancelBtn.click();
    });
    await flush();
    expect(container.querySelector('[aria-label="首次切换到桌面共享确认"]')).toBeNull();
    expect(requests.filter(r => r.action === 'migrate')).toHaveLength(0);

    // Open again, then switch partition in dropdown -> disclosure dismissed without migrating
    await act(async () => {
      startBtn.click();
    });
    await flush();
    expect(container.querySelector('[aria-label="首次切换到桌面共享确认"]')).toBeTruthy();
    await act(async () => {
      select.value = partB;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[aria-label="首次切换到桌面共享确认"]')).toBeNull();

    // Preview on partB and confirm -> sends migrate with confirmMigration: true
    const startBtnB = [...container.querySelectorAll('button')].find(b => b.textContent === '切换到桌面共享')!;
    await act(async () => {
      startBtnB.click();
    });
    await flush();
    const confirmBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '确认切换到桌面共享')!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();

    const migrates = requests.filter(r => r.action === 'migrate');
    expect(migrates).toHaveLength(1);
    expect(migrates[0]).toMatchObject({
      action: 'migrate',
      partitionId: partB,
      confirmMigration: true,
    });

    await act(async () => root.unmount());
  });
});
