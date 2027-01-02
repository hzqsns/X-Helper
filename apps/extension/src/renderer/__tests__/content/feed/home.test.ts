// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bindFeed, startHome, type BindFeedOptions } from '../../../content/feed/home';
import { currentViewer, readPost } from '../../../content/feed/post';
import { createFeedDiagnostics } from '../../../content/diagnostics';
import { createFilter, filterKey } from '@xh/domain';

const match = createFilter('reader', { enabled: true, blocked: ['demo'], allowed: [] });
const column = document.createElement('main');
const card = (author: string, id: string) => `
  <article data-testid="tweet" tabindex="0"><div style="opacity:0.88">
    <div data-testid="User-Name"><a href="/${author}/status/${id}"><time>1h</time></a></div>
    <button data-testid="123-follow" aria-label="Follow @${author}"></button>
  </div></article>`;
const article = () => column.querySelector('article')!;
const cover = () => column.querySelector('x-helper-cover');
const expectCover = async (value: boolean) => vi.waitFor(() => expect(!!cover()).toBe(value));
let stop: (() => void) | undefined;
const tabs = '<nav role="tablist"><button role="tab" aria-selected="true">为你推荐</button>' +
  '<button role="tab" aria-selected="false">正在关注</button></nav>';
const cell = () => column.querySelector<HTMLElement>('[data-testid="cellInnerDiv"]')!;
const cellCard = (id: string) => '<div data-testid="cellInnerDiv" style="display:flex">' + card('demo', id) + '</div>';
function mount(options: BindFeedOptions = {}) {
  column.insertAdjacentHTML('afterbegin', tabs);
  const feed = bindFeed(column, match, options);
  stop = feed.stop;
  return feed;
}

beforeEach(() => {
  document.body.append(column);
  column.innerHTML = card('demo', '1');
});
afterEach(() => {
  stop?.();
  stop = undefined;
  column.removeAttribute('data-testid');
  history.replaceState({}, '', '/home');
  document.body.replaceChildren();
});

it('requires one unambiguous logged-in profile link', () => {
  expect(currentViewer()).toBeNull();
  const link = '<a data-testid="AppTabBar_Profile_Link" href="/Reader"></a>';
  column.insertAdjacentHTML('beforeend', link);
  expect(currentViewer()).toBe('reader');
  column.insertAdjacentHTML('beforeend', link);
  expect(currentViewer()).toBeNull();
});

it('does not infer a non-follow from a missing button or a quote', () => {
  column.querySelector('button')!.remove();
  article().insertAdjacentHTML('beforeend', '<div data-testid="quoteTweet">' + card('demo', '9') + '</div>');
  expect(readPost(article())?.relation).toBe('unknown');
  expect(readPost(article())?.id).toBe('1');
});

it('restores the same content and only reveals this occurrence', async () => {
  const child = article().firstElementChild as HTMLElement;
  mount();
  expect(child.inert).toBe(true);
  cover()!.shadowRoot!.querySelector('button')!.click();
  expect(child.style.opacity).toBe('0.88');
  expect(child.inert).toBe(false);
  expect(cover()).toBeNull();
  column.querySelector('a')!.href = '/demo/status/2';
  await expectCover(true);
  stop?.();
  expect(cover()).toBeNull();
  expect(article().firstElementChild).toBe(child);
});

it('releases a recycled node on an account change, follow or missing/unknown relation evidence (ADR-001)', async () => {
  mount();
  const control = article().querySelector('button')!;
  expect(cover()).not.toBeNull();
  column.querySelector('a')!.href = '/other/status/2';
  await expectCover(false);
  column.querySelector('a')!.href = '/demo/status/3';
  await expectCover(true);
  control.setAttribute('data-testid', '123-unfollow');
  await expectCover(false);
  control.setAttribute('data-testid', '123-follow');
  await expectCover(true);
  // Personal blocklist conservatively releases when inline follow button is absent (`unknown`)
  control.remove();
  await expectCover(false);
  // Late arrival of explicit `not-following` button re-applies filter
  article().firstElementChild!.insertAdjacentHTML(
    'beforeend',
    '<button data-testid="123-follow" aria-label="Follow @demo"></button>',
  );
  await expectCover(true);

  // Remote subscribed list also releases when follow evidence is absent (`unknown`)
  stop?.();
  column.innerHTML = card('demo', '4');
  const subFeed = bindFeed(
    column,
    createFilter('reader', { enabled: true, blocked: [], subscribedBlocked: ['demo'], allowed: [] }),
  );
  stop = subFeed.stop;
  column.insertAdjacentHTML('afterbegin', tabs);
  await expectCover(true);
  article().querySelector('button')!.remove();
  await expectCover(false);
});

