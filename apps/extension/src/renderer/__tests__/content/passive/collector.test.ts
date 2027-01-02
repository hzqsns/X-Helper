// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFilter, filterKey } from '@xh/domain';
import {
  evaluateOnThisDayRecall,
  mergeRecallTimelineBatch,
  type RecallCandidatePost,
} from '@xh/domain/timeline';
import { bindFeed, startHome } from '../../../content/feed/home';
import {
  createPassiveTimelineController,
  startPassiveTimeline,
} from '../../../content/passive/collector';
import type { PassiveTimelineMessage } from '../../../runtime/passive';

const SNOWFLAKE_MORI = '1874000000000000042';
const SNOWFLAKE_WORK = '1874000000000000099';
const SNOWFLAKE_ALICE = '1874000000000000777';

function mountPassiveProfile() {
  history.replaceState({}, '', '/mori');
  document.body.innerHTML = `
    <a data-testid="AppTabBar_Profile_Link" href="/mori" data-account-id="${SNOWFLAKE_MORI}"></a>
    <main data-testid="primaryColumn">
      <article data-testid="tweet" data-user-id="${SNOWFLAKE_MORI}">
        <div data-testid="User-Name"><a href="/mori/status/6012"><time datetime="2025-12-31T09:00:00.000Z">1h</time></a></div>
        <div data-testid="tweetText">本人原创，关闭时不应读取正文。</div>
      </article>
    </main>`;
  return {
    viewer: document.querySelector('[data-testid="AppTabBar_Profile_Link"]')!,
    article: document.querySelector('article')!,
  };
}

