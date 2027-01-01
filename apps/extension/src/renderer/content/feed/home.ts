import { resolveVerifiedViewerIdentity } from '../passive/evidence';
import { listenToFeed, patchPersonalRule, sendRefCardToDesktop } from '../../runtime/feed';
import { createFeedDiagnostics } from '../diagnostics';
import {
  createFilterVerdict,
  filterKey,
  handleOf,
  validatePostActionContext,
  type FilterVerdict,
  type Post,
  type Settings,
} from '@xh/domain';
import type { DiagnosticSummary } from '../diagnostics';
import type {
  PatchPersonalRequest,
  PatchPersonalResult,
  SendRefCardRequest,
  SendRefCardResult,
} from '../../../messaging/registry';
import { readSettings } from '../../runtime/settings';
import { readDisplayedRefPost } from './displayed-post';
import {
  activeHomeTab,
  articleSelector,
  cellSelector,
  currentViewer,
  menuConfirmsFollowing,
  readPost,
  recommendedTab,
} from './post';
import { createPresentation } from './presentation';
import { createShieldController } from './shield';

export interface BindFeedShieldOptions {
  getViewer: () => string | null;
  getSettings: () => Settings | null;
  patchPersonal?: (input: Omit<PatchPersonalRequest, 'type'>) => Promise<PatchPersonalResult>;
  sendRefCard?: (input: Omit<SendRefCardRequest, 'type'>) => Promise<SendRefCardResult>;
  createReqId?: () => string;
  undoTimeoutMs?: number;
  isUserAction?: (event: MouseEvent) => boolean;
}

