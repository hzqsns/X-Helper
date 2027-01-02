import { isValidNumericPostId } from '@xh/contracts';
import { handleOf } from '@xh/domain';
import { mergeTimelineContent } from '@xh/domain/timeline';
import {
  createPassiveTimelineSender,
  readPassivePermission,
  watchPassivePermission,
  type PassiveTimelineRecord,
  type PassiveTimelineSendResult,
  type PassiveTimelineSender,
  type PassiveTimelineSenderOptions,
} from '../../runtime/passive';
import {
  DEFAULT_MAX_ARTICLES_PER_PASSIVE_SCAN,
  extractColumnPassiveRecords,
  resolveVerifiedViewerIdentity,
  type PassiveDateFormatter,
  type VerifiedViewerIdentity,
} from './evidence';

export const DEFAULT_PASSIVE_SCAN_DEBOUNCE_MS = 180;
export const DEFAULT_COMPOSE_CONFIRM_WINDOW_MS = 15_000;
export const MAX_PASSIVE_SESSION_SEEN_POSTS = 1_000;
export const MAX_PASSIVE_SESSION_THREAD_IDS = 1_000;
export const MAX_CONFIRMED_COMPOSED_POSTS = 64;

const TOAST_STATUS_HREF_RE =
  /^(?:https:\/\/(?:www\.)?(?:x|twitter)\.com)?\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,32})(?:[/?#].*)?$/i;

export interface PassiveTimelineCollectorOptions extends PassiveTimelineSenderOptions {
  readonly doc?: Document;
  readonly win?: Window;
  readonly getPathname?: () => string;
  readonly scanDebounceMs?: number;
  readonly composeConfirmWindowMs?: number;
  readonly maxArticlesPerScan?: number;
  readonly dateFormatter?: PassiveDateFormatter;
  readonly sender?: PassiveTimelineSender;
  readonly requestScan?: () => void;
  readonly isAuthorized?: (identity: VerifiedViewerIdentity | null) => boolean;
}

export interface PassiveTimelineController {
  scanNow(): number;
  flush(): Promise<PassiveTimelineSendResult>;
  stop(): void;
}

interface ArmedComposeIntent {
  readonly accountId: string;
  readonly handle: string;
  readonly armedAtMs: number;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function addBoundedSetEntry<T>(set: Set<T>, value: T, maxEntries: number): void {
  if (set.has(value)) return;
  if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function isHelperOwnedNode(node: Node | null): boolean {
  const el = node instanceof Element ? node : node?.parentElement ?? null;
  if (!el) return false;
  if (el.localName.startsWith('x-helper-')) return true;
  return Boolean(el.closest('x-helper-cover, x-helper-shield, x-helper-overlay'));
}

export function createPassiveTimelineController(
  options: PassiveTimelineCollectorOptions = {},
): PassiveTimelineController {
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  const now = options.now ?? (() => Date.now());
  const getPathname = options.getPathname ?? (() => win.location.pathname);
  const scanDebounceMs = Math.max(
    0,
    options.scanDebounceMs ?? DEFAULT_PASSIVE_SCAN_DEBOUNCE_MS,
  );
  const composeConfirmWindowMs = Math.max(
    1_000,
    options.composeConfirmWindowMs ?? DEFAULT_COMPOSE_CONFIRM_WINDOW_MS,
  );
  const maxArticlesPerScan =
    options.maxArticlesPerScan ?? DEFAULT_MAX_ARTICLES_PER_PASSIVE_SCAN;
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer =
    options.clearTimer ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));

  const sender =
    options.sender ??
    createPassiveTimelineSender({
      transport: options.transport,
      canDispatch: async () => {
        try {
          if (options.canDispatch && !await options.canDispatch()) return false;
          const viewer = resolveVerifiedViewerIdentity(doc, getPathname());
          if (options.isAuthorized && !options.isAuthorized(viewer)) return false;
          return viewer !== null && activeViewerKey === `${viewer.accountId}:${viewer.handle}`;
        } catch {
          return false;
        }
      },
      onAccepted: posts => {
        for (const record of posts) {
          setBoundedMapEntry(sentByPostId, record.postId, record, MAX_PASSIVE_SESSION_SEEN_POSTS);
        }
        options.onAccepted?.(posts);
      },
      now,
      flushIntervalMs: options.flushIntervalMs,
      maxBatchPosts: options.maxBatchPosts,
      maxFrameBytes: options.maxFrameBytes,
      rateWindowMs: options.rateWindowMs,
      maxMessagesPerWindow: options.maxMessagesPerWindow,
      maxPostsPerWindow: options.maxPostsPerWindow,
      maxPendingPosts: options.maxPendingPosts,
      setTimer,
      clearTimer,
    });

  let activeViewerKey: string | null = null;
  let armedCompose: ArmedComposeIntent | null = null;
  const confirmedComposedByPostId = new Map<string, string>();
  const confirmedSelfPostIds = new Set<string>();
  const rejectedPostIds = new Set<string>();
  const sentByPostId = new Map<string, PassiveTimelineRecord>();
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function resetViewerSession(nextViewer: VerifiedViewerIdentity | null): void {
    const nextKey = nextViewer ? `${nextViewer.accountId}:${nextViewer.handle}` : null;
    if (nextKey === activeViewerKey) return;
    activeViewerKey = nextKey;
    armedCompose = null;
    confirmedComposedByPostId.clear();
    confirmedSelfPostIds.clear();
    rejectedPostIds.clear();
    sentByPostId.clear();
    sender.clearPending();
  }

  function armComposeIfVerified(): void {
    if (stopped) return;
    const viewer = resolveVerifiedViewerIdentity(doc, getPathname());
    if (options.isAuthorized && !options.isAuthorized(viewer)) return;
    resetViewerSession(viewer);
    if (!viewer) return;
    armedCompose = {
      accountId: viewer.accountId,
      handle: viewer.handle,
      armedAtMs: now(),
    };
  }

  function collectConfirmedComposeToasts(
    viewer: VerifiedViewerIdentity,
    nowMs: number,
  ): void {
    if (!armedCompose) return;
    if (
      armedCompose.accountId !== viewer.accountId ||
      armedCompose.handle !== viewer.handle ||
      nowMs - armedCompose.armedAtMs > composeConfirmWindowMs
    ) {
      armedCompose = null;
      return;
    }

    for (const toast of doc.querySelectorAll('[data-testid="toast"]')) {
      // Never accept fake toast markup inside timeline columns or article cards
      if (toast.closest('[data-testid="primaryColumn"], article')) continue;
      for (const anchor of toast.querySelectorAll('a[href]')) {
        const href = anchor.getAttribute('href')?.trim() ?? '';
        const match = TOAST_STATUS_HREF_RE.exec(href);
        if (!match) continue;
        const toastHandle = handleOf(match[1]!);
        const toastPostId = match[2]!;
        if (toastHandle === viewer.handle && isValidNumericPostId(toastPostId)) {
          setBoundedMapEntry(
            confirmedComposedByPostId,
            toastPostId,
            viewer.accountId,
            MAX_CONFIRMED_COMPOSED_POSTS,
          );
        }
      }
    }
  }

  function scanNow(): number {
    if (stopped) return 0;
    if (scanTimer !== undefined) {
      clearTimer(scanTimer);
      scanTimer = undefined;
    }
    try {
      const pathname = getPathname();
      const viewer = resolveVerifiedViewerIdentity(doc, pathname);
      if (options.isAuthorized && !options.isAuthorized(viewer)) return 0;
      resetViewerSession(viewer);
      if (!viewer) return 0;

      const nowMs = now();
      collectConfirmedComposeToasts(viewer, nowMs);

      const columns = doc.querySelectorAll('[data-testid="primaryColumn"]');
      if (columns.length !== 1) return 0;

      const extracted = extractColumnPassiveRecords(columns[0]!, {
        doc,
        pathname,
        viewer,
        nowMs,
        maxArticles: maxArticlesPerScan,
        dateFormatter: options.dateFormatter,
        confirmedComposedByPostId,
        confirmedSelfPostIds,
        rejectedPostIds,
      });

      for (const id of extracted.newlyConfirmedPostIds) {
        addBoundedSetEntry(confirmedSelfPostIds, id, MAX_PASSIVE_SESSION_THREAD_IDS);
      }
      for (const id of extracted.newlyRejectedPostIds) {
        addBoundedSetEntry(rejectedPostIds, id, MAX_PASSIVE_SESSION_THREAD_IDS);
      }

      const outbound: PassiveTimelineRecord[] = [];
      for (const record of extracted.records) {
        const prev = sentByPostId.get(record.postId);
        if (!prev) {
          outbound.push(record);
          continue;
        }

        const merged = mergeTimelineContent(prev, record);
        const upgradedTimestamp = prev.publishedAtMs === null && record.publishedAtMs !== null;
        if (merged === null && !upgradedTimestamp) {
          continue;
        }

        const upgraded: PassiveTimelineRecord = {
          ...record,
          publishedDate: prev.publishedDate,
          publishedMonth: prev.publishedMonth,
          publishedAtMs: prev.publishedAtMs ?? record.publishedAtMs ?? null,
          text: merged ? merged.text : prev.text,
          isExcerpt: merged ? merged.isExcerpt : prev.isExcerpt,
          externalLinks: merged ? merged.externalLinks : prev.externalLinks,
          ...(merged?.codeSnippet !== undefined
            ? { codeSnippet: merged.codeSnippet }
            : prev.codeSnippet !== undefined
              ? { codeSnippet: prev.codeSnippet }
              : {}),
        };
        outbound.push(upgraded);
      }

      if (outbound.length === 0) return 0;
      return sender.enqueue(outbound);
    } catch {
      return 0;
    }
  }

  function scheduleScan(): void {
    if (stopped || scanTimer !== undefined) return;
    scanTimer = setTimer(() => {
      scanTimer = undefined;
      if (options.requestScan) options.requestScan();
      else scanNow();
    }, scanDebounceMs);
  }

  const onDocumentClick = (event: Event) => {
    try {
      if (!(event instanceof MouseEvent) || !(event.target instanceof Element)) return;
      const submitBtn = event.target.closest(
        '[data-testid="tweetButton"], [data-testid="tweetButtonInline"]',
      );
      if (!submitBtn) return;
      if (
        submitBtn.hasAttribute('disabled') ||
        submitBtn.getAttribute('aria-disabled') === 'true'
      ) {
        return;
      }
      armComposeIfVerified();
    } catch {
      /* isolate from host page and home filter */
    }
  };

  const onDocumentKeyDown = (event: Event) => {
    try {
      if (!(event instanceof KeyboardEvent) || !(event.target instanceof Element)) return;
      if ((!event.metaKey && !event.ctrlKey) || event.key !== 'Enter') return;
      const composer = event.target.closest(
        '[data-testid^="tweetTextarea_"], [role="textbox"]',
      );
      if (!composer || composer.closest('x-helper-overlay')) return;
      armComposeIfVerified();
    } catch {
      /* isolate from host page and home filter */
    }
  };

  const onRouteOrVisibility = () => {
    try {
      if (doc.visibilityState === 'hidden') return;
      scheduleScan();
    } catch {
      /* isolate from host page and home filter */
    }
  };

  const observer = new MutationObserver(records => {
    try {
      if (stopped) return;
      let hasHostMutation = false;
      for (const rec of records) {
        if (isHelperOwnedNode(rec.target)) continue;
        if (rec.type === 'childList') {
          const allHelper =
            rec.addedNodes.length + rec.removedNodes.length > 0 &&
            [...rec.addedNodes, ...rec.removedNodes].every(n => isHelperOwnedNode(n));
          if (allHelper) continue;
        }
        hasHostMutation = true;
        break;
      }
      if (hasHostMutation) {
        scheduleScan();
      }
    } catch {
      /* isolate from host page and home filter */
    }
  });

  if (doc.documentElement) {
    observer.observe(doc.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'href',
        'data-testid',
        'datetime',
        'aria-selected',
        'aria-controls',
        'hidden',
        'aria-hidden',
        'data-user-id',
        'data-account-id',
        'data-author-id',
        'data-author-account-id',
      ],
    });
  }

  const navigation = (win as Window & { navigation?: EventTarget }).navigation;
  doc.addEventListener('click', onDocumentClick, true);
  doc.addEventListener('keydown', onDocumentKeyDown, true);
  doc.addEventListener('visibilitychange', onRouteOrVisibility);
  win.addEventListener('scroll', scheduleScan, { passive: true });
  win.addEventListener('popstate', onRouteOrVisibility);
  win.addEventListener('pageshow', onRouteOrVisibility);
  navigation?.addEventListener('currententrychange', onRouteOrVisibility);

  scanNow();

  function stop(): void {
    if (stopped) return;
    stopped = true;
    if (scanTimer !== undefined) {
      clearTimer(scanTimer);
      scanTimer = undefined;
    }
    observer.disconnect();
    doc.removeEventListener('click', onDocumentClick, true);
    doc.removeEventListener('keydown', onDocumentKeyDown, true);
    doc.removeEventListener('visibilitychange', onRouteOrVisibility);
    win.removeEventListener('scroll', scheduleScan);
    win.removeEventListener('popstate', onRouteOrVisibility);
    win.removeEventListener('pageshow', onRouteOrVisibility);
    navigation?.removeEventListener('currententrychange', onRouteOrVisibility);
    activeViewerKey = null;
    armedCompose = null;
    confirmedComposedByPostId.clear();
    confirmedSelfPostIds.clear();
    rejectedPostIds.clear();
    sentByPostId.clear();
    sender.stop();
  }

  return {
    scanNow,
    flush: () => sender.flush(),
    stop,
  };
}

