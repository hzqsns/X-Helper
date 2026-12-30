import type { Post, Settings } from '@xh/domain';
import type { PatchPersonalRequest, PatchPersonalResult } from '../../../messaging/registry';
import { currentViewer, outerUserNameSlot, readPost } from './post';

const UNDO_TOAST_MS = 5000;

const OVERLAY_CSS = `
  :host {
    position: fixed;
    inset: 0;
    width: 0;
    height: 0;
    z-index: 2147483640;
    pointer-events: none;
    font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif;
  }
  .theme-root {
    --bg: #ffffff;
    --bg-subtle: #f4f7f5;
    --bg-hover: #edf2ef;
    --text: #172b2a;
    --muted: #5b6d6c;
    --border: rgba(23, 43, 42, 0.14);
    --brand: #116c5b;
    --danger: #af4a2b;
    --focus: #218975;
    --shadow: 0 10px 28px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.08);
  }
  .theme-root[data-dark="true"] {
    --bg: #19262a;
    --bg-subtle: #223338;
    --bg-hover: #283c42;
    --text: #ecf4f1;
    --muted: #afc2bf;
    --border: rgba(236, 244, 241, 0.16);
    --brand: #8de1c5;
    --danger: #ffb491;
    --focus: #8de1c5;
    --shadow: 0 12px 32px rgba(0, 0, 0, 0.48), 0 0 0 1px rgba(255, 255, 255, 0.06);
  }
  .popover {
    position: fixed;
    pointer-events: auto;
    width: 248px;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 11px;
    box-shadow: var(--shadow);
    padding: 5px;
    box-sizing: border-box;
  }
  .pop-head {
    padding: 6px 9px 7px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 4px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .pop-handle {
    font-weight: 600;
    font-size: 12.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pop-badge {
    font-size: 11px;
    color: var(--muted);
    background: var(--bg-subtle);
    padding: 1px 6px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .menu-btn {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 9px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
    box-sizing: border-box;
  }
  .menu-btn:hover:not(:disabled) {
    background: var(--bg-hover);
  }
  .menu-btn:focus-visible, .toast-btn:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .menu-btn:disabled {
    opacity: 0.48;
    cursor: not-allowed;
  }
  .menu-main {
    font-size: 13px;
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .menu-sub {
    font-size: 11px;
    color: var(--muted);
    flex-shrink: 0;
  }
  .menu-sep {
    height: 1px;
    background: var(--border);
    margin: 4px 4px;
  }
  .menu-note {
    padding: 5px 9px 6px;
    font-size: 11.5px;
    color: var(--muted);
  }
  .toast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    pointer-events: auto;
    max-width: min(520px, calc(100vw - 32px));
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 999px;
    box-shadow: var(--shadow);
    padding: 7px 10px 7px 15px;
    display: flex;
    align-items: center;
    gap: 10px;
    box-sizing: border-box;
  }
  .toast-msg {
    font-size: 12.5px;
    line-height: 1.38;
  }
  .toast-btn {
    border: 1px solid var(--border);
    background: var(--bg-subtle);
    color: var(--brand);
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    border-radius: 999px;
    padding: 3px 11px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .toast-btn:hover {
    background: var(--bg-hover);
  }
  .toast-close {
    border: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 14px;
    line-height: 1;
    padding: 3px 6px;
    border-radius: 999px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .toast-close:hover {
    background: var(--bg-hover);
    color: var(--text);
  }
`;

const TRIGGER_CSS = `
  :host {
    display: inline-flex;
    align-items: center;
    vertical-align: middle;
    margin-left: 5px;
    flex: none;
    line-height: 0;
  }
  button {
    width: 20px;
    height: 20px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: inherit;
    opacity: 0.46;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: opacity 120ms ease, background-color 120ms ease;
  }
  button:hover,
  button[aria-expanded="true"] {
    opacity: 0.95;
    background: color-mix(in srgb, currentColor 10%, transparent);
  }
  button:focus-visible {
    opacity: 1;
    outline: 2px solid #218975;
    outline-offset: 1px;
  }
`;

