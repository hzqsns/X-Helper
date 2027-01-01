// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { ReferenceCardData } from '../../../../ipc/registry';
import { ReferenceCardView } from '../../../pages/reference-card/ReferenceCardView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeCard(cardId: string, postId: string, sourcePartitionId = 'part_01alice'): ReferenceCardData {
  return {
    cardId,
    sourcePartitionId,
    sourceDisplayHandle: 'alice',
    row: {
      partitionId: sourcePartitionId,
      postId,
      postUrl: `https://x.com/mori/status/${postId}`,
      authorHandle: 'mori',
      authorName: 'Mori',
      publishedDate: '2026-12-28',
      text: `Fixture ${postId}`,
      isExcerpt: false,
      externalLinks: [],
      matchedRepoKeys: [],
      memoryBadges: {},
      isSyntheticSample: false,
    },
  };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('ReferenceCardView card replacement & async save race isolation (P2-01)', () => {
  it('resets saved, cross-partition confirmation, and late in-flight save responses when replacing Card A with Card B', async () => {
    const cardA = makeCard('ref_1_999001', '999001');
    const cardB = makeCard('ref_2_999002', '999002');
    const savedCards: string[] = [];

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    // 1. Save Card A -> shows "已保存到 @alice", then re-render with same cardId (theme change) keeps saved state
    await act(async () => {
      root.render(
        <ReferenceCardView
          theme="light"
          card={cardA}
          currentDesktopPartitionId="part_01alice"
          onCopyText={async () => {}}
          onSaveCard={async id => {
            savedCards.push(id);
            return { ok: true, savedHandle: 'alice' };
          }}
          onCloseDestroy={async () => {}}
        />,
      );
    });

    const findSaveBtn = () =>
      [...container.querySelectorAll<HTMLButtonElement>('footer button')].find(
        b => b.textContent?.includes('保存收藏') || b.textContent?.includes('已保存到'),
      )!;

    await act(async () => {
      findSaveBtn().click();
    });
    expect(findSaveBtn().textContent).toContain('已保存到 @alice');
    expect(savedCards).toEqual(['ref_1_999001']);

    // Same cardId theme update must preserve saved state
    await act(async () => {
      root.render(
        <ReferenceCardView
          theme="dark"
          card={cardA}
          currentDesktopPartitionId="part_01alice"
          onCopyText={async () => {}}
          onSaveCard={async () => ({ ok: true })}
          onCloseDestroy={async () => {}}
        />,
      );
    });
    expect(findSaveBtn().textContent).toContain('已保存到 @alice');

    // 2. Pin Card B directly without closing window -> MUST NOT inherit "已保存到 @alice"!
    await act(async () => {
      root.render(
        <ReferenceCardView
          theme="dark"
          card={cardB}
          currentDesktopPartitionId="part_01alice"
          onCopyText={async () => {}}
          onSaveCard={async () => ({ ok: true })}
          onCloseDestroy={async () => {}}
        />,
      );
    });
    expect(container.textContent).toContain('Fixture 999002');
    expect(findSaveBtn().textContent).toContain('保存收藏');
    expect(findSaveBtn().textContent).not.toContain('已保存到');

    // 3. Open cross-partition confirmation on Card B, then replace with Card C -> confirmation banner disappears
    await act(async () => {
      root.render(
        <ReferenceCardView
          theme="dark"
          card={cardB}
          currentDesktopPartitionId="part_02work"
          onCopyText={async () => {}}
          onSaveCard={async () => ({ ok: true })}
          onCloseDestroy={async () => {}}
        />,
      );
    });
    await act(async () => {
      findSaveBtn().click();
    });
    expect(container.textContent).toContain('确认保存到 @alice');

    const cardC = makeCard('ref_3_999003', '999003');
    let resolveInFlightC!: (val: { ok: boolean; savedHandle?: string }) => void;
    await act(async () => {
      root.render(
        <ReferenceCardView
          theme="dark"
          card={cardC}
          currentDesktopPartitionId="part_01alice"
          onCopyText={async () => {}}
          onSaveCard={() =>
            new Promise(resolve => {
              resolveInFlightC = resolve;
            })
          }
          onCloseDestroy={async () => {}}
        />,
      );
    });
    expect(container.textContent).not.toContain('确认保存到 @alice');
    expect(findSaveBtn().textContent).toContain('保存收藏');

    // 4. Trigger in-flight save on Card C, switch to Card D before C resolves, then resolve C -> D stays unsaved!
    await act(async () => {
      findSaveBtn().click();
    });
    const cardD = makeCard('ref_4_999004', '999004');
    await act(async () => {
      root.render(
        <ReferenceCardView
          theme="dark"
          card={cardD}
          currentDesktopPartitionId="part_01alice"
          onCopyText={async () => {}}
          onSaveCard={async () => ({ ok: true })}
          onCloseDestroy={async () => {}}
        />,
      );
    });
    await act(async () => {
      resolveInFlightC({ ok: true, savedHandle: 'alice' });
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Fixture 999004');
    expect(findSaveBtn().textContent).toContain('保存收藏');
    expect(findSaveBtn().textContent).not.toContain('已保存到');

    // 5. When currentDesktopPartitionId is null (e.g. paired EXT_IDB before migration), delegates directly to main so main can report unmigrated/permission error or requiresConfirm
    await act(async () => {
      root.render(
        <ReferenceCardView
          theme="dark"
          card={cardD}
          currentDesktopPartitionId={null}
          onCopyText={async () => {}}
          onSaveCard={async () => ({ ok: false, error: '该账号尚未启用桌面本地共享存储' })}
          onCloseDestroy={async () => {}}
        />,
      );
    });
    await act(async () => {
      findSaveBtn().click();
    });
    expect(container.textContent).toContain('该账号尚未启用桌面本地共享存储');

    // 6. Short-link-only card renders readable [短链] row and data-xh-card-id attribute without blank body
    const shortOnlyCard: ReferenceCardData = {
      cardId: 'ref_5',
      sourcePartitionId: 'part_01alice',
      sourceDisplayHandle: 'alice',
      row: {
        partitionId: 'part_01alice',
        postId: '999005',
        postUrl: 'https://x.com/mori/status/999005',
        authorHandle: 'mori',
        authorName: 'Mori',
        publishedDate: '2026-12-28',
        text: '',
        isExcerpt: false,
        externalLinks: [{ url: 'https://t.co/shortOnlyCard', label: 't.co/shortOnlyCard', isShortLink: true }],
        matchedRepoKeys: [],
        memoryBadges: {},
        isSyntheticSample: false,
      },
    };
    const copiedTexts: string[] = [];
    await act(async () => {
      root.render(
        <ReferenceCardView
          theme="dark"
          card={shortOnlyCard}
          currentDesktopPartitionId="part_01alice"
          onCopyText={async text => {
            copiedTexts.push(text);
          }}
          onCloseDestroy={async () => {}}
        />,
      );
    });
    expect(container.querySelector('.xh-refcard')?.getAttribute('data-xh-card-id')).toBe('ref_5');
    expect(container.textContent).toContain('[短链]');
    expect(container.textContent).toContain('t.co/shortOnlyCard');
    const copyShortBtn = [...container.querySelectorAll<HTMLButtonElement>('.xh-wb-link-row button')][0]!;
    await act(async () => {
      copyShortBtn.click();
    });
    expect(copiedTexts).toEqual(['https://t.co/shortOnlyCard']);

    await act(async () => root.unmount());
  });
});

it('asks separately to restore a deleted save, cancels safely, and clears the offer on card replacement', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const calls: Array<[string, boolean | undefined, string | undefined]> = [];
  async function render(card: ReferenceCardData) {
    await act(async () => root.render(
      <ReferenceCardView theme="light" card={card} currentDesktopPartitionId="part_01alice"
        onCopyText={async () => {}} onCloseDestroy={async () => {}}
        onSaveCard={async (cardId, cross, token) => {
          calls.push([cardId, cross, token]);
          return token ? { ok: true } : { ok: false, restoreToken: 'desk_ref_' + calls.length };
        }} />,
    ));
  }
  const button = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('button')]
    .find(b => b.textContent?.trim() === name);
  const click = (name: string) => act(async () => button(name)!.click());
  await render(makeCard('ref_1', '4003'));
  await click('保存收藏');
  expect(container.textContent).toContain('这条本机收藏已删除');
  await click('取消');
  expect(calls).toHaveLength(1);
  await click('保存收藏');
  await render(makeCard('ref_2', '4004'));
  expect(button('重新保存到本机')).toBeUndefined();
  await click('保存收藏');
  await click('重新保存到本机');
  expect(calls.at(-1)).toEqual(['ref_2', false, 'desk_ref_3']);
  expect(button('已保存到 @alice')).toBeDefined();
  await act(async () => root.unmount());
});
