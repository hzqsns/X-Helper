import { isValidNumericPostId } from '@xh/contracts';
import { handleOf } from '@xh/domain';
import { mergeTimelineContent } from '@xh/domain/timeline';
import {
  createPassiveTimelineSender,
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
          setBoundedMapEntry(sentByPostId, record.postId, record, MAX_PASSIVE_SESSION_SEEN_POSTS);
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
        setBoundedMapEntry(
          sentByPostId,
          record.postId,
          upgraded,
          MAX_PASSIVE_SESSION_SEEN_POSTS,
        );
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
      scanNow();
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

export function startPassiveTimeline(
  options: PassiveTimelineCollectorOptions = {},
): () => void {
  const controller = createPassiveTimelineController(options);
  return () => controller.stop();
}
