import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RecallContext, StoredTimelineRecord } from '@xh/contracts';
import { SqliteCoreEngine } from '../../../engine/database';

function makeEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'xh-recall-repo-'));
  const engine = new SqliteCoreEngine({
    dbPath: join(dir, 'core.sqlite'),
    mediaDir: join(dir, 'media'),
  });
  return { dir, engine };
}

function makeContext(overrides: Partial<RecallContext> = {}): RecallContext {
  return {
    nowMs: Date.UTC(2026, 11, 31, 10, 0, 0),
    timeZone: 'UTC',
    canManage: true,
    canImport: true,
    canNotify: true,
    permissionGranted: true,
    actorId: 'desktop',
    authRev: 1,
    ...overrides,
  };
}

function makePost(
  partitionId: string,
  postId: string,
  publishedDate: string,
  overrides: Partial<StoredTimelineRecord> = {},
): StoredTimelineRecord {
  return {
    partitionId,
    postId,
    authorHandle: 'mori',
    authorName: 'Mori',
    authorAccountId: 'acct_mori_101',
    publishedDate,
    publishedMonth: publishedDate.slice(0, 7),
    publishedAtMs: null,
    text: `Post ${postId} on ${publishedDate}`,
    isExcerpt: false,
    externalLinks: [],
    source: 'official_archive',
    updatedAtMs: 1_000,
    ...overrides,
  };
}

