import { sameDisplayedRefCardPost, type DisplayedRefCardPost } from '@xh/contracts';
import { formatPartitionShortCode, type Post, type Settings } from '@xh/domain';
import type {
  PatchPersonalRequest,
  PatchPersonalResult,
  RefCardPartitionCandidate,
  SendRefCardRequest,
  SendRefCardResult,
} from '../../../messaging/registry';
import { readDisplayedRefPost } from './displayed-post';
import { currentViewer, outerUserNameSlot, readPost } from './post';

const UNDO_TOAST_MS = 5000;
const POPOVER_WIDTH_PX = 268;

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
    --btn-primary-bg: #125f53;
    --btn-primary-fg: #ffffff;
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
    --btn-primary-bg: #99e7ca;
    --btn-primary-fg: #10352f;
    --danger: #ffb491;
    --focus: #8de1c5;
    --shadow: 0 12px 32px rgba(0, 0, 0, 0.48), 0 0 0 1px rgba(255, 255, 255, 0.06);
  }
  .popover {
    position: fixed;
    pointer-events: auto;
    width: ${POPOVER_WIDTH_PX}px;
    max-width: calc(100vw - 16px);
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
  .menu-btn:focus-visible,
  .confirm-btn:focus-visible,
  .toast-btn:focus-visible,
  .toast-close:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .menu-btn:disabled,
  .confirm-btn:disabled,
  .toast-btn:disabled {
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
  .confirm-body {
    padding: 5px 9px 7px;
    font-size: 12px;
    line-height: 1.46;
    color: var(--text);
  }
  .confirm-lead {
    margin: 0 0 5px;
    font-weight: 600;
    font-size: 12.5px;
  }
  .confirm-list {
    margin: 0;
    padding-left: 15px;
    color: var(--muted);
  }
  .confirm-list li {
    margin-bottom: 3px;
  }
  .confirm-list li:last-child {
    margin-bottom: 0;
  }
  .confirm-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
    padding: 6px 9px 4px;
    border-top: 1px solid var(--border);
    margin-top: 2px;
  }
  .confirm-btn {
    border-radius: 7px;
    padding: 5px 11px;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    box-sizing: border-box;
  }
  .confirm-cancel {
    border: 1px solid var(--border);
    background: var(--bg-subtle);
    color: var(--text);
  }
  .confirm-cancel:hover:not(:disabled) {
    background: var(--bg-hover);
  }
  .confirm-primary {
    border: 1px solid transparent;
    background: var(--btn-primary-bg);
    color: var(--btn-primary-fg);
  }
  .confirm-primary:hover:not(:disabled) {
    filter: brightness(1.06);
  }
  .toast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    pointer-events: auto;
    max-width: min(540px, calc(100vw - 32px));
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
  .toast-btn:hover:not(:disabled) {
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
  allowManualHide?: () => boolean;
  onHideSinglePost: (post: Post, article: HTMLElement, moveFocusToToast: boolean) => () => void;
  patchPersonal: (input: Omit<PatchPersonalRequest, 'type'>) => Promise<PatchPersonalResult>;
  sendRefCard?: (input: Omit<SendRefCardRequest, 'type'>) => Promise<SendRefCardResult>;
  createReqId?: () => string;
  undoTimeoutMs?: number;
  isUserAction?: (event: MouseEvent) => boolean;
}

interface TriggerEntry {
  host: HTMLElement;
  btn: HTMLButtonElement;
  key: string;
  post: Post;
}

export function createShieldController(deps: ShieldDeps) {
  const triggers = new Map<HTMLElement, TriggerEntry>();
  let overlayHost: HTMLElement | null = null;
  let themeRoot: HTMLElement | null = null;
  let activePopover: {
    el: HTMLElement;
    article: HTMLElement;
    triggerBtn: HTMLButtonElement;
    openedViewer: string | null;
    openedDomViewer: string | null;
    openedPost: Post;
  } | null = null;

  const isUserAction = deps.isUserAction ?? ((event: MouseEvent) => event.isTrusted);
  let disposed = false;
  let mutationInFlight = false;
  let toastEl: HTMLElement | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let toastUndoFn: (() => void | Promise<void>) | null = null;
  const undoDuration = deps.undoTimeoutMs ?? UNDO_TOAST_MS;
  const createReqId = deps.createReqId ?? (() => `ref_${crypto.randomUUID().replaceAll('-', '')}`);

  function readEffectivePost(article: HTMLElement): Post | null {
    if (!article.isConnected) return null;
    const raw = readPost(article);
    if (!raw) return null;
    const synced = triggers.get(article)?.post;
    if (synced && synced.id === raw.id && synced.author === raw.author) {
      const relation = raw.relation === 'following' || synced.relation === 'following' ? 'following' : raw.relation;
      const relationConflict = !!(raw.relationConflict || synced.relationConflict);
      const viaOtherAccount = raw.viaOtherAccount || synced.viaOtherAccount;
      return {
        ...raw,
        relation,
        viaOtherAccount,
        ...(relationConflict ? { relationConflict: true } : {}),
      };
    }
    return raw;
  }

  function ensureOverlay(): HTMLElement {
    if (overlayHost?.isConnected && themeRoot) {
      themeRoot.setAttribute('data-dark', String(detectHostDarkTheme()));
      return themeRoot;
    }
    overlayHost?.remove();
    overlayHost = document.createElement('x-helper-overlay');
    // Isolate overlay interactions from X's global timeline hotkeys (j/k/Space/Enter/?).
    for (const evt of ['pointerdown', 'mousedown', 'keydown', 'keyup']) {
      overlayHost.addEventListener(evt, e => e.stopPropagation());
    }
    const shadow = overlayHost.attachShadow({ mode: 'open' });
    // The host page shares the DOM. Only a user gesture can authorize a rule.
    shadow.addEventListener('click', e => {
      if (!(e instanceof MouseEvent) || !isUserAction(e)) e.stopImmediatePropagation();
    }, true);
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

  function showToast(
    message: string,
    onAction?: () => void | Promise<void>,
    focusAction = false,
    actionLabel = '撤销',
    actionName = 'undo',
  ) {
    if (disposed) return;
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

    let actionBtn: HTMLButtonElement | null = null;
    if (onAction) {
      toastUndoFn = onAction;
      let actionClicked = false;
      actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'toast-btn';
      actionBtn.setAttribute('data-action', actionName);
      actionBtn.textContent = actionLabel;
      actionBtn.addEventListener('click', event => {
        event.stopPropagation();
        if (actionClicked) return;
        actionClicked = true;
        actionBtn!.disabled = true;
        const fn = toastUndoFn;
        dismissToast();
        if (fn) void fn();
      });
      el.append(actionBtn);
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
    if (focusAction && actionBtn) {
      actionBtn.focus({ preventScroll: true });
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
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const width = pop.offsetWidth || Math.min(POPOVER_WIDTH_PX, Math.max(200, vw - 16));
    const height = pop.offsetHeight || 184;
    const left = Math.min(Math.max(8, anchorRect.right - width), Math.max(8, vw - width - 8));
    const below = anchorRect.bottom + 6;
    const rawTop =
      below + height > vh - 8 && anchorRect.top > height + 12
        ? anchorRect.top - height - 6
        : Math.min(below, Math.max(8, vh - height - 8));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(Math.max(8, rawTop))}px`;
  }

  function createHeader(author: string, badgeText: string): HTMLElement {
    const head = document.createElement('div');
    head.className = 'pop-head';
    const handleSpan = document.createElement('span');
    handleSpan.className = 'pop-handle';
    handleSpan.textContent = `@${author}`;
    const badgeSpan = document.createElement('span');
    badgeSpan.className = 'pop-badge';
    badgeSpan.textContent = badgeText;
    head.append(handleSpan, badgeSpan);
    return head;
  }

  function hasFocusInPopover(pop: HTMLElement): boolean {
    const shadowActive = overlayHost?.shadowRoot?.activeElement;
    return !!shadowActive && pop.contains(shadowActive);
  }

  function bindPopoverKeyNavigation(pop: HTMLElement) {
    pop.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        onEscapeKey(event);
        return;
      }
      const focusables = [...pop.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
      if (focusables.length === 0) return;
      const active = overlayHost?.shadowRoot?.activeElement as HTMLButtonElement | null;
      const currentIdx = active ? focusables.indexOf(active) : -1;

      if (event.key === 'Tab' && pop.getAttribute('role') === 'dialog') {
        event.preventDefault();
        const nextIdx = event.shiftKey
          ? (currentIdx <= 0 ? focusables.length - 1 : currentIdx - 1)
          : (currentIdx + 1) % focusables.length;
        focusables[nextIdx]?.focus({ preventScroll: true });
        return;
      }

      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        (pop.getAttribute('role') === 'dialog' && (event.key === 'ArrowRight' || event.key === 'ArrowLeft'))
      ) {
        event.preventDefault();
        const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
        const nextIdx = forward
          ? (currentIdx + 1) % focusables.length
          : currentIdx <= 0
            ? focusables.length - 1
            : currentIdx - 1;
        focusables[nextIdx]?.focus({ preventScroll: true });
      }
    });
  }

  async function runPersonalMutation(
    request: Omit<PatchPersonalRequest, 'type'>,
    viewer: string,
    author: string,
    onSuccess: (res: Extract<PatchPersonalResult, { ok: true }>, undo: () => Promise<void>) => void,
    fallbackError: string,
  ) {
    if (mutationInFlight) return;
    mutationInFlight = true;
    let res: PatchPersonalResult;
    try {
      res = await deps.patchPersonal(request);
    } catch {
      mutationInFlight = false;
      showToast(fallbackError);
      return;
    }
    mutationInFlight = false;
    if (!res.ok) {
      showToast(res.error);
      return;
    }
    const snapshot = res.snapshot;
    const undo = async () => {
      if (mutationInFlight) return;
      mutationInFlight = true;
      let undoRes: PatchPersonalResult;
      try {
        undoRes = await deps.patchPersonal({
          viewer,
          op: 'restore_handle',
          handle: author,
          restore: snapshot,
        });
      } catch {
        mutationInFlight = false;
        showToast('未能撤销上次名单修改，请重试');
        return;
      }
      mutationInFlight = false;
      if (!undoRes.ok) showToast(undoRes.error);
    };
    onSuccess(res, undo);
  }

  function hasLiveRefContext(params: {
    article: HTMLElement;
    viewer: string;
    openedDomViewer: string | null;
    routePathname: string;
    openedPost: Post;
    expectedDisplayed: DisplayedRefCardPost;
  }): DisplayedRefCardPost | null {
    if (!params.article.isConnected || location.pathname !== params.routePathname) return null;
    const latestViewer = deps.getViewer();
    const latestDomViewer = currentViewer();
    if (
      latestViewer !== params.viewer ||
      (params.openedDomViewer !== null && latestDomViewer !== params.openedDomViewer) ||
      (latestDomViewer !== null && latestDomViewer !== params.viewer)
    ) {
      return null;
    }
    const latestPost = readEffectivePost(params.article);
    if (!latestPost || latestPost.id !== params.openedPost.id || latestPost.author !== params.openedPost.author) {
      return null;
    }
    const latestDisplayed = readDisplayedRefPost(params.article);
    if (!latestDisplayed || !sameDisplayedRefCardPost(latestDisplayed, params.expectedDisplayed)) {
      return null;
    }
    return latestDisplayed;
  }

  function openPartitionPickerPopover(params: {
    article: HTMLElement;
    triggerBtn: HTMLButtonElement;
    openedPost: Post;
    viewer: string;
    openedDomViewer: string | null;
    routePathname: string;
    expectedDisplayed: DisplayedRefCardPost;
    candidates: readonly RefCardPartitionCandidate[];
    keyboardInitiated: boolean;
  }) {
    closePopover(false);
    const root = ensureOverlay();
    const pop = document.createElement('div');
    pop.className = 'popover';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '选择目标资料库');
    bindPopoverKeyNavigation(pop);

    const head = document.createElement('div');
    head.className = 'pop-head';
    const handleSpan = document.createElement('span');
    handleSpan.className = 'pop-handle';
    handleSpan.textContent = '选择发送资料库';
    const badgeSpan = document.createElement('span');
    badgeSpan.className = 'pop-badge';
    badgeSpan.textContent = `@${params.viewer}`;
    head.append(handleSpan, badgeSpan);
    pop.append(head);

    const allIds = params.candidates.map(c => c.partitionId);
    let firstBtn: HTMLButtonElement | null = null;
    for (const candidate of params.candidates) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'menu-btn';
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute('data-action', 'pick-ref-partition');
      btn.setAttribute('data-partition-id', candidate.partitionId);
      const main = document.createElement('span');
      main.className = 'menu-main';
      main.textContent = `@${candidate.displayHandle} · 尾号 ${formatPartitionShortCode(candidate.partitionId, allIds)}`;
      const sub = document.createElement('span');
      sub.className = 'menu-sub';
      sub.textContent = candidate.paired ? '已配对' : '未配对';
      btn.append(main, sub);
      btn.addEventListener('click', event => {
        event.stopPropagation();
        const useKeyboard = params.keyboardInitiated || event.detail === 0 || hasFocusInPopover(pop);
        closePopover(false);
        const latestDisplayed = hasLiveRefContext(params);
        if (!latestDisplayed) {
          showToast('当前账号或原帖上下文已变化，未发送');
          return;
        }
        void dispatchSendRefCard({
          reqId: createReqId(),
          viewer: params.viewer,
          openedDomViewer: params.openedDomViewer,
          routePathname: params.routePathname,
          partitionId: candidate.partitionId,
          expectedDisplayed: latestDisplayed,
          openedPost: params.openedPost,
          article: params.article,
          triggerBtn: params.triggerBtn,
          keyboardInitiated: useKeyboard,
        });
      });
      if (!firstBtn) firstBtn = btn;
      pop.append(btn);
    }

    const sep = document.createElement('div');
    sep.className = 'menu-sep';
    pop.append(sep);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'menu-btn';
    cancelBtn.setAttribute('role', 'menuitem');
    cancelBtn.setAttribute('data-action', 'cancel-ref-partition');
    const cancelMain = document.createElement('span');
    cancelMain.className = 'menu-main';
    cancelMain.textContent = '取消';
    cancelBtn.append(cancelMain);
    cancelBtn.addEventListener('click', event => {
      event.stopPropagation();
      closePopover(params.keyboardInitiated || event.detail === 0);
    });
    pop.append(cancelBtn);

    root.append(pop);
    positionPopover(pop, params.triggerBtn.getBoundingClientRect());
    params.triggerBtn.setAttribute('aria-expanded', 'true');
    activePopover = {
      el: pop,
      article: params.article,
      triggerBtn: params.triggerBtn,
      openedViewer: params.viewer,
      openedDomViewer: params.openedDomViewer,
      openedPost: params.openedPost,
    };

    window.addEventListener('scroll', onWindowScroll, { capture: true, passive: true });
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    document.addEventListener('keydown', onEscapeKey, true);

    if (params.keyboardInitiated && firstBtn) {
      firstBtn.focus({ preventScroll: true });
    }
  }

  async function dispatchSendRefCard(params: {
    reqId: string;
    viewer: string;
    openedDomViewer: string | null;
    routePathname: string;
    partitionId?: string;
    expectedDisplayed: DisplayedRefCardPost;
    openedPost: Post;
    article: HTMLElement;
    triggerBtn: HTMLButtonElement;
    keyboardInitiated: boolean;
  }) {
    if (!deps.sendRefCard) return;
    const latestDisplayed = hasLiveRefContext(params);
    if (!latestDisplayed) {
      showToast('当前账号或原帖上下文已变化，未发送');
      return;
    }
    try {
      const res = await deps.sendRefCard({
        reqId: params.reqId,
        viewer: params.viewer,
        routePathname: params.routePathname,
        ...(params.partitionId !== undefined ? { partitionId: params.partitionId } : {}),
        post: latestDisplayed,
      });
      if (res.ok) {
        showToast('已发送到桌面参考窗');
        return;
      }
      if (res.code === 'PARTITION_REQUIRED' && res.candidates && res.candidates.length > 0) {
        if (!params.article.isConnected || !params.triggerBtn.isConnected) {
          showToast(res.error);
          return;
        }
        openPartitionPickerPopover({
          article: params.article,
          triggerBtn: params.triggerBtn,
          openedPost: params.openedPost,
          viewer: params.viewer,
          openedDomViewer: params.openedDomViewer,
          routePathname: params.routePathname,
          expectedDisplayed: params.expectedDisplayed,
          candidates: res.candidates,
          keyboardInitiated: params.keyboardInitiated,
        });
        return;
      }
      if (res.code === 'TIMEOUT_UNCONFIRMED') {
        const retrySameReqId = () => {
          const verifiedDisplayed = hasLiveRefContext(params);
          if (!verifiedDisplayed) {
            showToast('当前账号或原帖上下文已变化，未发送');
            return;
          }
          void dispatchSendRefCard({
            ...params,
            // Preserve the EXACT same reqId on lost-receipt retry for idempotent deduplication!
            reqId: params.reqId,
            expectedDisplayed: verifiedDisplayed,
          });
        };
        showToast(res.error, retrySameReqId, params.keyboardInitiated, '重试', 'retry-ref-card');
        return;
      }
      showToast(res.error);
    } catch {
      showToast('桌面参考窗未运行，未发送');
    }
  }

  function openPopover(article: HTMLElement, triggerBtn: HTMLButtonElement, keyboardInitiated: boolean) {
    if (activePopover?.triggerBtn === triggerBtn) {
      closePopover(keyboardInitiated);
      return;
    }
    closePopover(false);
    const livePost = readEffectivePost(article);
    const viewer = deps.getViewer();
    const openedDomViewer = currentViewer();
    if (!livePost) return;
    if (openedDomViewer !== null && viewer !== null && openedDomViewer !== viewer) return;

    function verifyLiveContext(): Post | null {
      const latestPost = readEffectivePost(article);
      const latestViewer = deps.getViewer();
      const latestDomViewer = currentViewer();
      if (
        !latestPost ||
        latestPost.id !== livePost!.id ||
        latestPost.author !== livePost!.author ||
        latestViewer !== viewer ||
        (openedDomViewer !== null && latestDomViewer !== openedDomViewer) ||
        (latestDomViewer !== null && latestDomViewer !== viewer)
      ) {
        return null;
      }
      return latestPost;
    }

    const settings = deps.getSettings();
    const isBlocked = !!settings?.blocked.includes(livePost.author);
    const isAllowed = !!settings?.allowed.includes(livePost.author);
    const isMuted = !!settings?.forYouMuted?.includes(livePost.author);
    const isSelf = !!viewer && viewer === livePost.author;
    const onRecommended = deps.isRecommendedFeed();
    const allowManualHide = deps.allowManualHide?.() ?? true;

    const root = ensureOverlay();
    const pop = document.createElement('div');
    pop.className = 'popover';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', `原帖操作 @${livePost.author}`);
    bindPopoverKeyNavigation(pop);

    const badgeText = isAllowed
      ? '白名单'
      : isMuted
        ? '推荐收起'
        : isBlocked
          ? '个人过滤'
          : isSelf
            ? '本人'
            : '原帖操作';
    pop.append(createHeader(livePost.author, badgeText));

    if (allowManualHide) {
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
        const useKeyboard = keyboardInitiated || event.detail === 0;
        const latestPost = verifyLiveContext();
        closePopover(false);
        if (!latestPost) {
          showToast('原帖或登录账号已变化，未隐藏');
          return;
        }
        const undoHide = deps.onHideSinglePost(latestPost, article, useKeyboard);
        showToast('已隐藏这条推文', undoHide, useKeyboard);
      });
      pop.append(hideBtn);
    }

    if (viewer && deps.sendRefCard) {
      const openedRoute = location.pathname;
      const sendRefBtn = document.createElement('button');
      sendRefBtn.type = 'button';
      sendRefBtn.className = 'menu-btn';
      sendRefBtn.setAttribute('role', 'menuitem');
      sendRefBtn.setAttribute('data-action', 'send-ref-card');
      const sendMain = document.createElement('span');
      sendMain.className = 'menu-main';
      sendMain.textContent = '发到桌面参考';
      const sendSub = document.createElement('span');
      sendSub.className = 'menu-sub';
      sendSub.textContent = '置顶对照';
      sendRefBtn.append(sendMain, sendSub);
      sendRefBtn.addEventListener('click', event => {
        event.stopPropagation();
        const useKeyboard = keyboardInitiated || event.detail === 0 || hasFocusInPopover(pop);
        const latestPost = verifyLiveContext();
        const liveRoute = location.pathname;
        const displayedPost = latestPost ? readDisplayedRefPost(article) : null;
        closePopover(false);
        if (!latestPost || liveRoute !== openedRoute) {
          showToast('当前账号或原帖上下文已变化，未发送');
          return;
        }
        if (!displayedPost) {
          showToast('无法唯一读取原帖可见内容，未发送');
          return;
        }
        void dispatchSendRefCard({
          reqId: createReqId(),
          viewer,
          openedDomViewer,
          routePathname: liveRoute,
          expectedDisplayed: displayedPost,
          openedPost: livePost,
          article,
          triggerBtn,
          keyboardInitiated: useKeyboard,
        });
      });
      pop.append(sendRefBtn);
    }

    if (allowManualHide || (viewer && deps.sendRefCard)) {
      const sep = document.createElement('div');
      sep.className = 'menu-sep';
      pop.append(sep);
    }

    function renderMuteConfirm(preferFocus: boolean) {
      if (!viewer || !livePost) return;
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', `确认自动收起 @${livePost.author}`);

      const head = createHeader(livePost.author, '二次确认');
      const body = document.createElement('div');
      body.className = 'confirm-body';

      const lead = document.createElement('p');
      lead.className = 'confirm-lead';
      lead.textContent = `在「为你推荐」自动收起 @${livePost.author}？`;

      const list = document.createElement('ul');
      list.className = 'confirm-list';
      const points = [
        '可能收起已关注但页面未提供关注证据的作者（不影响「正在关注」栏）。',
        `按 @${livePost.author} 用户名匹配，用户名易主后可能误收起。确认已关注、白名单、本人与转发优先保留。`,
        '仅保存在本机扩展，不操作 X 关注、静音或拉黑。',
        ...(!settings?.enabled ? ['确认后也将开启首页过滤，已有名单会同时生效。'] : []),
      ];
      for (const text of points) {
        const li = document.createElement('li');
        li.textContent = text;
        list.append(li);
      }
      body.append(lead, list);

      const actions = document.createElement('div');
      actions.className = 'confirm-actions';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'confirm-btn confirm-cancel';
      cancelBtn.setAttribute('data-action', 'cancel-mute');
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', event => {
        event.stopPropagation();
        closePopover(preferFocus || event.detail === 0);
      });

      let confirmClicked = false;
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'confirm-btn confirm-primary';
      confirmBtn.setAttribute('data-action', 'confirm-mute');
      confirmBtn.textContent = '确认收起';
      confirmBtn.disabled = mutationInFlight;
      confirmBtn.addEventListener('click', event => {
        event.stopPropagation();
        if (confirmClicked || mutationInFlight) return;
        confirmClicked = true;
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        const useKeyboard = preferFocus || event.detail === 0;
        const latestPost = verifyLiveContext();
        const latestSettings = deps.getSettings();
        closePopover(false);
        if (!latestPost) {
          showToast('当前账号或原帖上下文已变化，未修改名单。');
          return;
        }
        if (!deps.isRecommendedFeed()) {
          showToast('当前已离开「为你推荐」，未添加自动收起。');
          return;
        }
        if (
          latestPost.author === viewer ||
          latestSettings?.allowed.includes(latestPost.author) ||
          latestPost.relation === 'following' ||
          latestPost.relationConflict ||
          latestPost.viaOtherAccount
        ) {
          showToast(latestPost.viaOtherAccount ? '此帖已触发转发保护，未添加自动收起。'
            : latestPost.relationConflict ? '关注线索冲突，未添加自动收起。'
            : '本人、白名单或确认已关注的作者受保护，未添加自动收起。');
          return;
        }
        runPersonalMutation(
          {
            viewer,
            op: 'add_mute',
            handle: latestPost.author,
            postId: latestPost.id,
            confirmed: true,
          },
          viewer,
          latestPost.author,
          (res, undo) => {
            if (res.protectedReason === 'following') {
              showToast(
                `已添加推荐页收起 @${latestPost.author}（当前帖因确认已关注保留显示；仅收起本条请用「隐藏这条」）`,
                undo,
                useKeyboard,
              );
            } else if (res.protectedReason === 'ambiguous') {
              showToast(
                `已添加推荐页收起 @${latestPost.author}（当前帖关注线索冲突，按保护规则保留显示；仅收起本条请用「隐藏这条」）`,
                undo,
                useKeyboard,
              );
            } else if (res.protectedReason === 'repost') {
              showToast(
                `已添加推荐页收起 @${latestPost.author}（当前帖为转发保留显示；仅收起本条请用「隐藏这条」）`,
                undo,
                useKeyboard,
              );
            } else if (res.protectedReason === 'not_for_you' || !deps.isRecommendedFeed()) {
              showToast(
                `已添加推荐页收起 @${latestPost.author}（仅在「为你推荐」生效；仅收起本条请用「隐藏这条」）`,
                undo,
                useKeyboard,
              );
            } else {
              showToast(`已在推荐页自动收起 @${latestPost.author}`, undo, useKeyboard);
            }
          },
          '未能修改推荐页自动收起名单，请重试',
        );
      });

      actions.append(cancelBtn, confirmBtn);
      pop.replaceChildren(head, body, actions);
      positionPopover(pop, triggerBtn.getBoundingClientRect());
      cancelBtn.focus({ preventScroll: true });
    }

    function muteBlockReason(post: Post): string | null {
      if (settings?.mutePartitionId && !settings.forYouMuted) return '请先到工作台确认账号';
      if (isMuted) return null;
      if (post.relationConflict) return '关注线索冲突';
      if (isSelf) return '本人保护';
      if (isAllowed) return '白名单保护';
      if (post.relation === 'following') return '已关注保护';
      return post.viaOtherAccount ? '转发帖保护' : null;
    }

    function buildMuteButton(): HTMLButtonElement {
      const addBlockedReason = muteBlockReason(livePost!);

      let clicked = false;
      const muteBtn = document.createElement('button');
      muteBtn.type = 'button';
      muteBtn.className = 'menu-btn';
      muteBtn.setAttribute('role', 'menuitem');
      muteBtn.setAttribute('data-action', 'toggle-mute');
      muteBtn.disabled = mutationInFlight || addBlockedReason !== null;

      const muteMain = document.createElement('span');
      muteMain.className = 'menu-main';
      muteMain.textContent = isMuted
        ? `取消自动收起 @${livePost!.author}`
        : `在推荐页自动收起 @${livePost!.author}`;
      const muteSub = document.createElement('span');
      muteSub.className = 'menu-sub';
      muteSub.textContent = isMuted ? '恢复显示' : (addBlockedReason ?? '需确认');
      muteBtn.append(muteMain, muteSub);

      muteBtn.addEventListener('click', event => {
        event.stopPropagation();
        if (clicked || mutationInFlight || !viewer || !livePost) return;
        const useKeyboard = keyboardInitiated || event.detail === 0 || hasFocusInPopover(pop);
        const latestPost = verifyLiveContext();
        if (!latestPost) {
          closePopover(false);
          showToast('当前账号或原帖上下文已变化，未修改名单。');
          return;
        }
        if (!deps.isRecommendedFeed()) {
          closePopover(false);
          showToast('当前已离开「为你推荐」，未修改自动收起规则。');
          return;
        }
        if (isMuted) {
          clicked = true;
          muteBtn.disabled = true;
          closePopover(false);
          runPersonalMutation(
            {
              viewer,
              op: 'remove_mute',
              handle: latestPost.author,
              postId: latestPost.id,
            },
            viewer,
            latestPost.author,
            (_res, undo) => {
              showToast(`已取消自动收起 @${latestPost.author}`, undo, useKeyboard);
            },
            '未能取消自动收起规则，请重试',
          );
          return;
        }
        const latestSettings = deps.getSettings();
        if (
          addBlockedReason !== null ||
          latestPost.author === viewer ||
          latestSettings?.allowed.includes(latestPost.author) ||
          latestPost.relation === 'following' ||
          latestPost.relationConflict ||
          latestPost.viaOtherAccount
        ) {
          closePopover(false);
          showToast(latestPost.viaOtherAccount ? '此帖已触发转发保护，未添加自动收起。'
            : latestPost.relationConflict ? '关注线索冲突，未添加自动收起。'
            : '本人、白名单或确认已关注的作者受保护，未添加自动收起。');
          return;
        }
        clicked = true;
        renderMuteConfirm(useKeyboard);
      });

      return muteBtn;
    }

    if (!viewer) {
      const note = document.createElement('div');
      note.className = 'menu-note';
      note.textContent = '未确认登录账号，暂不可修改个人名单';
      pop.append(note);
    } else if (isSelf) {
      if (onRecommended && isMuted) {
        pop.append(buildMuteButton());
        const muteSep = document.createElement('div');
        muteSep.className = 'menu-sep';
        pop.append(muteSep);
      }
      const note = document.createElement('div');
      note.className = 'menu-note';
      note.textContent = '当前登录账号无需设置作者过滤';
      pop.append(note);
    } else {
      if (onRecommended) {
        pop.append(buildMuteButton());
        const muteSep = document.createElement('div');
        muteSep.className = 'menu-sep';
        pop.append(muteSep);
      }

      let blockClicked = false;
      const blockBtn = document.createElement('button');
      blockBtn.type = 'button';
      blockBtn.className = 'menu-btn';
      blockBtn.setAttribute('role', 'menuitem');
      blockBtn.setAttribute('data-action', 'toggle-block');
      blockBtn.disabled = mutationInFlight;
      const blockMain = document.createElement('span');
      blockMain.className = 'menu-main';
      blockMain.textContent = isBlocked ? `移出个人过滤 @${livePost.author}` : `过滤此作者 @${livePost.author}`;
      const blockSub = document.createElement('span');
      blockSub.className = 'menu-sub';
      blockSub.textContent = isBlocked ? '恢复显示' : '长期过滤';
      blockBtn.append(blockMain, blockSub);
      blockBtn.addEventListener('click', event => {
        event.stopPropagation();
        if (blockClicked || mutationInFlight) return;
        blockClicked = true;
        blockBtn.disabled = true;
        const useKeyboard = keyboardInitiated || event.detail === 0;
        const latestPost = verifyLiveContext();
        closePopover(false);
        if (!latestPost) {
          showToast('当前账号或原帖上下文已变化，未修改名单。');
          return;
        }
        const op = isBlocked ? 'remove_block' : 'add_block';
        runPersonalMutation(
          {
            viewer,
            op,
            handle: latestPost.author,
            postId: latestPost.id,
          },
          viewer,
          latestPost.author,
          (res, undo) => {
            if (op === 'remove_block') {
              showToast(`已将 @${latestPost.author} 移出个人过滤`, undo, useKeyboard);
              return;
            }
            if (res.protectedReason === 'following') {
              showToast(
                `已加入个人过滤 @${latestPost.author}（当前帖因已关注保留显示；仅收起本条请用「隐藏这条」）`,
                undo,
                useKeyboard,
              );
            } else if (res.protectedReason === 'unknown') {
              showToast(
                `已加入个人过滤 @${latestPost.author}（当前帖子因关注关系未确认，按保护规则保留显示；仅收起本条请用「隐藏这条」）`,
                undo,
                useKeyboard,
              );
            } else if (res.protectedReason === 'ambiguous') {
              showToast(
                `已加入个人过滤 @${latestPost.author}（当前帖子关注线索冲突，按保护规则保留显示；仅收起本条请用「隐藏这条」）`,
                undo,
                useKeyboard,
              );
            } else if (res.protectedReason === 'repost') {
              showToast(
                `已加入个人过滤 @${latestPost.author}（当前帖为转发保留显示；仅收起本条请用「隐藏这条」）`,
                undo,
                useKeyboard,
              );
            } else if (res.protectedReason === 'not_for_you' || !deps.isRecommendedFeed()) {
              showToast(
                `已加入个人过滤 @${latestPost.author}（自动隐藏仅在「为你推荐」生效；仅收起本条请用「隐藏这条」）`,
                undo,
                useKeyboard,
              );
            } else {
              showToast(`已过滤 @${latestPost.author}`, undo, useKeyboard);
            }
          },
          '未能修改个人过滤名单，请重试',
        );
      });

      let allowClicked = false;
      const allowBtn = document.createElement('button');
      allowBtn.type = 'button';
      allowBtn.className = 'menu-btn';
      allowBtn.setAttribute('role', 'menuitem');
      allowBtn.setAttribute('data-action', 'toggle-allow');
      allowBtn.disabled = mutationInFlight;
      const allowMain = document.createElement('span');
      allowMain.className = 'menu-main';
      allowMain.textContent = isAllowed ? `移出白名单 @${livePost.author}` : `始终显示 @${livePost.author}`;
      const allowSub = document.createElement('span');
      allowSub.className = 'menu-sub';
      allowSub.textContent = isAllowed ? '取消豁免' : '加入白名单';
      allowBtn.append(allowMain, allowSub);
      allowBtn.addEventListener('click', event => {
        event.stopPropagation();
        if (allowClicked || mutationInFlight) return;
        allowClicked = true;
        allowBtn.disabled = true;
        const useKeyboard = keyboardInitiated || event.detail === 0;
        const latestPost = verifyLiveContext();
        closePopover(false);
        if (!latestPost) {
          showToast('当前账号或原帖上下文已变化，未修改名单。');
          return;
        }
        const op = isAllowed ? 'remove_allow' : 'add_allow';
        runPersonalMutation(
          {
            viewer,
            op,
            handle: latestPost.author,
            postId: latestPost.id,
          },
          viewer,
          latestPost.author,
          (_res, undo) => {
            showToast(
              op === 'add_allow' ? `已将 @${latestPost.author} 加入白名单` : `已将 @${latestPost.author} 移出白名单`,
              undo,
              useKeyboard,
            );
          },
          '未能修改白名单，请重试',
        );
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
      openedDomViewer,
      openedPost: livePost,
    };

    window.addEventListener('scroll', onWindowScroll, { capture: true, passive: true });
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    document.addEventListener('keydown', onEscapeKey, true);

    const firstFocusable = pop.querySelector<HTMLButtonElement>('button:not(:disabled)');
    if (keyboardInitiated && firstFocusable) {
      firstFocusable.focus({ preventScroll: true });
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

    if (
      activePopover?.article === article &&
      (activePopover.openedPost.id !== post.id || activePopover.openedPost.author !== post.author)
    ) {
      closePopover(false);
    }

    if (existing) {
      existing.post = post;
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
      if (!isUserAction(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const keyboardInitiated = event.detail === 0;
      openPopover(article, btn, keyboardInitiated);
    });

    shadow.append(style, btn);
    slot.append(host);
    triggers.set(article, { host, btn, key, post });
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
    disposed = true;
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