function detectHostDarkTheme(): boolean {
  try {
    const bg = getComputedStyle(document.body || document.documentElement).backgroundColor;
    const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(bg);
    if (m && (m[4] === undefined || Number(m[4]) > 0.2)) {
      const r = Number(m[1]);
      const g = Number(m[2]);
      const b = Number(m[3]);
      const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      return luminance < 128;
    }
  } catch {
    /* Fall back to media query */
  }
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export interface ShieldDeps {
  getViewer: () => string | null;
  getSettings: () => Settings | null;
  isRecommendedFeed: () => boolean;
  onHideSinglePost: (post: Post, article: HTMLElement, moveFocusToToast: boolean) => () => void;
  patchPersonal: (input: Omit<PatchPersonalRequest, 'type'>) => Promise<PatchPersonalResult>;
  undoTimeoutMs?: number;
}

export function createShieldController(deps: ShieldDeps) {
  const triggers = new Map<HTMLElement, { host: HTMLElement; btn: HTMLButtonElement; key: string }>();
  let overlayHost: HTMLElement | null = null;
  let themeRoot: HTMLElement | null = null;
  let activePopover: {
    el: HTMLElement;
    article: HTMLElement;
    triggerBtn: HTMLButtonElement;
    openedViewer: string | null;
    openedPost: Post;
  } | null = null;

  let toastEl: HTMLElement | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let toastUndoFn: (() => void | Promise<void>) | null = null;
  const undoDuration = deps.undoTimeoutMs ?? UNDO_TOAST_MS;

  function ensureOverlay(): HTMLElement {
    if (overlayHost?.isConnected && themeRoot) {
      themeRoot.setAttribute('data-dark', String(detectHostDarkTheme()));
      return themeRoot;
    }
    overlayHost?.remove();
    overlayHost = document.createElement('x-helper-overlay');
    const shadow = overlayHost.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = OVERLAY_CSS;
    themeRoot = document.createElement('div');
    themeRoot.className = 'theme-root';
    themeRoot.setAttribute('data-dark', String(detectHostDarkTheme()));
    shadow.append(style, themeRoot);
    (document.body ?? document.documentElement).append(overlayHost);
    return themeRoot;
  }

  function closePopover(restoreFocus = false) {
    if (!activePopover) return;
    const prevBtn = activePopover.triggerBtn;
    prevBtn.setAttribute('aria-expanded', 'false');
    activePopover.el.remove();
    activePopover = null;
    window.removeEventListener('scroll', onWindowScroll, true);
    document.removeEventListener('pointerdown', onOutsidePointerDown, true);
    document.removeEventListener('keydown', onEscapeKey, true);
    if (restoreFocus && prevBtn.isConnected) {
      prevBtn.focus({ preventScroll: true });
    }
  }

  function dismissToast() {
    if (toastTimer !== undefined) clearTimeout(toastTimer);
    toastTimer = undefined;
    toastUndoFn = null;
    toastEl?.remove();
    toastEl = null;
  }

  function armToastTimer() {
    if (toastTimer !== undefined) clearTimeout(toastTimer);
    toastTimer = setTimeout(dismissToast, undoDuration);
  }

  function showToast(message: string, onUndo?: () => void | Promise<void>, focusUndo = false) {
    dismissToast();
    const root = ensureOverlay();
    const el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');

    const msg = document.createElement('span');
    msg.className = 'toast-msg';
    msg.textContent = message;
    el.append(msg);

    let undoBtn: HTMLButtonElement | null = null;
    if (onUndo) {
      toastUndoFn = onUndo;
      undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'toast-btn';
      undoBtn.setAttribute('data-action', 'undo');
      undoBtn.textContent = '撤销';
      undoBtn.addEventListener('click', event => {
        event.stopPropagation();
        const fn = toastUndoFn;
        dismissToast();
        if (fn) void fn();
      });
      el.append(undoBtn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', '关闭提示');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', event => {
      event.stopPropagation();
      dismissToast();
    });
    el.append(closeBtn);

    el.addEventListener('mouseenter', () => {
      if (toastTimer !== undefined) clearTimeout(toastTimer);
    });
    el.addEventListener('mouseleave', armToastTimer);

    root.append(el);
    toastEl = el;
    armToastTimer();
    if (focusUndo && undoBtn) {
      undoBtn.focus({ preventScroll: true });
    }
  }

  const onWindowScroll = () => closePopover(false);
  const onOutsidePointerDown = (event: PointerEvent) => {
    if (!activePopover) return;
    const path = event.composedPath();
    if (path.includes(activePopover.el) || path.includes(activePopover.triggerBtn)) return;
    closePopover(false);
  };
  const onEscapeKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && activePopover) {
      event.stopPropagation();
      event.preventDefault();
      closePopover(true);
    }
  };

  function positionPopover(pop: HTMLElement, anchorRect: DOMRect) {
    const width = 248;
    const height = pop.offsetHeight || 152;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const left = Math.min(Math.max(8, anchorRect.right - width), Math.max(8, vw - width - 8));
    const below = anchorRect.bottom + 6;
    const top = below + height > vh - 8 && anchorRect.top > height + 12 ? anchorRect.top - height - 6 : below;
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function openPopover(article: HTMLElement, triggerBtn: HTMLButtonElement, keyboardInitiated: boolean) {
    if (activePopover?.triggerBtn === triggerBtn) {
      closePopover(keyboardInitiated);
      return;
    }
    closePopover(false);
    const livePost = readPost(article);
    const viewer = deps.getViewer();
    if (!livePost) return;

    const settings = deps.getSettings();
    const isBlocked = !!settings?.blocked.includes(livePost.author);
    const isAllowed = !!settings?.allowed.includes(livePost.author);
    const isSelf = !!viewer && viewer === livePost.author;

    const root = ensureOverlay();
    const pop = document.createElement('div');
    pop.className = 'popover';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', `原帖操作 @${livePost.author}`);

    const head = document.createElement('div');
    head.className = 'pop-head';
    const handleSpan = document.createElement('span');
    handleSpan.className = 'pop-handle';
    handleSpan.textContent = `@${livePost.author}`;
    const badgeSpan = document.createElement('span');
    badgeSpan.className = 'pop-badge';
    badgeSpan.textContent = isAllowed ? '白名单' : isBlocked ? '个人过滤' : isSelf ? '本人' : '原帖操作';
    head.append(handleSpan, badgeSpan);
    pop.append(head);

    const hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.className = 'menu-btn';
    hideBtn.setAttribute('role', 'menuitem');
    hideBtn.setAttribute('data-action', 'hide-post');
    const hideMain = document.createElement('span');
    hideMain.className = 'menu-main';
    hideMain.textContent = '隐藏这条';
    const hideSub = document.createElement('span');
    hideSub.className = 'menu-sub';
    hideSub.textContent = '仅本次信息流';
    hideBtn.append(hideMain, hideSub);
    hideBtn.addEventListener('click', event => {
      event.stopPropagation();
      const latestPost = readPost(article);
      const latestViewer = currentViewer() ?? deps.getViewer();
      closePopover(false);
      if (!latestPost || latestPost.id !== livePost.id || latestPost.author !== livePost.author || latestViewer !== viewer) {
        showToast('原帖或登录账号已变化，未隐藏');
        return;
      }
      const undoHide = deps.onHideSinglePost(latestPost, article, keyboardInitiated);
      showToast('已隐藏这条推文', undoHide, keyboardInitiated);
    });
    pop.append(hideBtn);

    const sep = document.createElement('div');
    sep.className = 'menu-sep';
    pop.append(sep);

    if (!viewer) {
      const note = document.createElement('div');
      note.className = 'menu-note';
      note.textContent = '未确认登录账号，暂不可修改个人名单';
      pop.append(note);
    } else if (isSelf) {
      const note = document.createElement('div');
      note.className = 'menu-note';
      note.textContent = '当前登录账号无需设置作者过滤';
      pop.append(note);
    } else {
      const blockBtn = document.createElement('button');
      blockBtn.type = 'button';
      blockBtn.className = 'menu-btn';
      blockBtn.setAttribute('role', 'menuitem');
      blockBtn.setAttribute('data-action', 'toggle-block');
      const blockMain = document.createElement('span');
      blockMain.className = 'menu-main';
      blockMain.textContent = isBlocked ? `移出个人过滤 @${livePost.author}` : `过滤此作者 @${livePost.author}`;
      const blockSub = document.createElement('span');
      blockSub.className = 'menu-sub';
      blockSub.textContent = isBlocked ? '恢复显示' : '长期过滤';
      blockBtn.append(blockMain, blockSub);
      blockBtn.addEventListener('click', event => {
        event.stopPropagation();
        closePopover(false);
        const op = isBlocked ? 'remove_block' : 'add_block';
        void deps
          .patchPersonal({
            viewer,
            op,
            handle: livePost.author,
            postId: livePost.id,
          })
          .then(res => {
            if (!res.ok) {
              showToast(res.error);
              return;
            }
            const undo = async () => {
              const undoRes = await deps.patchPersonal({
                viewer,
                op: 'restore_handle',
                handle: livePost.author,
                restore: res.snapshot,
              });
              if (!undoRes.ok) showToast(undoRes.error);
            };
            if (op === 'remove_block') {
              showToast(`已将 @${livePost.author} 移出个人过滤`, undo, keyboardInitiated);
              return;
            }
            if (res.protectedReason === 'following') {
              showToast(
                `已加入个人过滤 @${livePost.author}（当前帖因已关注保留显示；仅收起本条请用「隐藏这条」）`,
                undo,
                keyboardInitiated,
              );
            } else if (res.protectedReason === 'unknown') {
              showToast(
                `已加入个人过滤 @${livePost.author}（当前帖子因关注关系未确认，按保护规则保留显示；仅收起本条请用「隐藏这条」）`,
                undo,
                keyboardInitiated,
              );
            } else if (res.protectedReason === 'repost') {
              showToast(
                `已加入个人过滤 @${livePost.author}（当前帖为转发保留显示；仅收起本条请用「隐藏这条」）`,
                undo,
                keyboardInitiated,
              );
            } else if (res.protectedReason === 'not_for_you' || !deps.isRecommendedFeed()) {
              showToast(
                `已加入个人过滤 @${livePost.author}（自动隐藏仅在「为你推荐」生效；仅收起本条请用「隐藏这条」）`,
                undo,
                keyboardInitiated,
              );
            } else {
              showToast(`已过滤 @${livePost.author}`, undo, keyboardInitiated);
            }
          })
          .catch(() => {
            showToast('未能修改个人过滤名单，请重试');
          });
      });

      const allowBtn = document.createElement('button');
      allowBtn.type = 'button';
      allowBtn.className = 'menu-btn';
      allowBtn.setAttribute('role', 'menuitem');
      allowBtn.setAttribute('data-action', 'toggle-allow');
      const allowMain = document.createElement('span');
      allowMain.className = 'menu-main';
      allowMain.textContent = isAllowed ? `移出白名单 @${livePost.author}` : `始终显示 @${livePost.author}`;
      const allowSub = document.createElement('span');
      allowSub.className = 'menu-sub';
      allowSub.textContent = isAllowed ? '取消豁免' : '加入白名单';
      allowBtn.append(allowMain, allowSub);
      allowBtn.addEventListener('click', event => {
        event.stopPropagation();
        closePopover(false);
        const op = isAllowed ? 'remove_allow' : 'add_allow';
        void deps
          .patchPersonal({
            viewer,
            op,
            handle: livePost.author,
            postId: livePost.id,
          })
          .then(res => {
            if (!res.ok) {
              showToast(res.error);
              return;
            }
            const undo = async () => {
              const undoRes = await deps.patchPersonal({
                viewer,
                op: 'restore_handle',
                handle: livePost.author,
                restore: res.snapshot,
              });
              if (!undoRes.ok) showToast(undoRes.error);
            };
            showToast(
              op === 'add_allow' ? `已将 @${livePost.author} 加入白名单` : `已将 @${livePost.author} 移出白名单`,
              undo,
              keyboardInitiated,
            );
          })
          .catch(() => {
            showToast('未能修改白名单，请重试');
          });
      });

      pop.append(blockBtn, allowBtn);
    }

    root.append(pop);
    positionPopover(pop, triggerBtn.getBoundingClientRect());
    triggerBtn.setAttribute('aria-expanded', 'true');
    activePopover = {
      el: pop,
      article,
      triggerBtn,
      openedViewer: viewer,
      openedPost: livePost,
    };

    window.addEventListener('scroll', onWindowScroll, { capture: true, passive: true });
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    document.addEventListener('keydown', onEscapeKey, true);

    if (keyboardInitiated) {
      hideBtn.focus({ preventScroll: true });
    }
  }

  function syncArticle(article: HTMLElement, post: Post | null) {
    const slot = post ? outerUserNameSlot(article) : null;
    const key = post ? `${post.author}/${post.id}` : null;
    const existing = triggers.get(article);

    if (!post || !slot || !key) {
      unmountArticle(article);
      return;
    }

    if (activePopover?.article === article && activePopover.openedPost.id !== post.id) {
      closePopover(false);
    }

    if (existing) {
      if (existing.host.parentNode !== slot) slot.append(existing.host);
      if (existing.key !== key) {
        existing.key = key;
        existing.btn.setAttribute('aria-label', `X-Helper 原帖操作 (@${post.author})`);
      }
      return;
    }

    const host = document.createElement('x-helper-shield');
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = TRIGGER_CSS;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', `X-Helper 原帖操作 (@${post.author})`);
    btn.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 5 6v5.6c0 4.6 3 8.8 7 9.9 4-1.1 7-5.3 7-9.9V6l-7-3Z"/></svg>';

    for (const evt of ['pointerdown', 'mousedown', 'keydown', 'keyup']) {
      host.addEventListener(evt, e => e.stopPropagation());
    }
    btn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      const keyboardInitiated = event.detail === 0;
      openPopover(article, btn, keyboardInitiated);
    });

    shadow.append(style, btn);
    slot.append(host);
    triggers.set(article, { host, btn, key });
  }

  function unmountArticle(article: HTMLElement) {
    if (activePopover?.article === article) closePopover(false);
    const existing = triggers.get(article);
    if (!existing) return;
    existing.host.remove();
    triggers.delete(article);
  }

  function releaseDetached(column: Element) {
    for (const article of [...triggers.keys()]) {
      if (!column.contains(article)) unmountArticle(article);
    }
  }

  function destroy() {
    closePopover(false);
    dismissToast();
    for (const article of [...triggers.keys()]) unmountArticle(article);
    overlayHost?.remove();
    overlayHost = null;
    themeRoot = null;
  }

  return {
    syncArticle,
    unmountArticle,
    releaseDetached,
    closePopover,
    dismissToast,
    destroy,
  };
}