export interface BindFeedOptions {
  following?: Set<string>;
  diagnostics?: ReturnType<typeof createFeedDiagnostics>;
  evaluateVerdict?: (post: Post) => FilterVerdict;
  isInCentralBand?: (article: HTMLElement) => boolean;
  focalPost?: { author: string; postId: string } | null;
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
  const following = options.following ?? new Set<string>();
  const otherFeed = new WeakMap<HTMLElement, string>();
  const seenOnRecommendation = new WeakMap<HTMLElement, string>();
  const currentExplicit = () => new Set(diagnostics?.isActive() ? [] : options.shield?.getSettings()?.forYouMuted);
  let explicitAuthors = currentExplicit();
  const isExplicit = (post: Post) => explicitAuthors.has(post.author);
  function belongsToOtherFeed(article: HTMLElement, post: Post): boolean {
    const panel = article.closest('[role="tabpanel"]');
    if (panel?.id && recTab?.getAttribute('aria-controls') === panel.id) return false;
    return otherFeed.get(article) === post.author + '/' + post.id;
  }
  function protectedPost(post: Post): Post {
    if (!diagnostics?.isActive() && following.has(post.author) &&
        (post.relation === 'unknown' || isExplicit(post))) return { ...post, relation: 'following' };
    return post;
  }
  const isInCentralBand = options.isInCentralBand ?? defaultIsInCentralBand;
  // G1 measures what entered the reading band, including masked posts. Collapsing
  // those rows offscreen would remove successful hits from the denominator.
  const focalPost = options.focalPost ?? null;
  const presentation = createPresentation(column, !!diagnostics?.isActive(), update);
  const shield = options.shield
    ? createShieldController({
        getViewer: options.shield.getViewer,
        getSettings: options.shield.getSettings,
        isRecommendedFeed: () => !focalPost && !!recTab && !diagnostics?.isActive(),
        allowManualHide: () => !focalPost,
        patchPersonal: options.shield.patchPersonal ?? patchPersonalRule,
        sendRefCard: options.shield.sendRefCard ?? sendRefCardToDesktop,
        createReqId: options.shield.createReqId,
        undoTimeoutMs: options.shield.undoTimeoutMs,
        isUserAction: options.shield.isUserAction,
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

  // Resolve positive evidence for the entire batch before the first collapse.
  function scan(nodes: Iterable<HTMLElement>) {
    const parsed = new Map<HTMLElement, Post | null>();
    let newEvidence = false;
    for (const article of nodes) {
      const post = isActiveOuterArticle(article) ? readPost(article) : null;
      parsed.set(article, post);
      if (!focalPost && post?.relation === 'following' && !post.relationConflict && !following.has(post.author)) {
        following.add(post.author);
        newEvidence = true;
      }
    }
    if (newEvidence && !diagnostics?.isActive()) {
      for (const article of column.querySelectorAll<HTMLElement>(articleSelector)) {
        if (!parsed.has(article)) parsed.set(article, readPost(article));
      }
    }
    for (const [article, post] of parsed) update(article, post);
  }

  function update(article: HTMLElement, parsed?: Post | null) {
    if (!isActiveOuterArticle(article)) {
      shield?.unmountArticle(article);
      presentation.clear(article);
      return;
    }
    const raw = parsed === undefined ? readPost(article) : parsed;
    if (focalPost) {
      presentation.clear(article);
      if (!raw || raw.author !== focalPost.author || raw.id !== focalPost.postId) {
        shield?.unmountArticle(article);
        return;
      }
      const matchingFocal = [...column.querySelectorAll<HTMLElement>(articleSelector)].filter(el => {
        if (!isActiveOuterArticle(el)) return false;
        const candidate = el === article ? raw : readPost(el);
        return !!candidate && candidate.author === focalPost.author && candidate.id === focalPost.postId;
      });
      if (matchingFocal.length === 1 && matchingFocal[0] === article) {
        shield?.syncArticle(article, raw);
      } else {
        for (const el of matchingFocal) shield?.unmountArticle(el);
      }
      return;
    }
    const post = raw && protectedPost(raw);
    const key = post && post.author + '/' + post.id;
    if (homeTab && !recTab && key && seenOnRecommendation.get(article) !== key) otherFeed.set(article, key);
    const previousColumn = !!recTab && !!post && belongsToOtherFeed(article, post);
    if (recTab && key && !previousColumn) seenOnRecommendation.set(article, key);
    shield?.syncArticle(article, previousColumn ? null : post);

    if (showing) {
      presentation.clear(article);
      return;
    }

    const manualHit = !!key && !diagnostics?.isActive() && manualHidden.has(key);
    const autoActive = !!recTab;
    const autoMatched = autoActive && !!post && !(previousColumn && isExplicit(post)) && matches(post);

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

  // Observe X's portal only during the user's own More interaction. No
  // automatic clicks, hover requests, per-post RPCs or background menu scans.
  let stopMenu: (() => void) | undefined;
  function onMore(event: Event) {
    if (!(event instanceof MouseEvent) || !(event.target instanceof Element)) return;
    const caret = event.target.closest('[data-testid="caret"]');
    if (!caret || !options.shield || !(options.shield.isUserAction?.(event) ?? event.isTrusted)) return;
    stopMenu?.();
    const viewer = options.shield.getViewer();
    const article = caret.closest<HTMLElement>(articleSelector);
    const layers = document.getElementById('layers');
    if (!layers || !article || !isActiveOuterArticle(article) || !homeTab || diagnostics?.isActive() ||
        location.pathname !== '/home' || !viewer || viewer !== currentViewer()) return;
    const target = readPost(article);
    if (!target || following.has(target.author) || target.viaOtherAccount || (recTab && belongsToOtherFeed(article, target))) return;
    const check = () => {
      const post = readPost(article);
      if (!isActiveOuterArticle(article) || !article.contains(caret) || !layers.isConnected ||
          currentViewer() !== viewer || location.pathname !== '/home' || activeHomeTab(column) !== homeTab ||
          post?.author !== target.author || post.id !== target.id || post.viaOtherAccount) {
        dispose();
        return;
      }
      if (!menuConfirmsFollowing(article, caret, layers, post.author)) return;
      dispose();
      following.add(post.author);
      scanAll();
    };
    const watcher = new MutationObserver(check);
    const timer = window.setTimeout(dispose, 2500);
    function dispose() {
      watcher.disconnect();
      window.clearTimeout(timer);
      stopMenu = undefined;
    }
    stopMenu = dispose;
    watcher.observe(caret, { attributes: true, attributeFilter: ['aria-expanded'] });
    watcher.observe(layers, { subtree: true, childList: true, characterData: true, attributeFilter: ['role', 'aria-hidden', 'hidden'] });
    check();
  }
  column.addEventListener('click', onMore, true);

  const observer = new MutationObserver(records => {
    const nextHomeTab = activeHomeTab(column);
    const nextRecTab = recommendedTab(column);
    if (
      nextHomeTab !== homeTab ||
      nextRecTab !== recTab ||
      (homeTab && records.some(r => r.target === homeTab && r.attributeName === 'aria-controls'))
    ) {
      stopMenu?.();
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
      if (focalPost) {
        scanAll();
        return;
      }
    }
    scan(changed);
  });

  function scanAll() {
    if (recTab || shield || manualHidden.size > 0) {
      scan(column.querySelectorAll<HTMLElement>(articleSelector));
    }
  }

  observer.observe(column, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['href', 'data-testid', 'aria-label', 'aria-selected', 'aria-controls', 'role', 'tabindex', 'hidden', 'aria-hidden'],
  });
  scanAll();

  const onScrollCheck = () => {
    if (diagnostics?.isActive()) scanAll();
  };
  if (diagnostics?.isActive()) window.addEventListener('scroll', onScrollCheck, { passive: true });

  function protectedCounts() {
    let unknown = 0;
    let protectedHits = 0;
    if (recTab && evaluateVerdict && options.shield?.getSettings()?.enabled) {
      const rules = options.shield.getSettings()!;
      const authors = new Set([...rules.blocked, ...(rules.subscribedBlocked ?? []), ...explicitAuthors]);
      for (const article of column.querySelectorAll<HTMLElement>(articleSelector)) {
        if (!isActiveOuterArticle(article)) continue;
        const post = readPost(article);
        if (!post || !authors.has(post.author) || belongsToOtherFeed(article, post)) continue;
        const verdict = evaluateVerdict(protectedPost(post));
        if (verdict === 'relation_unknown' && !post.relationConflict) unknown++;
        else if (verdict !== 'should_mask' && verdict !== 'not_matched') protectedHits++;
      }
    }
    return { ...(unknown ? { unknown } : {}), ...(protectedHits ? { protectedHits } : {}) };
  }

  return {
    verifyPost(postId: string, handle: string, mute: boolean) {
      if (focalPost) {
        if (mute || postId !== focalPost.postId || handle !== focalPost.author) return null;
      } else if (mute && (!recTab || recTab !== recommendedTab(column) || diagnostics?.isActive())) {
        return null;
      }
      const hits: Post[] = [];
      for (const article of column.querySelectorAll<HTMLElement>(articleSelector)) {
        if (!isActiveOuterArticle(article)) continue;
        const post = readPost(article);
        if (post?.id !== postId) continue;
        if (post.author !== handle || (mute && belongsToOtherFeed(article, post))) return null;
        hits.push(focalPost ? post : protectedPost(post));
      }
      return hits.length === 1 ? hits[0] : null;
    },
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
        ...protectedCounts(),
        ...(manualHidden.size > 0 ? { manualCount: manualHidden.size } : {}),
      };
    },
    updateRules(
      nextMatches: (post: Post) => boolean,
      nextEvaluateVerdict?: (post: Post) => FilterVerdict,
    ) {
      explicitAuthors = currentExplicit();
      matches = nextMatches;
      evaluateVerdict = nextEvaluateVerdict;
      scanAll();
    },
    stop() {
      column.removeEventListener('click', onMore, true);
      stopMenu?.();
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

function parseFocalStatusRoute(pathname: string): { author: string; postId: string } | null {
  const m = /^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,32})\/?$/.exec(pathname);
  const author = m ? handleOf(m[1]!) : null;
  return author && m?.[2] ? { author, postId: m[2] } : null;
}

export function startHome() {
  let viewer: string | null = null;
  let column: Element | null = null;
  const following = new Set<string>();
  let activeRoute: string | null = null;
  let activeSettings: Settings | null = null;
  let feed: ReturnType<typeof bindFeed> | undefined;
  let generation = 0;
  const diagnostics = createFeedDiagnostics();

  function supportedRoutePathname(): string | null {
    if (location.pathname === '/home') return '/home';
    return parseFocalStatusRoute(location.pathname) ? location.pathname : null;
  }

  // Lightweight identity & structural observer: never observes inside primaryColumn subtree!
  const shellObserver = new MutationObserver(records => {
    if (
      !column?.isConnected ||
      supportedRoutePathname() !== activeRoute ||
      records.some(record => !column?.contains(record.target))
    ) {
      syncShellObserver();
      refresh();
    }
  });

  function syncShellObserver() {
    shellObserver.disconnect();
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    const route = supportedRoutePathname();
    if (!route && navigation) return;

    const currentColumn = document.querySelector('[data-testid="primaryColumn"]');
    const profileLinks = document.querySelectorAll('a[data-testid="AppTabBar_Profile_Link"]');
    const navSlot =
      profileLinks.length === 1
        ? (profileLinks[0]!.closest('header, nav') ?? profileLinks[0]!.parentElement)
        : null;

    // When primaryColumn and an isolated nav container are both mounted, avoid full-document subtree noise!
    if (
      navigation &&
      route &&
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
      if (navSlot.parentElement && navSlot.parentElement !== currentColumn.parentElement) {
        shellObserver.observe(navSlot.parentElement, { childList: true });
      }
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

  function bindCurrentIfNeeded(
    targetColumn: Element,
    account: string,
    route: string,
    settings: Settings,
    preserveSession = false,
  ) {
    activeSettings = settings;
    const focalPost = route === '/home' ? null : parseFocalStatusRoute(route);
    const onHomeDiag = !focalPost && diagnostics.isActive();
    const rules = onHomeDiag ? { ...settings, forYouMuted: [] } : settings;
    const nextEvaluate = createFilterVerdict(account, rules);
    const nextMatches = (post: Post) => nextEvaluate(post) === 'should_mask';
    if (preserveSession && feed && column === targetColumn && viewer === account && activeRoute === route) {
      feed.updateRules(nextMatches, nextEvaluate);
      return;
    }
    feed?.stop();
    feed = bindFeed(targetColumn, nextMatches, {
      diagnostics: focalPost ? undefined : diagnostics,
      following,
      evaluateVerdict: nextEvaluate,
      focalPost,
      shield: {
        getViewer: () => viewer,
        getSettings: () => activeSettings,
      },
    });
  }

  function refresh(force = false, preserveSession = false) {
    const route = supportedRoutePathname();
    const columns = route ? document.querySelectorAll('[data-testid="primaryColumn"]') : [];
    const next = columns.length === 1 ? columns[0]! : null;
    const account = next ? currentViewer() : null;
    if (!force && column === next && viewer === account && activeRoute === route) return;

    const sameSession =
      preserveSession &&
      column === next &&
      viewer === account &&
      activeRoute === route &&
      !!next &&
      !!account &&
      !!route;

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
      following.clear();
      activeSettings = null;
      column = next;
      viewer = account;
      activeRoute = route;
    }

    const token = ++generation;
    if (!next || !account || !route) return;
    void readSettings(account)
      .then(settings => {
        if (token !== generation || !next.isConnected) return;
        if (supportedRoutePathname() !== route || currentViewer() !== account) return;
        bindCurrentIfNeeded(next, account, route, settings, sameSession);
      })
      .catch(() => {
        if (token !== generation) return;
        feed?.stop();
        feed = undefined;
        activeSettings = null;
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
    if (msg?.type === 'ref.verifyAndReadPost') {
      const req = message as {
        viewer?: unknown;
        postId?: unknown;
        authorHandle?: unknown;
        routePathname?: unknown;
      };
      if (
        typeof req.viewer !== 'string' ||
        typeof req.postId !== 'string' ||
        typeof req.authorHandle !== 'string' ||
        typeof req.routePathname !== 'string'
      ) {
        return reply({ ok: false, code: 'INVALID_INPUT' });
      }
      const allowedRoute = supportedRoutePathname();
      if (!allowedRoute || allowedRoute !== req.routePathname) {
        return reply({ ok: false, code: 'STALE_CONTEXT' });
      }
      const focalOnDetail = allowedRoute === '/home' ? null : parseFocalStatusRoute(allowedRoute);
      if (focalOnDetail && (req.postId !== focalOnDetail.postId || req.authorHandle !== focalOnDetail.author)) {
        return reply({ ok: false, code: 'STALE_CONTEXT' });
      }
      const liveViewer = currentViewer();
      const ctxCheck = validatePostActionContext(
        {
          tabId: 0,
          viewerHandle: req.viewer,
          postId: req.postId,
          authorHandle: req.authorHandle,
          routePathname: req.routePathname,
        },
        liveViewer
          ? {
              tabId: 0,
              viewerHandle: liveViewer,
              postId: req.postId,
              authorHandle: req.authorHandle,
              routePathname: location.pathname,
            }
          : null,
      );
      if (!ctxCheck.ok) {
        return reply({ ok: false, code: 'STALE_CONTEXT' });
      }
      const primaryCols = document.querySelectorAll('[data-testid="primaryColumn"]');
      if (primaryCols.length !== 1) {
        return reply({ ok: false, code: 'STALE_CONTEXT' });
      }
      const mainCol = primaryCols[0]!;
      const activePanelId = allowedRoute === '/home' ? activeHomeTab(mainCol)?.getAttribute('aria-controls') : null;
      const matchedArticles = [...mainCol.querySelectorAll<HTMLElement>(articleSelector)].filter(el => {
        const panel = el.closest('[role="tabpanel"]');
        if (panel && activePanelId && panel.id !== activePanelId) return false;
        if (el.closest('[hidden], [aria-hidden="true"]')) return false;
        if (el.parentElement?.closest('article, [data-testid="quoteTweet"]')) return false;
        const p = readPost(el);
        return !!p && p.id === req.postId && p.author === req.authorHandle;
      });
      if (matchedArticles.length !== 1) {
        return reply({ ok: false, code: 'STALE_CONTEXT' });
      }
      const livePost = readDisplayedRefPost(matchedArticles[0]!);
      if (!livePost || livePost.postId !== req.postId || livePost.authorHandle !== req.authorHandle) {
        return reply({ ok: false, code: 'INVALID_INPUT' });
      }
      return reply({ ok: true, livePost });
    }
    if (msg?.type === 'filter.verifyPostContext') {
      const req = message as { viewer?: unknown; postId?: unknown; handle?: unknown; mute?: unknown };
      if (
        typeof req.viewer !== 'string' ||
        typeof req.postId !== 'string' ||
        typeof req.handle !== 'string' ||
        req.viewer !== currentViewer()
      ) {
        return reply({ ok: false });
      }
      const allowedRoute = supportedRoutePathname();
      if (!allowedRoute || allowedRoute !== activeRoute || !column?.isConnected || req.viewer !== viewer) {
        return reply({ ok: false });
      }
      if (req.mute === true && allowedRoute !== '/home') return reply({ ok: false });
      const targetPost = feed?.verifyPost(req.postId, req.handle, req.mute === true);
      if (!targetPost) return reply({ ok: false });
      const onForYou = allowedRoute === '/home' && !!recommendedTab(column);
      const protectedReason = !onForYou ? 'not_for_you'
        : targetPost.viaOtherAccount ? 'repost'
        : targetPost.relation === 'following' ? 'following'
        : targetPost.relationConflict ? 'ambiguous'
        : targetPost.relation === 'unknown' ? 'unknown' : null;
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
      const expected = (message as { expectedRevision?: unknown }).expectedRevision;
      if (action === 'status' && typeof expected === 'string' && activeSettings?.revision !== expected) {
        return reply({ pending: true });
      }
      return reply(feed?.control(action) ?? null);
    }
    if (typeof __XH_TEST__ !== 'undefined' && __XH_TEST__ && msg?.type === 'insights.verifyOwner') {
      const identity = window.top === window && location.origin === 'https://x.com'
        ? resolveVerifiedViewerIdentity() : null;
      reply(identity && 'viewer' in msg && identity.handle === msg.viewer &&
        currentViewer() === identity.handle ? identity.accountId : null);
      return;
    }
    if (msg?.type === 'filter.viewer') {
      reply(currentViewer());
      return;
    }
    if (msg?.type === 'diagnostics.control') {
      if (msg.action === 'start') {
        diagnostics.start();
        if (column?.isConnected && viewer && activeRoute === '/home' && activeSettings) {
          bindCurrentIfNeeded(column, viewer, activeRoute, activeSettings, false);
        } else {
          refresh(true);
        }
      } else if (msg.action === 'stop') {
        diagnostics.stop();
        if (column?.isConnected && viewer && activeRoute === '/home' && activeSettings) {
          bindCurrentIfNeeded(column, viewer, activeRoute, activeSettings, false);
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
      refresh(!feed);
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

declare const __XH_TEST__: boolean;