it('handles additions, previously inert nodes and removals', async () => {
  column.innerHTML = '';
  mount();
  column.insertAdjacentHTML('beforeend', card('demo', '9'));
  const el = article();
  const child = el.firstElementChild as HTMLElement;
  child.inert = true;
  await expectCover(true);
  el.remove();
  await vi.waitFor(() => expect(el.querySelector('x-helper-cover')).toBeNull());
  expect(child.inert).toBe(true);
  expect(child.style.opacity).toBe('0.88');
});

it('never masks nested posts even when the quote marker is missing', () => {
  column.innerHTML = card('kept', '20');
  article().insertAdjacentHTML('beforeend', '<div>' + card('demo', '9') + '</div>');
  mount();
  expect(cover()).toBeNull();
});

it('rechecks a late repost label outside the article', async () => {
  column.innerHTML = '<div data-testid="cellInnerDiv">' + card('demo', '2') + '</div>';
  mount();
  expect(cell().style.display).toBe('none');
  article().insertAdjacentHTML('beforebegin', '<span data-testid="socialContext">转发</span>');
  await vi.waitFor(() => expect(cell().style.display).toBe(''));
});

it('cleans up dense hits without removing native posts', () => {
  column.innerHTML = Array.from({ length: 30 }, (_, i) => card('demo', String(i))).join('');
  const initial = [...column.querySelectorAll('article')];
  mount();
  expect(column.querySelectorAll('x-helper-cover')).toHaveLength(30);
  stop?.();
  expect(cover()).toBeNull();
  expect(column.querySelector('[inert]')).toBeNull();
  expect(initial.every((el, i) => el === column.querySelectorAll('article')[i])).toBe(true);
});

it('silences video playback and transfers active focus to reveal button (AC-F01-05)', () => {
  column.innerHTML = `
    <article data-testid="tweet" tabindex="0"><div>
      <div data-testid="User-Name"><a href="/demo/status/77"><time>1h</time></a></div>
      <button id="innerBtn" type="button">原帖内按钮</button>
      <video></video>
      <button data-testid="123-follow" aria-label="Follow @demo"></button>
    </div></article>`;
  const innerBtn = column.querySelector<HTMLButtonElement>('#innerBtn')!;
  const video = column.querySelector<HTMLVideoElement>('video')!;
  const pauseSpy = vi.spyOn(video, 'pause');
  video.muted = false;
  innerBtn.focus();
  expect(document.activeElement).toBe(innerBtn);

  mount();
  const host = cover()!;
  expect(host).not.toBeNull();
  expect(video.muted).toBe(true);
  // Focus moves onto the shadow host / reveal button rather than remaining stuck on inert button or dropping to body
  const revealBtn = host.shadowRoot!.querySelector('button')!;
  expect(host.shadowRoot!.activeElement === revealBtn || document.activeElement === host).toBe(true);

  video.dispatchEvent(new Event('play'));
  expect(pauseSpy).toHaveBeenCalled();

  stop?.();
  expect(video.muted).toBe(false);
});

it('activates on delayed first-screen identity and same-page switch from disabled @alice to enabled @bob (AC-F01-06)', async () => {
  const store: Record<string, unknown> = {
    [filterKey('alice')]: { enabled: false, blocked: ['demo'], allowed: [] },
    [filterKey('bob')]: { enabled: true, blocked: ['demo'], allowed: [] },
  };
  const listeners = new Set<(changes: Record<string, unknown>, area: string) => void>();
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'ext-test',
      getURL: (p: string) => 'chrome-extension://ext-test/' + p,
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    storage: {
      local: {
        get: async (k: string) => ({ [k]: store[k] }),
      },
      onChanged: {
        addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => listeners.add(fn),
        removeListener: (fn: (changes: Record<string, unknown>, area: string) => void) => listeners.delete(fn),
      },
    },
  });

  history.replaceState({}, '', '/home');
  column.setAttribute('data-testid', 'primaryColumn');
  const nav = document.createElement('header');
  document.body.prepend(nav);

  column.insertAdjacentHTML('afterbegin', tabs);
  stop = startHome();
  // 1. First screen: no profile link yet -> 0 covers
  expect(cover()).toBeNull();

  // 2. Delayed profile link arrives for disabled @alice -> heavy feed observer remains detached, 0 covers
  nav.innerHTML = '<a data-testid="AppTabBar_Profile_Link" href="/alice"></a>';
  await new Promise(r => setTimeout(r, 20));
  expect(cover()).toBeNull();

  // 3. Same-page switch from disabled @alice to enabled @bob -> automatically mounts @bob filter!
  nav.querySelector('a')!.setAttribute('href', '/bob');
  await expectCover(true);

  // Zero diagnostic pollution in storage
  expect(Object.keys(store)).toEqual([filterKey('alice'), filterKey('bob')]);
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
});

