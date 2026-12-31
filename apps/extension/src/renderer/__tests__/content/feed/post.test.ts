// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { createFilter } from '@xh/domain';
import type { Post } from '@xh/domain';
import { readPost } from '../../../content/feed/post';

const userSlot = (author: string, id: string, time = '5m', datetime?: string) =>
  `<div data-testid="User-Name"><a href="/${author}">${author}</a>` +
  `<a href="/${author}/status/${id}"><time${datetime ? ` datetime="${datetime}"` : ''}>${time}</time></a></div>`;

const control = (
  kind: 'follow' | 'unfollow',
  label: string,
  tag: 'button' | 'role' | 'span' = 'button',
  id = '1',
) =>
  tag === 'button'
    ? `<button data-testid="${id}-${kind}" aria-label="${label}"></button>`
    : tag === 'role'
      ? `<div role="button" data-testid="${id}-${kind}" aria-label="${label}"></div>`
      : `<span data-testid="${id}-${kind}" aria-label="${label}"></span>`;

const tweet = (inner: string, idAttr = '') =>
  `<article data-testid="tweet"${idAttr ? ` id="${idAttr}"` : ''}>${inner}</article>`;

const quoteBox = (inner: string) => `<div data-testid="quoteTweet" role="link">${inner}</div>`;

function mountOuterArticle(html: string): HTMLElement {
  document.body.innerHTML = html;
  const article = document.body.querySelector<HTMLElement>('article[data-testid="tweet"]');
  if (!article) throw new Error('Expected outer article[data-testid="tweet"]');
  return article;
}