describe('renderer/content/passive/collector cookie-free three scenarios, short-excerpt safety & home filter isolation', () => {
  afterEach(() => {
    document.cookie = 'twid=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    history.replaceState({}, '', '/home');
    document.head.replaceChildren();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it('conservatively passes through and uploads NOTHING when only @handle exists (even if twid cookie is present)', async () => {
    // Deliberately plant a twid cookie to prove collector NEVER reads document.cookie or session state
    document.cookie = `twid=u%3D${SNOWFLAKE_MORI}`;
    history.replaceState({}, '', '/home');
    document.body.innerHTML = `
      <a data-testid="AppTabBar_Profile_Link" href="/mori"></a>
      <div id="layers"></div>
      <main data-testid="primaryColumn">
        <button data-testid="tweetButtonInline" type="button">Post</button>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><span>Mori @mori</span><a href="/mori/status/500"><time datetime="2025-12-31T09:00:00.000Z">1h</time></a></div>
            <div data-testid="tweetText">仅含 @mori handle、无公开稳定数字 ID 的帖子不上传</div>
          </article>
        </div>
      </main>
    `;

    const sent: PassiveTimelineMessage[] = [];
    const controller = createPassiveTimelineController({
      doc: document,
      win: window,
      flushIntervalMs: 0,
      scanDebounceMs: 0,
      dateFormatter: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      transport: async msg => {
        sent.push(msg);
        return { ok: true, accepted: msg.posts.length };
      },
    });

    try {
      document.querySelector<HTMLButtonElement>('[data-testid="tweetButtonInline"]')!.click();
      document.getElementById('layers')!.innerHTML =
        '<div data-testid="toast"><a href="/mori/status/500">View</a></div>';
      expect(controller.scanNow()).toBe(0);
      await controller.flush();
      expect(sent).toEqual([]);
    } finally {
      controller.stop();
    }
  });

  it('Scenario ①: captures web-published self post with public DOM stable identity after verified submit + confirmation toast, rejecting optimistic or spoofed toasts (AC-F05-06)', async () => {
    history.replaceState({}, '', '/home');
    document.body.innerHTML = `
      <a data-testid="AppTabBar_Profile_Link" href="/mori" data-account-id="${SNOWFLAKE_MORI}"></a>
      <div id="layers"></div>
      <main data-testid="primaryColumn">
        <div data-testid="tweetTextarea_0" role="textbox">草稿</div>
        <button data-testid="tweetButtonInline" type="button">Post</button>
      </main>
    `;

    let nowMs = 1_767_170_000_000;
    const sent: PassiveTimelineMessage[] = [];
    const controller = createPassiveTimelineController({
      doc: document,
      win: window,
      now: () => nowMs,
      flushIntervalMs: 0,
      scanDebounceMs: 0,
      dateFormatter: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      transport: async msg => {
        sent.push(msg);
        return { ok: true, accepted: msg.posts.length };
      },
    });

    try {
      const column = document.querySelector('[data-testid="primaryColumn"]')!;
      const layers = document.getElementById('layers')!;
      const postBtn = document.querySelector<HTMLButtonElement>('[data-testid="tweetButtonInline"]')!;

      // 1. Optimistic click + network failure toast (no /status/<id> confirmation) + spoofed toast inside primaryColumn -> 0 writes!
      postBtn.click();
      layers.innerHTML = '<div data-testid="toast"><span>Something went wrong, please try again.</span></div>';
      column.insertAdjacentHTML(
        'beforeend',
        `<div data-testid="cellInnerDiv">
          <div data-testid="toast"><a href="/mori/status/9000">Spoof</a></div>
          <article data-testid="tweet">
            <div data-testid="User-Name"><a href="/mori/status/9000"><time datetime="2025-12-31T09:00:00.000Z">now</time></a></div>
            <div data-testid="tweetText">未确认或伪造 Toast 的卡片</div>
          </article>
        </div>`,
      );
      controller.scanNow();
      await controller.flush();
      expect(sent).toEqual([]);

      // 2. Confirmed web publish: user clicks Post -> #layers toast links `/mori/status/9001` -> article 9001 mounted in primaryColumn
      nowMs += 2_000;
      postBtn.click();
      layers.innerHTML =
        '<div data-testid="toast"><span>Your post was sent.</span><a href="/mori/status/9001">View</a></div>';
      column.insertAdjacentHTML(
        'beforeend',
        `<div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><span>Mori @mori</span><a href="/mori/status/9001"><time datetime="2025-12-31T10:30:00.000Z">1s</time></a></div>
            <div data-testid="tweetText">网页发帖确认发布成功的本人新原创帖</div>
          </article>
        </div>`,
      );

      expect(controller.scanNow()).toBe(1);
      await controller.flush();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.posts).toHaveLength(1);
      expect(sent[0]?.posts[0]).toMatchObject({
        postId: '9001',
        authorAccountId: SNOWFLAKE_MORI,
        authorHandle: 'mori',
        publishedDate: '2025-12-31',
        publishedMonth: '2025-12',
        text: '网页发帖确认发布成功的本人新原创帖',
        isExcerpt: false,
        source: 'web_passive',
        postKind: 'self_original',
      });
    } finally {
      controller.stop();
    }
  });

  it('Scenarios ② & ③: captures own profile, feed encounter, and status detail self-thread from public DOM/JSON-LD evidence without cookies while skipping other users (AC-F05-05, AC-F05-06)', async () => {
    const sent: PassiveTimelineMessage[] = [];

    // Start on another user's profile `/alice` (handle-only nav `/mori`, public ProfilePage JSON-LD for `alice`) -> MUST collect 0 records (AC-F05-05)
    history.replaceState({}, '', '/alice');
    document.head.innerHTML = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'ProfilePage',
      mainEntity: { '@type': 'Person', additionalName: 'alice', identifier: SNOWFLAKE_ALICE },
    })}</script>`;
    document.body.innerHTML = `
      <a data-testid="AppTabBar_Profile_Link" href="/mori"></a>
      <main data-testid="primaryColumn">
        <div data-testid="UserName">Alice @alice</div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><a href="/alice/status/801"><time datetime="2025-12-31T08:00:00.000Z">1h</time></a></div>
            <div data-testid="tweetText">他人的主页帖子绝不入库</div>
          </article>
        </div>
      </main>
    `;

    const controller = createPassiveTimelineController({
      doc: document,
      win: window,
      flushIntervalMs: 0,
      scanDebounceMs: 0,
      dateFormatter: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      transport: async msg => {
        sent.push(msg);
        return { ok: true, accepted: msg.posts.length };
      },
    });

    try {
      await controller.flush();
      expect(sent).toEqual([]);

      // Scenario ②: Navigate to own profile `/mori` (public ProfilePage JSON-LD, zero cookies!)
      history.replaceState({}, '', '/mori');
      document.head.innerHTML = `<script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'ProfilePage',
        mainEntity: { '@type': 'Person', additionalName: 'mori', identifier: SNOWFLAKE_MORI },
      })}</script>`;
      document.querySelector('[data-testid="primaryColumn"]')!.innerHTML = `
        <div data-testid="UserName">Mori @mori</div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><a href="/mori/status/9101"><time datetime="2024-12-31T09:00:00.000Z">Dec 31</time></a></div>
            <div data-testid="tweetText">本人个人主页历史原创帖</div>
          </article>
        </div>
      `;
      expect(controller.scanNow()).toBe(1);
      await controller.flush();

      // Scenario ③-A: Encounter own old post in `/home` feed with public outer `/i/user/<id>` author evidence (zero cookies!)
      history.replaceState({}, '', '/home');
      document.head.replaceChildren();
      document.querySelector('[data-testid="primaryColumn"]')!.innerHTML = `
        <nav role="tablist">
          <button role="tab" aria-selected="true" aria-controls="panel-rec">为你推荐</button>
        </nav>
        <div id="panel-rec" role="tabpanel">
          <div data-testid="cellInnerDiv">
            <article data-testid="tweet">
              <div data-testid="User-Name">
                <a href="/i/user/${SNOWFLAKE_MORI}">Mori</a>
                <a href="/mori/status/9102"><time datetime="2023-12-31T12:00:00.000Z">2023</time></a>
              </div>
              <div data-testid="tweetText">信息流自然偶遇本人旧原创帖</div>
            </article>
          </div>
        </div>
      `;
      expect(controller.scanNow()).toBe(1);
      await controller.flush();

      // Scenario ③-B: Status detail page `/mori/status/9104` with public SocialMediaPosting JSON-LD (zero cookies!)
      history.replaceState({}, '', '/mori/status/9104');
      document.head.innerHTML = `<script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'SocialMediaPosting',
        url: 'https://x.com/mori/status/9104',
        author: { '@type': 'Person', additionalName: 'mori', identifier: SNOWFLAKE_MORI },
      })}</script>`;
      document.querySelector('[data-testid="primaryColumn"]')!.innerHTML = `
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name"><a href="/mori/status/9103"><time datetime="2022-12-31T08:00:00.000Z">2022</time></a></div>
            <div data-testid="tweetText">详情页顶部本人串推首帖</div>
          </article>
        </div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><a href="/mori/status/9104"><time datetime="2022-12-31T08:05:00.000Z">2022</time></a></div>
            <div data-testid="tweetText">详情页焦点本人串推第 2 条完整长文</div>
          </article>
        </div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" data-user-id="${SNOWFLAKE_ALICE}">
            <div data-testid="User-Name"><a href="/alice/status/9105"><time datetime="2022-12-31T08:10:00.000Z">2022</time></a></div>
            <div data-testid="tweetText">下方他人评论回复</div>
          </article>
        </div>
      `;
      expect(controller.scanNow()).toBe(2);
      await controller.flush();

      const allIds = sent.flatMap(m => m.posts.map(p => `${p.postId}:${p.postKind}`));
      expect(allIds).toEqual([
        '9101:self_original',
        '9102:self_original',
        '9103:self_original',
        '9104:self_thread',
      ]);
    } finally {
      controller.stop();
    }
  });

  it('prevents folded short excerpts from degrading full posts in-session AND in domain merge, while allowing excerpt-to-full upgrades (AC-F05-06)', async () => {
    history.replaceState({}, '', '/mori/status/7001');
    document.head.innerHTML = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'SocialMediaPosting',
      url: 'https://x.com/mori/status/7001',
      author: { '@type': 'Person', additionalName: 'mori', identifier: SNOWFLAKE_MORI },
    })}</script>`;
    document.body.innerHTML = `
      <a data-testid="AppTabBar_Profile_Link" href="/mori"></a>
      <main data-testid="primaryColumn">
        <article data-testid="tweet">
          <div data-testid="User-Name"><a href="/mori/status/7001"><time datetime="2025-12-31T09:00:00.000Z">2025</time></a></div>
          <div data-testid="tweetText">这是一篇在详情页完整展开的五百字年度深度技术总结长文，绝不能被后续信息流折叠摘要降级覆盖。</div>
        </article>
      </main>
    `;

    const sent: PassiveTimelineMessage[] = [];
    const controller = createPassiveTimelineController({
      doc: document,
      win: window,
      flushIntervalMs: 0,
      scanDebounceMs: 0,
      dateFormatter: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      transport: async msg => {
        sent.push(msg);
        return { ok: true, accepted: msg.posts.length };
      },
    });

    try {
      await controller.flush();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.posts[0]?.isExcerpt).toBe(false);

      history.replaceState({}, '', '/home');
      document.head.replaceChildren();
      document.querySelector('[data-testid="primaryColumn"]')!.innerHTML = `
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name"><a href="/mori/status/7001"><time datetime="2025-12-31T09:00:00.000Z">2025</time></a></div>
            <div data-testid="tweetText">这是一篇在详情页……</div>
            <a data-testid="tweet-text-show-more-link" href="/mori/status/7001">Show more</a>
          </article>
        </div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name"><a href="/mori/status/7002"><time datetime="2024-12-31T09:00:00.000Z">2024</time></a></div>
            <div data-testid="tweetText">档案库已有完整长文的折叠节选……</div>
            <button type="button">显示更多</button>
          </article>
        </div>
      `;

      expect(controller.scanNow()).toBe(1);
      await controller.flush();
      expect(sent).toHaveLength(2);
      expect(sent[1]?.posts.map(p => ({ id: p.postId, isExcerpt: p.isExcerpt }))).toEqual([
        { id: '7002', isExcerpt: true },
      ]);

      const existingArchivePost: RecallCandidatePost = {
        partitionId: 'part_mori',
        postId: '7002',
        publishedDate: '2024-12-31',
        publishedAtMs: Date.UTC(2024, 11, 31, 9, 0, 0),
        text: '档案库已有完整长文的全部未删减正文段落与结论。',
        isExcerpt: false,
        externalLinks: [],
        source: 'official_archive',
        authorAccountId: SNOWFLAKE_MORI,
        isSelfAuthor: true,
      };
      const passiveIncoming7002: RecallCandidatePost = {
        ...sent[1]!.posts[0]!,
        partitionId: 'part_mori',
      };
      const mergedInDb = mergeRecallTimelineBatch([existingArchivePost], [passiveIncoming7002], {
        ownerAccountId: SNOWFLAKE_MORI,
      });
      const evaluated = evaluateOnThisDayRecall({
        partitionId: 'part_mori',
        ownerAccountId: SNOWFLAKE_MORI,
        localDate: '2026-12-31',
        posts: mergedInDb,
      });
      expect(evaluated.ok).toBe(true);
      if (evaluated.ok) {
        expect(evaluated.items[0]?.text).toBe('档案库已有完整长文的全部未删减正文段落与结论。');
        expect(evaluated.items[0]?.isExcerpt).toBe(false);
        expect(evaluated.items[0]?.source).toBe('official_archive');
      }

      document.querySelector('[data-testid="primaryColumn"]')!.innerHTML = `
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name"><a href="/mori/status/7002"><time datetime="2024-12-31T09:00:00.000Z">2024</time></a></div>
            <div data-testid="tweetText">档案库已有完整长文的折叠节选展开后补齐的完整网页原文与新链接 <a href="https://example.com/spec">example.com/spec</a></div>
          </article>
        </div>
      `;
      expect(controller.scanNow()).toBe(1);
      await controller.flush();
      expect(sent).toHaveLength(3);
      expect(sent[2]?.posts[0]).toMatchObject({
        postId: '7002',
        isExcerpt: false,
        publishedDate: '2024-12-31',
        externalLinks: [{ url: 'https://example.com/spec', label: 'example.com/spec' }],
      });
    } finally {
      controller.stop();
    }
  });

  it('defers all article reads until permission and removes observers, pending text and dedup on revocation', async () => {
    vi.useFakeTimers();
    const { viewer, article } = mountPassiveProfile();
    const reads = vi.spyOn(article, 'querySelectorAll');
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    let allowed: string | null = null;
    let changed: (online: boolean) => void = () => {};
    const transport = vi.fn(async () => ({ ok: true, accepted: 1 }));
    const stop = startPassiveTimeline({
      readPermission: async () => allowed,
      watchPermission: onChange => { changed = onChange; onChange(true); return () => {}; },
      transport, flushIntervalMs: 100, scanDebounceMs: 5,
    });
    try {
      await vi.advanceTimersByTimeAsync(1500);
      expect(reads).not.toHaveBeenCalled();
      expect(observe).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      allowed = SNOWFLAKE_MORI;
      changed(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(reads).toHaveBeenCalledWith('[data-testid="tweetText"]');
      expect(observe).toHaveBeenCalled();
      allowed = null;
      changed(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(disconnect).toHaveBeenCalled();
      reads.mockClear();
      window.dispatchEvent(new Event('scroll'));
      article.append(document.createElement('span'));
      await vi.advanceTimersByTimeAsync(500);
      expect(reads).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();

      // Same-page re-enable must start from scratch even for an already seen post.
      allowed = SNOWFLAKE_MORI;
      changed(true);
      await vi.advanceTimersByTimeAsync(150);
      expect(transport).toHaveBeenCalledTimes(1);
      changed(false);
      changed(true);
      await vi.advanceTimersByTimeAsync(150);
      expect(transport).toHaveBeenCalledTimes(2);

      // A different stable ID under the same handle is never covered by the grant.
      reads.mockClear();
      viewer.setAttribute('data-account-id', SNOWFLAKE_WORK);
      article.setAttribute('data-user-id', SNOWFLAKE_WORK);
      window.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(1500);
      expect(reads).not.toHaveBeenCalledWith('[data-testid="tweetText"]');
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('drops a queued batch when the desktop switch closes without an invalidation', async () => {
    vi.useFakeTimers();
    const { article } = mountPassiveProfile();
    const reads = vi.spyOn(article, 'querySelectorAll');
    let allowed: string | null = SNOWFLAKE_MORI;
    const transport = vi.fn(async () => ({ ok: true, accepted: 1 }));
    const stop = startPassiveTimeline({
      readPermission: async () => allowed,
      watchPermission: onChange => { onChange(true); return () => {}; },
      transport, flushIntervalMs: 400,
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(reads).toHaveBeenCalledWith('[data-testid="tweetText"]');
      allowed = null;
      await vi.advanceTimersByTimeAsync(500);
      expect(transport).not.toHaveBeenCalled();
    } finally {
      stop();
      reads.mockRestore();
      vi.useRealTimers();
    }
  });

  it('rechecks one permission per debounced batch even without desktop invalidations', async () => {
    vi.useFakeTimers();
    const { article } = mountPassiveProfile();
    const reads = vi.spyOn(article, 'querySelectorAll');
    let denyBatch: () => void = () => {};
    const blocked = new Promise<null>(resolve => { denyBatch = () => resolve(null); });
    const permission = vi.fn(async (): Promise<string | null> => null)
      .mockResolvedValueOnce(SNOWFLAKE_MORI).mockResolvedValueOnce(SNOWFLAKE_MORI).mockReturnValueOnce(blocked);
    const transport = vi.fn(async () => ({ ok: true, accepted: 1 }));
    const stop = startPassiveTimeline({
      readPermission: permission,
      watchPermission: onChange => { onChange(true); return () => {}; },
      transport, flushIntervalMs: 10, scanDebounceMs: 20,
    });
    try {
      await vi.advanceTimersByTimeAsync(30);
      expect(transport).toHaveBeenCalledTimes(1);
      reads.mockClear();
      // A desktop shutdown has no local invalidation when only the X tab is open.
      for (let index = 0; index < 10; index++) {
        article.append(document.createElement('span'));
        window.dispatchEvent(new Event('scroll'));
      }
      await vi.advanceTimersByTimeAsync(50);
      window.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(50);
      expect(permission).toHaveBeenCalledTimes(3); // initial read, dispatch, one coalesced subsequent scan
      expect(reads).not.toHaveBeenCalledWith('[data-testid="tweetText"]');
      denyBatch();
      await vi.advanceTimersByTimeAsync(50);
      window.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(50);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(reads).not.toHaveBeenCalledWith('[data-testid="tweetText"]');
    } finally {
      stop();
      reads.mockRestore();
      vi.useRealTimers();
    }
  });

  it('bounds startup rechecks and notices late sidebar identity without a route or profile-link change', async () => {
    vi.useFakeTimers();
    const { viewer, article } = mountPassiveProfile();
    viewer.removeAttribute('data-account-id');
    article.removeAttribute('data-user-id');
    const reads = vi.spyOn(article, 'querySelectorAll');
    const permission = vi.fn(async () => document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]')
      ? SNOWFLAKE_MORI : null);
    const transport = vi.fn(async () => ({ ok: true, accepted: 1 }));
    const stop = startPassiveTimeline({
      readPermission: permission,
      watchPermission: onChange => { onChange(true); return () => {}; },
      transport, flushIntervalMs: 10,
    });
    try {
      await vi.advanceTimersByTimeAsync(12_000);
      expect(permission).toHaveBeenCalledTimes(3);
      expect(reads).not.toHaveBeenCalled();
      article.setAttribute('data-user-id', SNOWFLAKE_MORI);
      viewer.insertAdjacentHTML('afterend',
        `<button data-testid="SideNav_AccountSwitcher_Button" data-account-id="${SNOWFLAKE_MORI}">@mori</button>`);
      await vi.advanceTimersByTimeAsync(1_200);
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      reads.mockRestore();
      vi.useRealTimers();
    }
  });

  it('ignores stale permission replies after disconnection or a newer denial', async () => {
    const { article } = mountPassiveProfile();
    const reads = vi.spyOn(article, 'querySelectorAll');
    let resolveFirst: (owner: string) => void = () => {};
    const first = new Promise<string>(resolve => { resolveFirst = resolve; });
    let changed: (online: boolean) => void = () => {};
    const stop = startPassiveTimeline({
      readPermission: vi.fn(async () => null as string | null).mockReturnValueOnce(first),
      watchPermission: onChange => { changed = onChange; onChange(true); return () => {}; },
    });
    try {
      changed(true);
      await Promise.resolve();
      resolveFirst(SNOWFLAKE_MORI);
      await first;
      await Promise.resolve();
      expect(reads).not.toHaveBeenCalled();
    } finally {
      stop();
      reads.mockRestore();
    }
  });

  it('retries on the next encounter until a full acknowledgement then suppresses duplicates', async () => {
    mountPassiveProfile();
    const transport = vi.fn(async () => ({ ok: true, accepted: 1 }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: false, accepted: 0 })
      .mockResolvedValueOnce({ ok: true, accepted: 0 });
    const controller = createPassiveTimelineController({ transport });
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        expect(await controller.flush()).toEqual({ ok: false, sent: 0 });
        expect(controller.scanNow()).toBe(1);
      }
      expect(await controller.flush()).toEqual({ ok: true, sent: 1 });
      expect(controller.scanNow()).toBe(0);
      expect(await controller.flush()).toEqual({ ok: true, sent: 0 });
      expect(transport).toHaveBeenCalledTimes(4);
    } finally {
      controller.stop();
    }
  });

  it('wipes pending queue and armed compose immediately on viewer account switch', async () => {
    vi.useFakeTimers();
    try {
      history.replaceState({}, '', '/home');
      document.body.innerHTML = `
        <a data-testid="AppTabBar_Profile_Link" href="/mori" data-account-id="${SNOWFLAKE_MORI}"></a>
        <main data-testid="primaryColumn">
          <article data-testid="tweet" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name"><a href="/mori/status/6001"><time datetime="2025-12-31T09:00:00.000Z">1h</time></a></div>
            <div data-testid="tweetText">切号前尚在节流缓冲区的 @mori 帖</div>
          </article>
        </main>
      `;

      const sent: PassiveTimelineMessage[] = [];
      const controller = createPassiveTimelineController({
        doc: document,
        win: window,
        flushIntervalMs: 500,
        scanDebounceMs: 50,
        dateFormatter: { kind: 'utc_offset', utcOffsetMinutes: 0 },
        transport: async msg => {
          sent.push(msg);
          return { ok: true, accepted: msg.posts.length };
        },
      });

      const navLink = document.querySelector('[data-testid="AppTabBar_Profile_Link"]')!;
      navLink.setAttribute('href', '/work');
      navLink.setAttribute('data-account-id', SNOWFLAKE_WORK);
      document.querySelector('[data-testid="primaryColumn"]')!.innerHTML = '';

      controller.scanNow();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual([]);

      controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs alongside startHome / bindFeed with ZERO interference to home filtering, conservative release, or shield controls', async () => {
    const store: Record<string, unknown> = {
      [filterKey('mori')]: { enabled: true, blocked: ['blocked_spam', 'unknown_rel', 'mori'], allowed: [] },
    };
    const passiveMessages: PassiveTimelineMessage[] = [];

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-test',
        getURL: (p: string) => 'chrome-extension://ext-test/' + p,
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        sendMessage: vi.fn(async (msg: unknown) => {
          if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'xh:passiveTimeline') {
            passiveMessages.push(msg as PassiveTimelineMessage);
            throw new Error('Simulated SW rejection must NEVER affect home filtering');
          }
          return null;
        }),
      },
      storage: {
        local: {
          get: async (k: string) => ({ [k]: store[k] }),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
    });

    history.replaceState({}, '', '/home');
    document.body.innerHTML = `
      <nav><a data-testid="AppTabBar_Profile_Link" href="/mori"></a></nav>
      <main data-testid="primaryColumn">
        <nav role="tablist">
          <button role="tab" aria-selected="true">为你推荐</button>
          <button role="tab" aria-selected="false">正在关注</button>
        </nav>
        <div data-testid="cellInnerDiv" id="cell-blocked" style="display:flex">
          <article data-testid="tweet" tabindex="0">
            <div data-testid="User-Name"><a href="/blocked_spam/status/1"><time datetime="2025-12-31T09:00:00.000Z">1h</time></a></div>
            <div data-testid="tweetText">应被屏蔽的未关注黑名单帖</div>
            <button data-testid="888-follow" aria-label="Follow @blocked_spam"></button>
          </article>
        </div>
        <div data-testid="cellInnerDiv" id="cell-unknown" style="display:flex">
          <article data-testid="tweet" tabindex="0">
            <div data-testid="User-Name"><a href="/unknown_rel/status/2"><time datetime="2025-12-31T09:00:00.000Z">1h</time></a></div>
            <div data-testid="tweetText">关系未知保守放行帖</div>
          </article>
        </div>
        <div data-testid="cellInnerDiv" id="cell-self" style="display:flex">
          <article data-testid="tweet" tabindex="0" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name"><span>Mori @mori</span><a href="/mori/status/3"><time datetime="2025-12-31T09:00:00.000Z">1h</time></a></div>
            <div data-testid="tweetText">本人原创帖既不被屏蔽也能正常被动增量采样</div>
          </article>
        </div>
      </main>
    `;

    const stopHome = startHome();
    const stopPassive = startPassiveTimeline({
      readPermission: async () => SNOWFLAKE_MORI,
      watchPermission: notify => { notify(true); return () => {}; },
      flushIntervalMs: 0,
      scanDebounceMs: 0,
      dateFormatter: { kind: 'utc_offset', utcOffsetMinutes: 0 },
    });

    try {
      await vi.waitFor(() => {
        const blockedCell = document.getElementById('cell-blocked')!;
        const unknownCell = document.getElementById('cell-unknown')!;
        const selfCell = document.getElementById('cell-self')!;
        expect(blockedCell.style.display).toBe('none');
        expect(unknownCell.style.display).toBe('flex');
        expect(selfCell.style.display).toBe('flex');
      });

      await vi.waitFor(() => {
        expect(passiveMessages).toHaveLength(1);
      });
      expect(passiveMessages[0]?.posts.map(p => p.postId)).toEqual(['3']);

      const selfArticle = document.querySelector('#cell-self article')!;
      expect(selfArticle.querySelector('x-helper-shield')).not.toBeNull();
      expect(selfArticle.querySelector('x-helper-cover')).toBeNull();

      const standaloneCol = document.createElement('div');
      standaloneCol.innerHTML =
        '<nav role="tablist"><button role="tab" aria-selected="true">为你推荐</button></nav>' +
        '<article data-testid="tweet"><div data-testid="User-Name"><a href="/blocked_spam/status/99"><time>1m</time></a></div>' +
        '<button data-testid="888-follow" aria-label="Follow @blocked_spam"></button></article>';
      document.body.append(standaloneCol);
      const feed = bindFeed(standaloneCol, createFilter('mori', { enabled: true, blocked: ['blocked_spam'], allowed: [] }));
      expect(standaloneCol.querySelector('x-helper-cover')).not.toBeNull();
      feed.stop();
    } finally {
      stopPassive();
      stopHome();
    }
  });
});