// Disabled pages retain only a navigation probe and a payload-free invalidation
// listener. The article observer, send queue and compose listeners require a grant.
export function startPassiveTimeline(
  options: PassiveTimelineCollectorOptions & {
    readPermission?: typeof readPassivePermission;
    watchPermission?: typeof watchPassivePermission;
  } = {},
): () => void {
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  const pathname = options.getPathname ?? (() => win.location.pathname);
  const readPermission = options.readPermission ?? readPassivePermission;
  const watchPermission = options.watchPermission ?? watchPassivePermission;
  let active: PassiveTimelineController | undefined;
  let granted: VerifiedViewerIdentity | null = null;
  let stopped = false;
  let connected = false;
  let checking = false;
  let missedScan = false;
  let generation = 0;
  let navKey = '';
  let startupRetries = 0;

  function readNav() {
    const links = doc.querySelectorAll('a[data-testid="AppTabBar_Profile_Link"]');
    const link = links.length === 1 ? links[0] : null;
    const viewer = handleOf(/^\/(\w+)\/?$/.exec(link?.getAttribute('href') ?? '')?.[1] ?? '');
    const switchers = doc.querySelectorAll('[data-testid="SideNav_AccountSwitcher_Button"]');
    const identityKey = (el?: Element | null) => [el?.getAttribute('data-account-id'),
      el?.getAttribute('data-user-id'), el?.getAttribute('data-userid')].join(':');
    const key = [viewer, identityKey(link), switchers.length, identityKey(switchers[0])].join(':');
    return { key, viewer };
  }

  function revoke() {
    generation++;
    checking = false;
    missedScan = false;
    granted = null;
    active?.stop();
    active = undefined;
  }

  function isAuthorized(viewer: VerifiedViewerIdentity | null): boolean {
    if (stopped || !connected || !granted) return false;
    if (viewer?.accountId !== granted.accountId || viewer.handle !== granted.handle) {
      revoke();
      refresh();
      return false;
    }
    if (checking) missedScan = true;
    return !checking;
  }

  // Desktop changes may not have an open subscription while only an X tab is
  // running. Each debounced DOM batch needs a live grant before extracting text.
  function requestScan() {
    missedScan = true;
    if (!checking) refresh();
  }

  // A remote switch can change between extraction and a throttled send.
  async function canDispatch() {
    const token = generation;
    const identity = granted;
    if (!identity || stopped || !connected || checking) return false;
    const owner = await readPermission(identity.handle);
    if (token !== generation || stopped || !connected) return false;
    if (identity.accountId !== owner || readNav().key !== navKey) {
      revoke();
      return false;
    }
    return true;
  }

  function refresh() {
    if (stopped || !connected) return;
    const { key, viewer } = readNav();
    if (key !== navKey || !viewer) {
      revoke();
      startupRetries = viewer ? 2 : 0;
      navKey = key;
    }
    if (!viewer) return;
    checking = true;
    const token = ++generation;
    void readPermission(viewer).then(owner => {
      if (token !== generation || stopped) return;
      checking = false;
      if (!owner || key !== readNav().key) return revoke();
      const live = resolveVerifiedViewerIdentity(doc, pathname());
      if (!live || live.accountId !== owner || live.handle !== viewer) return revoke();
      if (granted && granted.accountId !== live.accountId) revoke();
      granted = live;
      startupRetries = 0;
      if (!active) active = createPassiveTimelineController({ ...options, isAuthorized, requestScan, canDispatch });
      else if (missedScan) active.scanNow();
      missedScan = false;
    }).catch(() => {
      if (token === generation) revoke();
    });
  }

  const unwatch = watchPermission(online => {
    connected = online;
    if (online) refresh();
    else revoke();
  });
  const navProbe = win.setInterval(() => {
    if (!connected) return;
    if (readNav().key !== navKey) refresh();
    else if (!active && !checking && startupRetries > 0) {
      // Late sidebar/structured identity may become usable without a route change.
      startupRetries--;
      refresh();
    }
  }, 1_000);
  // The active controller debounces the same events with DOM mutations.
  const refreshInactive = () => { if (!active) refresh(); };
  const navigation = (win as Window & { navigation?: EventTarget }).navigation;
  navigation?.addEventListener('currententrychange', refreshInactive);
  win.addEventListener('pageshow', refreshInactive);
  win.addEventListener('popstate', refreshInactive);
  doc.addEventListener('visibilitychange', refreshInactive);
  return () => {
    stopped = true;
    revoke();
    win.clearInterval(navProbe);
    navigation?.removeEventListener('currententrychange', refreshInactive);
    win.removeEventListener('pageshow', refreshInactive);
    win.removeEventListener('popstate', refreshInactive);
    doc.removeEventListener('visibilitychange', refreshInactive);
    unwatch();
  };
}