it('waits for positive tab evidence, tracks same-route switches and clears a temporary reveal', async () => {
  column.innerHTML = cellCard('1');
  const feed = bindFeed(column, match);
  stop = feed.stop;
  expect(cell().style.display).toBe('flex');
  column.insertAdjacentHTML('afterbegin', tabs);
  await vi.waitFor(() => expect(cell().style.display).toBe('none'));
  expect(cover()).toBeNull();
  expect(feed.control('show')).toEqual({ showing: true, count: 0 });
  expect(cell().style.display).toBe('flex');
  column.insertAdjacentHTML('beforeend', cellCard('2'));
  const [first, second] = column.querySelectorAll('[role="tab"]');
  first!.setAttribute('aria-selected', 'false');
  second!.setAttribute('aria-selected', 'true');
  await vi.waitFor(() => expect(feed.control('status')).toBeNull());
  expect(cell().style.display).toBe('flex');
  second!.setAttribute('aria-selected', 'false');
  first!.textContent = 'For you';
  first!.setAttribute('aria-selected', 'true');
  await vi.waitFor(() => expect(feed.control('status')).toEqual({ showing: false, count: 2 }));
  second!.setAttribute('aria-selected', 'true');
  await vi.waitFor(() => expect(cell().style.display).toBe('flex'));
});

it('clears the outer cell on replacement, shared rows, late protections and disposal', async () => {
  column.innerHTML = cellCard('1');
  mount();
  const original = cell();
  expect(original.style.display).toBe('none');
  original.innerHTML = card('safe', '2');
  await vi.waitFor(() => expect(original.style.display).toBe('flex'));
  original.innerHTML = card('demo', '3');
  await vi.waitFor(() => expect(original.style.display).toBe('none'));
  original.insertAdjacentHTML('beforeend', card('safe', '4'));
  await expectCover(true);
  expect(original.style.display).toBe('flex');
  expect(original.lastElementChild!.querySelector('[inert], x-helper-cover')).toBeNull();
  original.lastElementChild!.remove();
  await vi.waitFor(() => expect(original.style.display).toBe('none'));
  article().querySelector('button')!.setAttribute('data-testid', '123-unfollow');
  await vi.waitFor(() => expect(original.style.display).toBe('flex'));
  original.innerHTML = card('demo', '5');
  await vi.waitFor(() => expect(original.style.display).toBe('none'));
  stop?.();
  expect(original.style.display).toBe('flex');
  expect(original.querySelector('[inert], x-helper-cover')).toBeNull();
});

it('guards late media playback and restores mute state on temporary display', async () => {
  column.innerHTML = cellCard('9');
  const feed = mount();
  const video = document.createElement('video');
  const pause = vi.spyOn(video, 'pause');
  article().append(video);
  await vi.waitFor(() => expect(video.muted).toBe(true));
  video.dispatchEvent(new Event('play'));
  expect(pause).toHaveBeenCalled();
  feed.control('show');
  expect(video.muted).toBe(false);
  expect(cell().style.display).toBe('flex');
  feed.control('hide');
  expect(cell().style.display).toBe('none');
  const old = cell();
  old.remove();
  await vi.waitFor(() => expect(old.style.display).toBe('flex'));
  expect(video.muted).toBe(false);
});