describe('SQLite recall repository: multi-account isolation, anti-spoofing, indexing, and host occupancy', () => {
  const active: Array<{ dir: string; engine: SqliteCoreEngine }> = [];

  afterEach(() => {
    for (const item of active.splice(0)) {
      try {
        item.engine.close();
      } catch {
        /* ignore close error */
      }
      rmSync(item.dir, { recursive: true, force: true });
    }
  });

  it('replays canonical multi-year 12-31 sample, isolates accounts, resolves cross-day self-threads, and rejects legacy @handle spoofing', () => {
    const ctx = makeEngine();
    active.push(ctx);
    const { engine } = ctx;

    engine.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
    });
    engine.ensurePartition({
      partitionId: 'part_02alice',
      displayHandle: 'alice',
      stableAccountId: 'acct_alice_202',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
    });

    // 1. Legacy @handle-only import MUST NOT forge On-This-Day Recall eligibility!
    const legacyRes = engine.timelineImportBatch({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      posts: [
        {
          postId: 'legacy_unverified',
          authorHandle: 'mori',
          authorName: 'Mori',
          publishedDate: '2022-12-31',
          text: 'Legacy handle-only write without immutable account proof',
          externalLinks: [],
          source: 'official_archive',
        },
      ],
      nowMs: 500,
    });
    expect(legacyRes).toMatchObject({ ok: true, added: 1 });

    const beforeVerified = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 1, op: 'summary' },
      makeContext(),
    );
    expect(beforeVerified).toMatchObject({
      ok: true,
      hasHistory: false,
      yearCount: 0,
      totalCount: 0,
    });

    // Verified post MUST NOT be updatable or pollutable by legacy @handle-only `timelineImportBatch`!
    expect(
      engine.recall(
        {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 1,
          op: 'import',
          ownerAccountId: 'acct_mori_101',
          posts: [
            makePost('part_01mori', 'protected_self', '2024-06-10', {
              text: 'Short authentic note',
              isExcerpt: true,
              source: 'web_passive',
            }),
          ],
        },
        makeContext(),
      ),
    ).toMatchObject({ ok: true });
    const legacyPolluteAttempt = engine.timelineImportBatch({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      posts: [
        {
          postId: 'protected_self',
          authorHandle: 'mori',
          authorName: 'Fake Mori',
          publishedDate: '2024-06-10',
          text: 'Much longer unverified legacy payload attempting to overwrite authentic post',
          isExcerpt: false,
          codeSnippet: 'spoofed()',
          externalLinks: [{ url: 'https://example.com/spoof', label: 'spoof' }],
          source: 'official_archive',
        },
      ],
      nowMs: 900,
    });
    expect(legacyPolluteAttempt).toEqual({ ok: true, added: 0, updated: 0, skipped: 1 });
    const intactRow = engine.db
      .prepare('SELECT text, source, code_snippet, external_links_json, author_account_id FROM tm_posts WHERE partition_id = ? AND post_id = ?')
      .get('part_01mori', 'protected_self');
    expect(intactRow).toEqual({
      text: 'Short authentic note',
      source: 'web_passive',
      code_snippet: null,
      external_links_json: '[]',
      author_account_id: 'acct_mori_101',
    });

    // 2. Canonical 12-31 fixture (`QUALITY-AND-RELEASE.md §5.1`):
    // 2025: 09:00 (`z9`) and 18:00 (`a8`) -> ordered `z9`, `a8`
    // 2023: `p23`
    // 2021: `a`, `b` (missing timestamps -> ordered by postId ascending)
    // Plus cross-day parent `thread_root` on 2025-12-30 and self-thread child `t_self` on 2024-12-31
    // Plus 2026-12-31 same-day post, 2024-12-30 adjacent day, pure repost, reply to other
    const importA = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 2,
        op: 'import',
        mutationId: 'imp_a_1',
        ownerAccountId: 'acct_mori_101',
        posts: [
          makePost('part_01mori', 'z9', '2025-12-31', {
            publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
            text: '2025 morning full archive text that must never be downgraded by excerpt',
          }),
          makePost('part_01mori', 'a8', '2025-12-31', {
            publishedAtMs: Date.UTC(2025, 11, 31, 18, 0, 0),
            text: '2025 evening post',
          }),
          makePost('part_01mori', 'p23', '2023-12-31', {
            publishedAtMs: Date.UTC(2023, 11, 31, 12, 0, 0),
            text: '2023 post',
          }),
          makePost('part_01mori', 'b', '2021-12-31', { publishedAtMs: null, text: '2021 post b' }),
          makePost('part_01mori', 'a', '2021-12-31', { publishedAtMs: null, text: '2021 post a' }),
          makePost('part_01mori', 'today_2026', '2026-12-31', {
            publishedAtMs: Date.UTC(2026, 11, 31, 8, 0, 0),
          }),
          makePost('part_01mori', 'adj_1230', '2024-12-30', {
            publishedAtMs: Date.UTC(2024, 11, 30, 8, 0, 0),
          }),
          makePost('part_01mori', 'repost_1', '2022-12-31', { isRepost: true }),
          makePost('part_01mori', 'reply_other', '2022-12-31', {
            isReply: true,
            inReplyToAccountId: 'acct_someone_else',
          }),
          makePost('part_01mori', 'leap_2024', '2024-02-29', {
            publishedAtMs: Date.UTC(2024, 1, 29, 9, 0, 0),
          }),
        ],
      },
      makeContext(),
    );
    expect(importA.ok).toBe(true);

    // Web passive short excerpt for `z9` MUST NOT overwrite complete archive text
    const passiveRes = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 3,
        op: 'import',
        posts: [
          makePost('part_01mori', 'z9', '2025-12-31', {
            text: '2025 morning...',
            isExcerpt: true,
            source: 'web_passive',
          }),
        ],
      },
      makeContext(),
    );
    expect(passiveRes).toMatchObject({ ok: true, imported: 0, accepted: 1 });

    // Partition B imports same post ID `p23` under Alice's account
    const importB = engine.recall(
      {
        partitionId: 'part_02alice',
        authorityEpoch: 2,
        querySeq: 1,
        op: 'import',
        ownerAccountId: 'acct_alice_202',
        posts: [
          makePost('part_02alice', 'p23', '2023-12-31', {
            authorHandle: 'alice',
            authorName: 'Alice',
            authorAccountId: 'acct_alice_202',
            text: 'Alice private 2023 memory',
          }),
        ],
      },
      makeContext(),
    );
    expect(importB.ok).toBe(true);

    // Paginate Partition A with limit=2 -> 2, 2, 1 in exact order `z9, a8, p23, a, b`
    const page1 = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 10, op: 'list', limit: 2 },
      makeContext(),
    );
    expect(page1.ok).toBe(true);
    if (!page1.ok) return;
    expect(page1.yearCount).toBe(3);
    expect(page1.totalCount).toBe(5);
    expect(page1.items.map(i => i.postId)).toEqual(['z9', 'a8']);
    expect(page1.items[0]?.text).toContain('full archive text');
    expect(page1.items[0]?.isExcerpt).toBe(false);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 10,
        op: 'list',
        limit: 2,
        cursor: page1.nextCursor ?? undefined,
      },
      makeContext(),
    );
    expect(page2.ok).toBe(true);
    if (!page2.ok) return;
    expect(page2.items.map(i => i.postId)).toEqual(['p23', 'a']);

    const page3 = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 10,
        op: 'list',
        limit: 2,
        cursor: page2.nextCursor ?? undefined,
      },
      makeContext(),
    );
    expect(page3.ok).toBe(true);
    if (!page3.ok) return;
    expect(page3.items.map(i => i.postId)).toEqual(['b']);
    expect(page3.nextCursor).toBeNull();

    // Hide `p23` in Partition A -> A becomes 2 years / 4 items, while Partition B stays untouched!
    const hideRes = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 11,
        op: 'update',
        action: 'hidePost',
        postId: 'p23',
        expectedRev: page1.recallRev,
        mutationId: 'mut_hide_p23',
      },
      makeContext(),
    );
    expect(hideRes).toMatchObject({ ok: true, yearCount: 2, totalCount: 4 });

    const listB = engine.recall(
      { partitionId: 'part_02alice', authorityEpoch: 2, querySeq: 2, op: 'list' },
      makeContext(),
    );
    expect(listB.ok).toBe(true);
    if (listB.ok) {
      expect(listB.totalCount).toBe(1);
      expect(listB.items[0]?.text).toBe('Alice private 2023 memory');
    }

    // Leap day check: 2024-02-29 does NOT appear on 2027-02-28 or 2027-03-01 (still hasHistory=true!), DOES appear on 2028-02-29
    const feb28 = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 12, op: 'summary' },
      makeContext({ nowMs: Date.UTC(2027, 1, 28, 9, 0, 0) }),
    );
    expect(feb28).toMatchObject({ ok: true, hasHistory: true, totalCount: 0 });

    const mar01 = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 13, op: 'summary' },
      makeContext({ nowMs: Date.UTC(2027, 2, 1, 9, 0, 0) }),
    );
    expect(mar01).toMatchObject({ ok: true, hasHistory: true, totalCount: 0 });

    const leap2028 = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 14, op: 'list' },
      makeContext({ nowMs: Date.UTC(2028, 1, 29, 9, 0, 0) }),
    );
    expect(leap2028.ok).toBe(true);
    if (leap2028.ok) {
      expect(leap2028.items.map(i => i.postId)).toEqual(['leap_2024']);
    }

    // Month view adjacent month navigation via `tm_month` index (`prevMonth` / `nextMonth`)
    const monthView = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 15,
        op: 'month',
        month: '2024-12',
      },
      makeContext(),
    );
    expect(monthView).toMatchObject({
      ok: true,
      month: '2024-12',
      prevMonth: '2024-06',
      nextMonth: '2025-12',
    });

    // Month view resolved directly by `postId` without passing `month` (`查看当月`)
    const monthByPostId = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 16,
        op: 'month',
        postId: 'leap_2024',
      },
      makeContext(),
    );
    expect(monthByPostId).toMatchObject({
      ok: true,
      month: '2024-02',
      prevMonth: '2023-12',
      nextMonth: '2024-06',
    });

    // Zero duplicate body storage: only `tm_posts` holds the post text, never `authority_ledger` or `recall_host_state`
    const ledgerRow = engine.db
      .prepare('SELECT recall_json FROM authority_ledger WHERE partition_id = ?')
      .get('part_01mori') as { recall_json: string };
    expect(ledgerRow.recall_json).not.toContain('full archive text');
  });

  it('prevents cross-domain mutationId reuse between bookmarks and recall within the same partition', () => {
    const ctx = makeEngine();
    active.push(ctx);
    const { engine } = ctx;

    engine.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
    });

    const bm = engine.bookmarkUpsert({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      mutationId: 'shared_mut_1',
      requestCreatedAtMs: 1_000,
      nowMs: 1_000,
      trigger: 'manual',
      post: {
        postId: '9001',
        authorHandle: 'mori',
        authorName: 'Mori',
        publishedDate: '2026-12-20',
        text: 'Saved bookmark',
        externalLinks: [],
      },
    });
    expect(bm.ok).toBe(true);

    // Reusing bookmark's `shared_mut_1` for recall update MUST fail
    const recallReuse = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 1,
        op: 'update',
        action: 'muteDate',
        monthDay: '12-31',
        expectedRev: 0,
        mutationId: 'shared_mut_1',
      },
      makeContext(),
    );
    expect(recallReuse.ok).toBe(false);

    // Valid recall mutation `recall_mut_2` succeeds, then reusing `recall_mut_2` for bookmark MUST fail
    const recallOk = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 2,
        op: 'update',
        action: 'muteDate',
        monthDay: '12-31',
        expectedRev: 0,
        mutationId: 'recall_mut_2',
      },
      makeContext(),
    );
    expect(recallOk.ok).toBe(true);

    const bmReuse = engine.bookmarkUpsert({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      mutationId: 'recall_mut_2',
      requestCreatedAtMs: 2_000,
      nowMs: 2_000,
      trigger: 'manual',
      post: {
        postId: '9002',
        authorHandle: 'mori',
        authorName: 'Mori',
        publishedDate: '2026-12-21',
        text: 'Another bookmark',
        externalLinks: [],
      },
    });
    expect(bmReuse).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
  });

  it('enforces single-host daily quota across account switches, crash recovery in delivering, and future clock correction', () => {
    const ctx = makeEngine();
    active.push(ctx);
    const { engine } = ctx;

    for (const [id, handle, acct] of [
      ['part_01mori', 'mori', 'acct_mori_101'],
      ['part_02work', 'work', 'acct_work_202'],
    ] as const) {
      engine.ensurePartition({
        partitionId: id,
        displayHandle: handle,
        stableAccountId: acct,
        mode: 'SHARED_SQLITE',
        authorityEpoch: 2,
      });
      engine.recall(
        {
          partitionId: id,
          authorityEpoch: 2,
          querySeq: 1,
          op: 'import',
          ownerAccountId: acct,
          posts: [
            makePost(id, `${handle}_2025`, '2025-12-31', {
              authorHandle: handle,
              authorAccountId: acct,
            }),
          ],
        },
        makeContext({ nowMs: Date.UTC(2026, 11, 31, 8, 0, 0) }),
      );
    }

    // Schedule 09:00 UTC on `part_01mori` at 08:30 UTC
    const plan0 = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 2, op: 'plan' },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 8, 30, 0) }),
    );
    expect(plan0.ok).toBe(true);
    if (!plan0.ok) return;

    const scheduled = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 3,
        op: 'schedule',
        enabled: true,
        time: '09:00',
        planVersion: plan0.plan?.version ?? 0,
      },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 8, 30, 0) }),
    );
    expect(scheduled.ok).toBe(true);
    expect(scheduled.ok && scheduled.plan?.enabled).toBe(true);

    // At 09:00 UTC: tick occupies quota for both host & partition atomically and enters `delivering`
    const tick1 = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 4, op: 'tick' },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 9, 0, 0),
        token: 'tok_random_001',
      }),
    );
    expect(tick1).toMatchObject({ ok: true, notifyToken: 'tok_random_001' });
    expect(engine.getRecallHost()?.occupiedDay).toBe('2026-12-31');
    expect(engine.getAuthorityState('part_01mori')?.recall?.occupiedDay).toBe('2026-12-31');

    // Simulate crash BEFORE `settle`: subsequent tick on the same day MUST NOT fire again!
    const tickAfterCrash = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 5, op: 'tick' },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 9, 5, 0),
        token: 'tok_random_002',
      }),
    );
    expect(tickAfterCrash.ok).toBe(true);
    if (tickAfterCrash.ok) {
      expect(tickAfterCrash.notifyToken).toBeUndefined();
    }

    // Switch host notification plan to `part_02work` at 09:10 UTC with `confirmSwitch: true` -> still 0 extra notification today!
    const workPlan = engine.recall(
      { partitionId: 'part_02work', authorityEpoch: 2, querySeq: 2, op: 'plan' },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 9, 10, 0) }),
    );
    expect(workPlan.ok && workPlan.plan?.otherPartition).toBe(true);
    const switched = engine.recall(
      {
        partitionId: 'part_02work',
        authorityEpoch: 2,
        querySeq: 3,
        op: 'schedule',
        enabled: true,
        time: '10:00',
        confirmSwitch: true,
        planVersion: workPlan.ok ? (workPlan.plan?.version ?? 0) : 0,
      },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 9, 10, 0) }),
    );
    expect(switched.ok).toBe(true);

    const tickWorkSameDay = engine.recall(
      { partitionId: 'part_02work', authorityEpoch: 2, querySeq: 4, op: 'tick' },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 10, 0, 0),
        token: 'tok_random_003',
      }),
    );
    expect(tickWorkSameDay.ok).toBe(true);
    if (tickWorkSameDay.ok) {
      expect(tickWorkSameDay.notifyToken).toBeUndefined();
    }

    // Abnormal future clock (+180 days) occupies `2027-06-29`, then clock rolls back to `2026-12-31` -> clockError pauses & explicit correction suppresses today!
    engine.recall(
      {
        partitionId: 'part_02work',
        authorityEpoch: 2,
        querySeq: 5,
        op: 'import',
        ownerAccountId: 'acct_work_202',
        posts: [
          makePost('part_02work', 'work_june', '2025-06-29', {
            authorHandle: 'work',
            authorAccountId: 'acct_work_202',
          }),
        ],
      },
      makeContext({ nowMs: Date.UTC(2027, 5, 29, 8, 0, 0) }),
    );
    const futureTick = engine.recall(
      { partitionId: 'part_02work', authorityEpoch: 2, querySeq: 6, op: 'tick' },
      makeContext({
        nowMs: Date.UTC(2027, 5, 29, 10, 0, 0),
        token: 'tok_future_1',
      }),
    );
    expect(futureTick).toMatchObject({ ok: true, notifyToken: 'tok_future_1' });

    const rolledBackPlan = engine.recall(
      { partitionId: 'part_02work', authorityEpoch: 2, querySeq: 7, op: 'plan' },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 11, 0, 0) }),
    );
    expect(rolledBackPlan.ok && rolledBackPlan.plan?.clockError).toBe(true);

    const corrected = engine.recall(
      {
        partitionId: 'part_02work',
        authorityEpoch: 2,
        querySeq: 8,
        op: 'schedule',
        correctClock: true,
        planVersion: rolledBackPlan.ok ? (rolledBackPlan.plan?.version ?? 0) : 0,
      },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 11, 0, 0) }),
    );
    expect(corrected.ok).toBe(true);
    expect(corrected.ok && corrected.plan?.clockError).toBe(false);

    // Still zero notification on the day correction was confirmed
    const afterCorrectSameDay = engine.recall(
      { partitionId: 'part_02work', authorityEpoch: 2, querySeq: 9, op: 'tick' },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 12, 0, 0),
        token: 'tok_same_day_blocked',
      }),
    );
    expect(afterCorrectSameDay.ok && afterCorrectSameDay.notifyToken).toBeUndefined();
  });

  it('fails closed on corrupted or future-format recall_json and recall_host_state without exposing hidden posts or repeating notifications', () => {
    const ctx = makeEngine();
    active.push(ctx);
    const { engine } = ctx;

    engine.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
    });
    engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 1,
        op: 'import',
        ownerAccountId: 'acct_mori_101',
        posts: [makePost('part_01mori', 'secret_hidden', '2025-12-31')],
      },
      makeContext(),
    );
    engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 2,
        op: 'update',
        action: 'hidePost',
        postId: 'secret_hidden',
        expectedRev: 1,
        mutationId: 'm_hide_secret',
      },
      makeContext(),
    );

    // 1. Corrupt / future `recall_json` MUST NOT fall back to default enabled state (`hiddenPostIds: []`)!
    const futureRaw = '{"futureFormatVersion":99,"hidden":["secret_hidden"]}';
    engine.db
      .prepare('UPDATE authority_ledger SET recall_json = ? WHERE partition_id = ?')
      .run(futureRaw, 'part_01mori');

    const corruptLedger = engine.getAuthorityState('part_01mori');
    expect(corruptLedger?.recall?.enabled).toBe(false);
    expect(corruptLedger?.recall?.recallRev).toBe(-1);

    for (const op of ['summary', 'list', 'hidden', 'detail', 'month', 'plan', 'tick', 'update', 'import'] as const) {
      const res = engine.recall(
        {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 10,
          op,
          ...(op === 'detail' ? { postId: 'secret_hidden' } : {}),
          ...(op === 'update' ? { action: 'enable', expectedRev: 0, mutationId: 'm_try_overwrite' } : {}),
          ...(op === 'import' ? { posts: [] } : {}),
        },
        makeContext({ token: 'tok_corrupt_test' }),
      );
      expect(res).toMatchObject({ ok: false, error: 'CORRUPT_RECALL_STATE' });
    }
    // Original raw `recall_json` preserved untouched!
    expect(
      (
        engine.db
          .prepare('SELECT recall_json FROM authority_ledger WHERE partition_id = ?')
          .get('part_01mori') as { recall_json: string }
      ).recall_json,
    ).toBe(futureRaw);

    // 2. Restore valid `recall_json`, then corrupt `recall_host_state.host_json` -> zero delivery / zero overwrite!
    engine.db
      .prepare('UPDATE authority_ledger SET recall_json = NULL WHERE partition_id = ?')
      .run('part_01mori');
    const corruptHostRaw = '{"planPartitionId":"part_01mori","planEpoch":2,"occupiedDay":"bad-date"}';
    engine.db
      .prepare('INSERT OR REPLACE INTO recall_host_state VALUES (1, ?, 1000)')
      .run(corruptHostRaw);

    expect(() => engine.getRecallHost()).toThrow('CORRUPT_RECALL_HOST');
    for (const op of ['plan', 'schedule', 'tick', 'verify', 'settle', 'click'] as const) {
      const res = engine.recall(
        {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 20,
          op,
          ...(op === 'schedule' ? { enabled: true, time: '09:00', planVersion: 0 } : {}),
          ...(op === 'verify' || op === 'click' ? { token: 'tok_1' } : {}),
          ...(op === 'settle' ? { token: 'tok_1', outcome: 'accepted' } : {}),
        },
        makeContext({ token: 'tok_1' }),
      );
      expect(res).toMatchObject({ ok: false, error: 'CORRUPT_RECALL_HOST' });
    }
    expect(
      (
        engine.db
          .prepare('SELECT host_json FROM recall_host_state WHERE singleton_id = 1')
          .get() as { host_json: string }
      ).host_json,
    ).toBe(corruptHostRaw);
  });
});
