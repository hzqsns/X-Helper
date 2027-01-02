import { describe, expect, it } from 'vitest';
import type { StoredTimelineRecord } from '@xh/contracts';
import {
  canAppendRecallPage,
  classifySelfOriginalPost,
  evaluateHiddenRecallView,
  evaluateOnThisDayRecall,
  findVisibleRecallPostDetail,
  formatCivilDateAtUtcOffset,
  isGregorianLeapYear,
  isValidGregorianDate,
  isValidMonthDay,
  mergeRecallCandidatePost,
  mergeRecallTimelineBatch,
  parseGregorianDate,
  type RecallCandidatePost,
} from '@xh/domain/timeline';

const PART_A = 'part_a_mori';
const PART_B = 'part_b_work';
const ACCT_MORI = '100001';
const ACCT_OTHER = '999999';

function makeSelfPost(
  overrides: Partial<RecallCandidatePost> & Pick<RecallCandidatePost, 'postId' | 'publishedDate'>,
): RecallCandidatePost {
  return {
    partitionId: PART_A,
    text: `合成正文 ${overrides.postId}`,
    isExcerpt: false,
    source: 'official_archive',
    isSelfAuthor: true,
    authorAccountId: ACCT_MORI,
    ...overrides,
  };
}

describe('F05 那年今日 pure calendar, authorship, merge & ordering domain rules', () => {
  it('reproduces QUALITY-AND-RELEASE.md §5.1 cross-year fixed sample, pagination (2,2,1), re-import, and single-partition hiding (AC-F05-07, AC-F05-08)', () => {
    const t2025Morning = Date.UTC(2025, 11, 31, 9, 0, 0);
    const t2025Evening = Date.UTC(2025, 11, 31, 18, 0, 0);
    const t2023Noon = Date.UTC(2023, 11, 31, 12, 0, 0);

    const post2021B: StoredTimelineRecord & RecallCandidatePost = {
      partitionId: PART_A,
      postId: 'b',
      authorHandle: 'mori',
      authorName: 'Mori',
      publishedDate: '2021-12-31',
      publishedMonth: '2021-12',
      publishedAtMs: null,
      text: '2021 无时分记录 B',
      isExcerpt: false,
      externalLinks: [],
      source: 'official_archive',
      updatedAtMs: 100,
      isSelfAuthor: true,
      authorAccountId: ACCT_MORI,
    };
    const post2021A: StoredTimelineRecord & RecallCandidatePost = {
      ...post2021B,
      postId: 'a',
      text: '2021 无时分记录 A',
      updatedAtMs: 999_999,
    };

    const mixedCandidates: readonly RecallCandidatePost[] = [
      // 2025: 18:00 'a8' placed before 09:00 'z9' in input, and ID order ('a8' < 'z9') opposes timestamp order
      makeSelfPost({
        postId: 'a8',
        publishedDate: '2025-12-31',
        publishedAtMs: t2025Evening,
        text: '2025 年末晚间复盘完整正文',
      }),
      makeSelfPost({
        postId: 'z9',
        publishedDate: '2025-12-31',
        publishedAtMs: t2025Morning,
        text: '2025 年末清晨总结完整档案长文（不可被网页短节选降级覆盖）',
      }),
      // Appended passive web short excerpt for 2025 early post 'z9'
      makeSelfPost({
        postId: 'z9',
        publishedDate: '2025-12-31',
        publishedAtMs: null,
        text: '2025 年末清晨总结……',
        isExcerpt: true,
        source: 'web_passive',
      }),
      // 2023: 1 post
      makeSelfPost({
        postId: 'p2023',
        publishedDate: '2023-12-31',
        publishedAtMs: t2023Noon,
        text: '2023 年跨年记录',
      }),
      // 2021: 2 posts without time, given in reverse ID order ('b' before 'a') with reversed storage `updatedAtMs` decoy
      post2021B,
      post2021A,
      // Noise 1: 2026 same-day current-year post (must be excluded: only past years < 2026)
      makeSelfPost({
        postId: 'today_2026',
        publishedDate: '2026-12-31',
        publishedAtMs: Date.UTC(2026, 11, 31, 8, 0, 0),
      }),
      // Noise 2: 2024 adjacent-day posts (missing year 2024 must NOT borrow Dec 30 or Jan 1)
      makeSelfPost({
        postId: 'adj_2024_prev',
        publishedDate: '2024-12-30',
        publishedAtMs: Date.UTC(2024, 11, 30, 23, 59, 0),
      }),
      makeSelfPost({
        postId: 'adj_2025_next',
        publishedDate: '2025-01-01',
        publishedAtMs: Date.UTC(2025, 0, 1, 0, 1, 0),
      }),
      // Noise 3: invalid dates
      makeSelfPost({ postId: 'bad_date_1', publishedDate: '2022-12-32' }),
      makeSelfPost({ postId: 'bad_date_2', publishedDate: '2022-13-31' }),
      makeSelfPost({ postId: 'bad_date_3', publishedDate: '2022/12/31' }),
      // Noise 4: normal reply to another user & pure repost
      makeSelfPost({
        postId: 'reply_other',
        publishedDate: '2024-12-31',
        isReply: true,
        inReplyToPostId: 'ext_post_1',
        inReplyToAccountId: ACCT_OTHER,
      }),
      makeSelfPost({
        postId: 'pure_rt',
        publishedDate: '2024-12-31',
        isRepost: true,
      }),
      // Noise 5: Partition B posts sharing the exact same IDs ('z9' and 'p2023')
      makeSelfPost({
        partitionId: PART_B,
        postId: 'z9',
        publishedDate: '2025-12-31',
        authorAccountId: undefined,
        text: 'B 区同 ID 独立记录 z9',
      }),
      makeSelfPost({
        partitionId: PART_B,
        postId: 'p2023',
        publishedDate: '2023-12-31',
        authorAccountId: undefined,
        text: 'B 区同 ID 独立记录 p2023',
      }),
    ];

    const fullA = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-12-31',
      posts: mixedCandidates,
      authorityEpoch: 2,
      recallRev: 1,
      querySeq: 10,
    });

    expect(fullA.ok).toBe(true);
    if (!fullA.ok) return;

    expect(fullA.yearCount).toBe(3);
    expect(fullA.postCount).toBe(5);
    expect(fullA.years).toEqual([
      { year: 2025, postCount: 2 },
      { year: 2023, postCount: 1 },
      { year: 2021, postCount: 2 },
    ]);
    expect(fullA.items.map(item => item.postId)).toEqual(['z9', 'a8', 'p2023', 'a', 'b']);
    expect(fullA.yearGroups.map(g => ({ year: g.year, ids: g.items.map(i => i.postId) }))).toEqual([
      { year: 2025, ids: ['z9', 'a8'] },
      { year: 2023, ids: ['p2023'] },
      { year: 2021, ids: ['a', 'b'] },
    ]);

    // Verify full text and official_archive source on 'z9' were not degraded by web_passive excerpt
    const z9 = fullA.items[0];
    expect(z9?.text).toBe('2025 年末清晨总结完整档案长文（不可被网页短节选降级覆盖）');
    expect(z9?.isExcerpt).toBe(false);
    expect(z9?.source).toBe('official_archive');
    expect(z9?.publishedAtMs).toBe(t2025Morning);
    expect(z9?.publishedMonth).toBe('2025-12');

    // Paginate by limit = 2 -> pages of lengths 2, 2, 1 that concatenate identically without duplicates
    const p1 = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-12-31',
      posts: mixedCandidates,
      limit: 2,
      authorityEpoch: 2,
      recallRev: 1,
      querySeq: 11,
    });
    expect(p1.ok && p1.items.map(i => i.postId)).toEqual(['z9', 'a8']);
    expect(p1.ok && p1.hasMore).toBe(true);
    if (!p1.ok || !p1.nextCursor) throw new Error('expected page 1 cursor');

    const p2 = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-12-31',
      posts: mixedCandidates,
      limit: 2,
      cursor: p1.nextCursor,
      authorityEpoch: 2,
      recallRev: 1,
      querySeq: 11,
    });
    expect(p2.ok && p2.items.map(i => i.postId)).toEqual(['p2023', 'a']);
    expect(p2.ok && p2.hasMore).toBe(true);
    if (!p2.ok || !p2.nextCursor) throw new Error('expected page 2 cursor');

    const p3 = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-12-31',
      posts: mixedCandidates,
      limit: 2,
      cursor: p2.nextCursor,
      authorityEpoch: 2,
      recallRev: 1,
      querySeq: 11,
    });
    expect(p3.ok && p3.items.map(i => i.postId)).toEqual(['b']);
    expect(p3.ok && p3.hasMore).toBe(false);
    expect(p3.ok && p3.nextCursor).toBeNull();
    if (!p3.ok) return;

    const stitchedIds = [...p1.items, ...p2.items, ...p3.items].map(i => i.postId);
    expect(stitchedIds).toEqual(['z9', 'a8', 'p2023', 'a', 'b']);

    // Re-importing older subset archive neither duplicates nor deletes newer web_passive posts,
    // and JSON clone (simulating forward/reverse migration snapshot round-trip) preserves order.
    const olderSubsetArchive: readonly RecallCandidatePost[] = [
      makeSelfPost({ postId: 'a', publishedDate: '2021-12-31', publishedAtMs: null, text: '2021 无时分记录 A' }),
      makeSelfPost({ postId: 'p2023', publishedDate: '2023-12-31', publishedAtMs: t2023Noon, text: '2023 年跨年记录' }),
    ];
    const afterReimport = mergeRecallTimelineBatch(mixedCandidates, olderSubsetArchive);
    const serializedRoundTrip = JSON.parse(JSON.stringify(afterReimport)) as RecallCandidatePost[];
    const afterRoundTripEval = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-12-31',
      posts: serializedRoundTrip,
    });
    expect(afterRoundTripEval.ok && afterRoundTripEval.items.map(i => i.postId)).toEqual([
      'z9',
      'a8',
      'p2023',
      'a',
      'b',
    ]);

    // Hide 2023's single post in Partition A -> 2 years, 4 items left; Partition B remains completely untouched
    const hidden2023A = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-12-31',
      posts: mixedCandidates,
      suppression: { hiddenPostIds: ['p2023'] },
    });
    expect(hidden2023A.ok && hidden2023A.yearCount).toBe(2);
    expect(hidden2023A.ok && hidden2023A.postCount).toBe(4);
    expect(hidden2023A.ok && hidden2023A.hiddenMatchCount).toBe(1);
    expect(hidden2023A.ok && hidden2023A.items.map(i => i.postId)).toEqual(['z9', 'a8', 'a', 'b']);

    const untouchedB = evaluateOnThisDayRecall({
      partitionId: PART_B,
      localDate: '2026-12-31',
      posts: mixedCandidates,
    });
    expect(untouchedB.ok && untouchedB.yearCount).toBe(2);
    expect(untouchedB.ok && untouchedB.postCount).toBe(2);
    expect(untouchedB.ok && untouchedB.items.map(i => i.postId)).toEqual(['z9', 'p2023']);
  });

  it('enforces leap-day strictness, fixed civil date stability across UTC vs UTC+8, and cross-midnight / A->B->A stale rejection (§5.1 日界)', () => {
    expect(isGregorianLeapYear(2024)).toBe(true);
    expect(isGregorianLeapYear(2027)).toBe(false);
    expect(isGregorianLeapYear(2028)).toBe(true);
    expect(isGregorianLeapYear(2000)).toBe(true);
    expect(isGregorianLeapYear(1900)).toBe(false);
    expect(isGregorianLeapYear(2100)).toBe(false);
    expect(isValidGregorianDate('2024-02-29')).toBe(true);
    expect(isValidGregorianDate('2025-02-29')).toBe(false);
    expect(isValidGregorianDate('2100-02-29')).toBe(false);

    const leapPosts: readonly RecallCandidatePost[] = [
      makeSelfPost({
        postId: 'leap_2024',
        publishedDate: '2024-02-29',
        publishedAtMs: Date.UTC(2024, 1, 29, 10, 0, 0),
      }),
    ];

    // Common year 2027: neither Feb 28 nor Mar 1 borrows Feb 29
    const feb28 = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2027-02-28',
      posts: leapPosts,
    });
    expect(feb28.ok && feb28.postCount).toBe(0);
    expect(feb28.ok && feb28.emptyReason).toBe('no_match_today');

    const mar01 = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2027-03-01',
      posts: leapPosts,
    });
    expect(mar01.ok && mar01.postCount).toBe(0);
    expect(mar01.ok && mar01.emptyReason).toBe('no_match_today');

    // Same leap year 2024: excluded because year must be strictly earlier than current year
    const sameLeapYear = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2024-02-29',
      posts: leapPosts,
    });
    expect(sameLeapYear.ok && sameLeapYear.postCount).toBe(0);

    // Next leap year 2028: appears cleanly on 2028-02-29
    const leap2028 = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2028-02-29',
      posts: leapPosts,
    });
    expect(leap2028.ok && leap2028.items.map(i => i.postId)).toEqual(['leap_2024']);

    // Fixed instant 2026-12-31T16:30:00Z -> 2026-12-31 in UTC (0), 2027-01-01 in UTC+8 (+480)
    const fixedNowMs = Date.UTC(2026, 11, 31, 16, 30, 0);
    const utcCivilToday = formatCivilDateAtUtcOffset(fixedNowMs, 0);
    const utc8CivilToday = formatCivilDateAtUtcOffset(fixedNowMs, 480);
    expect(utcCivilToday).toBe('2026-12-31');
    expect(utc8CivilToday).toBe('2027-01-01');

    // Post fixed at '2025-12-31' (even though its UTC timestamp is 2025-12-31T16:30:00Z) MUST NOT drift to Jan 1 when queried in UTC+8!
    const boundaryPosts: readonly RecallCandidatePost[] = [
      makeSelfPost({
        postId: 'dec31_fixed',
        publishedDate: '2025-12-31',
        publishedAtMs: Date.UTC(2025, 11, 31, 16, 30, 0),
      }),
      makeSelfPost({
        postId: 'dec31_older',
        publishedDate: '2024-12-31',
        publishedAtMs: Date.UTC(2024, 11, 31, 8, 0, 0),
      }),
      makeSelfPost({
        postId: 'jan01_fixed',
        publishedDate: '2026-01-01',
        publishedAtMs: Date.UTC(2025, 11, 31, 17, 0, 0),
      }),
    ];

    const onUtcDec31 = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: utcCivilToday!,
      posts: boundaryPosts,
      limit: 1,
      authorityEpoch: 1,
      recallRev: 3,
      querySeq: 1,
    });
    expect(onUtcDec31.ok && onUtcDec31.items.map(i => i.postId)).toEqual(['dec31_fixed']);
    if (!onUtcDec31.ok || !onUtcDec31.nextCursor) throw new Error('expected cursor');

    const onUtc8Jan01 = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: utc8CivilToday!,
      posts: boundaryPosts,
    });
    expect(onUtc8Jan01.ok && onUtc8Jan01.items.map(i => i.postId)).toEqual(['jan01_fixed']);

    // Cross-midnight pagination with Dec 31 cursor on Jan 1 is rejected as STALE_CURSOR
    const crossMidnight = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: utc8CivilToday!,
      posts: boundaryPosts,
      cursor: onUtcDec31.nextCursor,
      authorityEpoch: 1,
      recallRev: 3,
      querySeq: 1,
    });
    expect(crossMidnight).toEqual({
      ok: false,
      code: 'STALE_CURSOR',
      error: expect.any(String),
    });

    // A (querySeq=1) -> B (querySeq=2) -> A (querySeq=3): stale page from querySeq=1 MUST NOT append
    const activeAQuery = {
      partitionId: PART_A,
      localDate: '2026-12-31',
      querySeq: 3,
      selectedYear: null,
      authorityEpoch: 1,
      recallRev: 3,
    };
    expect(
      canAppendRecallPage(activeAQuery, {
        partitionId: PART_A,
        localDate: '2026-12-31',
        querySeq: 1,
        selectedYear: null,
        authorityEpoch: 1,
        recallRev: 3,
        items: [{ postId: 'dec31_older' }],
      }),
    ).toBe(false);

    // Cross-midnight incoming page response MUST NOT append
    expect(
      canAppendRecallPage(activeAQuery, {
        partitionId: PART_A,
        localDate: '2027-01-01',
        querySeq: 3,
        selectedYear: null,
        authorityEpoch: 1,
        recallRev: 3,
        items: [{ postId: 'jan01_fixed' }],
      }),
    ).toBe(false);

    // Duplicate postId in incoming page MUST NOT append
    expect(
      canAppendRecallPage(
        activeAQuery,
        {
          ...activeAQuery,
          items: [{ postId: 'dec31_fixed' }],
        },
        new Set(['dec31_fixed']),
      ),
    ).toBe(false);

    // Matching active query with unseen postId IS allowed to append
    expect(
      canAppendRecallPage(
        activeAQuery,
        {
          ...activeAQuery,
          items: [{ postId: 'dec31_older' }],
        },
        new Set(['dec31_fixed']),
      ),
    ).toBe(true);
  });

  it('verifies 6-class self-original classifier, continuous self-threads, "RT " prefix safety, and never infers mutable @handle (AC-F05-03, AC-F05-07)', () => {
    // 1. Technical original post starting with "RT " is NOT treated as a repost
    expect(
      classifySelfOriginalPost(
        {
          postId: 'tech_rt_1',
          text: 'RT scheduling latency benchmarks on Linux 6.12',
          isSelfAuthor: true,
          authorAccountId: ACCT_MORI,
        },
        { ownerAccountId: ACCT_MORI },
      ),
    ).toEqual({ allowed: true, kind: 'self_original' });

    // 2. Self quote post with commentary is kept
    expect(
      classifySelfOriginalPost(
        {
          postId: 'quote_1',
          text: '补充一下这套本地 SQLite 锁设计的上下文',
          isSelfAuthor: true,
          isQuote: true,
        },
        { ownerAccountId: ACCT_MORI },
      ),
    ).toEqual({ allowed: true, kind: 'self_quote' });

    // 3. Pure repost is excluded
    expect(
      classifySelfOriginalPost({
        postId: 'repost_1',
        text: 'RT @alice: great release',
        isSelfAuthor: true,
        isRepost: true,
      }),
    ).toEqual({ allowed: false, reason: 'pure_repost' });

    // 4. Same @handle / same nickname WITHOUT verified ownership or with different immutable accountId is rejected
    const sameHandleImpersonator = {
      partitionId: PART_A,
      postId: 'same_handle_other',
      authorHandle: 'mori',
      authorName: 'Mori',
      publishedDate: '2025-06-16',
      publishedMonth: '2025-06',
      text: '同名他人发帖，不得因 @mori 相同而混入回顾',
      isExcerpt: false,
      externalLinks: [],
      source: 'web_passive',
      updatedAtMs: 1,
    } satisfies StoredTimelineRecord;

    const evalWithUnverifiedAndRenamed: readonly RecallCandidatePost[] = [
      sameHandleImpersonator,
      // Same handle/name, explicit isSelfAuthor: true, BUT immutable accountId belongs to someone else!
      {
        ...sameHandleImpersonator,
        postId: 'forged_acct_mismatch',
        isSelfAuthor: true,
        authorAccountId: ACCT_OTHER,
      },
      // Attempted same-ID overwrite by unverified record against verified self post 'renamed_self'
      {
        ...sameHandleImpersonator,
        postId: 'renamed_self',
        text: '这段未验明归属的超长文本绝不能覆盖本人已验证原帖！'.repeat(5),
      },
      // Verified self post written under an older @handle before rename (verified by immutable accountId)
      {
        partitionId: PART_A,
        postId: 'renamed_self',
        publishedDate: '2025-06-16',
        text: '改名前旧用户名发布的本人原帖',
        isExcerpt: false,
        source: 'official_archive',
        authorAccountId: ACCT_MORI,
      },
      // Multi-hop continuous self-thread supplied in reverse order (t3 -> t2 -> t1), including cross-day root t1 on 06-15
      makeSelfPost({
        postId: 'thread_3',
        publishedDate: '2024-06-16',
        publishedAtMs: 3000,
        inReplyToPostId: 'thread_2',
        isReply: true,
        text: '本人串推第 3 条',
      }),
      makeSelfPost({
        postId: 'thread_2',
        publishedDate: '2024-06-16',
        publishedAtMs: 2000,
        inReplyToPostId: 'thread_1',
        isReply: true,
        text: '本人串推第 2 条',
      }),
      makeSelfPost({
        postId: 'thread_1',
        publishedDate: '2024-06-15',
        publishedAtMs: 1000,
        text: '本人前一日串推首帖',
      }),
      // Self follow-up hanging under a reply to another user MUST be excluded (not a self-original thread!)
      makeSelfPost({
        postId: 'reply_to_alice',
        publishedDate: '2024-06-16',
        inReplyToPostId: 'alice_root',
        inReplyToAccountId: ACCT_OTHER,
        isReply: true,
      }),
      makeSelfPost({
        postId: 'self_under_alice_reply',
        publishedDate: '2024-06-16',
        inReplyToPostId: 'reply_to_alice',
        inReplyToAccountId: ACCT_MORI,
        isReply: true,
        isConfirmedSelfThread: true,
      }),
      // Malformed reply cycle (cycle_a <-> cycle_b) must terminate cleanly and be excluded
      makeSelfPost({
        postId: 'cycle_a',
        publishedDate: '2024-06-16',
        inReplyToPostId: 'cycle_b',
        isReply: true,
      }),
      makeSelfPost({
        postId: 'cycle_b',
        publishedDate: '2024-06-16',
        inReplyToPostId: 'cycle_a',
        isReply: true,
      }),
      // Untrusted source (e.g. footprint / bookmark disguised as candidate) must be rejected
      {
        ...makeSelfPost({ postId: 'untrusted_src', publishedDate: '2025-06-16' }),
        source: 'footprint' as RecallCandidatePost['source'],
      },
    ];

    const res = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-06-16',
      posts: evalWithUnverifiedAndRenamed,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.items.map(i => ({ id: i.postId, kind: i.postKind, text: i.text }))).toEqual([
      {
        id: 'renamed_self',
        kind: 'self_original',
        text: '改名前旧用户名发布的本人原帖',
      },
      {
        id: 'thread_2',
        kind: 'self_thread',
        text: '本人串推第 2 条',
      },
      {
        id: 'thread_3',
        kind: 'self_thread',
        text: '本人串推第 3 条',
      },
    ]);
  });

  it('preserves fixed publishedDate on travel/conflict, backfills null publishedAtMs on re-import, and aligns source with upgraded text', () => {
    const passiveInitial = makeSelfPost({
      postId: 'travel_post',
      publishedDate: '2025-08-10',
      publishedAtMs: null,
      text: '网页首采折叠短文……',
      isExcerpt: true,
      source: 'web_passive',
      externalLinks: [{ url: 'https://github.com/example/alpha', label: 'example/alpha' }],
    });

    const archiveReimportWithConflictingTravelDate = makeSelfPost({
      postId: 'travel_post',
      publishedDate: '2025-08-11', // conflicting date must NOT overwrite existing valid '2025-08-10'
      publishedAtMs: Date.UTC(2025, 7, 10, 23, 30, 0), // fills null publishedAtMs
      text: '官方档案补齐后的完整长文内容，包含全部技术细节。',
      isExcerpt: false,
      source: 'official_archive',
      codeSnippet: 'const fixed = true;',
      externalLinks: [{ url: 'https://github.com/example/beta', label: 'example/beta' }],
    });

    const merged = mergeRecallCandidatePost(
      passiveInitial,
      archiveReimportWithConflictingTravelDate,
    );
    expect(merged.publishedDate).toBe('2025-08-10');
    expect(merged.publishedAtMs).toBe(Date.UTC(2025, 7, 10, 23, 30, 0));
    expect(merged.isExcerpt).toBe(false);
    expect(merged.source).toBe('official_archive');
    expect(merged.codeSnippet).toBe('const fixed = true;');
    expect(merged.externalLinks?.map(l => l.url)).toEqual([
      'https://github.com/example/alpha',
      'https://github.com/example/beta',
    ]);

    // Subsequent passive excerpt encounter MUST NOT degrade text, timestamp, or source
    const laterShortEncounter = mergeRecallCandidatePost(merged, {
      ...passiveInitial,
      publishedDate: '2025-08-11',
      publishedAtMs: null,
      text: '更短摘要',
      isExcerpt: true,
      source: 'web_passive',
    });
    expect(laterShortEncounter.publishedDate).toBe('2025-08-10');
    expect(laterShortEncounter.publishedAtMs).toBe(Date.UTC(2025, 7, 10, 23, 30, 0));
    expect(laterShortEncounter.text).toBe('官方档案补齐后的完整长文内容，包含全部技术细节。');
    expect(laterShortEncounter.isExcerpt).toBe(false);
    expect(laterShortEncounter.source).toBe('official_archive');
  });

  it('distinguishes empty states, supports year filter, guards detail visibility, and manages hidden/muted dates including 02-29 (AC-F05-10, §4.2.1)', () => {
    expect(isValidMonthDay('02-29')).toBe(true);
    expect(isValidMonthDay('12-31')).toBe(true);
    expect(isValidMonthDay('02-30')).toBe(false);
    expect(isValidMonthDay('04-31')).toBe(false);
    expect(isValidMonthDay('13-01')).toBe(false);
    expect(isValidMonthDay('2-9')).toBe(false);
    expect(parseGregorianDate('2025-1-05')).toBeNull();
    expect(parseGregorianDate('0000-01-01')).toBeNull();

    // Missing or invalid parameters
    expect(
      evaluateOnThisDayRecall({ partitionId: '', localDate: '2026-12-31', posts: [] }),
    ).toMatchObject({ ok: false, code: 'PARTITION_REQUIRED' });
    expect(
      evaluateOnThisDayRecall({ partitionId: 'bad', localDate: '2026-12-31', posts: [] }),
    ).toMatchObject({ ok: false, code: 'INVALID_PARTITION' });
    expect(
      evaluateOnThisDayRecall({ partitionId: PART_A, localDate: '2026-02-29', posts: [] }),
    ).toMatchObject({ ok: false, code: 'INVALID_LOCAL_DATE' });
    expect(
      evaluateOnThisDayRecall({ partitionId: PART_A, localDate: '2026-12-31', posts: [], limit: 21 }),
    ).toMatchObject({ ok: false, code: 'INVALID_LIMIT' });
    expect(
      evaluateOnThisDayRecall({
        partitionId: PART_A,
        localDate: '2026-12-31',
        posts: [],
        cursor: 'tampered|cursor',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_CURSOR' });

    // Empty state 1: no timeline history
    const emptyNoHistory = evaluateOnThisDayRecall({
      partitionId: PART_A,
      localDate: '2026-10-01',
      posts: [],
    });
    expect(emptyNoHistory.ok && emptyNoHistory.emptyReason).toBe('no_timeline_history');

    const posts: readonly RecallCandidatePost[] = [
      makeSelfPost({ postId: 'p25', publishedDate: '2025-10-01', publishedAtMs: 100 }),
      makeSelfPost({ postId: 'p23', publishedDate: '2023-10-01', publishedAtMs: 200 }),
      makeSelfPost({ postId: 'p_current_year', publishedDate: '2026-10-01', publishedAtMs: 300 }),
    ];

    // Empty state 2: has history, no match today
    const emptyNoMatch = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-10-02',
      posts,
    });
    expect(emptyNoMatch.ok && emptyNoMatch.emptyReason).toBe('no_match_today');

    // Empty state 3: all hidden via mutedMonthDays
    const emptyMutedDate = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-10-01',
      posts,
      suppression: { mutedMonthDays: ['10-01'] },
    });
    expect(emptyMutedDate.ok && emptyMutedDate.postCount).toBe(0);
    expect(emptyMutedDate.ok && emptyMutedDate.hiddenMatchCount).toBe(2);
    expect(emptyMutedDate.ok && emptyMutedDate.isDateMuted).toBe(true);
    expect(emptyMutedDate.ok && emptyMutedDate.emptyReason).toBe('all_hidden');

    // Year filter preserves total summary counts while filtering items
    const year2023Only = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-10-01',
      posts,
      year: 2023,
    });
    expect(year2023Only.ok && year2023Only.yearCount).toBe(2);
    expect(year2023Only.ok && year2023Only.postCount).toBe(2);
    expect(year2023Only.ok && year2023Only.filteredPostCount).toBe(1);
    expect(year2023Only.ok && year2023Only.items.map(i => i.postId)).toEqual(['p23']);

    // Normal detail guard: returns visible item, blocks hidden post, current-year post, and other dates
    expect(
      findVisibleRecallPostDetail({
        partitionId: PART_A,
        ownerAccountId: ACCT_MORI,
        localDate: '2026-10-01',
        posts,
        suppression: { hiddenPostIds: ['p23'] },
        postId: 'p25',
      }),
    ).toMatchObject({ ok: true, item: { postId: 'p25' } });

    expect(
      findVisibleRecallPostDetail({
        partitionId: PART_A,
        ownerAccountId: ACCT_MORI,
        localDate: '2026-10-01',
        posts,
        suppression: { hiddenPostIds: ['p23'] },
        postId: 'p23',
      }),
    ).toMatchObject({ ok: false, code: 'POST_NOT_VISIBLE' });

    expect(
      findVisibleRecallPostDetail({
        partitionId: PART_A,
        ownerAccountId: ACCT_MORI,
        localDate: '2026-10-01',
        posts,
        postId: 'p_current_year',
      }),
    ).toMatchObject({ ok: false, code: 'POST_NOT_VISIBLE' });

    // Hidden management view: summary keeps zero-post muted date '02-29' unmutable, and explicit (monthDay, postId) inspects hidden item
    const hiddenSummary = evaluateHiddenRecallView({
      partitionId: PART_A,
      localDate: '2026-10-01',
      ownerAccountId: ACCT_MORI,
      posts,
      suppression: {
        mutedMonthDays: ['02-29'],
        hiddenPostIds: ['p23'],
      },
    });
    expect(hiddenSummary.ok).toBe(true);
    if (!hiddenSummary.ok) return;
    expect(hiddenSummary.items).toHaveLength(0);
    expect(hiddenSummary.hiddenDates).toEqual([
      { monthDay: '02-29', isDateMuted: true, hiddenPostCount: 0 },
      { monthDay: '10-01', isDateMuted: false, hiddenPostCount: 1 },
    ]);

    const hiddenSingle = evaluateHiddenRecallView({
      partitionId: PART_A,
      localDate: '2026-10-01',
      ownerAccountId: ACCT_MORI,
      posts,
      suppression: { hiddenPostIds: ['p23', 'p25'] },
      monthDay: '10-01',
      postId: 'p23',
    });
    expect(hiddenSingle.ok && hiddenSingle.items.map(i => i.postId)).toEqual(['p23']);

    // Rejects requesting hidden postId without explicit monthDay
    expect(
      evaluateHiddenRecallView({
        partitionId: PART_A,
        posts,
        postId: 'p23',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_MONTH_DAY' });
  });

  it('guards single-item merge keys/ownership, keeps self-thread with explicit self inReplyToAccountId, binds cursor querySeq, and resolves 2000-post reverse chains linearly', () => {
    const basePost = makeSelfPost({
      postId: '1',
      publishedDate: '2025-12-31',
      text: '本区原帖 1',
      externalLinks: [{ url: 'https://github.com/example/self', label: 'example/self' }],
    });

    // 1. mergeRecallCandidatePost rejects cross-partition, cross-postId, conflicting accountId, and unverified records
    expect(() =>
      mergeRecallCandidatePost(basePost, {
        ...basePost,
        partitionId: PART_B,
        text: '跨分区超长正文绝不可混入',
        externalLinks: [{ url: 'https://github.com/example/leak', label: 'leak' }],
      }),
    ).toThrow(RangeError);

    expect(() =>
      mergeRecallCandidatePost(basePost, {
        ...basePost,
        postId: '2',
        text: '不同 postId 超长正文绝不可混入',
      }),
    ).toThrow(RangeError);

    expect(() =>
      mergeRecallCandidatePost(basePost, {
        ...basePost,
        authorAccountId: ACCT_OTHER,
        text: '不同不可变账号正文绝不可混入',
      }),
    ).toThrow(RangeError);

    expect(() =>
      mergeRecallCandidatePost(basePost, {
        partitionId: PART_A,
        postId: '1',
        publishedDate: '2025-12-31',
        text: '未确认归属记录绝不可混入',
        isExcerpt: false,
        source: 'web_passive',
      }),
    ).toThrow(RangeError);

    // 2. Confirmed self parent + explicit `inReplyToAccountId === ownerAccountId` keeps self-thread
    const explicitAccountThread: readonly RecallCandidatePost[] = [
      {
        partitionId: PART_A,
        postId: '1',
        publishedDate: '2025-12-31',
        publishedAtMs: 1000,
        text: '串推首帖',
        isExcerpt: false,
        source: 'official_archive',
        authorAccountId: ACCT_MORI,
      },
      {
        partitionId: PART_A,
        postId: '2',
        publishedDate: '2025-12-31',
        publishedAtMs: 2000,
        text: '串推第二帖（显式携带本人 inReplyToAccountId）',
        isExcerpt: false,
        source: 'official_archive',
        authorAccountId: ACCT_MORI,
        isReply: true,
        inReplyToPostId: '1',
        inReplyToAccountId: ACCT_MORI,
      },
    ];

    const threadRes = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-12-31',
      posts: explicitAccountThread,
      limit: 1,
      querySeq: 1,
      recallRev: 1,
      authorityEpoch: 5,
    });
    expect(threadRes.ok && threadRes.postCount).toBe(2);
    expect(threadRes.ok && threadRes.items.map(i => i.postId)).toEqual(['1']);
    if (!threadRes.ok || !threadRes.nextCursor) throw new Error('expected cursor');

    // 3. Exact `querySeq` cursor binding: changing or dropping `querySeq` invalidates cursor
    expect(
      evaluateOnThisDayRecall({
        partitionId: PART_A,
        ownerAccountId: ACCT_MORI,
        localDate: '2026-12-31',
        posts: explicitAccountThread,
        limit: 1,
        querySeq: 2,
        recallRev: 1,
        authorityEpoch: 5,
        cursor: threadRes.nextCursor,
      }),
    ).toMatchObject({ ok: false, code: 'STALE_CURSOR' });

    expect(
      evaluateOnThisDayRecall({
        partitionId: PART_A,
        ownerAccountId: ACCT_MORI,
        localDate: '2026-12-31',
        posts: explicitAccountThread,
        limit: 1,
        recallRev: 1,
        authorityEpoch: 5,
        cursor: threadRes.nextCursor,
      }),
    ).toMatchObject({ ok: false, code: 'STALE_CURSOR' });

    const page2SameSeq = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-12-31',
      posts: explicitAccountThread,
      limit: 1,
      querySeq: 1,
      recallRev: 1,
      authorityEpoch: 5,
      cursor: threadRes.nextCursor,
    });
    expect(page2SameSeq.ok && page2SameSeq.items.map(i => i.postId)).toEqual(['2']);

    // 4. Reverse 2,000-item self-thread resolves linearly while rejecting cross-partition parents and cycles
    const reverseChain2000: RecallCandidatePost[] = Array.from({ length: 2000 }, (_, i) => ({
      partitionId: PART_A,
      postId: String(i),
      publishedDate: '2025-12-31',
      publishedAtMs: i,
      text: `长串推节点 ${i}`,
      isExcerpt: false,
      source: 'official_archive' as const,
      authorAccountId: ACCT_MORI,
      ...(i > 0
        ? { isReply: true, inReplyToPostId: String(i - 1), inReplyToAccountId: ACCT_MORI }
        : {}),
    })).reverse();

    // Append cross-partition parent decoy + tail leading into a cycle + unverified post
    reverseChain2000.push(
      {
        partitionId: PART_B,
        postId: 'cross_root',
        publishedDate: '2025-12-31',
        text: 'B 区根帖',
        isExcerpt: false,
        source: 'official_archive',
        isSelfAuthor: true,
      },
      {
        partitionId: PART_A,
        postId: 'reply_to_cross_root',
        publishedDate: '2025-12-31',
        text: 'A 区引用 B 区同 ID 父帖不得误认串推',
        isExcerpt: false,
        source: 'official_archive',
        authorAccountId: ACCT_MORI,
        isReply: true,
        inReplyToPostId: 'cross_root',
        inReplyToAccountId: ACCT_MORI,
      },
      {
        partitionId: PART_A,
        postId: 'cyc_tail',
        publishedDate: '2025-12-31',
        text: '挂在环上的尾节点',
        isExcerpt: false,
        source: 'official_archive',
        authorAccountId: ACCT_MORI,
        isReply: true,
        inReplyToPostId: 'cyc_1',
      },
      {
        partitionId: PART_A,
        postId: 'cyc_1',
        publishedDate: '2025-12-31',
        text: '环节点 1',
        isExcerpt: false,
        source: 'official_archive',
        authorAccountId: ACCT_MORI,
        isReply: true,
        inReplyToPostId: 'cyc_2',
      },
      {
        partitionId: PART_A,
        postId: 'cyc_2',
        publishedDate: '2025-12-31',
        text: '环节点 2',
        isExcerpt: false,
        source: 'official_archive',
        authorAccountId: ACCT_MORI,
        isReply: true,
        inReplyToPostId: 'cyc_1',
      },
      {
        partitionId: PART_A,
        postId: 'unverified_extra',
        publishedDate: '2025-12-31',
        text: '未验明本人身份不可显示',
        isExcerpt: false,
        source: 'official_archive',
      },
    );

    const startMs = performance.now();
    const chain2000Res = evaluateOnThisDayRecall({
      partitionId: PART_A,
      ownerAccountId: ACCT_MORI,
      localDate: '2026-12-31',
      posts: reverseChain2000,
    });
    const elapsedMs = performance.now() - startMs;

    expect(chain2000Res.ok).toBe(true);
    if (!chain2000Res.ok) return;
    expect(chain2000Res.postCount).toBe(2000);
    expect(chain2000Res.items[0]?.postId).toBe('0');
    expect(chain2000Res.items[19]?.postId).toBe('19');
    expect(elapsedMs).toBeLessThan(50);
  });
});