it('keeps equal-height diagnostic mode and excludes zero-size nodes from the reading band', () => {
  column.innerHTML = cellCard('1');
  const diagnostics = createFeedDiagnostics();
  diagnostics.start();
  mount({ diagnostics });
  expect(cover()).not.toBeNull();
  expect(cell().style.display).toBe('flex');
  expect(diagnostics.exportSummary().feedPostSeen.totalEnteredCentralBand).toBe(0);
});

it('does not hide matching rows in an inactive panel or an unrecognized list', async () => {
  column.innerHTML = tabs +
    '<section role="tabpanel" id="for-you">' + cellCard('1') + '</section>' +
    '<section role="tabpanel" id="cached">' + cellCard('2') + '</section>';
  const tab = column.querySelector('[role="tab"]')!;
  tab.setAttribute('aria-controls', 'for-you');
  const feed = bindFeed(column, match);
  stop = feed.stop;
  expect(cell().style.display).toBe('none');
  expect(column.querySelector<HTMLElement>('#cached > div')!.style.display).toBe('flex');
  tab.textContent = '收藏列表';
  await vi.waitFor(() => expect(cell().style.display).toBe('flex'));
  expect(feed.control('show')).toBeNull();
});

it('rechecks overwritten styles and preserves host positioning and display on release', async () => {
  column.innerHTML = cellCard('1');
  mount();
  cell().style.cssText = 'transform:translateY(100px);display:grid!important';
  await vi.waitFor(() => expect(cell().style.display).toBe('none'));
  cell().style.transform = 'translateY(200px)';
  article().querySelector('a')!.href = '/safe/status/2';
  await vi.waitFor(() => expect(cell().style.display).toBe('grid'));
  expect(cell().style.getPropertyPriority('display')).toBe('important');
  expect(cell().style.transform).toBe('translateY(200px)');
});

const missing = (id: string) => card('demo', id).replace(/<button .*?<\/button>/, '');
const explicitSettings = { enabled: true, blocked: [], allowed: [], forYouMuted: ['demo'] };
function mountExplicit() {
  const feed = bindFeed(column, createFilter('reader', explicitSettings), {
    shield: { getViewer: () => 'reader', getSettings: () => explicitSettings },
  });
  stop = feed.stop;
  return feed;
}

it('prioritizes same-batch and late positive evidence across all cards even after recycling', async () => {
  column.innerHTML = tabs + missing('1') + missing('2');
  const feed = mountExplicit();
  expect(feed.control('status')?.count).toBe(2);
  const followed = card('demo', '3').replace('123-follow', '123-unfollow').replace('Follow @', 'Unfollow @');
  column.insertAdjacentHTML('beforeend', followed);
  await vi.waitFor(() => expect(feed.control('status')?.count).toBe(0));
  expect(feed.verifyPost('1', 'demo', true)?.relation).toBe('following');
  column.querySelectorAll('article')[2]!.remove();
  column.insertAdjacentHTML('beforeend', missing('4'));
  await vi.waitFor(() => expect(feed.verifyPost('4', 'demo', true)?.relation).toBe('following'));
  expect(cover()).toBeNull();
  feed.stop();
  column.innerHTML = tabs + missing('1') + followed;
  expect(mountExplicit().control('status')?.count).toBe(0);
});

it('excludes ambiguous controls, duplicate post contexts and late repost markers', async () => {
  column.innerHTML = tabs + card('demo', '2').replace('Follow @demo', 'Follow @other') + missing('3') + missing('3');
  const feed = mountExplicit();
  expect(readPost(article())?.relationConflict).toBe(true);
  expect(feed.verifyPost('3', 'demo', true)).toBeNull();
  expect(feed.control('status')?.count).toBe(2);
  column.querySelectorAll('article')[1]!.insertAdjacentHTML('beforeend', '<div data-testid="socialContext">Repost</div>');
  await vi.waitFor(() => expect(feed.control('status')?.count).toBe(1));
});

it('does not act on leftover Following rows when the tab switches before its list', async () => {
  column.innerHTML = tabs.replace('为你推荐', '正在关注') + missing('1');
  const feed = mountExplicit();
  expect(cover()).toBeNull();
  column.querySelector('[role="tab"]')!.textContent = '为你推荐';
  await vi.waitFor(() => expect(feed.control('status')?.count).toBe(0));
  expect(feed.verifyPost('1', 'demo', true)).toBeNull();
  article().querySelector('a')!.setAttribute('href', '/demo/status/2');
  await expectCover(true);
  expect(feed.verifyPost('2', 'demo', true)?.relation).toBe('unknown');
});

