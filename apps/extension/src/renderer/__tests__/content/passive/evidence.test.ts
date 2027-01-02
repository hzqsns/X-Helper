// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { parseOfficialXArchive } from '@xh/domain/timeline';
import {
  extractColumnPassiveRecords,
  readPageStructuredEvidence,
  resolveVerifiedViewerIdentity,
} from '../../../content/passive/evidence';

const SNOWFLAKE_MORI = '1874000000000000042';
const SNOWFLAKE_ALICE = '1874000000000000777';

describe('renderer/content/passive/evidence public DOM stable authorship & 6-category classifier parity', () => {
  afterEach(() => {
    document.cookie = 'twid=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    history.replaceState({}, '', '/home');
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  it('resolves viewer identity strictly from public page-displayed DOM evidence and NEVER reads document.cookie / twid', () => {
    // Even if `document.cookie` contains a `twid` cookie, handle-only DOM MUST conservatively return null!
    document.cookie = `twid=u%3D${SNOWFLAKE_MORI}`;
    document.body.innerHTML = '<nav><a data-testid="AppTabBar_Profile_Link" href="/mori">Profile</a></nav>';
    expect(resolveVerifiedViewerIdentity(document, '/home')).toBeNull();

    // Handle stuffed into data-user-id -> rejected!
    document
      .querySelector('[data-testid="AppTabBar_Profile_Link"]')!
      .setAttribute('data-user-id', 'mori');
    expect(resolveVerifiedViewerIdentity(document, '/home')).toBeNull();

    // Public DOM numeric account ID on AppTabBar_Profile_Link -> verified!
    document
      .querySelector('[data-testid="AppTabBar_Profile_Link"]')!
      .setAttribute('data-user-id', SNOWFLAKE_MORI);
    expect(resolveVerifiedViewerIdentity(document, '/home')).toEqual({
      handle: 'mori',
      accountId: SNOWFLAKE_MORI,
    });

    // Public Schema.org ProfilePage JSON-LD on own profile `/mori` (with handle-only nav link and zero cookie reliance) -> verified!
    document.cookie = 'twid=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    document
      .querySelector('[data-testid="AppTabBar_Profile_Link"]')!
      .removeAttribute('data-user-id');
    history.replaceState({}, '', '/mori');
    document.head.innerHTML = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'ProfilePage',
      mainEntity: { '@type': 'Person', additionalName: 'mori', identifier: SNOWFLAKE_MORI },
    })}</script>`;
    expect(resolveVerifiedViewerIdentity(document, '/mori')).toEqual({
      handle: 'mori',
      accountId: SNOWFLAKE_MORI,
    });

    // Conflicting DOM data-account-id vs page JSON-LD -> conservatively returns null!
    document
      .querySelector('[data-testid="AppTabBar_Profile_Link"]')!
      .setAttribute('data-account-id', SNOWFLAKE_ALICE);
    expect(resolveVerifiedViewerIdentity(document, '/mori')).toBeNull();

    // Conflicting SideNav_AccountSwitcher_Button handle during mid-switch -> conservatively returns null!
    document
      .querySelector('[data-testid="AppTabBar_Profile_Link"]')!
      .setAttribute('data-account-id', SNOWFLAKE_MORI);
    document.body.insertAdjacentHTML(
      'beforeend',
      '<button data-testid="SideNav_AccountSwitcher_Button">@alice</button>',
    );
    expect(resolveVerifiedViewerIdentity(document, '/mori')).toBeNull();
  });

  it('rejects handle-only articles, foreign follow controls, missing/invalid datetimes, and SPA stale JSON-LD', () => {
    history.replaceState({}, '', '/home');
    document.body.innerHTML = `
      <a data-testid="AppTabBar_Profile_Link" href="/mori" data-account-id="${SNOWFLAKE_MORI}"></a>
      <main data-testid="primaryColumn">
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" id="handle-only">
            <div data-testid="User-Name">
              <span>Mori @mori</span>
              <a href="/mori/status/101"><time datetime="2025-12-31T09:00:00.000Z">1h</time></a>
            </div>
            <div data-testid="tweetText">仅有同 @mori handle、无稳定数字作者 ID 的卡片</div>
          </article>
        </div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" id="relative-time-only" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name">
              <span>Mori @mori</span>
              <a href="/mori/status/102"><time>2h</time></a>
            </div>
            <div data-testid="tweetText">缺少可信 datetime 属性的相对时间卡片</div>
          </article>
        </div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" id="bad-leap-date" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name">
              <span>Mori @mori</span>
              <a href="/mori/status/103"><time datetime="2025-02-29T09:00:00.000Z">Feb 29</time></a>
            </div>
            <div data-testid="tweetText">非法平年闰日时间戳</div>
          </article>
        </div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" id="conflicting-author-ids" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name">
              <a href="/i/user/${SNOWFLAKE_ALICE}">Mori</a>
              <a href="/mori/status/104"><time datetime="2025-12-31T09:00:00.000Z">1h</time></a>
            </div>
            <div data-testid="tweetText">矛盾作者 ID 卡片</div>
          </article>
        </div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" id="has-follow-btn" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name">
              <a href="/mori/status/105"><time datetime="2025-12-31T09:00:00.000Z">1h</time></a>
            </div>
            <button data-testid="${SNOWFLAKE_ALICE}-follow" aria-label="Follow @mori"></button>
            <div data-testid="tweetText">带外部关注按钮的卡片绝非本人帖</div>
          </article>
        </div>
      </main>
    `;

    // Note: card #104 has conflicting author IDs on a @mori card; test clean viewer identity against the column
    const viewer = { handle: 'mori', accountId: SNOWFLAKE_MORI };
    const column = document.querySelector('[data-testid="primaryColumn"]')!;
    const out = extractColumnPassiveRecords(column, {
      doc: document,
      pathname: '/home',
      viewer,
      nowMs: 1_767_171_600_000,
      dateFormatter: { kind: 'utc_offset', utcOffsetMinutes: 0 },
    });

    expect(out.records).toEqual([]);
    expect(out.abandonedByReason.insufficient_author_evidence).toBe(1);
    expect(out.abandonedByReason.missing_or_invalid_datetime).toBe(2);
    expect(out.abandonedByReason.ambiguous_author_evidence).toBe(1);
    expect(out.abandonedByReason.not_self_author).toBe(1);

    // SPA stale JSON-LD: route is `/mori`, JSON-LD says `mori` / SNOWFLAKE_MORI, but live `[data-testid="UserName"]` already rendered `@alice`
    history.replaceState({}, '', '/mori');
    document.head.innerHTML = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'ProfilePage',
      mainEntity: { '@type': 'Person', additionalName: 'mori', identifier: SNOWFLAKE_MORI },
    })}</script>`;
    column.innerHTML = `<div data-testid="UserName">Alice @alice</div>`;
    expect(readPageStructuredEvidence(document, '/mori').profileOwner).toBeNull();
  });

  it('produces 100% identical verdicts to parseOfficialXArchive across all 6 post categories (AC-F05-03)', () => {
    const accountJs = `window.YTD.account.part0 = [${JSON.stringify({
      account: {
        username: 'mori',
        accountId: SNOWFLAKE_MORI,
        accountDisplayName: 'Mori',
      },
    })}]`;

    const tweetsJs = `window.YTD.tweets.part0 = ${JSON.stringify([
      {
        tweet: {
          id_str: '2001',
          retweeted: true,
          created_at: '2025-12-31T08:00:00.000Z',
          full_text: '纯转发样本 A',
        },
      },
      {
        tweet: {
          id_str: '2002',
          retweeted: false,
          created_at: '2025-12-31T08:10:00.000Z',
          full_text: 'RT @alice: 纯转发样本 B',
          entities: {
            user_mentions: [{ screen_name: 'alice', id_str: SNOWFLAKE_ALICE, indices: [3, 9] }],
            urls: [],
          },
        },
      },
      {
        tweet: {
          id_str: '1001',
          created_at: '2025-12-31T09:00:00.000Z',
          full_text: '本人自串推根帖完整正文',
          truncated: false,
        },
      },
      {
        tweet: {
          id_str: '1002',
          in_reply_to_status_id_str: '1001',
          in_reply_to_user_id_str: SNOWFLAKE_MORI,
          created_at: '2025-12-31T09:05:00.000Z',
          full_text: '本人自串推第 2 条',
        },
      },
      {
        tweet: {
          id_str: '1003',
          in_reply_to_status_id_str: '1002',
          in_reply_to_user_id_str: SNOWFLAKE_MORI,
          created_at: '2025-12-31T09:10:00.000Z',
          full_text: '本人自串推第 3 条',
        },
      },
      {
        tweet: {
          id_str: '3001',
          in_reply_to_status_id_str: '8888',
          in_reply_to_user_id_str: SNOWFLAKE_ALICE,
          created_at: '2025-12-31T10:00:00.000Z',
          full_text: '@alice 普通回复他人',
        },
      },
      {
        tweet: {
          id_str: '3002',
          in_reply_to_status_id_str: '3001',
          in_reply_to_user_id_str: SNOWFLAKE_MORI,
          created_at: '2025-12-31T10:05:00.000Z',
          full_text: '挂在回复他人串下的本人跟帖',
        },
      },
      {
        tweet: {
          id_str: '3003',
          in_reply_to_status_id_str: '9999',
          in_reply_to_user_id_str: SNOWFLAKE_MORI,
          created_at: '2025-12-31T10:10:00.000Z',
          full_text: '孤立未确认父帖的回复',
        },
      },
      {
        tweet: {
          id_str: '1004',
          created_at: '2025-12-31T11:00:00.000Z',
          full_text: '本人带评引用说明 https://github.com/nodejs/node',
          entities: {
            user_mentions: [],
            urls: [
              {
                url: 'https://t.co/q1',
                expanded_url: 'https://x.com/alice/status/7777',
                display_url: 'x.com/alice/status/7777',
              },
              {
                url: 'https://t.co/gh1',
                expanded_url: 'https://github.com/nodejs/node',
                display_url: 'github.com/nodejs/node',
              },
            ],
          },
        },
      },
      {
        tweet: {
          id_str: '1005',
          retweeted: false,
          created_at: '2025-12-31T12:00:00.000Z',
          full_text: 'RT Linux 6.12 preempt-rt 实时内核调度延迟笔记',
          entities: { user_mentions: [], urls: [] },
        },
      },
      {
        tweet: {
          id_str: '1006',
          retweeted: false,
          created_at: '2025-12-31T12:30:00.000Z',
          full_text: 'RT @60fps: compositor frame pacing notes',
          entities: { user_mentions: [], urls: [] },
        },
      },
      {
        tweet: {
          id_str: '1001',
          created_at: '2025-12-31T09:00:00.000Z',
          full_text: '本人自串推根帖……',
          truncated: true,
        },
      },
    ])}`;

    const archiveResult = parseOfficialXArchive({
      partitionId: 'part_mori_test',
      ownerAccountId: SNOWFLAKE_MORI,
      dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      files: [
        { fileName: 'data/account.js', content: accountJs },
        { fileName: 'data/tweets.js', content: tweetsJs },
      ],
    });
    expect(archiveResult.ok).toBe(true);
    if (!archiveResult.ok) return;

    // Render the exact same 6 categories on `/mori/with_replies` with public ProfilePage JSON-LD (zero cookies!)
    history.replaceState({}, '', '/mori/with_replies');
    document.head.innerHTML = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'ProfilePage',
      mainEntity: { '@type': 'Person', additionalName: 'mori', identifier: SNOWFLAKE_MORI },
    })}</script>`;

    document.body.innerHTML = `
      <a data-testid="AppTabBar_Profile_Link" href="/mori"></a>
      <main data-testid="primaryColumn">
        <div data-testid="UserName">Mori @mori</div>

        <!-- 2001: Pure repost via socialContext -->
        <div data-testid="cellInnerDiv">
          <span data-testid="socialContext">You reposted</span>
          <article data-testid="tweet" data-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name"><a href="/mori/status/2001"><time datetime="2025-12-31T08:00:00.000Z">8:00</time></a></div>
            <div data-testid="tweetText">纯转发样本 A</div>
          </article>
        </div>

        <!-- 2002: Pure repost via RT @alice: mention link -->
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><a href="/mori/status/2002"><time datetime="2025-12-31T08:10:00.000Z">8:10</time></a></div>
            <div data-testid="tweetText"><span>RT </span><a href="/alice">@alice</a><span>: 纯转发样本 B</span></div>
          </article>
        </div>

        <!-- 1001 -> 1002 -> 1003: Confirmed self-thread (with pinned marker on 1001!) -->
        <div data-testid="cellInnerDiv">
          <span data-testid="socialContext">已置顶</span>
          <article data-testid="tweet">
            <div data-testid="User-Name"><span>Mori @mori</span><a href="/mori/status/1001"><time datetime="2025-12-31T09:00:00.000Z">9:00</time></a></div>
            <div data-testid="tweetText">本人自串推根帖完整正文</div>
          </article>
        </div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" data-in-reply-to-status-id="1001" data-in-reply-to-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name"><a href="/mori/status/1002"><time datetime="2025-12-31T09:05:00.000Z">9:05</time></a></div>
            <div data-testid="tweetText">本人自串推第 2 条</div>
          </article>
        </div>
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" data-in-reply-to-status-id="1002" data-in-reply-to-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name"><a href="/mori/status/1003"><time datetime="2025-12-31T09:10:00.000Z">9:10</time></a></div>
            <div data-testid="tweetText">本人自串推第 3 条</div>
          </article>
        </div>

        <!-- 3001: Normal reply to @alice -->
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><a href="/mori/status/3001"><time datetime="2025-12-31T10:00:00.000Z">10:00</time></a></div>
            <div>Replying to <a href="/alice">@alice</a></div>
            <div data-testid="tweetText">@alice 普通回复他人</div>
          </article>
        </div>

        <!-- 3002: Self-reply hanging under 3001 (which replied to @alice) -->
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" data-in-reply-to-status-id="3001" data-in-reply-to-user-id="${SNOWFLAKE_MORI}">
            <div data-testid="User-Name"><a href="/mori/status/3002"><time datetime="2025-12-31T10:05:00.000Z">10:05</time></a></div>
            <div data-testid="tweetText">挂在回复他人串下的本人跟帖</div>
          </article>
        </div>

        <!-- 3003: Orphan unconfirmed reply ("Replying to @mori" with unknown missing parent) -->
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><a href="/mori/status/3003"><time datetime="2025-12-31T10:10:00.000Z">10:10</time></a></div>
            <div>回复 <a href="/mori">@mori</a></div>
            <div data-testid="tweetText">孤立未确认父帖的回复</div>
          </article>
        </div>

        <!-- 1004: Self quote post quoting @alice with external GitHub link -->
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><a href="/mori/status/1004"><time datetime="2025-12-31T11:00:00.000Z">11:00</time></a></div>
            <div data-testid="tweetText">
              <span>本人带评引用说明 </span>
              <a href="https://github.com/nodejs/node">github.com/nodejs/node</a>
            </div>
            <div data-testid="quoteTweet">
              <div data-testid="User-Name"><a href="/alice">@alice</a><a href="/alice/status/7777"><time datetime="2025-12-30T01:00:00.000Z">1d</time></a></div>
              <div data-testid="tweetText">被引用他人的原文与外链 <a href="https://evil-leak.example.com">leak</a></div>
            </div>
          </article>
        </div>

        <!-- 1005: Technical original starting with "RT " -->
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><a href="/mori/status/1005"><time datetime="2025-12-31T12:00:00.000Z">12:00</time></a></div>
            <div data-testid="tweetText">RT Linux 6.12 preempt-rt 实时内核调度延迟笔记</div>
          </article>
        </div>

        <!-- 1006: Technical original starting with "RT @60fps: " (structured spans, zero mention link) -->
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet" data-is-repost="false">
            <div data-testid="User-Name"><a href="/mori/status/1006"><time datetime="2025-12-31T12:30:00.000Z">12:30</time></a></div>
            <div data-testid="tweetText"><span>RT @60fps: compositor frame pacing notes</span></div>
          </article>
        </div>

        <!-- Duplicate 1001 as folded short excerpt -->
        <div data-testid="cellInnerDiv">
          <article data-testid="tweet">
            <div data-testid="User-Name"><a href="/mori/status/1001"><time datetime="2025-12-31T09:00:00.000Z">9:00</time></a></div>
            <div data-testid="tweetText">本人自串推根帖……</div>
            <button data-testid="tweet-text-show-more-link" type="button">显示更多</button>
          </article>
        </div>
      </main>
    `;

    const viewer = resolveVerifiedViewerIdentity(document, '/mori/with_replies')!;
    const webResult = extractColumnPassiveRecords(
      document.querySelector('[data-testid="primaryColumn"]')!,
      {
        doc: document,
        pathname: '/mori/with_replies',
        viewer,
        nowMs: 1_767_180_000_000,
        dateFormatter: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      },
    );

    expect(
      webResult.records.map(r => ({
        postId: r.postId,
        kind: r.postKind,
        publishedDate: r.publishedDate,
        isExcerpt: r.isExcerpt,
      })),
    ).toEqual(
      archiveResult.posts.map(p => ({
        postId: p.postId,
        kind: p.postKind,
        publishedDate: p.publishedDate,
        isExcerpt: p.isExcerpt,
      })),
    );

    const quote1004 = webResult.records.find(r => r.postId === '1004');
    expect(quote1004?.text).not.toContain('被引用他人的原文');
    expect(quote1004?.externalLinks).toEqual([
      { url: 'https://github.com/nodejs/node', label: 'github.com/nodejs/node' },
    ]);
  });
});
