// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { PartitionSearchOutput, PartitionSummary } from '@xh/contracts';
import { LibraryPage } from '../../../pages/library/LibraryPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.replaceChildren();
});

describe('Desktop LibraryPage scoped bookmark vs timeline/footprint views (P2-02)', () => {
  it('requests scoped bookmark queries and never mixes pure timeline or footprint rows into My Bookmarks', async () => {
    const partitions: PartitionSummary[] = [
      {
        partitionId: 'part_01alice',
        displayHandle: 'alice',
        displayName: 'Alice',
        footprintState: 'active',
        dailyDigestEnabled: true,
      },
    ];
    const searchCalls: unknown[] = [];
    const search = vi.fn(
      async (input: {
        partitionId: string;
        query: string;
        querySeq: number;
        scope?: string;
        bookmarkFilter?: string;
      }): Promise<PartitionSearchOutput> => {
        searchCalls.push(input);
        return {
          status: 'ok',
          selectedPartition: partitions[0]!,
          normalizedRepoQuery: null,
          commands: [],
          dailyDigest: [],
          emptyReason: null,
          items: [
            {
              partitionId: 'part_01alice',
              postId: '50050',
              postUrl: 'https://x.com/alice/status/50050',
              authorHandle: 'alice',
              authorName: 'Alice',
              publishedDate: '2026-12-26',
              text: 'TimelineOnly 50050',
              isExcerpt: false,
              externalLinks: [{ url: 'https://github.com/example/pure-timeline', label: 'pure-timeline' }],
              matchedRepoKeys: ['example/pure-timeline'],
              memoryBadges: { selfTimelineMonth: '2026-12' },
              isSyntheticSample: false,
            },
            {
              partitionId: 'part_01alice',
              postId: '50000',
              postUrl: 'https://x.com/alice/status/50000',
              authorHandle: 'alice',
              authorName: 'Alice',
              publishedDate: '2026-12-26',
              text: 'OnlySaved 50000',
              isExcerpt: false,
              externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'electron/fuses' }],
              matchedRepoKeys: ['electron/fuses'],
              memoryBadges: {
                bookmarkStatus: 'unread',
                bookmarkSavedDate: '2026-12-26',
                selfTimelineMonth: '2026-12',
              },
              isSyntheticSample: false,
              saveId: 'save_50000',
            },
          ],
        };
      },
    );

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <LibraryPage
          category="bookmarks"
          prefs={{
            theme: 'light',
            shortcut: 'Alt+Shift+Space',
            shortcutRegistered: true,
            shortcutError: null,
            launchAtLogin: false,
            simulatedPairingState: 'unpaired_sample',
          }}
          partitions={partitions}
          records={[]}
          selectedPartitionId="part_01alice"
          storageStatus="ready"
          search={search}
          onSelectPartition={() => {}}
          onChangeTheme={async () => {}}
          onChangeShortcut={async () => ({ ok: true, activeShortcut: 'Alt+Shift+Space', rolledBack: false })}
          onToggleSimulatedPairing={async () => {}}
          onSummonPalette={async () => {}}
          onPinReferenceCard={async () => {}}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(searchCalls[0]).toMatchObject({
      partitionId: 'part_01alice',
      scope: 'bookmarks',
      bookmarkFilter: 'all',
    });
    const options = [...container.querySelectorAll('[role="option"]')];
    expect(options).toHaveLength(1);
    expect(container.textContent).toContain('当前显示 1 条');
    expect(options[0]?.textContent).toContain('OnlySaved 50000');
    expect(container.textContent).not.toContain('TimelineOnly 50050');

    // Switch to "外链" segment -> pure timeline link 50050 MUST STILL be excluded!
    const linksTab = [...container.querySelectorAll<HTMLButtonElement>('.xh-seg-item')].find(
      b => b.textContent === '外链',
    )!;
    await act(async () => {
      linksTab.click();
    });
    expect(linksTab.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      await Promise.resolve();
    });

    expect(searchCalls.at(-1)).toMatchObject({
      partitionId: 'part_01alice',
      scope: 'bookmarks',
      bookmarkFilter: 'links',
    });
    expect([...container.querySelectorAll('[role="option"]')]).toHaveLength(1);
    expect(container.textContent).not.toContain('TimelineOnly 50050');

    await act(async () => root.unmount());
  });
});

