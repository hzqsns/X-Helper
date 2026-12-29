import { listenToFeed, patchPersonalRule } from '../../runtime/feed';
import { createFeedDiagnostics } from '../diagnostics';
import { evaluateFilterVerdict } from '@xh/domain';
import type { DiagnosticSummary } from '../diagnostics';
import { createFilter, filterKey } from '@xh/domain';
import type { Post, Settings } from '@xh/domain';
import type { PatchPersonalRequest, PatchPersonalResult } from '../../../messaging/registry';
import { readSettings } from '../../runtime/settings';
import { activeHomeTab, articleSelector, cellSelector, currentViewer, readPost, recommendedTab } from './post';
import { createPresentation } from './presentation';
import { createShieldController } from './shield';

export interface BindFeedShieldOptions {
  getViewer: () => string | null;
  getSettings: () => Settings | null;
  patchPersonal?: (input: Omit<PatchPersonalRequest, 'type'>) => Promise<PatchPersonalResult>;
  undoTimeoutMs?: number;
}

export interface BindFeedOptions {
  diagnostics?: ReturnType<typeof createFeedDiagnostics>;
  evaluateVerdict?: (post: Post) => ReturnType<typeof evaluateFilterVerdict>;
  isInCentralBand?: (article: HTMLElement) => boolean;
  shield?: BindFeedShieldOptions;
}

const MAX_SESSION_MANUAL_HIDES = 500;

function defaultIsInCentralBand(article: HTMLElement): boolean {
  const vh = window.innerHeight;
  const rect = article.getBoundingClientRect();
  if (vh <= 0 || rect.height <= 0 || rect.width <= 0) return false;
  return rect.bottom > vh * 0.15 && rect.top < vh * 0.85;
}

