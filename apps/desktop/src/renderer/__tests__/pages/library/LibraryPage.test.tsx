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
    expect(options[0]?.textContent).toContain('OnlySaved 50000');
    expect(container.textContent).not.toContain('TimelineOnly 50050');

    // Switch to "外链" segment -> pure timeline link 50050 MUST STILL be excluded!
    const linksTab = [...container.querySelectorAll<HTMLButtonElement>('.xh-seg-item')].find(
      b => b.textContent === '外链',
    )!;
    await act(async () => {
      linksTab.click();
    });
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