it('isolates the focusable embedded author without an explicit quote marker on the live layout', () => {
  const quoted = '<div role="link" tabindex="0"><div data-testid="User-Name">@demo<time>1h</time></div></div>';
  column.innerHTML = tabs + missing('4') + card('other', '5');
  for (const el of column.querySelectorAll('article')) el.insertAdjacentHTML('beforeend', quoted);
  const feed = mountExplicit();
  expect(feed.control('status')?.count).toBe(1);
  expect(article().querySelector('x-helper-cover')).toBeTruthy();
  expect(column.querySelector('article:last-child x-helper-cover')).toBeNull();
  expect(column.querySelectorAll('x-helper-shield').length).toBe(2);
  expect(column.querySelector('[role=link] x-helper-shield')).toBeNull();
  article().querySelector('[data-testid="User-Name"]')!.insertAdjacentHTML('afterbegin', '<a href="/other">other</a>');
  expect(readPost(article())).toBeNull();
});

function menuFixture(acceptClick = true) {
  history.replaceState({}, '', '/home');
  document.body.insertAdjacentHTML('afterbegin',
    '<a data-testid="AppTabBar_Profile_Link" href="/reader"></a><div id="layers"></div>');
  column.innerHTML = tabs + missing('1') + missing('2');
  article().insertAdjacentHTML('beforeend', '<button data-testid="caret" aria-expanded="false">更多</button>');
  const caret = article().querySelector('button')!;
  const portal = document.getElementById('layers')!;
  const feed = bindFeed(column, createFilter('reader', explicitSettings), {
    shield: { getViewer: () => 'reader', getSettings: () => explicitSettings, isUserAction: () => acceptClick },
  });
  stop = feed.stop;
  feed.control('show');
  caret.click();
  caret.setAttribute('aria-expanded', 'true');
  return { feed, caret, portal };
}

it.each(['取消关注 @Demo', 'Unfollow @demo'])('protects the exact author after an opened X menu reports %s', async text => {
  const { feed, caret, portal } = menuFixture();
  portal.innerHTML = '<div role="menu"><div role="menuitem"></div></div>';
  await new Promise(resolve => setTimeout(resolve, 0));
  portal.querySelector('[role="menuitem"]')!.textContent = text;
  await vi.waitFor(() => expect(feed.verifyPost('2', 'demo', true)?.relation).toBe('following'));
  caret.setAttribute('aria-expanded', 'false');
  portal.replaceChildren();
  expect(feed.control('hide')?.count).toBe(0);
  column.insertAdjacentHTML('beforeend', missing('3'));
  await vi.waitFor(() => expect(feed.verifyPost('3', 'demo', true)?.relation).toBe('following'));
  expect(feed.control('status')?.count).toBe(0);
});

it.each(['untrusted', 'other', 'follow', 'switched', 'recycled', 'closed', 'duplicate', 'quote'])(
  'ignores stale or ambiguous portal evidence (%s)', async scenario => {
    const { feed, caret, portal } = menuFixture(scenario !== 'untrusted');
    if (scenario === 'switched') document.querySelector('[data-testid="AppTabBar_Profile_Link"]')!.setAttribute('href', '/alice');
    if (scenario === 'recycled') article().querySelector('a')!.setAttribute('href', '/demo/status/9');
    if (scenario === 'closed') caret.setAttribute('aria-expanded', 'false');
    if (scenario === 'quote') {
      const quoted = document.createElement('div');
      quoted.setAttribute('data-testid', 'quoteTweet');
      article().append(quoted);
      quoted.append(caret);
    }
    const text = scenario === 'other' ? '取消关注 @other' : scenario === 'follow' ? '关注 @demo' : '取消关注 @demo';
    portal.innerHTML = ('<div role="menu"><div role="menuitem">' + text + '</div></div>').repeat(scenario === 'duplicate' ? 2 : 1);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(feed.verifyPost('2', 'demo', true)?.relation).toBe('unknown');
    expect(feed.control('hide')?.count).toBe(2);
  },
);