export function bindFeed(
  column: Element,
  initialMatches: (post: Post) => boolean,
  options: BindFeedOptions = {},
) {
  let matches = initialMatches;
  let evaluateVerdict = options.evaluateVerdict;
  let homeTab = activeHomeTab(column);
  let recTab = recommendedTab(column);
  let showing = false;
  let revealed = new WeakMap<HTMLElement, string>();
  const manualHidden = new Set<string>(); // session-only `${author}/${postId}`, zero post text stored
  const diagnostics = options.diagnostics;
  const isInCentralBand = options.isInCentralBand ?? defaultIsInCentralBand;
  // G1 measures what entered the reading band, including masked posts. Collapsing
  // those rows offscreen would remove successful hits from the denominator.
  const presentation = createPresentation(column, !!diagnostics?.isActive(), update);
  const shield = options.shield
    ? createShieldController({
        getViewer: options.shield.getViewer,
        getSettings: options.shield.getSettings,
        isRecommendedFeed: () => !!recTab,
        patchPersonal: options.shield.patchPersonal ?? patchPersonalRule,
        undoTimeoutMs: options.shield.undoTimeoutMs,
        onHideSinglePost(post, article) {
          const key = `${post.author}/${post.id}`;
          if (!manualHidden.has(key) && manualHidden.size >= MAX_SESSION_MANUAL_HIDES) {
            const oldest = manualHidden.values().next().value;
            if (oldest !== undefined) manualHidden.delete(oldest);
          }
          manualHidden.add(key);
          revealed.delete(article);
          if (showing) {
            showing = false;
            scanAll();
          } else {
            update(article);
          }
          return () => {
            manualHidden.delete(key);
            if (column.contains(article)) update(article);
            else scanAll();
          };
        },
      })
    : null;

  const intersection = diagnostics?.isActive() && typeof IntersectionObserver !== 'undefined'
    ? new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.target instanceof HTMLElement) update(entry.target);
        }
      }, { rootMargin: '-15% 0px -15% 0px' })
    : null;

  function isActiveOuterArticle(article: HTMLElement): boolean {
    const panel = article.closest('[role="tabpanel"]');
    const activePanelId = homeTab?.getAttribute('aria-controls');
    return (
      column.contains(article) &&
      article.matches(articleSelector) &&
      (!panel || !activePanelId || panel.id === activePanelId) &&
      !article.closest('[hidden], [aria-hidden="true"]') &&
      !article.parentElement?.closest('article, [data-testid="quoteTweet"]')
    );
  }

  function update(article: HTMLElement) {
    if (!isActiveOuterArticle(article)) {
      shield?.unmountArticle(article);
      presentation.clear(article);
      return;
    }
    const post = readPost(article);
    const key = post && post.author + '/' + post.id;
    shield?.syncArticle(article, post);

    if (showing) {
      presentation.clear(article);
      return;
    }

    const manualHit = !!key && !diagnostics?.isActive() && manualHidden.has(key);
    const autoActive = !!recTab;
    const autoMatched = autoActive && !!post && matches(post);

    if (autoActive) {
      intersection?.observe(article);
      const central = !!diagnostics?.isActive() && isInCentralBand(article);
      if (diagnostics?.isActive()) {
        diagnostics.recordEvaluation({
          node: article,
          nodeSignature: post ? undefined : article.textContent?.slice(0, 48),
          post,
          verdict: post ? (evaluateVerdict?.(post) ?? (autoMatched ? 'should_mask' : 'not_matched')) : null,
          inCentralBand: central,
        });
      }
      if (revealed.get(article) !== key) revealed.delete(article);
      if (!post || !key || (!autoMatched && !manualHit) || (!manualHit && revealed.has(article))) {
        if (post?.viaOtherAccount && presentation.keyOf(article) === key && diagnostics?.isActive()) {
          diagnostics.recordMaskRevertedByClue({
            postId: post.id,
            newVerdict: 'repost_protected',
            inCentralBand: central,
          });
        }
        presentation.clear(article);
        return;
      }
      const heightDriftPx = presentation.apply(
        article,
        key,
        post.author,
        () => {
          if (manualHit) {
            manualHidden.delete(key);
          } else {
            revealed.set(article, key);
            diagnostics?.recordUserReveal(post.id);
          }
          presentation.clear(article);
        },
        manualHit ? `本次已隐藏 @${post.author}` : undefined,
      );
      if (autoMatched && diagnostics?.isActive()) {
        diagnostics.recordMaskApplied({ postId: post.id, heightDriftPx, inCentralBand: central });
      }
      return;
    }

    // Non-recommended tab (e.g. "正在关注"): automatic list filtering is inactive,
    // while explicit user manual single-post hides ("隐藏这条") remain effective.
    if (!post || !key || !manualHit) {
      presentation.clear(article);
      return;
    }
    presentation.apply(
      article,
      key,
      post.author,
      () => {
        manualHidden.delete(key);
        presentation.clear(article);
      },
      `本次已隐藏 @${post.author}`,
    );
  }

  const observer = new MutationObserver(records => {
    const nextHomeTab = activeHomeTab(column);
    const nextRecTab = recommendedTab(column);
    if (
      nextHomeTab !== homeTab ||
      nextRecTab !== recTab ||
      (homeTab && records.some(r => r.target === homeTab && r.attributeName === 'aria-controls'))
    ) {
      intersection?.disconnect();
      presentation.reset();
      shield?.closePopover(false);
      revealed = new WeakMap();
      manualHidden.clear();
      showing = false;
      homeTab = nextHomeTab;
      recTab = nextRecTab;
      scanAll();
      return;
    }
    if (!recTab && !shield && manualHidden.size === 0) return;
    const changed = new Set<HTMLElement>();
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      if (target?.localName?.startsWith('x-helper-')) continue;
      // A late repost marker or a second outer article can change the entire row.
      const cell = target?.closest(cellSelector);
      const article = target?.closest<HTMLElement>('article');
      if (article) changed.add(article);
      if (cell) cell.querySelectorAll<HTMLElement>(articleSelector).forEach(el => changed.add(el));
      if (record.type === 'attributes' && !cell && !article) {
        target?.querySelectorAll<HTMLElement>(articleSelector).forEach(el => changed.add(el));
      }
      if (intersection) {
        for (const node of record.removedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          intersection.unobserve(node);
          node.querySelectorAll(articleSelector).forEach(el => intersection.unobserve(el));
        }
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement) || node.localName.startsWith('x-helper-')) continue;
        if (node.matches(articleSelector)) changed.add(node);
        node.querySelectorAll<HTMLElement>(articleSelector).forEach(el => changed.add(el));
      }
    }
    if (records.some(r => r.type === 'childList' || r.attributeName === 'data-testid')) {
      presentation.releaseMoved();
      shield?.releaseDetached(column);
    }
    changed.forEach(update);
  });

  function scanAll() {
    if (recTab || shield || manualHidden.size > 0) {
      column.querySelectorAll<HTMLElement>(articleSelector).forEach(update);
    }
  }

  observer.observe(column, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['href', 'data-testid', 'aria-label', 'aria-selected', 'aria-controls', 'role', 'hidden', 'aria-hidden'],
  });
  scanAll();

  const onScrollCheck = () => {
    if (diagnostics?.isActive()) scanAll();
  };
  if (diagnostics?.isActive()) window.addEventListener('scroll', onScrollCheck, { passive: true });

  return {
    control(action: 'status' | 'show' | 'hide' | 'clearManual') {
      const liveRecTab = recommendedTab(column);
      if (diagnostics?.isActive()) return null;
      if ((!recTab || recTab !== liveRecTab) && manualHidden.size === 0) return null;
      if (action === 'clearManual') {
        manualHidden.clear();
        scanAll();
      } else if (action !== 'status' && showing !== (action === 'show')) {
        showing = action === 'show';
        presentation.reset();
        revealed = new WeakMap();
        scanAll();
      }
      return {
        showing,
        count: presentation.count(),
        ...(manualHidden.size > 0 ? { manualCount: manualHidden.size } : {}),
      };
    },
    updateRules(
      nextMatches: (post: Post) => boolean,
      nextEvaluateVerdict?: (post: Post) => ReturnType<typeof evaluateFilterVerdict>,
    ) {
      matches = nextMatches;
      evaluateVerdict = nextEvaluateVerdict;
      scanAll();
    },
    stop() {
      window.removeEventListener('scroll', onScrollCheck);
      intersection?.disconnect();
      observer.disconnect();
      shield?.destroy();
      presentation.reset();
      manualHidden.clear();
      homeTab = null;
      recTab = null;
    },
  };
}

