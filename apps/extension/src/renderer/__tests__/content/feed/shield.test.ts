// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindFeed } from '../../../content/feed/home';
import { createFilter } from '@xh/domain';
import type { Settings } from '@xh/domain';
import type { PatchPersonalResult } from '../../../../messaging/registry';

const tabs =
  '<nav role="tablist">' +
  '<button role="tab" aria-selected="true">为你推荐</button>' +
  '<button role="tab" aria-selected="false">正在关注</button>' +
  '</nav>';

const postCell = (id: string, author: string, relation: 'follow' | 'unfollow' | '' = '', repost = false) => `
  <div data-testid="cellInnerDiv" id="cell-${id}" style="display:flex">
    ${repost ? '<span data-testid="socialContext">好友已转帖</span>' : ''}
    <article data-testid="tweet" tabindex="0" id="art-${id}">
      <div data-testid="User-Name"><a href="/${author}/status/${id}">@${author} <time>1h</time></a></div>
      <div>正文 ${id}</div>
      ${relation ? `<button data-testid="${id}-${relation}" aria-label="${relation === 'follow' ? 'Follow' : 'Unfollow'} @${author}"></button>` : ''}
    </article>
  </div>`;

describe('on-post shield manual hide & personal list actions', () => {
  let column: HTMLElement;
  let stop: (() => void) | undefined;

  beforeEach(() => {
    document.body.innerHTML = '<a data-testid="AppTabBar_Profile_Link" href="/mori"></a>';
    column = document.createElement('main');
    document.body.append(column);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    document.body.replaceChildren();
  });

  it('hides followed, unknown, repost, and Following-tab posts immediately on manual click and supports 5s toast undo & popup clearManual', async () => {
    const settings: Settings = { enabled: false, blocked: [], allowed: ['friend'] };
    column.innerHTML =
      tabs +
      postCell('101', 'friend', 'unfollow') +
      postCell('102', 'stranger', '') +
      postCell('103', 'viral', 'follow', true);

    const feed = bindFeed(column, createFilter('mori', settings), {
      shield: {
        getViewer: () => 'mori',
        getSettings: () => settings,
        patchPersonal: vi.fn(),
      },
    });
    stop = feed.stop;

    // Shields mount on all outer articles (and never inside nested quotes)
    expect(column.querySelectorAll('x-helper-shield')).toHaveLength(3);

    // Click shield on followed + whitelisted @friend post -> click "隐藏这条"
    const shield1 = column.querySelector('#art-101 x-helper-shield')!;
    shield1.shadowRoot!.querySelector('button')!.click();
    const overlay = document.querySelector('x-helper-overlay')!;
    const hideBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="hide-post"]')!;
    expect(hideBtn.textContent).toContain('隐藏这条');
    hideBtn.click();

    // Instant 0ms disappearance even though @friend is both followed AND whitelisted!
    const cell1 = column.querySelector<HTMLElement>('#cell-101')!;
    expect(cell1.style.display).toBe('none');
    expect(feed.control('status')).toEqual({ showing: false, count: 1, manualCount: 1 });

    // Click 5s Toast "撤销" -> immediately restored!
    const undoBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="undo"]')!;
    expect(undoBtn).not.toBeNull();
    undoBtn.click();
    expect(cell1.style.display).toBe('flex');
    expect(feed.control('status')).toEqual({ showing: false, count: 0 });

    // Switch to "正在关注" tab -> manual single-post hide STILL works on reposts!
    const [forYouTab, followingTab] = column.querySelectorAll('[role="tab"]');
    forYouTab!.setAttribute('aria-selected', 'false');
    followingTab!.setAttribute('aria-selected', 'true');
    await vi.waitFor(() => expect(feed.control('status')).toBeNull());

    const shield3 = column.querySelector('#art-103 x-helper-shield')!;
    shield3.shadowRoot!.querySelector('button')!.click();
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="hide-post"]')!.click();
    const cell3 = column.querySelector<HTMLElement>('#cell-103')!;
    expect(cell3.style.display).toBe('none');
    expect(feed.control('status')).toEqual({ showing: false, count: 1, manualCount: 1 });

    // Popup `clearManual` restores manual hides
    expect(feed.control('clearManual')).toEqual({ showing: false, count: 0 });
    expect(cell3.style.display).toBe('flex');
  });

  it('shows honest protection toast when adding a followed author to personal filter and supports 1-click undo', async () => {
    let settings: Settings = { enabled: true, blocked: [], allowed: [] };
    column.innerHTML = tabs + postCell('201', 'friend', 'unfollow');

    const patchPersonal = vi.fn(async (req): Promise<PatchPersonalResult> => {
      if (req.op === 'add_block') {
        settings = { enabled: true, blocked: ['friend'], allowed: [] };
        return {
          ok: true,
          settings,
          snapshot: { wasBlocked: false, wasAllowed: false, wasEnabled: true, autoEnabled: false },
          protectedReason: 'following',
        };
      }
      settings = { enabled: true, blocked: [], allowed: [] };
      return {
        ok: true,
        settings,
        snapshot: { wasBlocked: true, wasAllowed: false, wasEnabled: true, autoEnabled: false },
        protectedReason: null,
      };
    });

    const feed = bindFeed(column, createFilter('mori', settings), {
      shield: {
        getViewer: () => 'mori',
        getSettings: () => settings,
        patchPersonal,
      },
    });
    stop = feed.stop;

    column.querySelector('#art-201 x-helper-shield')!.shadowRoot!.querySelector('button')!.click();
    const overlay = document.querySelector('x-helper-overlay')!;
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-block"]')!.click();

    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toContain('因已关注保留显示'),
    );
    expect(column.querySelector<HTMLElement>('#cell-201')!.style.display).toBe('flex');

    // Undo restores personal blocklist
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="undo"]')!.click();
    await vi.waitFor(() => expect(patchPersonal).toHaveBeenCalledTimes(2));
    expect(patchPersonal.mock.calls[1]?.[0]).toMatchObject({ op: 'restore_handle', handle: 'friend' });
  });

  it('keeps unknown-relation post visible with honest protection toast when added to personal filter, while manual single-post hide still hides it (AC-F01-07)', async () => {
    let settings: Settings = { enabled: true, blocked: [], allowed: [] };
    column.innerHTML = tabs + postCell('301', 'stranger', '');

    const patchPersonal = vi.fn(async (req): Promise<PatchPersonalResult> => {
      if (req.op === 'add_block') {
        settings = { enabled: true, blocked: ['stranger'], allowed: [] };
        return {
          ok: true,
          settings,
          snapshot: { wasBlocked: false, wasAllowed: false, wasEnabled: true, autoEnabled: false },
          protectedReason: 'unknown',
        };
      }
      settings = { enabled: true, blocked: [], allowed: [] };
      return {
        ok: true,
        settings,
        snapshot: { wasBlocked: true, wasAllowed: false, wasEnabled: true, autoEnabled: false },
        protectedReason: null,
      };
    });

    const feed = bindFeed(column, createFilter('mori', settings), {
      shield: {
        getViewer: () => 'mori',
        getSettings: () => settings,
        patchPersonal,
      },
    });
    stop = feed.stop;

    column.querySelector('#art-301 x-helper-shield')!.shadowRoot!.querySelector('button')!.click();
    const overlay = document.querySelector('x-helper-overlay')!;
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-block"]')!.click();

    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toContain('关注关系未确认'),
    );
    feed.updateRules(createFilter('mori', settings));
    const cell301 = column.querySelector<HTMLElement>('#cell-301')!;
    // Conservative protection: unknown-relation card stays visible after adding to personal list!
    expect(cell301.style.display).toBe('flex');

    // Manual "隐藏这条" on the same unknown-relation post immediately hides it!
    column.querySelector('#art-301 x-helper-shield')!.shadowRoot!.querySelector('button')!.click();
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="hide-post"]')!.click();
    expect(cell301.style.display).toBe('none');
  });
});
