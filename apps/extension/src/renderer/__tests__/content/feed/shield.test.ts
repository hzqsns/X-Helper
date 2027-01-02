// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindFeed } from '../../../content/feed/home';
import { createFilter } from '@xh/domain';
import type { Settings } from '@xh/domain';
import { readDisplayedRefPost } from '../../../content/feed/displayed-post';
import type {
  PatchPersonalRequest,
  PatchPersonalResult,
  SendRefCardRequest,
  SendRefCardResult,
} from '../../../../messaging/registry';

const tabs =
  '<nav role="tablist">' +
  '<button role="tab" aria-selected="true">为你推荐</button>' +
  '<button role="tab" aria-selected="false">正在关注</button>' +
  '</nav>';

const postCell = (
  id: string,
  author: string,
  relation: 'follow' | 'unfollow' | '' = '',
  repost = false,
  extraControl = '',
) => `
  <div data-testid="cellInnerDiv" id="cell-${id}" style="display:flex">
    ${repost ? '<span data-testid="socialContext">好友已转帖</span>' : ''}
    <article data-testid="tweet" tabindex="0" id="art-${id}">
      <div data-testid="User-Name"><a href="/${author}/status/${id}">@${author} <time>1h</time></a></div>
      <div>正文 ${id}</div>
      ${relation ? `<button data-testid="${id}-${relation}" aria-label="${relation === 'follow' ? 'Follow' : 'Unfollow'} @${author}"></button>` : ''}
      ${extraControl}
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
        isUserAction: () => true,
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

    // Switch to "正在关注" tab -> manual single-post hide STILL works on reposts, and toggle-mute is NOT shown!
    const [forYouTab, followingTab] = column.querySelectorAll('[role="tab"]');
    forYouTab!.setAttribute('aria-selected', 'false');
    followingTab!.setAttribute('aria-selected', 'true');
    await vi.waitFor(() => expect(feed.control('status')).toBeNull());

    const shield3 = column.querySelector('#art-103 x-helper-shield')!;
    shield3.shadowRoot!.querySelector('button')!.click();
    expect(overlay.shadowRoot!.querySelector('[data-action="toggle-mute"]')).toBeNull();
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
          snapshot: { undoId: 'u1', wasBlocked: false, wasAllowed: false, wasEnabled: true, autoEnabled: false },
          protectedReason: 'following',
        };
      }
      settings = { enabled: true, blocked: [], allowed: [] };
      return {
        ok: true,
        settings,
        snapshot: { undoId: 'u2', wasBlocked: true, wasAllowed: false, wasEnabled: true, autoEnabled: false },
        protectedReason: null,
      };
    });

    const feed = bindFeed(column, createFilter('mori', settings), {
      shield: {
        isUserAction: () => true,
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
          snapshot: { undoId: 'u1', wasBlocked: false, wasAllowed: false, wasEnabled: true, autoEnabled: false },
          protectedReason: 'unknown',
        };
      }
      settings = { enabled: true, blocked: [], allowed: [] };
      return {
        ok: true,
        settings,
        snapshot: { undoId: 'u2', wasBlocked: true, wasAllowed: false, wasEnabled: true, autoEnabled: false },
        protectedReason: null,
      };
    });

    const feed = bindFeed(column, createFilter('mori', settings), {
      shield: {
        isUserAction: () => true,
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

  it('requires secondary inline confirmation for For-You explicit mute, collapses unknown-relation post on confirm, prevents duplicate clicks, and supports remove & 5s undo', async () => {
    let settings: Settings = { enabled: false, blocked: [], allowed: [] };
    column.innerHTML = tabs + postCell('401', 'noisy', '');

    let resolveAdd!: (res: PatchPersonalResult) => void;
    const patchPersonal = vi.fn(
      (req: Omit<PatchPersonalRequest, 'type'>): Promise<PatchPersonalResult> => {
        if (req.op === 'add_mute') {
          return new Promise(resolve => {
            resolveAdd = resolve;
          });
        }
        if (req.op === 'restore_handle') {
          settings = { enabled: false, blocked: [], allowed: [] };
          return Promise.resolve({
            ok: true,
            settings,
            snapshot: { undoId: 'u-restored', wasBlocked: false, wasAllowed: false, wasEnabled: false, autoEnabled: false },
            protectedReason: null,
          });
        }
        if (req.op === 'remove_mute') {
          settings = { enabled: true, blocked: [], allowed: [] };
          return Promise.resolve({
            ok: true,
            settings,
            snapshot: { undoId: 'u-removed', wasBlocked: false, wasAllowed: false, wasEnabled: true, autoEnabled: false },
            protectedReason: null,
          });
        }
        throw new Error('Unexpected op: ' + req.op);
      },
    );

    const feed = bindFeed(column, createFilter('mori', settings), {
      shield: {
        isUserAction: () => true,
        getViewer: () => 'mori',
        getSettings: () => settings,
        patchPersonal,
      },
    });
    stop = feed.stop;

    const trigger = column.querySelector('#art-401 x-helper-shield')!.shadowRoot!.querySelector('button')!;
    trigger.click();
    const overlay = document.querySelector('x-helper-overlay')!;

    const muteBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!;
    expect(muteBtn).not.toBeNull();
    expect(muteBtn.disabled).toBe(false);
    expect(muteBtn.textContent).toContain('在推荐页自动收起 @noisy');

    // Step 1: clicking toggle-mute replaces popover body with inline secondary confirmation without calling patchPersonal
    muteBtn.click();
    expect(patchPersonal).not.toHaveBeenCalled();
    expect(overlay.shadowRoot!.querySelector('[data-action="toggle-mute"]')).toBeNull();

    const pop = overlay.shadowRoot!.querySelector('.popover')!;
    expect(pop.textContent).toContain('已关注');
    expect(pop.textContent).toContain('未提供关注证据');
    expect(pop.textContent).toContain('用户名匹配');
    expect(pop.textContent).toContain('确认已关注');
    expect(pop.textContent).toContain('不操作 X');

    // Cancel aborts cleanly without RPC
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="cancel-mute"]')!.click();
    expect(overlay.shadowRoot!.querySelector('.popover')).toBeNull();
    expect(patchPersonal).not.toHaveBeenCalled();

    // Step 2: reopen, click toggle-mute, then double-click confirm-mute -> sends exactly ONE add_mute with confirmed:true
    trigger.click();
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!.click();
    const confirmBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="confirm-mute"]')!;
    expect(confirmBtn).not.toBeNull();
    confirmBtn.click();
    confirmBtn.click();
    expect(patchPersonal).toHaveBeenCalledTimes(1);
    expect(patchPersonal.mock.calls[0]?.[0]).toEqual({
      viewer: 'mori',
      op: 'add_mute',
      handle: 'noisy',
      postId: '401',
      confirmed: true,
    });

    // While in-flight, reopening shield disables personal mutation buttons to prevent duplicate submission
    trigger.click();
    expect(overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!.disabled).toBe(true);
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!.click();
    expect(patchPersonal).toHaveBeenCalledTimes(1);
    trigger.click(); // close popover

    // Resolve add_mute with protectedReason: 'unknown' -> rule applies and collapses the buttonless For-You post!
    settings = { enabled: true, blocked: [], allowed: [], forYouMuted: ['noisy'] };
    resolveAdd({
      ok: true,
      settings,
      snapshot: { undoId: 'u-added', wasBlocked: false, wasAllowed: false, wasEnabled: false, autoEnabled: true },
      protectedReason: 'unknown',
    });

    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toBe('已在推荐页自动收起 @noisy'),
    );
    feed.updateRules(createFilter('mori', settings));
    const cell401 = column.querySelector<HTMLElement>('#cell-401')!;
    expect(cell401.style.display).toBe('none');

    // Temporarily reveal feed to inspect shield remove_mute ("取消自动收起 @noisy")
    feed.control('show');
    expect(cell401.style.display).toBe('flex');
    trigger.click();
    const unmuteBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!;
    expect(unmuteBtn.disabled).toBe(false);
    expect(unmuteBtn.textContent).toContain('取消自动收起 @noisy');
    unmuteBtn.click();

    await vi.waitFor(() => expect(patchPersonal).toHaveBeenCalledTimes(2));
    expect(patchPersonal.mock.calls[1]?.[0]).toEqual({
      viewer: 'mori',
      op: 'remove_mute',
      handle: 'noisy',
      postId: '401',
    });
    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toBe('已取消自动收起 @noisy'),
    );

    // Undo via 5s Toast calls restore_handle with snapshot (and blocks duplicate undo clicks)
    const undoBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="undo"]')!;
    undoBtn.click();
    undoBtn.click();
    await vi.waitFor(() => expect(patchPersonal).toHaveBeenCalledTimes(3));
    expect(patchPersonal.mock.calls[2]?.[0]).toEqual({
      viewer: 'mori',
      op: 'restore_handle',
      handle: 'noisy',
      restore: { undoId: 'u-removed', wasBlocked: false, wasAllowed: false, wasEnabled: true, autoEnabled: false },
    });
  });

  it('disallows adding For-You mute for self, whitelist, confirmed following, and reposts, while allowing removal when already muted and hiding toggle-mute off For-You', async () => {
    let settings: Settings = {
      enabled: true,
      blocked: [],
      allowed: ['whitelisted'],
      forYouMuted: [],
    };
    column.innerHTML =
      tabs +
      postCell('501', 'mori', '') +
      postCell('502', 'whitelisted', '') +
      postCell('503', 'followed', 'unfollow') +
      postCell('504', 'reposter', '', true) +
      postCell('505', 'cachedfollow', '');

    const patchPersonal = vi.fn(async (req: Omit<PatchPersonalRequest, 'type'>): Promise<PatchPersonalResult> => {
      if (req.op === 'remove_mute') {
        settings = {
          ...settings,
          forYouMuted: (settings.forYouMuted ?? []).filter(h => h !== req.handle),
        };
      }
      return {
        ok: true,
        settings,
        snapshot: { undoId: 'u-rm', wasBlocked: false, wasAllowed: false, wasEnabled: true, autoEnabled: false },
        protectedReason: null,
      };
    });

    const knownFollowing = new Set<string>(['cachedfollow']);
    const feed = bindFeed(column, createFilter('mori', settings), {
      following: knownFollowing,
      shield: {
        isUserAction: () => true,
        getViewer: () => 'mori',
        getSettings: () => settings,
        patchPersonal,
      },
    });
    stop = feed.stop;

    // 1. Self (@mori): no toggle-mute button when not muted
    column.querySelector('#art-501 x-helper-shield')!.shadowRoot!.querySelector('button')!.click();
    const overlay = document.querySelector('x-helper-overlay')!;
    expect(overlay.shadowRoot!.querySelector('[data-action="toggle-mute"]')).toBeNull();

    // 2. Whitelisted (@whitelisted): toggle-mute is disabled
    column.querySelector('#art-502 x-helper-shield')!.shadowRoot!.querySelector('button')!.click();
    const wlMute = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!;
    expect(wlMute.disabled).toBe(true);
    wlMute.click();
    expect(overlay.shadowRoot!.querySelector('[data-action="confirm-mute"]')).toBeNull();

    // 3. Confirmed following via card button (@followed): toggle-mute is disabled
    column.querySelector('#art-503 x-helper-shield')!.shadowRoot!.querySelector('button')!.click();
    const flwMute = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!;
    expect(flwMute.disabled).toBe(true);

    // 4. Repost (@reposter): toggle-mute is disabled
    column.querySelector('#art-504 x-helper-shield')!.shadowRoot!.querySelector('button')!.click();
    const rpMute = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!;
    expect(rpMute.disabled).toBe(true);

    // 5. Positively known following from session set (@cachedfollow, no button on card): toggle-mute is disabled!
    column.querySelector('#art-505 x-helper-shield')!.shadowRoot!.querySelector('button')!.click();
    const cachedMute = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!;
    expect(cachedMute.disabled).toBe(true);
    expect(patchPersonal).not.toHaveBeenCalled();

    // Now when those authors ALREADY exist in forYouMuted, removal IS allowed on all of them in For-You!
    settings = {
      ...settings,
      forYouMuted: ['mori', 'whitelisted', 'followed', 'reposter'],
    };
    feed.updateRules(createFilter('mori', settings));

    for (const [id, handle] of [
      ['501', 'mori'],
      ['502', 'whitelisted'],
      ['503', 'followed'],
      ['504', 'reposter'],
    ] as const) {
      column.querySelector(`#art-${id} x-helper-shield`)!.shadowRoot!.querySelector('button')!.click();
      const rmBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!;
      expect(rmBtn).not.toBeNull();
      expect(rmBtn.disabled).toBe(false);
      expect(rmBtn.textContent).toContain(`取消自动收起 @${handle}`);
      rmBtn.click();
      await vi.waitFor(() =>
        expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toBe(`已取消自动收起 @${handle}`),
      );
    }
    expect(patchPersonal).toHaveBeenCalledTimes(4);
    expect(patchPersonal.mock.calls.map(c => c[0].handle)).toEqual(['mori', 'whitelisted', 'followed', 'reposter']);

    // Switch to "正在关注" tab: even when an author is in forYouMuted, toggle-mute is hidden off For-You
    settings = { ...settings, forYouMuted: ['followed'] };
    const [forYouTab, followingTab] = column.querySelectorAll('[role="tab"]');
    forYouTab!.setAttribute('aria-selected', 'false');
    followingTab!.setAttribute('aria-selected', 'true');
    await vi.waitFor(() => expect(feed.control('status')).toBeNull());

    column.querySelector('#art-503 x-helper-shield')!.shadowRoot!.querySelector('button')!.click();
    expect(overlay.shadowRoot!.querySelector('[data-action="toggle-mute"]')).toBeNull();
  });

  it('handles keyboard focus, Escape dismissal, account/post context switch, ambiguous clues, and backend errors honestly', async () => {
    const settings: Settings = { enabled: true, blocked: [], allowed: [] };
    column.innerHTML =
      tabs +
      postCell('601', 'target', '') +
      postCell(
        '602',
        'conflict',
        'follow',
        false,
        '<button data-testid="602-unfollow" aria-label="Unfollow @conflict"></button>',
      );

    const nextResult: PatchPersonalResult = {
      ok: false, code: 'STALE_CONTEXT', error: '此帖已受保护或推荐流已变化，未添加规则。',
    };
    const patchPersonal = vi.fn(async (): Promise<PatchPersonalResult> => nextResult);

    const feed = bindFeed(column, createFilter('mori', settings), {
      shield: {
        isUserAction: () => true,
        getViewer: () => 'mori',
        getSettings: () => settings,
        patchPersonal,
      },
    });
    stop = feed.stop;

    const trigger601 = column.querySelector('#art-601 x-helper-shield')!.shadowRoot!.querySelector('button')!;
    // Keyboard activation (detail === 0) focuses first menu item and isolates arrow keys from X page shortcuts
    const leakedKeys: string[] = [];
    const onDocKey = (e: KeyboardEvent) => leakedKeys.push(e.key);
    document.addEventListener('keydown', onDocKey);
    try {
      trigger601.focus();
      trigger601.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
      const overlay = document.querySelector('x-helper-overlay')!;
      const hideBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="hide-post"]')!;
      expect(overlay.shadowRoot!.activeElement).toBe(hideBtn);

      // ArrowDown steps through send-ref-card and then toggle-mute without leaking keydown to document bubble listeners
      const pop = overlay.shadowRoot!.querySelector<HTMLElement>('.popover')!;
      pop.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, composed: true }));
      const sendRefBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="send-ref-card"]')!;
      expect(overlay.shadowRoot!.activeElement).toBe(sendRefBtn);
      pop.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, composed: true }));
      const muteBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!;
      expect(overlay.shadowRoot!.activeElement).toBe(muteBtn);
      expect(leakedKeys).toEqual([]);

      // Enter confirmation via keyboard -> focus moves inside dialog to cancel-mute, Tab moves to confirm-mute
      muteBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
      const cancelBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="cancel-mute"]')!;
      const confirmBtn = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="confirm-mute"]')!;
      expect(overlay.shadowRoot!.activeElement).toBe(cancelBtn);
      pop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, composed: true }));
      expect(overlay.shadowRoot!.activeElement).toBe(confirmBtn);

      // Escape inside confirmation closes popover and restores focus to shield trigger button!
      pop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
      expect(overlay.shadowRoot!.querySelector('.popover')).toBeNull();
      expect(trigger601.getAttribute('aria-expanded')).toBe('false');
      expect(column.querySelector('#art-601 x-helper-shield')!.shadowRoot!.activeElement).toBe(trigger601);
      expect(patchPersonal).not.toHaveBeenCalled();

      // Account switch while confirmation is open blocks submission
      trigger601.click();
      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!.click();
      document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')!.setAttribute('href', '/other');
      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="confirm-mute"]')!.click();
      expect(patchPersonal).not.toHaveBeenCalled();
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toContain('上下文已变化');

      // Restore viewer; post recycled to another postId while confirmation is open -> closes or blocks submission
      document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')!.setAttribute('href', '/mori');
      trigger601.click();
      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!.click();
      const confirmBeforeRecycle = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="confirm-mute"]')!;
      column.querySelector('#art-601 a')!.setAttribute('href', '/target/status/999');
      confirmBeforeRecycle.click();
      expect(patchPersonal).not.toHaveBeenCalled();

      // An ambiguous control is not an absent control. Do not offer confirmation.
      const trigger602 = column.querySelector('#art-602 x-helper-shield')!.shadowRoot!.querySelector('button')!;
      trigger602.click();
      const blocked = overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!;
      expect(blocked.disabled).toBe(true);
      expect(blocked.textContent).toContain('关注线索冲突');
      expect(patchPersonal).not.toHaveBeenCalled();

      // Backend rejection for a different, visually eligible card.
      trigger601.click();
      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!.click();
      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="confirm-mute"]')!.click();
      await vi.waitFor(() =>
        expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toBe(
          '此帖已受保护或推荐流已变化，未添加规则。',
        ),
      );
      expect(overlay.shadowRoot!.querySelector('[data-action="undo"]')).toBeNull();
    } finally {
      document.removeEventListener('keydown', onDocKey);
    }
  });

  it('blocks late protection clues before confirm-mute, repositions within viewport, recovers from rejected RPC, and auto-expires 5s undo toast', async () => {
    vi.useFakeTimers();
    try {
      const settings: Settings = { enabled: true, blocked: [], allowed: [] };
      column.innerHTML = tabs + postCell('701', 'lateclue', '');

      let shouldReject = true;
      const patchPersonal = vi.fn(async (): Promise<PatchPersonalResult> => {
        if (shouldReject) throw new Error('network error');
        return {
          ok: true,
          settings: { enabled: true, blocked: [], allowed: [], forYouMuted: ['lateclue'] },
          snapshot: { undoId: 'u-701', wasBlocked: false, wasAllowed: false, wasEnabled: true, autoEnabled: false },
          protectedReason: 'unknown',
        };
      });

      const feed = bindFeed(column, createFilter('mori', settings), {
        shield: {
          isUserAction: () => true,
          getViewer: () => 'mori',
          getSettings: () => settings,
          patchPersonal,
          undoTimeoutMs: 5000,
        },
      });
      stop = feed.stop;

      const trigger = column.querySelector('#art-701 x-helper-shield')!.shadowRoot!.querySelector('button')!;
      // Near bottom-right viewport edge: confirmation reposition keeps popover inside [8, vw/vh - 8]
      Object.defineProperty(window, 'innerWidth', { value: 360, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: 420, configurable: true });
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        x: 330,
        y: 380,
        left: 330,
        right: 350,
        top: 380,
        bottom: 400,
        width: 20,
        height: 20,
        toJSON: () => ({}),
      });

      trigger.click();
      const overlay = document.querySelector('x-helper-overlay')!;
      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!.click();
      const pop = overlay.shadowRoot!.querySelector<HTMLElement>('.popover')!;
      expect(Number.parseInt(pop.style.left, 10)).toBeGreaterThanOrEqual(8);
      expect(Number.parseInt(pop.style.top, 10)).toBeGreaterThanOrEqual(8);

      // Late repost marker arrives BEFORE confirm-mute is clicked -> aborts without calling add_mute
      const cell = column.querySelector('#cell-701')!;
      const repostBadge = document.createElement('span');
      repostBadge.setAttribute('data-testid', 'socialContext');
      repostBadge.textContent = '好友已转帖';
      cell.prepend(repostBadge);

      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="confirm-mute"]')!.click();
      expect(patchPersonal).not.toHaveBeenCalled();
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toContain('转发保护');

      // Remove late repost marker; test rejected RPC recovery followed by successful retry & 5s toast auto-dismiss
      repostBadge.remove();
      trigger.click();
      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!.click();
      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="confirm-mute"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(patchPersonal).toHaveBeenCalledTimes(1);
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toContain('请重试');

      // Lock was released after error -> retry succeeds and undo toast disappears after 5000ms
      shouldReject = false;
      trigger.click();
      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!.click();
      overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="confirm-mute"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(patchPersonal).toHaveBeenCalledTimes(2);
      expect(overlay.shadowRoot!.querySelector('[data-action="undo"]')).not.toBeNull();

      vi.advanceTimersByTime(4999);
      expect(overlay.shadowRoot!.querySelector('.toast')).not.toBeNull();
      vi.advanceTimersByTime(1);
      expect(overlay.shadowRoot!.querySelector('.toast')).toBeNull();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('sends outer displayed post to desktop reference card, reuses same reqId on timeout retry, opens distinct reqId on fresh send, and handles offline/multi-partition/account-switch (DT-01)', async () => {
    const settings: Settings = { enabled: false, blocked: [], allowed: [] };
    history.replaceState({}, '', '/home');
    column.innerHTML =
      tabs +
      `
      <div data-testid="cellInnerDiv" id="cell-401" style="display:flex">
        <article data-testid="tweet" tabindex="0" id="art-401">
          <div data-testid="User-Name"><span>林默</span><a href="/linmo_dev/status/401">@linmo_dev <time datetime="2026-12-28T10:00:00Z">2h</time></a></div>
          <div data-testid="tweetText">外层正文 <span hidden>隐藏片段</span> <a href="https://github.com/electron/fuses">electron/fuses</a></div>
          <button data-testid="tweet-text-show-more-link" type="button">显示更多</button>
          <div data-testid="quoteTweet">
            <div data-testid="User-Name"><a href="/quoted/status/999">@quoted <time>5h</time></a></div>
            <div data-testid="tweetText">被引用正文 <a href="https://github.com/evil/quote">evil/quote</a></div>
          </div>
        </article>
      </div>`;

    let reqCounter = 0;
    let allowGesture = true;
    const sentCalls: Array<Omit<SendRefCardRequest, 'type'>> = [];
    let nextReply: SendRefCardResult = {
      ok: false,
      code: 'DESKTOP_GUI_OFFLINE',
      error: '桌面参考窗未运行，未发送',
    };

    const feed = bindFeed(column, createFilter('mori', settings), {
      shield: {
        isUserAction: () => allowGesture,
        getViewer: () => 'mori',
        getSettings: () => settings,
        patchPersonal: vi.fn(),
        createReqId: () => `req_test_${++reqCounter}`,
        sendRefCard: vi.fn(async req => {
          sentCalls.push(req);
          return nextReply;
        }),
      },
    });
    stop = feed.stop;

    const triggerBtn = column.querySelector('#art-401 x-helper-shield')!.shadowRoot!.querySelector('button')!;

    // 1. Offline Desktop -> exact prompt "桌面参考窗未运行，未发送"
    triggerBtn.click();
    const overlay = document.querySelector('x-helper-overlay')!;
    // Untrusted synthetic host-page clicks inside overlay are blocked by user-gesture gate
    allowGesture = false;
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="send-ref-card"]')!.click();
    expect(sentCalls).toHaveLength(0);
    allowGesture = true;

    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="send-ref-card"]')!.click();
    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toBe('桌面参考窗未运行，未发送'),
    );
    expect(sentCalls).toHaveLength(1);
    expect(sentCalls[0]).toEqual({
      reqId: 'req_test_1',
      viewer: 'mori',
      routePathname: '/home',
      post: {
        postId: '401',
        authorHandle: 'linmo_dev',
        authorName: '林默',
        publishedDate: '2026-12-28',
        text: '外层正文  electron/fuses',
        isExcerpt: true,
        externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'electron/fuses' }],
      },
    });

    // 2. Timeout lost receipt -> shows "重试" button; clicking "重试" reuses EXACT SAME reqId (`req_test_2`)!
    nextReply = {
      ok: false,
      code: 'TIMEOUT_UNCONFIRMED',
      error: '桌面参考窗响应超时，可点击重试',
    };
    triggerBtn.click();
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="send-ref-card"]')!.click();
    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('[data-action="retry-ref-card"]')).not.toBeNull(),
    );
    expect(sentCalls[1]?.reqId).toBe('req_test_2');

    nextReply = {
      ok: true,
      reqId: 'req_test_2',
      cardId: 'ref_1',
      uiReady: true,
      deduplicated: true,
    };
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="retry-ref-card"]')!.click();
    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toBe('已发送到桌面参考窗'),
    );
    expect(sentCalls).toHaveLength(3);
    expect(sentCalls[2]?.reqId).toBe('req_test_2');

    // 3. Fresh click on menu generates a brand-new reqId (`req_test_3`), and multi-partition opens partition picker!
    nextReply = {
      ok: false,
      code: 'PARTITION_REQUIRED',
      error: '当前账号存在多个资料库，请先选择目标分区',
      candidates: [
        { partitionId: 'part_mori_local', displayHandle: 'mori', paired: false },
        { partitionId: 'part_mori_paired', displayHandle: 'mori', paired: true },
      ],
    };
    triggerBtn.click();
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="send-ref-card"]')!.click();
    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('[aria-label="选择目标资料库"]')).not.toBeNull(),
    );
    expect(sentCalls[3]?.reqId).toBe('req_test_3');

    nextReply = {
      ok: true,
      reqId: 'req_test_4',
      cardId: 'ref_2',
      uiReady: true,
      deduplicated: false,
    };
    overlay.shadowRoot!
      .querySelector<HTMLButtonElement>('[data-partition-id="part_mori_paired"]')!
      .click();
    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toBe('已发送到桌面参考窗'),
    );
    expect(sentCalls[4]).toMatchObject({
      reqId: 'req_test_4',
      partitionId: 'part_mori_paired',
    });

    // A filtered list with one eligible library still requires an explicit selection.
    nextReply = {
      ok: false, code: 'PARTITION_REQUIRED', error: '请选择目标分区',
      candidates: [{ partitionId: 'part_mori_paired', displayHandle: 'mori', paired: true }],
    };
    triggerBtn.click();
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="send-ref-card"]')!.click();
    const pick = '[data-action="pick-ref-partition"]';
    await vi.waitFor(() => expect(overlay.shadowRoot!.querySelectorAll(pick)).toHaveLength(1));
    expect(sentCalls).toHaveLength(6);
    expect(sentCalls[5]?.partitionId).toBeUndefined();
    nextReply = { ok: true, reqId: 'req_test_6', cardId: 'ref_3', uiReady: true, deduplicated: false };
    overlay.shadowRoot!.querySelector<HTMLButtonElement>(pick)!.click();
    await vi.waitFor(() => expect(sentCalls[6]?.partitionId).toBe('part_mori_paired'));

    // 4. Account switch while popover is open blocks send immediately without calling sendRefCard!
    const callCountBeforeSwitch = sentCalls.length;
    triggerBtn.click();
    document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')!.setAttribute('href', '/work');
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="send-ref-card"]')!.click();
    expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toContain('上下文已变化');
    expect(sentCalls).toHaveLength(callCountBeforeSwitch);
  });

  it('coexists on the same outer post for Timeline mute/filter and DT-01 reference card without cross-post text bleed across node recycling or tab switches', async () => {
    let settings: Settings = { enabled: false, blocked: [], allowed: [] };
    history.replaceState({}, '', '/home');
    column.innerHTML =
      tabs +
      `
      <div data-testid="cellInnerDiv" id="cell-801" style="display:flex">
        <article data-testid="tweet" tabindex="0" id="art-coexist">
          <div data-testid="User-Name">
            <span id="author-name">林默</span>
            <a id="status-link" href="/linmo_dev/status/801">@linmo_dev <time datetime="2026-12-30T08:00:00Z">1h</time></a>
          </div>
          <div data-testid="tweetText" id="outer-text">第一篇外层正文 alpha <span hidden>隐藏密文801</span> <a href="https://github.com/electron/fuses">electron/fuses</a></div>
          <div role="link" tabindex="0" id="focusable-quote">
            <div data-testid="User-Name"><a href="/quoted_bob/status/899">@quoted_bob <time>3h</time></a></div>
            <div data-testid="tweetText">无标记焦点引用文本899 <a href="https://github.com/evil/quoted">evil/quoted</a></div>
          </div>
        </article>
      </div>`;

    let reqSeq = 0;
    const sentRefCalls: Array<Omit<SendRefCardRequest, 'type'>> = [];
    let refReply: SendRefCardResult = {
      ok: true,
      reqId: 'req_coexist_1',
      cardId: 'ref_coexist_1',
      uiReady: true,
      deduplicated: false,
    };
    const patchPersonal = vi.fn(async (req: Omit<PatchPersonalRequest, 'type'>): Promise<PatchPersonalResult> => {
      if (req.op === 'add_mute') {
        settings = {
          ...settings,
          enabled: true,
          forYouMuted: [...new Set([...(settings.forYouMuted ?? []), req.handle])],
        };
        return {
          ok: true,
          settings,
          snapshot: { undoId: 'u-coexist-1', wasBlocked: false, wasAllowed: false, wasEnabled: false, autoEnabled: true },
          protectedReason: 'unknown',
        };
      }
      return {
        ok: true,
        settings,
        snapshot: { undoId: 'u-coexist-2', wasBlocked: false, wasAllowed: false, wasEnabled: true, autoEnabled: false },
        protectedReason: null,
      };
    });

    const feed = bindFeed(column, createFilter('mori', settings), {
      shield: {
        isUserAction: () => true,
        getViewer: () => 'mori',
        getSettings: () => settings,
        patchPersonal,
        createReqId: () => `req_coexist_${++reqSeq}`,
        sendRefCard: vi.fn(async req => {
          sentRefCalls.push(req);
          return refReply;
        }),
      },
    });
    stop = feed.stop;

    const articleEl = column.querySelector<HTMLElement>('#art-coexist')!;
    const cellEl = column.querySelector<HTMLElement>('#cell-801')!;
    const triggerBtn = articleEl.querySelector('x-helper-shield')!.shadowRoot!.querySelector('button')!;

    // 1. Both Timeline controls and DT-01 reference card coexist on the exact same post
    triggerBtn.click();
    const overlay = document.querySelector('x-helper-overlay')!;
    expect(overlay.shadowRoot!.querySelector('[data-action="hide-post"]')).not.toBeNull();
    expect(overlay.shadowRoot!.querySelector('[data-action="send-ref-card"]')).not.toBeNull();
    expect(overlay.shadowRoot!.querySelector('[data-action="toggle-mute"]')).not.toBeNull();
    expect(overlay.shadowRoot!.querySelector('[data-action="toggle-block"]')).not.toBeNull();
    expect(overlay.shadowRoot!.querySelector('[data-action="toggle-allow"]')).not.toBeNull();

    // Send post 801 to desktop reference card -> strictly outer visible text, zero hidden or unmarked focusable quote bleed
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="send-ref-card"]')!.click();
    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toBe('已发送到桌面参考窗'),
    );
    expect(sentRefCalls).toHaveLength(1);
    expect(sentRefCalls[0]?.post).toEqual({
      postId: '801',
      authorHandle: 'linmo_dev',
      authorName: '林默',
      publishedDate: '2026-12-30',
      text: '第一篇外层正文 alpha  electron/fuses',
      isExcerpt: false,
      externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'electron/fuses' }],
    });

    // 2. Confirm Timeline For-You explicit mute on the SAME post 801 -> collapses row & blocks hidden ref-card extraction
    triggerBtn.click();
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="toggle-mute"]')!.click();
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="confirm-mute"]')!.click();
    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toBe('已在推荐页自动收起 @linmo_dev'),
    );
    feed.updateRules(createFilter('mori', settings));
    expect(cellEl.style.display).toBe('none');
    expect(readDisplayedRefPost(articleEl)).toBeNull();

    // 3. Switch to "正在关注" tab: For-You mute no longer hides post 801, toggle-mute disappears, DT-01 still works
    const [forYouTab, followingTab] = column.querySelectorAll('[role="tab"]');
    forYouTab!.setAttribute('aria-selected', 'false');
    followingTab!.setAttribute('aria-selected', 'true');
    await vi.waitFor(() => expect(cellEl.style.display).toBe('flex'));

    // Trigger a timeout toast on post 801, then recycle the SAME <article> node in-place to post 802 (@alice_dev)
    refReply = {
      ok: false,
      code: 'TIMEOUT_UNCONFIRMED',
      error: '桌面参考窗响应超时，可点击重试',
    };
    triggerBtn.click();
    expect(overlay.shadowRoot!.querySelector('[data-action="toggle-mute"]')).toBeNull();
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="send-ref-card"]')!.click();
    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('[data-action="retry-ref-card"]')).not.toBeNull(),
    );
    expect(sentRefCalls).toHaveLength(2);
    expect(sentRefCalls[1]?.post.postId).toBe('801');

    // Switch back to "为你推荐" and recycle #art-coexist in-place to @alice_dev / status 802 with brand-new text
    followingTab!.setAttribute('aria-selected', 'false');
    forYouTab!.setAttribute('aria-selected', 'true');
    articleEl.querySelector('#author-name')!.textContent = '爱丽丝';
    articleEl.querySelector('#status-link')!.setAttribute('href', '/alice_dev/status/802');
    articleEl.querySelector('#status-link')!.innerHTML = '@alice_dev <time datetime="2026-12-31T09:30:00Z">5m</time>';
    articleEl.querySelector('#outer-text')!.innerHTML =
      '第二篇切换后正文 beta <a href="https://github.com/vitejs/vite">vitejs/vite</a>';
    await vi.waitFor(() => expect(cellEl.style.display).toBe('flex'));

    // Clicking stale retry button from post 801 MUST reject and never send post 802 under 801's request!
    const countBeforeStaleRetry = sentRefCalls.length;
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="retry-ref-card"]')!.click();
    expect(sentRefCalls).toHaveLength(countBeforeStaleRetry);
    expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toContain('上下文已变化');

    // Fresh shield actions on the recycled <article> target ONLY @alice_dev / 802 with zero leftover text from 801
    refReply = {
      ok: true,
      reqId: 'req_coexist_3',
      cardId: 'ref_coexist_2',
      uiReady: true,
      deduplicated: false,
    };
    const recycledTrigger = articleEl.querySelector('x-helper-shield')!.shadowRoot!.querySelector('button')!;
    recycledTrigger.click();
    expect(overlay.shadowRoot!.querySelector('[data-action="toggle-mute"]')?.textContent).toContain('@alice_dev');
    overlay.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="send-ref-card"]')!.click();
    await vi.waitFor(() =>
      expect(overlay.shadowRoot!.querySelector('.toast-msg')?.textContent).toBe('已发送到桌面参考窗'),
    );
    expect(sentRefCalls).toHaveLength(3);
    expect(sentRefCalls[2]).toEqual({
      reqId: 'req_coexist_3',
      viewer: 'mori',
      routePathname: '/home',
      post: {
        postId: '802',
        authorHandle: 'alice_dev',
        authorName: '爱丽丝',
        publishedDate: '2026-12-31',
        text: '第二篇切换后正文 beta vitejs/vite',
        isExcerpt: false,
        externalLinks: [{ url: 'https://github.com/vitejs/vite', label: 'vitejs/vite' }],
      },
    });
    expect(sentRefCalls[2]?.post.text).not.toContain('alpha');
  });
});
