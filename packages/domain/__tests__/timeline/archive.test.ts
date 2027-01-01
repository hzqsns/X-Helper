import { describe, expect, it } from 'vitest';
import {
  evaluateOnThisDayRecall,
  mergeRecallTimelineBatch,
  parseArchiveCreatedAtMs,
  parseOfficialXArchive,
  unwrapOfficialArchiveJsonArray,
} from '@xh/domain/timeline';

const PART_A = 'part_a_mori';
const PART_B = 'part_b_work';
const SNOWFLAKE_OWNER_A = '1874000000000000042';
const SNOWFLAKE_OWNER_B = '1874000000000000099';
const SNOWFLAKE_ALICE = '1874000000000000777';

function makeAccountJs(
  accountId = SNOWFLAKE_OWNER_A,
  username = 'mori',
  accountDisplayName = 'Mori',
): string {
  return `window.YTD.account.part0 = [\n  {\n    "account" : {\n      "username" : "${username}",\n      "accountId" : "${accountId}",\n      "accountDisplayName" : "${accountDisplayName}"\n    }\n  }\n]`;
}

describe('F05 official X archive pure parser & normalizer (T-P4-01 / AC-F05-01, 03, 07)', () => {
  it('blocks script injection and wrapper-slicing bypasses with zero execution while supporting YTD tweets, legacy tweet, and pure JSON arrays (AC-F05-01)', () => {
    const validBody = '[{"tweet":{"id_str":"101","created_at":"Tue Dec 31 09:00:00 +0000 2024","full_text":"hi"}}]';
    const globalProbe = globalThis as Record<string, unknown>;
    delete globalProbe.__xhArchiveExploit;

    const maliciousCases: readonly [string, string][] = [
      ['data/tweets.js', `globalThis.__xhArchiveExploit = 1; window.YTD.tweets.part0 = ${validBody}`],
      ['data/tweets.js', `window.YTD.tweets.part0 = ${validBody}; globalThis.__xhArchiveExploit = 2`],
      // Attempted loose `[ ... ]` first-to-last bracket slicing bypass with two arrays and executable code between them
      [
        'data/tweets.js',
        `window.YTD.tweets.part0 = ${validBody}; globalThis.__xhArchiveExploit = [3]`,
      ],
      [
        'data/tweets.js',
        'window.YTD.tweets.part0 = [(() => { globalThis.__xhArchiveExploit = 4; return {}; })()]',
      ],
      ['data/tweets.js', `/* comment */ window.YTD.tweets.part0 = ${validBody}`],
      ['data/tweets.js', `window.YTD.tweets.part0 = ${validBody};;`],
      ['data/tweets.js', `${validBody};`],
      // Cross-namespace / wrong part number / disallowed file paths
      ['data/tweets.js', `window.YTD.account.part0 = ${validBody}`],
      ['data/account.js', `window.YTD.tweets.part0 = ${validBody}`],
      ['data/tweets-part2.js', `window.YTD.tweets.part1 = ${validBody}`],
      ['data/likes.js', `window.YTD.like.part0 = ${validBody}`],
      ['../data/tweets.js', `window.YTD.tweets.part0 = ${validBody}`],
    ];

    for (const [fileName, content] of maliciousCases) {
      const res = unwrapOfficialArchiveJsonArray(fileName, content);
      expect(res.ok).toBe(false);
    }
    expect(globalProbe.__xhArchiveExploit).toBeUndefined();

    // Accepts BOM + trailing semicolon on official wrapper, verified legacy `tweet.js` / `tweet-part1.js`, and pure JSON array
    expect(
      unwrapOfficialArchiveJsonArray(
        'data/tweets.js',
        `\uFEFFwindow.YTD.tweets.part0 = ${validBody};\n`,
      ).ok,
    ).toBe(true);
    expect(
      unwrapOfficialArchiveJsonArray('data/tweet.js', `window.YTD.tweet.part0 = ${validBody}`).ok,
    ).toBe(true);
    expect(
      unwrapOfficialArchiveJsonArray('data/tweets.js', `window.YTD.tweet.part0 = ${validBody}`).ok,
    ).toBe(true);
    expect(
      unwrapOfficialArchiveJsonArray('tweet-part1.js', `window.YTD.tweet.part1 = ${validBody}`).ok,
    ).toBe(true);
    expect(unwrapOfficialArchiveJsonArray('tweets.js', validBody).ok).toBe(true);
  });

  it('preserves exact 64-bit Snowflake decimal IDs even when unquoted in JSON, without touching string text or floats', () => {
    // 1874123456789012345 > Number.MAX_SAFE_INTEGER (IEEE-754 float64 would round it to 1874123456789012200)
    const rawAccountWithUnquotedBigInt =
      'window.YTD.account.part0 = [{"account":{"accountId":1874000000000000042,"username":"mori_renamed","accountDisplayName":"Mori"}}]';
    const rawTweetsWithUnquotedBigInts = `window.YTD.tweets.part0 = [
      {
        "tweet": {
          "id": 1874123456789012345,
          "created_at": "Tue Dec 31 09:00:00 +0000 2024",
          "full_text": "大整数正文数字原样保留: 1874123456789012345, 浮点 3.14159265358979323846"
        }
      },
      {
        "tweet": {
          "id": 1874123456789012349,
          "in_reply_to_status_id": 1874123456789012345,
          "in_reply_to_user_id": 1874000000000000042,
          "created_at": "Tue Dec 31 09:05:00 +0000 2024",
          "full_text": "紧接 64 位 ID 根帖的本人串推"
        }
      }
    ]`;

    const parsed = parseOfficialXArchive({
      partitionId: PART_A,
      ownerAccountId: SNOWFLAKE_OWNER_A,
      dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      files: [
        { fileName: 'data/account.js', content: rawAccountWithUnquotedBigInt },
        { fileName: 'data/tweets.js', content: rawTweetsWithUnquotedBigInts },
      ],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.posts.map(p => ({ id: p.postId, kind: p.postKind, parent: p.inReplyToPostId }))).toEqual([
      { id: '1874123456789012345', kind: 'self_original', parent: undefined },
      {
        id: '1874123456789012349',
        kind: 'self_thread',
        parent: '1874123456789012345',
      },
    ]);
    expect(parsed.posts[0]?.text).toContain('1874123456789012345');
  });

  it('rejects cross-account archives (even with identical @handle), handle-only accounts, missing/empty/duplicate files, and over-limit inputs', () => {
    const emptyTweets = 'window.YTD.tweets.part0 = []';

    // Same @mori username & displayName, but different immutable accountId -> rejected!
    expect(
      parseOfficialXArchive({
        partitionId: PART_A,
        ownerAccountId: SNOWFLAKE_OWNER_A,
        dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
        files: [
          { fileName: 'account.js', content: makeAccountJs(SNOWFLAKE_OWNER_B, 'mori', 'Mori') },
          { fileName: 'tweets.js', content: emptyTweets },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_MISMATCH' });

    // Old handle-only account object without immutable accountId -> rejected!
    expect(
      parseOfficialXArchive({
        partitionId: PART_A,
        ownerAccountId: SNOWFLAKE_OWNER_A,
        dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
        files: [
          {
            fileName: 'account.js',
            content: 'window.YTD.account.part0 = [{"account":{"username":"mori"}}]',
          },
          { fileName: 'tweets.js', content: emptyTweets },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_ACCOUNT_SCHEMA' });

    // Missing ownerAccountId or @handle passed as ownerAccountId -> rejected!
    expect(
      parseOfficialXArchive({
        partitionId: PART_A,
        ownerAccountId: '@mori',
        dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
        files: [
          { fileName: 'account.js', content: makeAccountJs() },
          { fileName: 'tweets.js', content: emptyTweets },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_OWNER_ACCOUNT_ID' });

    // Missing account.js or missing tweets.js or empty file text or duplicate part slot
    expect(
      parseOfficialXArchive({
        partitionId: PART_A,
        ownerAccountId: SNOWFLAKE_OWNER_A,
        dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
        files: [{ fileName: 'tweets.js', content: emptyTweets }],
      }),
    ).toMatchObject({ ok: false, code: 'MISSING_ACCOUNT_FILE' });

    expect(
      parseOfficialXArchive({
        partitionId: PART_A,
        ownerAccountId: SNOWFLAKE_OWNER_A,
        dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
        files: [{ fileName: 'account.js', content: makeAccountJs() }],
      }),
    ).toMatchObject({ ok: false, code: 'MISSING_TWEETS_FILE' });

    expect(
      parseOfficialXArchive({
        partitionId: PART_A,
        ownerAccountId: SNOWFLAKE_OWNER_A,
        dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
        files: [
          { fileName: 'account.js', content: makeAccountJs() },
          { fileName: 'tweets.js', content: '   ' },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_ARCHIVE_WRAPPER' });

    expect(
      parseOfficialXArchive({
        partitionId: PART_A,
        ownerAccountId: SNOWFLAKE_OWNER_A,
        dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
        files: [
          { fileName: 'account.js', content: makeAccountJs() },
          { fileName: 'data/tweets.js', content: emptyTweets },
          { fileName: 'tweets.js', content: emptyTweets },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'DUPLICATE_ARCHIVE_FILE' });

    // Batch size > 200 rejected; valid empty tweets array succeeds with 0 posts
    expect(
      parseOfficialXArchive({
        partitionId: PART_A,
        ownerAccountId: SNOWFLAKE_OWNER_A,
        dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
        batchSize: 201,
        files: [
          { fileName: 'account.js', content: makeAccountJs() },
          { fileName: 'tweets.js', content: emptyTweets },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_BATCH_SIZE' });

    const validZeroTweets = parseOfficialXArchive({
      partitionId: PART_A,
      ownerAccountId: SNOWFLAKE_OWNER_A,
      dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      files: [
        { fileName: 'account.js', content: makeAccountJs() },
        { fileName: 'tweets.js', content: emptyTweets },
      ],
    });
    expect(validZeroTweets.ok && validZeroTweets.posts).toEqual([]);
    expect(validZeroTweets.ok && validZeroTweets.batches).toEqual([]);
  });

  it('resolves cross-file out-of-order self-threads, quotes, "RT " technical posts, deduplication, invalid dates, rejection counts, and <=200 batching (AC-F05-03, AC-F05-07)', () => {
    // Prevent V8 month-overflow rollover on non-existent calendar dates
    expect(parseArchiveCreatedAtMs('Wed Feb 29 12:00:00 +0000 2025')).toBeNull();
    expect(parseArchiveCreatedAtMs('Thu Feb 30 12:00:00 +0000 2024')).toBeNull();
    expect(parseArchiveCreatedAtMs('2025-02-29T12:00:00.000Z')).toBeNull();
    expect(parseArchiveCreatedAtMs('2024-04-31T08:00:00Z')).toBeNull();
    expect(parseArchiveCreatedAtMs('Tue Dec 31 25:00:00 +0000 2024')).toBeNull();

    // Part 2 supplied BEFORE Part 1 and Part 0, with out-of-order thread_3 -> thread_2 -> thread_1
    const part2 = `window.YTD.tweets.part2 = ${JSON.stringify([
      {
        tweet: {
          id_str: '1003',
          in_reply_to_status_id_str: '1002',
          in_reply_to_user_id_str: SNOWFLAKE_OWNER_A,
          created_at: 'Tue Dec 31 11:00:00 +0000 2024',
          full_text: '跨文件乱序串推第 3 条',
        },
      },
      // Truncated duplicate of 1001 (must not degrade full text in part0, and must count as deduplicated)
      {
        tweet: {
          id_str: '1001',
          created_at: 'Tue Dec 31 09:00:00 +0000 2024',
          full_text: '跨文件串推首帖折叠版……',
          truncated: true,
        },
      },
      // Stripped X archive native retweet (retweeted: false + RT @alice: + user_mentions at [3, 9]) -> pure_repost
      {
        tweet: {
          id_str: '2001',
          retweeted: false,
          created_at: 'Tue Dec 31 12:00:00 +0000 2024',
          full_text: 'RT @alice: upstream announcement',
          entities: {
            user_mentions: [{ screen_name: 'alice', id_str: SNOWFLAKE_ALICE, indices: ['3', '9'] }],
            urls: [],
          },
        },
      },
      // Explicit retweeted: true -> pure_repost
      {
        tweet: {
          id_str: '2002',
          retweeted: true,
          created_at: 'Tue Dec 31 12:05:00 +0000 2024',
          full_text: '转发内容',
        },
      },
    ])}`;

    const part1 = `window.YTD.tweets.part1 = ${JSON.stringify([
      {
        tweet: {
          id_str: '1002',
          in_reply_to_status_id_str: '1001',
          in_reply_to_user_id_str: SNOWFLAKE_OWNER_A,
          created_at: 'Tue Dec 31 10:00:00 +0000 2024',
          full_text: '跨文件乱序串推第 2 条',
        },
      },
      // Technical original post starting with "RT " -> MUST BE KEPT as self_original!
      {
        tweet: {
          id_str: '1004',
          retweeted: false,
          created_at: 'Tue Dec 31 13:00:00 +0000 2024',
          full_text: 'RT Linux 6.12 preempt-rt 实时内核调度延迟测试记录',
          entities: { user_mentions: [], urls: [] },
        },
      },
      // Technical post starting with "RT @60fps: " where user_mentions is explicitly [] and retweeted is false -> NOT a mention retweet, KEPT!
      {
        tweet: {
          id_str: '1005',
          retweeted: false,
          created_at: 'Tue Dec 31 13:30:00 +0000 2024',
          full_text: 'RT @60fps: compositor frame pacing notes',
          entities: { user_mentions: [], urls: [] },
        },
      },
      // Missing user_mentions (incomplete structural evidence) on `RT @mori: ...` -> conservatively excluded
      {
        tweet: {
          id_str: '2003',
          retweeted: false,
          created_at: 'Tue Dec 31 13:45:00 +0000 2024',
          full_text: 'RT @mori: 缺失结构化字段的转推外壳',
          entities: { urls: [] },
        },
      },
      // Self quote post via status URL in entities.urls + external GitHub link
      {
        tweet: {
          id_str: '1006',
          created_at: 'Tue Dec 31 14:00:00 +0000 2024',
          full_text: '引用并补充说明 https://t.co/q1 https://t.co/gh1',
          entities: {
            user_mentions: [],
            urls: [
              {
                url: 'https://t.co/q1',
                expanded_url: 'https://x.com/alice/status/999888777',
                display_url: 'x.com/alice/status/999888777',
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
    ])}`;

    const part0 = `window.YTD.tweets.part0 = ${JSON.stringify([
      {
        tweet: {
          id_str: '1001',
          created_at: 'Tue Dec 31 09:00:00 +0000 2024',
          full_text: '跨文件串推首帖完整长文内容',
          truncated: false,
        },
      },
      // Normal reply to another user -> reply_to_other
      {
        tweet: {
          id_str: '3001',
          in_reply_to_status_id_str: '8881',
          in_reply_to_user_id_str: SNOWFLAKE_ALICE,
          created_at: 'Tue Dec 31 15:00:00 +0000 2024',
          full_text: '@alice 普通回复他人',
        },
      },
      // Self reply hanging under 3001 (which replied to @alice) -> reply_to_other
      {
        tweet: {
          id_str: '3002',
          in_reply_to_status_id_str: '3001',
          in_reply_to_user_id_str: SNOWFLAKE_OWNER_A,
          created_at: 'Tue Dec 31 15:10:00 +0000 2024',
          full_text: '挂在他人回复串下的本人跟帖',
        },
      },
      // Orphan self reply whose parent 9999 is missing from archive -> unconfirmed_reply
      {
        tweet: {
          id_str: '3003',
          in_reply_to_status_id_str: '9999',
          in_reply_to_user_id_str: SNOWFLAKE_OWNER_A,
          created_at: 'Tue Dec 31 15:20:00 +0000 2024',
          full_text: '父帖缺失无法确认的孤立回复',
        },
      },
      // Foreign author tweet slipped into archive -> foreign_author
      {
        tweet: {
          id_str: '3004',
          user_id_str: SNOWFLAKE_ALICE,
          created_at: 'Tue Dec 31 15:30:00 +0000 2024',
          full_text: '混入的非本人条目',
        },
      },
      // Invalid calendar date -> invalid_date
      {
        tweet: {
          id_str: '3005',
          created_at: 'Wed Feb 29 12:00:00 +0000 2025',
          full_text: '平年闰日非法日期',
        },
      },
      // Malformed entry (id vs id_str conflict) -> malformed_entry
      {
        tweet: {
          id_str: '3006',
          id: '3007',
          created_at: 'Tue Dec 31 15:40:00 +0000 2024',
          full_text: 'ID 冲突损坏条目',
        },
      },
    ])}`;

    const parsed = parseOfficialXArchive({
      partitionId: PART_A,
      ownerAccountId: SNOWFLAKE_OWNER_A,
      dateNormalizer: { kind: 'iana_time_zone', timeZone: 'UTC' },
      batchSize: 4,
      files: [
        { fileName: 'data/tweets-part2.js', content: part2 },
        { fileName: 'data/account.js', content: makeAccountJs() },
        { fileName: 'data/tweets-part1.js', content: part1 },
        { fileName: 'data/tweets.js', content: part0 },
      ],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.posts.map(p => ({ id: p.postId, kind: p.postKind, source: p.source }))).toEqual([
      { id: '1001', kind: 'self_original', source: 'official_archive' },
      { id: '1002', kind: 'self_thread', source: 'official_archive' },
      { id: '1003', kind: 'self_thread', source: 'official_archive' },
      { id: '1004', kind: 'self_original', source: 'official_archive' },
      { id: '1005', kind: 'self_original', source: 'official_archive' },
      { id: '1006', kind: 'self_quote', source: 'official_archive' },
    ]);
    expect(parsed.posts[0]?.text).toBe('跨文件串推首帖完整长文内容');
    expect(parsed.posts[0]?.isExcerpt).toBe(false);
    expect(parsed.posts[4]?.postId).toBe('1005');
    expect(parsed.posts[4]?.text).toBe('RT @60fps: compositor frame pacing notes');
    expect(parsed.posts[5]?.externalLinks).toEqual([
      { url: 'https://github.com/nodejs/node', label: 'github.com/nodejs/node' },
    ]);
    expect(parsed.batches.map(b => b.length)).toEqual([4, 2]);

    // Exact accounting identity: rawTweetCount === acceptedCount + deduplicatedCount + rejectedTotal
    expect(parsed.stats).toEqual({
      rawTweetCount: 16,
      acceptedCount: 6,
      deduplicatedCount: 1,
      rejectedTotal: 9,
      rejectedByReason: {
        malformed_entry: 1,
        foreign_author: 1,
        invalid_date: 1,
        pure_repost: 3,
        reply_to_other: 2,
        unconfirmed_reply: 1,
      },
    });
    expect(
      parsed.stats.acceptedCount + parsed.stats.deduplicatedCount + parsed.stats.rejectedTotal,
    ).toBe(parsed.stats.rawTweetCount);

    // Direct handoff into F05 On-This-Day recall & cross-partition isolation + passive excerpt non-degradation
    const partBArchive = parseOfficialXArchive({
      partitionId: PART_B,
      ownerAccountId: SNOWFLAKE_OWNER_B,
      dateNormalizer: { kind: 'host_formatter', formatLocalDate: () => '2024-12-31' },
      files: [
        { fileName: 'account.js', content: makeAccountJs(SNOWFLAKE_OWNER_B, 'mori_work', 'Mori Work') },
        {
          fileName: 'tweets.js',
          content: `window.YTD.tweets.part0 = [{"tweet":{"id_str":"1001","created_at":"Tue Dec 31 08:00:00 +0000 2024","full_text":"B 区同 ID 原帖"}}]`,
        },
      ],
    });
    expect(partBArchive.ok).toBe(true);
    if (!partBArchive.ok) return;

    const combinedStore = mergeRecallTimelineBatch(
      [...parsed.posts, ...partBArchive.posts],
      [
        {
          partitionId: PART_A,
          postId: '1001',
          publishedDate: '2024-12-31',
          text: '网页短节选不得覆盖档案长文',
          isExcerpt: true,
          source: 'web_passive',
          isSelfAuthor: true,
          authorAccountId: SNOWFLAKE_OWNER_A,
        },
      ],
    );

    const recallA = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: SNOWFLAKE_OWNER_A,
      localDate: '2026-12-31',
      posts: combinedStore,
    });
    expect(recallA.ok && recallA.items.map(i => i.postId)).toEqual([
      '1001',
      '1002',
      '1003',
      '1004',
      '1005',
      '1006',
    ]);
    expect(recallA.ok && recallA.items[0]?.text).toBe('跨文件串推首帖完整长文内容');
  });

  it('chunks large archives by default <=200 batch size and applies explicit timezone normalization at day boundaries', () => {
    // 2024-12-31T16:30:00Z -> 2024-12-31 in UTC, 2025-01-01 in Asia/Shanghai (UTC+8)
    const boundaryTweet = `window.YTD.tweets.part0 = [{"tweet":{"id_str":"5001","created_at":"Tue Dec 31 16:30:00 +0000 2024","full_text":"跨日界时间归一"}}]`;
    const inUtc = parseOfficialXArchive({
      partitionId: PART_A,
      ownerAccountId: SNOWFLAKE_OWNER_A,
      dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      files: [
        { fileName: 'account.js', content: makeAccountJs() },
        { fileName: 'tweets.js', content: boundaryTweet },
      ],
    });
    const inShanghai = parseOfficialXArchive({
      partitionId: PART_A,
      ownerAccountId: SNOWFLAKE_OWNER_A,
      dateNormalizer: { kind: 'iana_time_zone', timeZone: 'Asia/Shanghai' },
      files: [
        { fileName: 'account.js', content: makeAccountJs() },
        { fileName: 'tweets.js', content: boundaryTweet },
      ],
    });
    expect(inUtc.ok && inUtc.posts[0]?.publishedDate).toBe('2024-12-31');
    expect(inShanghai.ok && inShanghai.posts[0]?.publishedDate).toBe('2025-01-01');

    // 405 posts -> default batchSize 200 produces [200, 200, 5]
    const bulkItems = Array.from({ length: 405 }, (_, i) => ({
      tweet: {
        id_str: String(10_000 + i),
        created_at: 'Tue Dec 31 09:00:00 +0000 2024',
        full_text: `批量导入条目 ${i}`,
      },
    }));
    const bulkParsed = parseOfficialXArchive({
      partitionId: PART_A,
      ownerAccountId: SNOWFLAKE_OWNER_A,
      dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      files: [
        { fileName: 'account.js', content: makeAccountJs() },
        { fileName: 'tweets.js', content: `window.YTD.tweets.part0 = ${JSON.stringify(bulkItems)}` },
      ],
    });
    expect(bulkParsed.ok && bulkParsed.batches.map(b => b.length)).toEqual([200, 200, 5]);
  });

  it('verifies all explicit author/account IDs without ?? masking, rejects blank cards, preserves order-independent 2/3-copy accounting, and runs archive -> mergeRecallTimelineBatch x2 -> evaluateOnThisDayRecall', () => {
    const parseRows = (rows: readonly unknown[], acctContent = makeAccountJs()) =>
      parseOfficialXArchive({
        partitionId: PART_A,
        ownerAccountId: SNOWFLAKE_OWNER_A,
        dateNormalizer: { kind: 'iana_time_zone', timeZone: 'Asia/Shanghai' },
        files: [
          { fileName: 'account.js', content: acctContent },
          { fileName: 'tweets.js', content: `window.YTD.tweets.part0 = ${JSON.stringify(rows)};` },
        ],
      });

    const mkRow = (idStr: string, extra: Record<string, unknown> = {}) => ({
      tweet: {
        id: idStr,
        id_str: idStr,
        created_at: 'Sun Dec 31 16:10:00 +0000 2023',
        full_text: `合成笔记 ${idStr}`,
        entities: { urls: [] },
        ...extra,
      },
    });

    // 1. Account wrapper contradictory IDs must fail
    const contradictoryAccount =
      `window.YTD.account.part0 = [{"account":{"accountId":"${SNOWFLAKE_OWNER_A}","id_str":"17","username":"mori"}}];`;
    expect(parseRows([mkRow('1')], contradictoryAccount)).toMatchObject({
      ok: false,
      code: 'INVALID_ACCOUNT_SCHEMA',
    });
    const extraOuterAccountField =
      `window.YTD.account.part0 = [{"accountId":"17","account":{"accountId":"${SNOWFLAKE_OWNER_A}","username":"mori"}}];`;
    expect(parseRows([mkRow('1')], extraOuterAccountField)).toMatchObject({
      ok: false,
      code: 'INVALID_ACCOUNT_SCHEMA',
    });

    // 2. Single foreign author_id AND contradictory user_id_str + nested user.id_str / user_id / author_id
    for (const badAuthorExtra of [
      { author_id: '17' },
      { author_id_str: '17' },
      { user_id_str: SNOWFLAKE_OWNER_A, user: { id_str: '17' } },
      { user_id_str: SNOWFLAKE_OWNER_A, user_id: 17 },
      { authorAccountId: SNOWFLAKE_OWNER_A, author_id: '17' },
    ]) {
      const res = parseRows([mkRow('700', badAuthorExtra)]);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.stats.acceptedCount).toBe(0);
      expect(res.stats.rejectedByReason.foreign_author).toBe(1);
      expect(
        res.stats.acceptedCount + res.stats.deduplicatedCount + res.stats.rejectedTotal,
      ).toBe(res.stats.rawTweetCount);
    }

    // 3. Whitespace-only blank tweet without links/content is rejected and never creates an empty card
    const blankRes = parseRows([mkRow('701', { full_text: '   \n\t  ' })]);
    expect(blankRes.ok && blankRes.stats.acceptedCount).toBe(0);
    expect(blankRes.ok && blankRes.stats.rejectedByReason.malformed_entry).toBe(1);

    // 4. Order-independent accounting across 2-copy and 3-copy permutations (foreign, repost, reply_to_other)
    const clean = mkRow('800');
    const foreign = mkRow('800', { user_id_str: '17' });
    const repost = mkRow('800', { full_text: 'RT @alice: 转发文本' });
    const replyOther = mkRow('800', {
      in_reply_to_status_id_str: '900',
      in_reply_to_user_id_str: '17',
    });

    for (const pair of [
      [clean, foreign],
      [foreign, clean],
    ]) {
      const r = parseRows(pair);
      expect(r.ok && r.stats).toMatchObject({
        rawTweetCount: 2,
        acceptedCount: 0,
        deduplicatedCount: 1,
        rejectedTotal: 1,
        rejectedByReason: { foreign_author: 1 },
      });
    }

    const tripleForeignOrders = [
      [clean, clean, foreign],
      [clean, foreign, clean],
      [foreign, clean, clean],
    ];
    for (const triple of tripleForeignOrders) {
      const r = parseRows(triple);
      expect(r.ok && r.stats).toMatchObject({
        rawTweetCount: 3,
        acceptedCount: 0,
        deduplicatedCount: 2,
        rejectedTotal: 1,
        rejectedByReason: { foreign_author: 1 },
      });
    }

    for (const triple of [
      [clean, repost, clean],
      [repost, clean, clean],
      [clean, clean, repost],
    ]) {
      const r = parseRows(triple);
      expect(r.ok && r.stats).toMatchObject({
        rawTweetCount: 3,
        acceptedCount: 0,
        deduplicatedCount: 2,
        rejectedTotal: 1,
        rejectedByReason: { pure_repost: 1 },
      });
    }

    for (const triple of [
      [clean, replyOther, clean],
      [replyOther, clean, clean],
      [clean, clean, replyOther],
    ]) {
      const r = parseRows(triple);
      expect(r.ok && r.stats).toMatchObject({
        rawTweetCount: 3,
        acceptedCount: 0,
        deduplicatedCount: 2,
        rejectedTotal: 1,
        rejectedByReason: { reply_to_other: 1 },
      });
    }

    // 5. Realistic archive -> mergeRecallTimelineBatch twice -> evaluateOnThisDayRecall
    // Preserves 2 existing web_passive posts and yields identical recall business fields.
    const existingPassive = [
      {
        partitionId: PART_A,
        postId: '1980000000000000021',
        publishedDate: '2025-01-01',
        publishedAtMs: Date.UTC(2024, 11, 31, 17, 0, 0),
        text: '原有网页被动增量帖 21',
        isExcerpt: false,
        source: 'web_passive' as const,
        authorAccountId: SNOWFLAKE_OWNER_A,
        isSelfAuthor: true,
      },
      {
        partitionId: PART_A,
        postId: '1980000000000000022',
        publishedDate: '2025-01-01',
        publishedAtMs: Date.UTC(2024, 11, 31, 18, 0, 0),
        text: '原有网页被动增量帖 22',
        isExcerpt: false,
        source: 'web_passive' as const,
        authorAccountId: SNOWFLAKE_OWNER_A,
        isSelfAuthor: true,
      },
    ];

    const archiveResult = parseOfficialXArchive({
      partitionId: PART_A,
      ownerAccountId: SNOWFLAKE_OWNER_A,
      dateNormalizer: { kind: 'iana_time_zone', timeZone: 'Asia/Shanghai' },
      files: [
        { fileName: 'data/account.js', content: makeAccountJs() },
        {
          fileName: 'data/tweets-part1.js',
          content: `window.YTD.tweets.part1 = ${JSON.stringify([
            mkRow('1980000000000000002', {
              in_reply_to_status_id_str: '1980000000000000001',
              in_reply_to_user_id_str: SNOWFLAKE_OWNER_A,
              full_text: '跨年元旦串推第二条',
            }),
            mkRow('1980000000000000003', {
              is_quote_status: true,
              quoted_status_id_str: '1980000000000000999',
              full_text: '跨年元旦本人引用点评',
            }),
            mkRow('1980000000000000004', { full_text: '   ' }),
            mkRow('1980000000000000005', { author_id: '17', full_text: '外人帖子' }),
          ])};`,
        },
        {
          fileName: 'data/tweets.js',
          content: `window.YTD.tweets.part0 = ${JSON.stringify([
            mkRow('1980000000000000001', {
              full_text: 'RT 实时音频流水线跨年总结首帖',
            }),
            mkRow('1980000000000000006', {
              full_text: 'RT @mori: 缺失结构化字段的转推不混入',
            }),
          ])};`,
        },
      ],
    });
    expect(archiveResult.ok).toBe(true);
    if (!archiveResult.ok) return;

    const mergedOnce = mergeRecallTimelineBatch(existingPassive, archiveResult.posts, {
      ownerAccountId: SNOWFLAKE_OWNER_A,
    });
    const mergedTwice = mergeRecallTimelineBatch(mergedOnce, archiveResult.posts, {
      ownerAccountId: SNOWFLAKE_OWNER_A,
    });

    const recallOnce = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: SNOWFLAKE_OWNER_A,
      localDate: '2027-01-01',
      posts: mergedOnce,
    });
    const recallTwice = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: SNOWFLAKE_OWNER_A,
      localDate: '2027-01-01',
      posts: mergedTwice,
    });

    expect(recallOnce.ok && recallTwice.ok).toBe(true);
    if (!recallOnce.ok || !recallTwice.ok) return;

    const projectBusinessFields = (items: typeof recallOnce.items) =>
      items.map(i => ({
        postId: i.postId,
        publishedDate: i.publishedDate,
        postKind: i.postKind,
        source: i.source,
        text: i.text,
        isExcerpt: i.isExcerpt,
      }));

    expect(projectBusinessFields(recallOnce.items)).toEqual(
      projectBusinessFields(recallTwice.items),
    );
    expect(projectBusinessFields(recallTwice.items)).toEqual([
      {
        postId: '1980000000000000021',
        publishedDate: '2025-01-01',
        postKind: 'self_original',
        source: 'web_passive',
        text: '原有网页被动增量帖 21',
        isExcerpt: false,
      },
      {
        postId: '1980000000000000022',
        publishedDate: '2025-01-01',
        postKind: 'self_original',
        source: 'web_passive',
        text: '原有网页被动增量帖 22',
        isExcerpt: false,
      },
      {
        postId: '1980000000000000001',
        publishedDate: '2024-01-01',
        postKind: 'self_original',
        source: 'official_archive',
        text: 'RT 实时音频流水线跨年总结首帖',
        isExcerpt: false,
      },
      {
        postId: '1980000000000000002',
        publishedDate: '2024-01-01',
        postKind: 'self_thread',
        source: 'official_archive',
        text: '跨年元旦串推第二条',
        isExcerpt: false,
      },
      {
        postId: '1980000000000000003',
        publishedDate: '2024-01-01',
        postKind: 'self_quote',
        source: 'official_archive',
        text: '跨年元旦本人引用点评',
        isExcerpt: false,
      },
    ]);

    // 6. Structured RT matrix: positive technical originals vs matched mentions / incomplete evidence / explicit retweeted_status
    const rtMatrix = parseRows([
      // Positive A: explicit retweeted=false + user_mentions=[] disproves mention repost
      mkRow('9101', {
        retweeted: false,
        full_text: 'RT @60fps: compositor frame pacing notes',
        entities: { user_mentions: [], urls: [] },
      }),
      // Positive B: explicit retweeted=false + later mention (index 14, not index 3) keeps technical original
      mkRow('9102', {
        retweeted: false,
        full_text: 'RT @60fps: cc @alice for frame pacing',
        entities: {
          user_mentions: [{ screen_name: 'alice', id_str: SNOWFLAKE_ALICE, indices: ['14', '20'] }],
          urls: [],
        },
      }),
      // Negative A: explicit retweeted=false + matching mention at [3, 8] -> excluded
      mkRow('9201', {
        retweeted: false,
        full_text: 'RT @mori: 带匹配提及实体的转推',
        entities: {
          user_mentions: [{ screen_name: 'mori', id_str: SNOWFLAKE_OWNER_A, indices: ['3', '8'] }],
          urls: [],
        },
      }),
      // Negative B: missing user_mentions (incomplete structural evidence) -> conservatively excluded
      mkRow('9202', {
        retweeted: false,
        full_text: 'RT @60fps: 缺失 user_mentions 无法证伪提及',
        entities: { urls: [] },
      }),
      // Negative C: user_mentions=[] but missing retweeted=false -> conservatively excluded
      mkRow('9203', {
        full_text: 'RT @60fps: 缺失 retweeted 布尔字段证据不全',
        entities: { user_mentions: [], urls: [] },
      }),
      // Negative D: malformed user_mentions item missing indices -> conservatively excluded
      mkRow('9204', {
        retweeted: false,
        full_text: 'RT @mori: 提及缺少 indices 证据不全',
        entities: { user_mentions: [{ screen_name: 'mori' }], urls: [] },
      }),
      // Negative E: user_mentions=[] and retweeted=false, but explicit retweeted_status_id_str present -> structural repost wins!
      mkRow('9205', {
        retweeted: false,
        retweeted_status_id_str: '999999',
        full_text: 'RT @60fps: 结构化转发字段优先',
        entities: { user_mentions: [], urls: [] },
      }),
    ]);

    expect(rtMatrix.ok).toBe(true);
    if (!rtMatrix.ok) return;
    expect(rtMatrix.posts.map(p => p.postId)).toEqual(['9101', '9102']);
    expect(rtMatrix.stats.rejectedByReason.pure_repost).toBe(5);
  });
});