describe('readPost quote nesting and conservative relationship parsing (AC-F01-01 / AC-F01-02)', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it.each<{ name: string; html: string; expected: Post }>([
    {
      name: 'resolves outer author and postId when outer and quoted posts differ in author and timestamp',
      html: tweet(
        userSlot('Alice', '1001', '5m', '2026-12-30T06:00:00.000Z') +
          quoteBox(userSlot('Bob', '2002', '18h', '2026-12-29T12:00:00.000Z')),
      ),
      expected: { id: '1001', author: 'alice', relation: 'unknown', viaOtherAccount: false },
    },
    {
      name: 'ignores quoted timestamp even when quoteTweet precedes outer User-Name and href has trailing slash',
      html: tweet(
        quoteBox(userSlot('bob', '2002', '18h')) +
          '<div data-testid="User-Name"><a href="/mori/status/1009/"><time>1m</time></a></div>',
      ),
      expected: { id: '1009', author: 'mori', relation: 'unknown', viaOtherAccount: false },
    },
    {
      name: 'ignores sole follow control inside quoteTweet targeting quoted author',
      html: tweet(
        userSlot('alice', '4001') + quoteBox(userSlot('bob', '4002', '2h') + control('follow', 'Follow @bob')),
      ),
      expected: { id: '4001', author: 'alice', relation: 'unknown', relationConflict: true, viaOtherAccount: false },
    },
    {
      name: 'ignores sole unfollow control inside quoteTweet targeting quoted author',
      html: tweet(
        userSlot('alice', '4003') + quoteBox(userSlot('bob', '4004', '6h') + control('unfollow', 'Unfollow @bob')),
      ),
      expected: { id: '4003', author: 'alice', relation: 'unknown', relationConflict: true, viaOtherAccount: false },
    },
    {
      name: 'ignores sole follow control inside quoteTweet even when self-quoting same outer author @alice',
      html: tweet(
        userSlot('alice', '4005') + quoteBox(userSlot('alice', '4000', '1d') + control('follow', 'Follow @alice')),
      ),
      expected: { id: '4005', author: 'alice', relation: 'unknown', relationConflict: true, viaOtherAccount: false },
    },
    {
      name: 'ignores sole follow control inside nested article without quoteTweet even for same outer author @alice',
      html: tweet(
        userSlot('alice', '4006') +
          `<div>${tweet(userSlot('alice', '4000', '1d') + control('follow', 'Follow @alice'))}</div>`,
      ),
      expected: { id: '4006', author: 'alice', relation: 'unknown', relationConflict: true, viaOtherAccount: false },
    },
  ])('$name', ({ html, expected }) => {
    expect(readPost(mountOuterArticle(html))).toEqual(expected);
  });

  it.each<{ name: string; wrapQuote: (inner: string) => string; outerId: string }>([
    {
      name: 'rejects nested quote article inside quoteTweet and keeps blocked quote author unfiltered (AC-F01-02)',
      wrapQuote: quoteBox,
      outerId: '3001',
    },
    {
      name: 'rejects nested quote article without quoteTweet marker and keeps outer judgment intact (AC-F01-02)',
      wrapQuote: inner => `<div class="nested-quote-shell">${inner}</div>`,
      outerId: '3003',
    },
  ])('$name', ({ wrapQuote, outerId }) => {
    const outer = mountOuterArticle(
      tweet(
        userSlot('mori', outerId, '10m') +
          wrapQuote(tweet(userSlot('bob', '3002', '3h') + control('follow', 'Follow @bob'), 'nested-card')),
        'outer-card',
      ),
    );
    const nested = document.body.querySelector<HTMLElement>('#nested-card');
    if (!nested) throw new Error('Expected #nested-card');

    const parsedOuter = readPost(outer);
    expect(parsedOuter).toEqual({
      id: outerId,
      author: 'mori',
      relation: 'unknown',
      relationConflict: true,
      viaOtherAccount: false,
    });
    expect(readPost(nested)).toBeNull();

    const filterBlockedQuoteAuthor = createFilter('alice', {
      enabled: true,
      blocked: ['bob'],
      subscribedBlocked: ['bob'],
      allowed: [],
    });
    expect(parsedOuter && filterBlockedQuoteAuthor(parsedOuter)).toBe(false);
  });

  it('returns null when an article is mounted directly inside a quoteTweet container', () => {
    document.body.innerHTML = quoteBox(
      tweet(userSlot('bob', '3005', '5h') + control('follow', 'Follow @bob'), 'standalone-quoted'),
    );
    const standalone = document.body.querySelector<HTMLElement>('#standalone-quoted');
    if (!standalone) throw new Error('Expected #standalone-quoted');
    expect(readPost(standalone)).toBeNull();
  });

  it.each<{ name: string; id: string; author: string; controlsHtml: string; relationConflict?: true }>([
    {
      name: 'missing relationship control defaults to unknown',
      id: '5001',
      author: 'bob',
      controlsHtml: '',
    },
    {
      name: 'conflicting follow and unfollow controls for same author resolve to unknown',
      id: '6001',
      author: 'alice',
      controlsHtml: control('follow', 'Follow @alice', 'button', '1') + control('unfollow', 'Unfollow @alice', 'button', '1'),
      relationConflict: true,
    },
    {
      name: 'multiple follow controls on the same card resolve to unknown',
      id: '6002',
      author: 'alice',
      controlsHtml: control('follow', 'Follow @alice', 'button', '1') + control('follow', 'Follow @bob', 'button', '2'),
      relationConflict: true,
    },
    {
      name: 'follow control pointing to another handle resolves to unknown',
      id: '7001',
      author: 'alice',
      controlsHtml: control('follow', 'Follow @bob'),
      relationConflict: true,
    },
    {
      name: 'unfollow control pointing to another handle resolves to unknown',
      id: '7002',
      author: 'alice',
      controlsHtml: control('unfollow', 'Unfollow @bob'),
      relationConflict: true,
    },
    {
      name: 'follow control mentioning multiple handles resolves to unknown',
      id: '7003',
      author: 'alice',
      controlsHtml: control('follow', 'Follow @alice and @bob'),
      relationConflict: true,
    },
    {
      name: 'unfollow control mentioning multiple handles resolves to unknown',
      id: '7004',
      author: 'alice',
      controlsHtml: control('unfollow', 'Unfollow @alice and @bob'),
      relationConflict: true,
    },
    {
      name: 'control without button tag or role=button resolves to unknown',
      id: '7005',
      author: 'alice',
      controlsHtml: control('follow', 'Follow @alice', 'span'),
      relationConflict: true,
    },
    {
      name: 'follow control with ambiguous action wording resolves to unknown',
      id: '7006',
      author: 'alice',
      controlsHtml: control('follow', 'Pending request @alice'),
      relationConflict: true,
    },
    {
      name: 'control missing aria-label resolves to unknown',
      id: '7007',
      author: 'alice',
      controlsHtml: '<button data-testid="1-unfollow"></button>',
      relationConflict: true,
    },
  ])('$name (AC-F01-01 conservative pass-through)', ({ id, author, controlsHtml, relationConflict }) => {
    const post = readPost(mountOuterArticle(tweet(userSlot(author, id) + controlsHtml)));
    expect(post).toEqual({
      id,
      author,
      relation: 'unknown',
      viaOtherAccount: false,
      ...(relationConflict ? { relationConflict: true } : {}),
    });

    const filter = createFilter('mori', {
      enabled: true,
      blocked: [author],
      subscribedBlocked: [author],
      allowed: [],
    });
    expect(post && filter(post)).toBe(false);

    const explicitMuteFilter = createFilter('mori', {
      enabled: true,
      blocked: [],
      allowed: [],
      forYouMuted: [author],
    });
    expect(post && explicitMuteFilter(post)).toBe(!relationConflict);
  });

  it.each<{ name: string; html: string; expected: Post; shouldFilterWhenBlocked: boolean }>([
    {
      name: 'recognizes English unfollow button with mixed-case handle as following',
      html: tweet(userSlot('Alice', '8001', '1h') + control('unfollow', 'Unfollow @ALICE')),
      expected: { id: '8001', author: 'alice', relation: 'following', viaOtherAccount: false },
      shouldFilterWhenBlocked: false,
    },
    {
      name: 'recognizes localized role=button unfollow control as following',
      html: tweet(userSlot('mori', '8002', '2h') + control('unfollow', '取消关注 @mori', 'role')),
      expected: { id: '8002', author: 'mori', relation: 'following', viaOtherAccount: false },
      shouldFilterWhenBlocked: false,
    },
    {
      name: 'recognizes English follow button as not-following',
      html: tweet(userSlot('Bob', '8003', '30m') + control('follow', 'Follow @bob')),
      expected: { id: '8003', author: 'bob', relation: 'not-following', viaOtherAccount: false },
      shouldFilterWhenBlocked: true,
    },
    {
      name: 'recognizes Simplified Chinese role=button follow control and enclosing repost socialContext',
      html:
        '<div data-testid="cellInnerDiv"><span data-testid="socialContext">@mori 已转帖</span>' +
        tweet(userSlot('example', '8004', '45m') + control('follow', '关注 @example', 'role')) +
        '</div>',
      expected: { id: '8004', author: 'example', relation: 'not-following', viaOtherAccount: true },
      shouldFilterWhenBlocked: false,
    },
    {
      name: 'recognizes Traditional Chinese follow button as not-following',
      html: tweet(userSlot('example', '8005', '50m') + control('follow', '跟隨 @example')),
      expected: { id: '8005', author: 'example', relation: 'not-following', viaOtherAccount: false },
      shouldFilterWhenBlocked: true,
    },
  ])('$name', ({ html, expected, shouldFilterWhenBlocked }) => {
    const post = readPost(mountOuterArticle(html));
    expect(post).toEqual(expected);

    const filter = createFilter('reader', {
      enabled: true,
      blocked: [expected.author],
      allowed: [],
    });
    expect(post && filter(post)).toBe(shouldFilterWhenBlocked);
  });

  it.each<{ name: string; html: string }>([
    {
      name: 'returns null when outer User-Name lacks timestamp link while quoteTweet has one',
      html: tweet('<div data-testid="User-Name"><a href="/mori">@mori</a></div>' + quoteBox(userSlot('bob', '2002'))),
    },
    {
      name: 'refuses to guess when two outer User-Name timestamp slots exist',
      html: tweet(userSlot('alice', '9001', '1h') + userSlot('bob', '9002', '2h') + control('follow', 'Follow @alice')),
    },
    {
      name: 'refuses to guess when a single outer User-Name slot contains two timestamp links',
      html: tweet(
        '<div data-testid="User-Name">' +
          '<a href="/alice/status/9003"><time>1h</time></a>' +
          '<a href="/alice/status/9004"><time>2h</time></a>' +
          '</div>' +
          control('follow', 'Follow @alice'),
      ),
    },
    {
      name: 'returns null when outer status handle exceeds 15 characters',
      html: tweet(userSlot('abcdefghijklmnop', '9005', '1h')),
    },
    {
      name: 'returns null when outer timestamp link points to a non-status path',
      html: tweet('<div data-testid="User-Name"><a href="/alice/likes"><time>1h</time></a></div>'),
    },
  ])('$name', ({ html }) => {
    expect(readPost(mountOuterArticle(html))).toBeNull();
  });
});