export type DiagnosticsControlRequest = {
  type: 'diagnostics.control';
  action: 'status' | 'start' | 'stop';
};

export function startHome() {
  let viewer: string | null = null;
  let column: Element | null = null;
  let activeSettings: Settings | null = null;
  let feed: ReturnType<typeof bindFeed> | undefined;
  let generation = 0;
  const diagnostics = createFeedDiagnostics();

  // Lightweight identity & structural observer: never observes inside primaryColumn subtree!
  const shellObserver = new MutationObserver(records => {
    if (
      !column?.isConnected ||
      location.pathname !== '/home' ||
      records.some(record => !column?.contains(record.target))
    ) {
      syncShellObserver();
      refresh();
    }
  });

  function syncShellObserver() {
    shellObserver.disconnect();
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    if (location.pathname !== '/home' && navigation) return;

    const currentColumn = document.querySelector('[data-testid="primaryColumn"]');
    const profileLinks = document.querySelectorAll('a[data-testid="AppTabBar_Profile_Link"]');
    const navSlot =
      profileLinks.length === 1
        ? (profileLinks[0]!.closest('header, nav') ?? profileLinks[0]!.parentElement)
        : null;

    // When primaryColumn and an isolated nav container are both mounted, avoid full-document subtree noise!
    if (
      navigation &&
      location.pathname === '/home' &&
      currentColumn?.parentElement &&
      navSlot &&
      !navSlot.contains(currentColumn)
    ) {
      shellObserver.observe(navSlot, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['href', 'data-testid'],
      });
      shellObserver.observe(currentColumn.parentElement, { childList: true });
      return;
    }

    shellObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['href', 'data-testid'],
    });
  }

  function bindCurrentIfNeeded(targetColumn: Element, account: string, settings: Settings, preserveSession = false) {
    activeSettings = settings;
    const nextMatches = createFilter(account, settings);
    const nextEvaluate = (post: Post) => evaluateFilterVerdict(account, settings, post);
    if (preserveSession && feed && column === targetColumn && viewer === account) {
      feed.updateRules(nextMatches, nextEvaluate);
      return;
    }
    feed?.stop();
    feed = bindFeed(targetColumn, nextMatches, {
      diagnostics,
      evaluateVerdict: nextEvaluate,
      shield: {
        getViewer: () => viewer,
        getSettings: () => activeSettings,
      },
    });
  }

  function refresh(force = false, preserveSession = false) {
    const next = location.pathname === '/home' ? document.querySelector('[data-testid="primaryColumn"]') : null;
    const account = next ? currentViewer() : null;
    if (!force && column === next && viewer === account) return;

    const sameSession = preserveSession && column === next && viewer === account && !!next && !!account;

    if (!sameSession) {
      if (diagnostics.isActive()) {
        if (location.pathname !== '/home') {
          diagnostics.markIncomplete('route_leave');
        } else if (viewer !== null && account !== viewer) {
          diagnostics.markIncomplete('account_switch');
        }
      }
      feed?.stop();
      feed = undefined;
      activeSettings = null;
      column = next;
      viewer = account;
    }

    const token = ++generation;
    if (!next || !account) return;
    void readSettings(account)
      .then(settings => {
        if (token !== generation || !next.isConnected) return;
        if (location.pathname !== '/home' || currentViewer() !== account) return;
        bindCurrentIfNeeded(next, account, settings, sameSession);
      })
      .catch(() => {
        /* Unavailable or damaged storage leaves the original feed visible. */
      });
  }

  const navigation = (window as Window & { navigation?: EventTarget }).navigation;
  const onChange = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && viewer && filterKey(viewer) in changes) refresh(true, true);
  };
  const onMessage = (
    message: unknown,
    reply: (value: unknown) => void,
  ) => {
    const msg = message as { type?: string; action?: string } | null;
    if (msg?.type === 'filter.verifyPostContext') {
      const req = message as { viewer?: unknown; postId?: unknown; handle?: unknown };
      if (
        typeof req.viewer !== 'string' ||
        typeof req.postId !== 'string' ||
        typeof req.handle !== 'string' ||
        req.viewer !== currentViewer()
      ) {
        return reply({ ok: false });
      }
      const matchedPosts = [...document.querySelectorAll<HTMLElement>(articleSelector)]
        .map(el => readPost(el))
        .filter((p): p is Post => !!p && p.id === req.postId && p.author === req.handle);
      const targetPost = matchedPosts[0];
      if (!targetPost) {
        return reply({ ok: false });
      }
      const onForYou = location.pathname === '/home' && !!column && !!recommendedTab(column);
      const protectedReason: 'following' | 'unknown' | 'repost' | 'not_for_you' | null =
        targetPost.viaOtherAccount
          ? 'repost'
          : targetPost.relation === 'following'
            ? 'following'
            : targetPost.relation === 'unknown'
              ? 'unknown'
              : !onForYou
                ? 'not_for_you'
                : null;
      return reply({ ok: true, protectedReason });
    }
    if (msg?.type === 'library.snapshot') {
      const viewer = (message as { viewer?: string }).viewer;
      if (!viewer || viewer !== currentViewer()) return reply(null);
      const route = /^\/(\w+)\/status\/(\d+)\/?$/.exec(location.pathname);
      if (!route) return reply(null);
      const hits = [...document.querySelectorAll<HTMLElement>(articleSelector)].filter(el => {
        const post = readPost(el);
        return post && post.id === route[2] && post.author === route[1]?.toLowerCase();
      });
      const article = hits.length === 1 ? hits[0] : null;
      const textNode = article?.querySelector<HTMLElement>('[data-testid="tweetText"]');
      const text = textNode?.innerText.trim();
      if (!article || !textNode || !text || text.length > 64000 || textNode.closest('article') !== article ||
          textNode.closest('[data-testid="quoteTweet"]')) return reply(null);
      const date = article.querySelector('time')?.getAttribute('datetime')?.slice(0, 10);
      const author = route[1]!.toLowerCase();
      const externalLinks = [...textNode.querySelectorAll('a[href^="https://"]')].slice(0, 32)
        .map(link => ({ url: link.getAttribute('href')!, label: link.textContent ?? '' }));
      return reply({ postId: route[2], authorHandle: author, authorName: '@' + author,
        publishedDate: date ?? '', text, externalLinks });
    }
    if (msg?.type === 'filter.visibility') {
      const { action, viewer: requested } = message as { action?: unknown; viewer?: unknown };
      if (
        !viewer ||
        requested !== viewer ||
        viewer !== currentViewer() ||
        location.pathname !== '/home' ||
        !column?.isConnected ||
        (action !== 'status' && action !== 'show' && action !== 'hide' && action !== 'clearManual')
      ) {
        return reply(null);
      }
      return reply(feed?.control(action) ?? null);
    }
    if (msg?.type === 'filter.viewer') {
      reply(currentViewer());
      return;
    }
    if (msg?.type === 'diagnostics.control') {
      if (msg.action === 'start') {
        diagnostics.start();
        if (column?.isConnected && viewer && activeSettings) {
          bindCurrentIfNeeded(column, viewer, activeSettings, false);
        } else {
          refresh(true);
        }
      } else if (msg.action === 'stop') {
        diagnostics.stop();
        if (column?.isConnected && viewer && activeSettings) {
          bindCurrentIfNeeded(column, viewer, activeSettings, false);
        }
      }
      const summary: DiagnosticSummary = diagnostics.exportSummary();
      reply(summary);
    }
  };
  const onNavigate = () => {
    syncShellObserver();
    refresh();
  };
  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      syncShellObserver();
      refresh();
    }
  };
  const onPageHide = () => {
    diagnostics.markIncomplete('tab_unload');
  };

  const unlisten = listenToFeed(onChange, onMessage);
  window.addEventListener('popstate', onNavigate);
  window.addEventListener('pageshow', onNavigate);
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibility);
  navigation?.addEventListener('currententrychange', onNavigate);
  onNavigate();

  return () => {
    generation++;
    diagnostics.stop();
    feed?.stop();
    shellObserver.disconnect();
    unlisten();
    window.removeEventListener('popstate', onNavigate);
    window.removeEventListener('pageshow', onNavigate);
    window.removeEventListener('pagehide', onPageHide);
    document.removeEventListener('visibilitychange', onVisibility);
    navigation?.removeEventListener('currententrychange', onNavigate);
  };
}
