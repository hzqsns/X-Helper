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
afterEach(() => { stop?.(); stop = undefined; document.body.replaceChildren(); });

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