describe('desktop bookmark controls', () => {
  const partitionId = 'part_01alice';
  const partition: PartitionSummary = {
    partitionId, displayHandle: 'alice', displayName: 'Alice', footprintState: 'off', dailyDigestEnabled: false,
  };
  function result(status: 'read' | 'unread' | 'archived', saveId = 'save_10') {
    return {
      status: 'ok' as const,
      selectedPartition: partition,
      commands: [], dailyDigest: [], normalizedRepoQuery: null, emptyReason: null,
      sourceEpochSnapshot: { authorityEpoch: 4, clearEpoch: 1, footprintMutationRev: 0 },
      items: [{
        partitionId, postId: '10', saveId, authorName: 'Alice', authorHandle: 'alice',
        publishedDate: '2026-12-27', text: '收藏测试', isExcerpt: false,
        postUrl: 'https://x.com/alice/status/10', externalLinks: [], matchedRepoKeys: [],
        isSyntheticSample: false, memoryBadges: { bookmarkStatus: status, bookmarkSavedDate: '2027-01-01' },
      }],
    };
  }

  async function mount() {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const pin = vi.fn(async (): Promise<void> => {});
    const update = vi.fn(async (): Promise<{ ok: boolean; error?: string }> => ({ ok: true }));
    const remove = vi.fn(async (): Promise<{ ok: boolean; error?: string }> => ({ ok: true }));
    async function render(output: PartitionSearchOutput, demo = false) {
      await act(async () => {
        root.render(<LibraryPage
          prefs={{ theme: 'light', shortcut: 'Alt+Space', shortcutRegistered: true,
            shortcutError: null, launchAtLogin: false, simulatedPairingState: 'unpaired_sample' }}
          partitions={[partition]} records={[]} selectedPartitionId={partitionId}
          storageStatus={demo ? 'unmigrated_sample' : 'ready'}
          search={async () => output} onSelectPartition={() => {}} onChangeTheme={async () => {}}
          onChangeShortcut={async () => ({ ok: true, rolledBack: false })}
          onToggleSimulatedPairing={async () => {}} onSummonPalette={async () => {}}
          onPinReferenceCard={pin} onUpdateBookmarkStatus={update} onDeleteBookmark={remove}
        />);
      });
    }
    const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.trim() === label);
    const badge = () => container.querySelector('[data-testid="desktop-bookmark-status"]')?.textContent;
    return { pin, update, remove, render, button, badge, container, close: () => act(async () => root.unmount()) };
  }

  it('shows one author, plain post text and unambiguous links only', async () => {
    const page = await mount();
    const output = result('unread');
    await page.render({ ...output, items: [{
      ...output.items[0]!, memoryBadges: { ...output.items[0]!.memoryBadges, hasImageSnapshot: true },
      authorName: '@Alice', text: '<img src=x>\n第二段', isExcerpt: true,
      externalLinks: [
        { url: 'https://example.org/post', label: 'example' },
        { url: 'https://example.org/post', label: 'duplicate' },
        { url: 'https://alice@example.org/post', label: 'credentials' },
        { url: 'https://t.co/post', label: 'short' },
        { url: 'javascript:alert(1)', label: 'invalid' },
      ],
    }] });
    const detail = page.container.querySelector('article')!;
    expect(detail.querySelector('header')?.textContent?.match(/@alice/gi)).toHaveLength(1);
    expect(detail.querySelector('p')?.textContent).toBe('<img src=x>\n第二段');
    expect(detail.querySelector('img')).toBeNull();
    expect(detail.textContent).toContain('[节选]');
    expect(detail.textContent).toContain('含图片快照');
    expect([...detail.querySelectorAll('.xh-wb-link-url')].map(el => el.textContent)).toEqual(['https://example.org/post']);
    await page.render(result('unread', 'new_save'));
    expect(page.container.textContent).not.toContain('含图片快照');
    await page.render({ ...output, items: [] });
    expect(page.container.textContent).toContain('保存当前原帖');
    await page.close();
  });

  it('waits for pin confirmation, reports failure and drops stale replies after resaving', async () => {
    const page = await mount();
    await page.render(result('unread'));
    let finish!: () => void;
    page.pin.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const click = () => act(async () => page.button('置顶参考窗')!.click());
    await click();
    expect(page.container.textContent).not.toContain('已置顶');
    await page.render(result('unread', 'new_save'));
    await act(async () => finish());
    expect(page.container.textContent).not.toContain('已置顶');
    page.pin.mockRejectedValueOnce(Error('STALE_CONTEXT'));
    await click();
    expect(page.container.querySelector('[role=alert]')?.textContent).toContain('置顶失败');
    await click();
    expect(page.container.textContent).toContain('已置顶到临时参考卡');
    await page.close();
  });

  it('keeps the source status visible until a refreshed search confirms an explicit action', async () => {
    const page = await mount();
    for (const [before, label, action, status] of [
      ['unread', '未读', '归档', 'archived'],
      ['archived', '已归档', '标为已读', 'read'],
      ['read', '已读', '恢复未读', 'unread'],
      ['archived', '已归档', '恢复未读', 'unread'],
    ] as const) {
      await page.render(result(before));
      expect(page.badge()).toBe(label);
      expect(page.update).not.toHaveBeenCalled();
      await act(async () => {
        const button = page.button(action)!;
        button.click();
        button.click();
      });
      expect(page.update).toHaveBeenCalledExactlyOnceWith({
        partitionId, authorityEpoch: 4, saveId: 'save_10', postId: '10', status, expectedStatus: before,
      });
      expect(page.badge()).toBe(label);
      page.update.mockClear();
    }
    await page.close();
  });

  it('reports failed or uncertain writes without changing the badge and ignores late replies after resave', async () => {
    const page = await mount();
    await page.render(result('unread'));
    page.update.mockResolvedValueOnce({ ok: false, error: '收藏已变化' });
    await act(async () => page.button('归档')!.click());
    expect(page.container.querySelector('[role="alert"]')?.textContent).toBe('收藏已变化');
    expect(page.badge()).toBe('未读');
    await act(async () => page.button('置顶参考窗')!.click());
    expect(page.container.textContent).toContain('已置顶到临时参考卡');
    expect(page.container.textContent).toContain('收藏已变化');
    page.update.mockRejectedValueOnce(Error('offline'));
    await act(async () => page.button('标为已读')!.click());
    expect(page.container.querySelector('[role="alert"]')?.textContent).toContain('待核对');
    expect(page.badge()).toBe('未读');
    let finish!: (value: {ok: boolean; error: string}) => void;
    page.update.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => page.button('归档')!.click());
    expect(page.button('标为已读')?.disabled).toBe(true);
    await page.render(result('unread', 'new_save'));
    await act(async () => finish({ ok: false, error: '旧回执' }));
    expect(page.container.textContent).not.toContain('旧回执');
    expect(page.button('标为已读')?.disabled).toBe(false);
    await page.close();
  });

  it('confirms the precise delete target once and waits for authoritative results to remove the row', async () => {
    const page = await mount();
    await page.render(result('archived'));
    await act(async () => page.button('删除收藏')!.click());
    expect(page.container.querySelector('[aria-label="确认删除收藏"]')?.textContent).toContain('X 上的书签不受影响');
    await act(async () => page.button('取消')!.click());
    expect(page.remove).not.toHaveBeenCalled();
    await act(async () => page.button('删除收藏')!.click());
    await act(async () => {
      const button = page.button('确认删除')!;
      button.click();
      button.click();
    });
    expect(page.remove).toHaveBeenCalledExactlyOnceWith({
      partitionId, postId: '10', saveId: 'save_10', authorityEpoch: 4, expectedStatus: 'archived',
    });
    expect(page.badge()).toBe('已归档');
    await page.render({ ...result('archived'), items: [] });
    expect(page.badge()).toBeUndefined();
    await page.close();
  });

  it('discards confirmation after a status or generation change and never hides a failed delete', async () => {
    const page = await mount();
    await page.render(result('unread'));
    await act(async () => page.button('删除收藏')!.click());
    await page.render(result('read'));
    expect(page.button('确认删除')).toBeUndefined();
    await act(async () => page.button('删除收藏')!.click());
    await page.render(result('read', 'new_save'));
    expect(page.button('确认删除')).toBeUndefined();
    expect(page.remove).not.toHaveBeenCalled();
    page.remove.mockResolvedValueOnce({ ok: false, error: '收藏已变化' });
    await act(async () => page.button('删除收藏')!.click());
    await act(async () => page.button('确认删除')!.click());
    expect(page.container.querySelector('[role="alert"]')?.textContent).toBe('收藏已变化');
    expect(page.badge()).toBe('已读');
    await page.close();
  });

  it('exposes no action for missing save generations, unverified epochs or demo data', async () => {
    const page = await mount();
    await page.render(result('unread', ''));
    expect(page.button('归档')).toBeUndefined();
    const noEpoch = result('read');
    noEpoch.sourceEpochSnapshot.authorityEpoch = 0;
    await page.render(noEpoch);
    expect(page.button('恢复未读')).toBeUndefined();
    await page.render(result('unread'), true);
    expect(page.button('标为已读')).toBeUndefined();
    expect(page.button('删除收藏')).toBeUndefined();
    const synthetic = result('read');
    synthetic.items[0]!.isSyntheticSample = true;
    await page.render(synthetic);
    expect(page.button('删除收藏')).toBeUndefined();
    const other = result('read');
    other.items[0]!.partitionId = 'part_02alice';
    await page.render(other);
    expect(page.container.textContent).not.toContain('收藏测试');
    expect(page.button('置顶参考窗')).toBeUndefined();
    expect(page.button('删除收藏')).toBeUndefined();
    expect(page.remove).not.toHaveBeenCalled();
    expect(page.update).not.toHaveBeenCalled();
    await page.close();
  });
});