it('mounts shield only on unique focal status post off /home with zero covers and verifies ref.verifyAndReadPost context', async () => {
  let registeredOnMessage:
    | ((msg: unknown, sender: chrome.runtime.MessageSender, reply: (v: unknown) => void) => void)
    | undefined;
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'ext-test',
      getURL: (p: string) => 'chrome-extension://ext-test/' + p,
      onMessage: {
        addListener: (fn: typeof registeredOnMessage) => {
          registeredOnMessage = fn;
        },
        removeListener: vi.fn(),
      },
      sendMessage: vi.fn(),
    },
    storage: {
      local: {
        get: async () => ({ [filterKey('alice')]: { enabled: true, blocked: ['demo', 'replyer'], allowed: [] } }),
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  });

  history.replaceState({}, '', '/demo/status/7001');
  column.setAttribute('data-testid', 'primaryColumn');
  const nav = document.createElement('header');
  nav.innerHTML = '<a data-testid="AppTabBar_Profile_Link" href="/alice"></a>';
  document.body.prepend(nav);

  column.innerHTML = `
    <article data-testid="tweet" id="focal-7001">
      <div data-testid="User-Name"><span>Demo</span><a href="/demo/status/7001">@demo <time datetime="2026-12-28">1h</time></a></div>
      <div data-testid="tweetText">主帖详情可见正文</div>
      <button data-testid="1-follow" aria-label="Follow @demo"></button>
    </article>
    <article data-testid="tweet" id="reply-7002">
      <div data-testid="User-Name"><a href="/replyer/status/7002">@replyer <time>30m</time></a></div>
      <div data-testid="tweetText">评论区回复不挂载盾牌或过滤遮罩</div>
      <button data-testid="2-follow" aria-label="Follow @replyer"></button>
    </article>`;

  stop = startHome();
  await vi.waitFor(() => expect(column.querySelectorAll('x-helper-shield')).toHaveLength(1));
  expect(column.querySelector('#focal-7001 x-helper-shield')).not.toBeNull();
  expect(column.querySelector('#reply-7002 x-helper-shield')).toBeNull();
  // Zero covers and zero [inert] outside /home even though @demo and @replyer are in blocked list!
  expect(column.querySelectorAll('x-helper-cover')).toHaveLength(0);
  expect(column.querySelector('[inert]')).toBeNull();

  // Verify `ref.verifyAndReadPost` accepts exact context and rejects wrong viewer or route
  const callVerify = (payload: Record<string, unknown>) =>
    new Promise<unknown>(resolve => {
      registeredOnMessage?.(
        { type: 'ref.verifyAndReadPost', ...payload },
        { id: 'ext-test', url: 'chrome-extension://ext-test/background.js' } as chrome.runtime.MessageSender,
        resolve,
      );
    });

  expect(
    await callVerify({
      viewer: 'alice',
      postId: '7001',
      authorHandle: 'demo',
      routePathname: '/demo/status/7001',
    }),
  ).toEqual({
    ok: true,
    livePost: {
      postId: '7001',
      authorHandle: 'demo',
      authorName: 'Demo',
      publishedDate: '2026-12-28',
      text: '主帖详情可见正文',
      isExcerpt: false,
      externalLinks: [],
    },
  });

  expect(
    await callVerify({
      viewer: 'bob',
      postId: '7001',
      authorHandle: 'demo',
      routePathname: '/demo/status/7001',
    }),
  ).toEqual({ ok: false, code: 'STALE_CONTEXT' });

  const snapshot = (viewer: string) => callVerify({ type: 'library.snapshot', viewer });
  const focal = column.querySelector('#focal-7001')!;
  focal.insertAdjacentHTML('beforeend', `
    <div data-testid="quoteTweet"><button data-testid="tweet-text-show-more-link">显示更多</button></div>
  `);
  expect(await snapshot('bob')).toBeNull();
  expect(await snapshot('alice')).toMatchObject({ authorName: 'Demo', isExcerpt: false });
  const body = focal.querySelector('[data-testid="tweetText"]')!;
  body.insertAdjacentHTML('beforeend', `
    <span hidden>隐藏内容</span><button data-testid="tweet-text-show-more-link">显示更多</button>
  `);
  expect(await snapshot('alice')).toMatchObject({
    postId: '7001', text: '主帖详情可见正文', isExcerpt: true,
  });
  body.textContent = '长'.repeat(16_001);
  expect(await snapshot('alice')).toMatchObject({ text: body.textContent, isExcerpt: false });
  body.textContent = '长'.repeat(64_001);
  expect(await snapshot('alice')).toBeNull();

  // Attempting to verify a reply post (`7002`) on focal detail route `/demo/status/7001` MUST be rejected!
  expect(
    await callVerify({
      viewer: 'alice',
      postId: '7002',
      authorHandle: 'replyer',
      routePathname: '/demo/status/7001',
    }),
  ).toEqual({ ok: false, code: 'STALE_CONTEXT' });

  // Navigating to /explore unmounts all shields cleanly
  history.replaceState({}, '', '/explore');
  window.dispatchEvent(new PopStateEvent('popstate'));
  await vi.waitFor(() => expect(column.querySelectorAll('x-helper-shield')).toHaveLength(0));

  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
});

it('coexists across /home For-You, focal status detail route, and account switches without cross-post text bleed or stale mute leakage', async () => {
  let registeredOnMessage:
    | ((msg: unknown, sender: chrome.runtime.MessageSender, reply: (v: unknown) => void) => void)
    | undefined;
  const alicePartitionId = 'part_11111111-2222-4333-8444-555555555555';
  const store: Record<string, unknown> = {
    [filterKey('alice')]: {
      enabled: true,
      blocked: ['blocked_only'],
      allowed: [],
      mutePartitionId: alicePartitionId,
      revision: 'rev_alice_1',
    },
    [filterKey('bob')]: {
      enabled: false,
      blocked: [],
      allowed: [],
      revision: 'rev_bob_1',
    },
  };

  vi.stubGlobal('chrome', {
    runtime: {
      id: 'ext-test',
      getURL: (p: string) => 'chrome-extension://ext-test/' + p,
      onMessage: {
        addListener: (fn: typeof registeredOnMessage) => {
          registeredOnMessage = fn;
        },
        removeListener: vi.fn(),
      },
      sendMessage: vi.fn(async (msg: { type?: string; viewer?: string }) => {
        if (msg.type === 'filter.read' && msg.viewer === 'alice') {
          return {
            enabled: true,
            blocked: ['blocked_only'],
            allowed: [],
            mutePartitionId: alicePartitionId,
            forYouMuted: ['muted_author'],
            revision: 'rev_alice_1',
          };
        }
        return store[filterKey(msg.viewer ?? '')];
      }),
    },
    storage: {
      local: {
        get: async (k: string) => ({ [k]: store[k] }),
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  });

  const callContent = (payload: Record<string, unknown>) =>
    new Promise<unknown>(resolve => {
      registeredOnMessage?.(
        payload,
        { id: 'ext-test', url: 'chrome-extension://ext-test/background.js' } as chrome.runtime.MessageSender,
        resolve,
      );
    });

  try {
    history.replaceState({}, '', '/home');
    column.setAttribute('data-testid', 'primaryColumn');
    const nav = document.createElement('header');
    nav.innerHTML = '<a data-testid="AppTabBar_Profile_Link" href="/alice"></a>';
    document.body.prepend(nav);

    column.innerHTML =
      tabs +
      `
      <div data-testid="cellInnerDiv" id="cell-muted" style="display:flex">
        <article data-testid="tweet" id="home-muted-901">
          <div data-testid="User-Name"><span>Muted</span><a href="/muted_author/status/901">@muted_author <time datetime="2026-12-30">2h</time></a></div>
          <div data-testid="tweetText">首页被自动收起的原帖正文 901</div>
        </article>
      </div>
      <div data-testid="cellInnerDiv" id="cell-visible" style="display:flex">
        <article data-testid="tweet" id="home-visible-902">
          <div data-testid="User-Name"><span>BlockedUnknown</span><a href="/blocked_only/status/902">@blocked_only <time datetime="2026-12-30">1h</time></a></div>
          <div data-testid="tweetText">首页因关系未知保留的普通名单正文 902 <span hidden>隐藏片段</span></div>
        </article>
      </div>`;

    stop = startHome();
    await vi.waitFor(() => expect(column.querySelector<HTMLElement>('#cell-muted')!.style.display).toBe('none'));
    expect(column.querySelector<HTMLElement>('#cell-visible')!.style.display).toBe('flex');

    // Collapsed muted post 901 CANNOT be extracted as a visible reference card while hidden on /home
    expect(
      await callContent({
        type: 'ref.verifyAndReadPost',
        viewer: 'alice',
        postId: '901',
        authorHandle: 'muted_author',
        routePathname: '/home',
      }),
    ).toEqual({ ok: false, code: 'INVALID_INPUT' });

    // Conservatively kept unknown-relation post 902 CAN be verified for both Timeline and DT-01 on /home
    expect(
      await callContent({
        type: 'filter.verifyPostContext',
        viewer: 'alice',
        postId: '902',
        handle: 'blocked_only',
        mute: true,
      }),
    ).toEqual({ ok: true, protectedReason: 'unknown' });
    expect(
      await callContent({
        type: 'ref.verifyAndReadPost',
        viewer: 'alice',
        postId: '902',
        authorHandle: 'blocked_only',
        routePathname: '/home',
      }),
    ).toEqual({
      ok: true,
      livePost: {
        postId: '902',
        authorHandle: 'blocked_only',
        authorName: 'BlockedUnknown',
        publishedDate: '2026-12-30',
        text: '首页因关系未知保留的普通名单正文 902',
        isExcerpt: false,
        externalLinks: [],
      },
    });

    // Navigate SPA-style to focal status detail route of @muted_author/status/901 -> 0 covers, no cross-post bleed from 902!
    history.replaceState({}, '', '/muted_author/status/901');
    column.innerHTML = `
      <article data-testid="tweet" id="detail-901">
        <div data-testid="User-Name"><span>MutedDetail</span><a href="/muted_author/status/901">@muted_author <time datetime="2026-12-30">2h</time></a></div>
        <div data-testid="tweetText">详情页展开后的完整主帖正文 901</div>
      </article>
      <article data-testid="tweet" id="detail-reply-999">
        <div data-testid="User-Name"><a href="/blocked_only/status/902">@blocked_only <time>1h</time></a></div>
        <div data-testid="tweetText">评论区同名回复绝不串回首页 902</div>
      </article>`;
    window.dispatchEvent(new PopStateEvent('popstate'));

    await vi.waitFor(() => expect(column.querySelectorAll('x-helper-shield')).toHaveLength(1));
    expect(column.querySelector('#detail-901 x-helper-shield')).not.toBeNull();
    expect(column.querySelector('#detail-reply-999 x-helper-shield')).toBeNull();
    expect(column.querySelectorAll('x-helper-cover')).toHaveLength(0);

    // Detail page allows DT-01 & non-mute personal list check on focal post 901, while rejecting mute and rejecting reply 902
    expect(
      await callContent({
        type: 'ref.verifyAndReadPost',
        viewer: 'alice',
        postId: '901',
        authorHandle: 'muted_author',
        routePathname: '/muted_author/status/901',
      }),
    ).toEqual({
      ok: true,
      livePost: {
        postId: '901',
        authorHandle: 'muted_author',
        authorName: 'MutedDetail',
        publishedDate: '2026-12-30',
        text: '详情页展开后的完整主帖正文 901',
        isExcerpt: false,
        externalLinks: [],
      },
    });
    expect(
      await callContent({
        type: 'ref.verifyAndReadPost',
        viewer: 'alice',
        postId: '902',
        authorHandle: 'blocked_only',
        routePathname: '/muted_author/status/901',
      }),
    ).toEqual({ ok: false, code: 'STALE_CONTEXT' });
    expect(
      await callContent({
        type: 'filter.verifyPostContext',
        viewer: 'alice',
        postId: '901',
        handle: 'muted_author',
        mute: false,
      }),
    ).toEqual({ ok: true, protectedReason: 'not_for_you' });
    expect(
      await callContent({
        type: 'filter.verifyPostContext',
        viewer: 'alice',
        postId: '901',
        handle: 'muted_author',
        mute: true,
      }),
    ).toEqual({ ok: false });

    // Switch logged-in account on same page from @alice to @bob -> rejects stale @alice context immediately
    nav.querySelector('a')!.setAttribute('href', '/bob');
    await vi.waitFor(() =>
      expect(
        callContent({
          type: 'ref.verifyAndReadPost',
          viewer: 'alice',
          postId: '901',
          authorHandle: 'muted_author',
          routePathname: '/muted_author/status/901',
        }),
      ).resolves.toEqual({ ok: false, code: 'STALE_CONTEXT' }),
    );
  } finally {
    stop?.();
    stop = undefined;
    vi.unstubAllGlobals();
  }
});
