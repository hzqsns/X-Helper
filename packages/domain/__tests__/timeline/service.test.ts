import { describe, expect, it } from 'vitest';
import {
  MAX_RECALL_PAYLOAD_BYTES,
  SAFE_RECALL_WIRE_BYTES,
  createDefaultRecallHostState,
  createDefaultRecallState,
  recallUtf8ByteLength,
  type AuthorityLedgerRecord,
  type RecallContext,
  type RecallHostState,
  type RecallReplySuccess,
  type RecallRequest,
  type RecallState,
  type StoredTimelineRecord,
} from '@xh/contracts';
import {
  RECALL_LIST_PREVIEW_MAX_CHARS,
  mergeRecallRecord,
  parseOfficialXArchive,
  pruneDeletedTimelinePostFromRecall,
  recallSha256Hex,
  reconcileRecallMutation,
  resolveRecallLocalDate,
  runRecallCommand,
} from '@xh/domain/timeline';

const PART_A = 'part_a_mori';
const PART_B = 'part_b_work';
const OWNER_A = '1874000000000000042';
const OWNER_OTHER = '1874000000000000999';
// 2026-12-31T10:00:00+08:00 === 2026-12-31T02:00:00Z
const FIXED_NOW_MS = Date.UTC(2026, 11, 31, 2, 0, 0);

function makeLedger(overrides: Partial<AuthorityLedgerRecord> = {}): AuthorityLedgerRecord {
  return {
    partitionId: PART_A,
    displayHandle: 'mori',
    displayName: 'Mori',
    stableAccountId: OWNER_A,
    mode: 'EXT_IDB',
    authorityEpoch: 2,
    activeMigrationId: null,
    migrationPhase: 'IDLE',
    footprintState: 'off',
    dailyDigestEnabled: true,
    clearEpoch: 1,
    footprintMutationRev: 0,
    updatedAtMs: FIXED_NOW_MS,
    ...overrides,
  };
}

function makeContext(overrides: Partial<RecallContext> = {}): RecallContext {
  return {
    nowMs: FIXED_NOW_MS,
    timeZone: 'Asia/Shanghai',
    canManage: true,
    canImport: true,
    canNotify: true,
    permissionGranted: true,
    actorId: 'workbench_actor_a',
    authRev: 1,
    ...overrides,
  };
}

function makeStoredPost(
  overrides: Partial<StoredTimelineRecord> & Pick<StoredTimelineRecord, 'postId' | 'publishedDate'>,
): StoredTimelineRecord {
  return {
    partitionId: PART_A,
    authorHandle: 'mori',
    authorName: 'Mori',
    publishedMonth: overrides.publishedDate.slice(0, 7),
    text: `合成时间轴正文 ${overrides.postId}`,
    isExcerpt: false,
    externalLinks: [],
    source: 'official_archive',
    updatedAtMs: 1_700_000_000_000,
    publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
    authorAccountId: OWNER_A,
    ...overrides,
  };
}

function expectOk(reply: ReturnType<typeof runRecallCommand>['reply']): RecallReplySuccess {
  expect(reply.ok).toBe(true);
  if (!reply.ok) throw new Error(`Expected ok reply, got: ${reply.error}`);
  return reply;
}

describe('F05 Recall domain command service (summary/list/hidden/detail/month/update/import)', () => {
  it('enforces immutable authorAccountId ownership, blocks nickname/@handle/isSelfAuthor spoofing, and prevents legacy writes from forging recall or poisoning verified posts (AC-F05-07)', () => {
    const legacyUnverifiedRow: StoredTimelineRecord = {
      partitionId: PART_A,
      postId: 'legacy_1',
      authorHandle: 'mori',
      authorName: 'Mori',
      publishedDate: '2025-12-31',
      publishedMonth: '2025-12',
      text: '旧 timelineImportBatch 仅凭 @handle 写入的未核验记录，严禁伪造那年今日资格',
      isExcerpt: false,
      externalLinks: [],
      source: 'web_passive',
      updatedAtMs: 100,
    };

    const spoofedFlagRow = {
      ...legacyUnverifiedRow,
      postId: 'spoof_flag_2',
      authorAccountId: null,
      isSelfAuthor: true,
    } as StoredTimelineRecord;

    const sameHandleForeignAcctRow = makeStoredPost({
      postId: 'foreign_same_handle_3',
      publishedDate: '2025-12-31',
      authorHandle: 'mori',
      authorName: 'Mori',
      authorAccountId: OWNER_OTHER,
    });

    const realVerifiedRow = makeStoredPost({
      postId: 'verified_self_1',
      publishedDate: '2025-12-31',
      text: '已验证不可变 ownerAccountId 的本人原帖',
    });

    const listRes = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 1,
        op: 'list',
      },
      ledger: makeLedger(),
      posts: [legacyUnverifiedRow, spoofedFlagRow, sameHandleForeignAcctRow, realVerifiedRow],
      context: makeContext(),
    });

    const reply = expectOk(listRes.reply);
    expect(reply.totalCount).toBe(1);
    expect(reply.items.map(i => i.postId)).toEqual(['verified_self_1']);

    // Unbound partition (stableAccountId: null, state.ownerAccountId: null) returns 0 history even if rows exist,
    // and rejects import unless ownerAccountId + confirmOwner: true are provided.
    const unboundLedger = makeLedger({ stableAccountId: null });
    const unboundSummary = expectOk(
      runRecallCommand({
        request: { partitionId: PART_A, authorityEpoch: 2, querySeq: 2, op: 'summary' },
        ledger: unboundLedger,
        posts: [realVerifiedRow],
        context: makeContext(),
      }).reply,
    );
    expect(unboundSummary.hasHistory).toBe(false);
    expect(unboundSummary.totalCount).toBe(0);

    const unconfirmedImport = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 3,
        op: 'import',
        ownerAccountId: OWNER_A,
        posts: [realVerifiedRow],
      },
      ledger: unboundLedger,
      posts: [],
      context: makeContext(),
    });
    expect(unconfirmedImport.reply).toMatchObject({ ok: false, error: 'FORBIDDEN' });

    const confirmedImport = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 4,
        op: 'import',
        ownerAccountId: OWNER_A,
        confirmOwner: true,
        posts: [realVerifiedRow],
      },
      ledger: unboundLedger,
      posts: [],
      context: makeContext(),
    });
    expect(expectOk(confirmedImport.reply).imported).toBe(1);
    expect(confirmedImport.state?.ownerAccountId).toBe(OWNER_A);

    // Once bound, importing a different accountId fails even with confirmOwner: true
    const crossAccountImport = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 5,
        op: 'import',
        ownerAccountId: OWNER_OTHER,
        confirmOwner: true,
        posts: [{ ...sameHandleForeignAcctRow }],
      },
      ledger: makeLedger({ stableAccountId: null, recall: confirmedImport.state }),
      posts: confirmedImport.upserts ?? [],
      context: makeContext(),
    });
    expect(crossAccountImport.reply).toMatchObject({ ok: false, error: 'ACCOUNT_MISMATCH' });

    // mergeRecallRecord refuses to let a legacy unverified row poison a verified post's shorter/excerpt text or date
    const poisonedLegacy: StoredTimelineRecord = {
      ...legacyUnverifiedRow,
      postId: 'same_id',
      publishedDate: '2020-01-01',
      publishedMonth: '2020-01',
      text: '伪造的超长未验证旧文本，长度远大于真实短帖'.repeat(10),
      isExcerpt: false,
    };
    const verifiedShortPassive = makeStoredPost({
      postId: 'same_id',
      publishedDate: '2025-12-31',
      text: '真实网页本人短节选',
      isExcerpt: true,
      source: 'web_passive',
    });
    const mergedFromLegacy = mergeRecallRecord(poisonedLegacy, verifiedShortPassive);
    expect(mergedFromLegacy.authorAccountId).toBe(OWNER_A);
    expect(mergedFromLegacy.publishedDate).toBe('2025-12-31');
    expect(mergedFromLegacy.text).toBe('真实网页本人短节选');
    expect(mergeRecallRecord(verifiedShortPassive, poisonedLegacy).text).toBe('真实网页本人短节选');
  });

  it('acknowledges unchanged eligible posts once per fresh batch without persisting acceptance counts', () => {
    const existing = makeStoredPost({ postId: '901', publishedDate: '2025-12-31', source: 'web_passive' });
    const next = { ...existing, postId: '902' };
    const rejected = { ...existing, postId: '903', isRepost: true };
    const context = makeContext();
    const request: RecallRequest = {
      partitionId: PART_A, authorityEpoch: 2, querySeq: 1, op: 'import',
      mutationId: 'mut_passive_seed', posts: [existing],
    };
    const first = runRecallCommand({ request, ledger: makeLedger(), posts: [], context });
    expect(first.reply).toMatchObject({ ok: true, imported: 1, accepted: 1 });
    expect(first.state?.receipts[0]).not.toHaveProperty('accepted');

    // A worker restart or a lost response can send the same record alongside new posts.
    const second = runRecallCommand({
      request: { ...request, mutationId: 'mut_passive_retry', posts: [existing, existing, next, rejected] },
      ledger: makeLedger({ recall: first.state }), posts: first.upserts ?? [], context,
    });
    expect(second.reply).toMatchObject({ ok: true, imported: 1, accepted: 2 });
    expect(second.upserts?.map(post => post.postId)).toEqual(['902']);
    const replay = runRecallCommand({
      request, ledger: makeLedger({ recall: first.state }), posts: first.upserts ?? [], context,
    });
    expect(replay.reply).toMatchObject({ ok: true, imported: 1 });
    expect(replay.reply).not.toHaveProperty('accepted');
  });

  it('imports official X archive batches directly into runRecallCommand, preserves web_passive increments, prevents excerpt downgrade, resolves cross-batch threads, and honors passiveEnabled switch (AC-F05-01, 06, 07, 09)', () => {
    const existingPassiveNew = makeStoredPost({
      postId: '9001',
      publishedDate: '2025-12-31',
      publishedAtMs: Date.UTC(2025, 11, 31, 20, 0, 0),
      text: '仅存在于网页被动增量的新帖 9001（重导旧档案不可倒删）',
      isExcerpt: false,
      source: 'web_passive',
    });
    const existingPassiveExcerptOf101 = makeStoredPost({
      postId: '101',
      publishedDate: '2024-12-31',
      publishedAtMs: null,
      text: '折叠短节选……',
      isExcerpt: true,
      source: 'web_passive',
    });

    const accountJs = `window.YTD.account.part0 = [{"account":{"username":"mori","accountId":"${OWNER_A}","accountDisplayName":"Mori"}}]`;
    const tweetsJs = `window.YTD.tweets.part0 = ${JSON.stringify([
      {
        tweet: {
          id_str: '101',
          created_at: 'Tue Dec 31 09:00:00 +0000 2024',
          full_text: '档案完整长文 101，补齐时间戳并升级节选正文，同时保留原固定日期',
          truncated: false,
        },
      },
      {
        tweet: {
          id_str: '102',
          in_reply_to_status_id_str: '101',
          in_reply_to_user_id_str: OWNER_A,
          created_at: 'Tue Dec 31 09:10:00 +0000 2024',
          full_text: '紧跟 101 的本人串推 102',
        },
      },
    ])}`;

    const parsed = parseOfficialXArchive({
      partitionId: PART_A,
      ownerAccountId: OWNER_A,
      dateNormalizer: { kind: 'iana_time_zone', timeZone: 'Asia/Shanghai' },
      files: [
        { fileName: 'data/account.js', content: accountJs },
        { fileName: 'data/tweets.js', content: tweetsJs },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const priorState: RecallState = {
      ...createDefaultRecallState(OWNER_A),
      recallRev: 4,
      mutedMonthDays: ['05-01'],
      lastSeenDate: '2026-12-30',
    };

    const importRes = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 1,
        op: 'import',
        ownerAccountId: OWNER_A,
        confirmOwner: true,
        posts: [...parsed.posts],
      },
      ledger: makeLedger({ recall: priorState }),
      posts: [existingPassiveNew, existingPassiveExcerptOf101],
      context: makeContext(),
    });

    const importReply = expectOk(importRes.reply);
    expect(importReply.imported).toBe(2);
    expect(importReply.recallRev).toBe(5);
    // Preferences & prior seen/muted state untouched by history import
    expect(importRes.state?.mutedMonthDays).toEqual(['05-01']);
    expect(importRes.state?.lastSeenDate).toBe('2026-12-30');

    // Apply upserts to in-memory store (without deleting existingPassiveNew!)
    const storeMap = new Map<string, StoredTimelineRecord>([
      [existingPassiveNew.postId, existingPassiveNew],
      [existingPassiveExcerptOf101.postId, existingPassiveExcerptOf101],
    ]);
    for (const u of importRes.upserts ?? []) storeMap.set(u.postId, u);

    // Re-importing identical archive produces 0 changes and does not bump recallRev
    const reimportNoOp = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 2,
        op: 'import',
        ownerAccountId: OWNER_A,
        posts: [...parsed.posts],
      },
      ledger: makeLedger({ recall: importRes.state }),
      posts: [...storeMap.values()],
      context: makeContext(),
    });
    expect(expectOk(reimportNoOp.reply).imported).toBe(0);
    expect(reimportNoOp.upserts).toBeUndefined();
    expect(reimportNoOp.state).toBeUndefined();

    // Attempt to feed a short web_passive excerpt on top of full archive post '101' -> 0 downgrade!
    const passiveShortAttempt = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 3,
        op: 'import',
        posts: [existingPassiveExcerptOf101],
      },
      ledger: makeLedger({ recall: importRes.state }),
      posts: [...storeMap.values()],
      context: makeContext(),
    });
    expect(passiveShortAttempt.reply).toMatchObject({ ok: true, imported: 0, accepted: 1 });
    expect(storeMap.get('101')?.text).toContain('档案完整长文 101');
    expect(storeMap.get('101')?.isExcerpt).toBe(false);
    expect(storeMap.get('101')?.source).toBe('official_archive');

    // Disabling passive capture blocks web_passive imports while keeping existing posts & archive import intact
    const disabledPassiveState: RecallState = { ...importRes.state!, passiveEnabled: false };
    const blockedPassive = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 4,
        op: 'import',
        posts: [
          makeStoredPost({
            postId: '9002',
            publishedDate: '2025-12-31',
            source: 'web_passive',
          }),
        ],
      },
      ledger: makeLedger({ recall: disabledPassiveState }),
      posts: [...storeMap.values()],
      context: makeContext(),
    });
    expect(blockedPassive.reply).toMatchObject({ ok: false, error: 'FORBIDDEN' });

    const listAfterDisablePassive = expectOk(
      runRecallCommand({
        request: { partitionId: PART_A, authorityEpoch: 2, querySeq: 5, op: 'list' },
        ledger: makeLedger({ recall: disabledPassiveState }),
        posts: [...storeMap.values()],
        context: makeContext(),
      }).reply,
    );
    expect(listAfterDisablePassive.items.map(i => i.postId)).toEqual(['9001', '101', '102']);
  });

  it('supports version/auth/querySeq-bound pagination, orthogonal isExcerpt vs isPreviewTruncated, and lossless UTF-8 character-boundary multi-frame >1 MiB detail & hidden continuation (AC-F05-08, 09, 10, 12)', () => {
    expect(resolveRecallLocalDate(Date.UTC(2026, 11, 31, 16, 30, 0), 'UTC')).toBe('2026-12-31');
    expect(resolveRecallLocalDate(Date.UTC(2026, 11, 31, 16, 30, 0), 'Asia/Shanghai')).toBe(
      '2027-01-01',
    );

    // Build a > 1.8 MiB synthetic post mixing CJK (3B), astral emoji surrogate pairs (4B), quotes, and newlines
    const unitChunk = '🌅那年今日超单帧分段续读校验 "quote" \\slash\n';
    const hugeFullText = unitChunk.repeat(42_000);
    expect(recallUtf8ByteLength(hugeFullText)).toBeGreaterThan(1_800_000);

    const longExcerptText = '节选长文段落🚀'.repeat(120); // > 500 code points, source isExcerpt = true
    const shortExcerptText = '短节选源文'; // <= 500 code points, source isExcerpt = true
    const shortFullText = '完整短原文'; // <= 500 code points, source isExcerpt = false

    const posts: StoredTimelineRecord[] = [
      makeStoredPost({
        postId: 'p_huge_full',
        publishedDate: '2025-12-31',
        publishedAtMs: Date.UTC(2025, 11, 31, 8, 0, 0),
        text: hugeFullText,
        isExcerpt: false,
      }),
      makeStoredPost({
        postId: 'p_long_excerpt',
        publishedDate: '2025-12-31',
        publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
        text: longExcerptText,
        isExcerpt: true,
        source: 'web_passive',
      }),
      makeStoredPost({
        postId: 'p_short_excerpt',
        publishedDate: '2024-12-31',
        publishedAtMs: Date.UTC(2024, 11, 31, 10, 0, 0),
        text: shortExcerptText,
        isExcerpt: true,
        source: 'web_passive',
      }),
      makeStoredPost({
        postId: 'p_short_full',
        publishedDate: '2023-12-31',
        publishedAtMs: null,
        text: shortFullText,
        isExcerpt: false,
      }),
      makeStoredPost({
        postId: 'p_hidden_long',
        publishedDate: '2022-12-31',
        publishedAtMs: Date.UTC(2022, 11, 31, 12, 0, 0),
        text: '被隐藏的超长往事🌅'.repeat(35_000),
        isExcerpt: false,
      }),
      makeStoredPost({
        partitionId: PART_B,
        postId: 'p_other_partition',
        publishedDate: '2025-12-31',
        text: '跨分区记录',
      }),
    ];

    const stateWithHidden: RecallState = {
      ...createDefaultRecallState(OWNER_A),
      recallRev: 2,
      hiddenPostIds: ['p_hidden_long'],
      mutedMonthDays: ['02-29'],
    };
    const ledger = makeLedger({ recall: stateWithHidden });
    const ctx = makeContext();

    // 1. summary: zero items/text, does NOT mark seen
    const summaryReply = expectOk(
      runRecallCommand({
        request: { partitionId: PART_A, authorityEpoch: 2, querySeq: 1, op: 'summary' },
        ledger,
        posts,
        context: ctx,
      }).reply,
    );
    expect(summaryReply.items).toEqual([]);
    expect(summaryReply.yearCount).toBe(3);
    expect(summaryReply.totalCount).toBe(4);
    expect(summaryReply.seen).toBe(false);

    // 2. list pagination (limit = 2) + 4 combinations of (isExcerpt, isPreviewTruncated)
    const page1 = expectOk(
      runRecallCommand({
        request: { partitionId: PART_A, authorityEpoch: 2, querySeq: 10, op: 'list', limit: 2 },
        ledger,
        posts,
        context: ctx,
      }).reply,
    );
    expect(recallUtf8ByteLength(JSON.stringify(page1))).toBeLessThanOrEqual(SAFE_RECALL_WIRE_BYTES);
    expect(page1.items.map(i => ({
      id: i.postId,
      isExcerpt: i.isExcerpt,
      isPreviewTruncated: i.isPreviewTruncated,
      codePointLen: [...i.text].length,
    }))).toEqual([
      {
        id: 'p_huge_full',
        isExcerpt: false,
        isPreviewTruncated: true,
        codePointLen: RECALL_LIST_PREVIEW_MAX_CHARS,
      },
      {
        id: 'p_long_excerpt',
        isExcerpt: true,
        isPreviewTruncated: true,
        codePointLen: RECALL_LIST_PREVIEW_MAX_CHARS,
      },
    ]);
    expect(page1.nextCursor).toBeTruthy();

    // Cursor invalidates on changed querySeq, authRev, recallRev, year filter, or cross-midnight date
    expect(
      runRecallCommand({
        request: {
          partitionId: PART_A,
          authorityEpoch: 2,
          querySeq: 11,
          op: 'list',
          limit: 2,
          cursor: page1.nextCursor!,
        },
        ledger,
        posts,
        context: ctx,
      }).reply,
    ).toMatchObject({ ok: false, error: 'STALE_CURSOR' });

    expect(
      runRecallCommand({
        request: {
          partitionId: PART_A,
          authorityEpoch: 2,
          querySeq: 10,
          op: 'list',
          limit: 2,
          cursor: page1.nextCursor!,
        },
        ledger,
        posts,
        context: makeContext({ authRev: 2 }),
      }).reply,
    ).toMatchObject({ ok: false, error: 'STALE_CURSOR' });

    const page2 = expectOk(
      runRecallCommand({
        request: {
          partitionId: PART_A,
          authorityEpoch: 2,
          querySeq: 10,
          op: 'list',
          limit: 2,
          cursor: page1.nextCursor!,
        },
        ledger,
        posts,
        context: ctx,
      }).reply,
    );
    expect(page2.items.map(i => ({
      id: i.postId,
      isExcerpt: i.isExcerpt,
      isPreviewTruncated: i.isPreviewTruncated,
    }))).toEqual([
      { id: 'p_short_excerpt', isExcerpt: true, isPreviewTruncated: false },
      { id: 'p_short_full', isExcerpt: false, isPreviewTruncated: false },
    ]);
    expect(page2.nextCursor).toBeNull();

    // 3. detail: blocks hidden & cross-partition posts; reconstructs > 1.8 MiB post across < 1 MiB frames without surrogate corruption
    expect(
      runRecallCommand({
        request: {
          partitionId: PART_A,
          authorityEpoch: 2,
          querySeq: 20,
          op: 'detail',
          postId: 'p_hidden_long',
        },
        ledger,
        posts,
        context: ctx,
      }).reply,
    ).toMatchObject({ ok: false, error: 'POST_NOT_VISIBLE' });

    expect(
      runRecallCommand({
        request: {
          partitionId: PART_A,
          authorityEpoch: 2,
          querySeq: 21,
          op: 'detail',
          postId: 'p_other_partition',
        },
        ledger,
        posts,
        context: ctx,
      }).reply,
    ).toMatchObject({ ok: false, error: 'POST_NOT_VISIBLE' });

    let reconstructed = '';
    let detailCursor: string | undefined;
    let segmentCount = 0;
    do {
      const segReply = expectOk(
        runRecallCommand({
          request: {
            partitionId: PART_A,
            authorityEpoch: 2,
            querySeq: 30,
            op: 'detail',
            postId: 'p_huge_full',
            ...(detailCursor !== undefined ? { cursor: detailCursor } : {}),
          },
          ledger,
          posts,
          context: ctx,
        }).reply,
      );
      const wireBytes = recallUtf8ByteLength(JSON.stringify(segReply));
      expect(wireBytes).toBeLessThanOrEqual(SAFE_RECALL_WIRE_BYTES);
      expect(wireBytes).toBeLessThan(MAX_RECALL_PAYLOAD_BYTES);

      const segItem = segReply.items[0]!;
      expect(segItem.isExcerpt).toBe(false);
      // Verify no lone surrogates were created at segment boundaries
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(segItem.text)).toBe(
        false,
      );
      reconstructed += segItem.text;
      segmentCount += 1;
      if (segReply.nextCursor) {
        expect(segItem.isPreviewTruncated).toBe(true);
        detailCursor = segReply.nextCursor;
      } else {
        expect(segItem.isPreviewTruncated).toBe(false);
        detailCursor = undefined;
      }
    } while (detailCursor !== undefined);

    expect(segmentCount).toBeGreaterThanOrEqual(3);
    expect(reconstructed).toBe(hugeFullText);

    // 4. hidden: requires canManage, exposes zero text by default, and supports segmented inspection with explicit (monthDay, postId)
    expect(
      runRecallCommand({
        request: { partitionId: PART_A, authorityEpoch: 2, querySeq: 40, op: 'hidden' },
        ledger,
        posts,
        context: makeContext({ canManage: false }),
      }).reply,
    ).toMatchObject({ ok: false, error: 'FORBIDDEN' });

    const hiddenSummary = expectOk(
      runRecallCommand({
        request: { partitionId: PART_A, authorityEpoch: 2, querySeq: 41, op: 'hidden' },
        ledger,
        posts,
        context: ctx,
      }).reply,
    );
    expect(hiddenSummary.items).toEqual([]);
    expect(hiddenSummary.hiddenDates).toEqual([
      { monthDay: '02-29', count: 0, muted: true },
      { monthDay: '12-31', count: 1, muted: false },
    ]);

    let hiddenText = '';
    let hiddenCursor: string | undefined;
    do {
      const hSeg = expectOk(
        runRecallCommand({
          request: {
            partitionId: PART_A,
            authorityEpoch: 2,
            querySeq: 42,
            op: 'hidden',
            monthDay: '12-31',
            postId: 'p_hidden_long',
            ...(hiddenCursor !== undefined ? { cursor: hiddenCursor } : {}),
          },
          ledger,
          posts,
          context: ctx,
        }).reply,
      );
      expect(recallUtf8ByteLength(JSON.stringify(hSeg))).toBeLessThanOrEqual(SAFE_RECALL_WIRE_BYTES);
      hiddenText += hSeg.items[0]!.text;
      hiddenCursor = hSeg.nextCursor ?? undefined;
    } while (hiddenCursor !== undefined);
    expect(hiddenText).toBe(posts[4]!.text);

    // 5. month: normal monthly timeline browsing still works when recall `enabled` is false and shows hidden recall items
    const recallDisabledLedger = makeLedger({
      recall: { ...stateWithHidden, enabled: false },
    });
    const month2022 = expectOk(
      runRecallCommand({
        request: {
          partitionId: PART_A,
          authorityEpoch: 2,
          querySeq: 50,
          op: 'month',
          month: '2022-12',
        },
        ledger: recallDisabledLedger,
        posts,
        context: ctx,
      }).reply,
    );
    expect(month2022.month).toBe('2022-12');
    expect(month2022.prevMonth).toBeNull();
    expect(month2022.nextMonth).toBe('2023-12');
    expect(month2022.items.map(i => i.postId)).toEqual(['p_hidden_long']);
  });

  it('executes all update actions, repeated seen stability, explicit restoreToday, clear occupiedDay preservation, host withdrawToken invalidation, and mutationId reconciliation (AC-F05-11, 12, 15)', () => {
    const p1 = makeStoredPost({ postId: 'p1', publishedDate: '2025-12-31' });
    const p2 = makeStoredPost({ postId: 'p2', publishedDate: '2024-12-31' });
    const posts = [p1, p2];

    let state = createDefaultRecallState(OWNER_A);
    state.occupiedDay = '2026-12-30';
    let host: RecallHostState | undefined = {
      ...createDefaultRecallHostState(),
      planPartitionId: PART_A,
      planEpoch: 2,
      enabled: true,
      planVersion: 1,
      time: '09:00',
      clickToken: {
        token: 'tok_active_today',
        partitionId: PART_A,
        authorityEpoch: 2,
        localDate: '2026-12-31',
        planVersion: 1,
        authRev: 1,
      },
    };

    const exec = (req: Partial<RecallRequest> & Pick<RecallRequest, 'op'>, ctxOverrides?: Partial<RecallContext>, usedIds?: ReadonlySet<string>) => {
      const res = runRecallCommand({
        request: {
          partitionId: PART_A,
          authorityEpoch: 2,
          querySeq: 1,
          ...req,
        },
        ledger: makeLedger({ recall: state }),
        posts,
        host,
        context: makeContext(ctxOverrides),
        ...(usedIds ? { usedMutationIds: usedIds } : {}),
      });
      if (res.state) state = res.state;
      if (res.host) host = res.host;
      return res;
    };

    // Read-only caller cannot mutate recall state
    expect(
      exec(
        { op: 'update', action: 'seen', localDate: '2026-12-31', expectedRev: 0, mutationId: 'm_ro' },
        { canManage: false },
      ).reply,
    ).toMatchObject({ ok: false, error: 'FORBIDDEN' });

    // Stale localDate rejected on today-scoped action
    expect(
      exec({
        op: 'update',
        action: 'seen',
        localDate: '2026-12-30',
        expectedRev: 0,
        mutationId: 'm_stale_day',
      }).reply,
    ).toMatchObject({ ok: false, error: 'STALE_LOCAL_DATE' });

    // Bookmark-reserved mutationId rejected
    expect(
      exec(
        {
          op: 'update',
          action: 'seen',
          localDate: '2026-12-31',
          expectedRev: 0,
          mutationId: 'bm_mut_taken',
        },
        undefined,
        new Set(['bm_mut_taken']),
      ).reply,
    ).toMatchObject({ ok: false, error: 'INVALID_INPUT' });

    // First `seen` increments recallRev (0 -> 1) and invalidates today's clickToken without disabling tomorrow's plan!
    const seen1 = exec({
      op: 'update',
      action: 'seen',
      localDate: '2026-12-31',
      expectedRev: 0,
      mutationId: 'm_seen_1',
    });
    const seen1Reply = expectOk(seen1.reply);
    expect(seen1Reply.seen).toBe(true);
    expect(seen1Reply.recallRev).toBe(1);
    expect(seen1Reply.withdrawToken).toBe('tok_active_today');
    expect(host?.enabled).toBe(true);
    expect(host?.clickToken).toBeNull();

    // Repeated `seen` on the exact same day MUST NOT increment recallRev (`DATA-AND-CONTRACTS.md §4.2.1`)
    const seen2 = exec({
      op: 'update',
      action: 'seen',
      localDate: '2026-12-31',
      expectedRev: 1,
      mutationId: 'm_seen_2',
    });
    expect(expectOk(seen2.reply).recallRev).toBe(1);

    // `dismiss` -> `restoreToday` explicitly writes `{ localDate: '2026-12-31', dismissed: false }`
    const dis = exec({
      op: 'update',
      action: 'dismiss',
      localDate: '2026-12-31',
      expectedRev: 1,
      mutationId: 'm_dismiss_1',
    });
    expect(expectOk(dis.reply).dismissed).toBe(true);
    expect(state.recallRev).toBe(2);

    const restored = exec({
      op: 'update',
      action: 'restoreToday',
      localDate: '2026-12-31',
      expectedRev: 2,
      mutationId: 'm_restore_1',
    });
    expect(expectOk(restored.reply).dismissed).toBe(false);
    expect(state.dismissal).toEqual({ localDate: '2026-12-31', dismissed: false });
    expect(state.recallRev).toBe(3);

    // Replaying `m_dismiss_1` (now overturned by `restoreToday`) succeeds idempotently with `superseded: true` and zero state mutation!
    const replayDismiss = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 9,
        op: 'update',
        action: 'dismiss',
        localDate: '2026-12-31',
        expectedRev: 1,
        mutationId: 'm_dismiss_1',
      },
      ledger: makeLedger({ recall: state }),
      posts,
      host,
      context: makeContext(),
    });
    expect(expectOk(replayDismiss.reply).superseded).toBe(true);
    expect(replayDismiss.state).toBeUndefined();

    // Cross-action or cross-actor reuse of `m_dismiss_1` is strictly rejected
    expect(
      exec({
        op: 'update',
        action: 'enable',
        expectedRev: 3,
        mutationId: 'm_dismiss_1',
      }).reply,
    ).toMatchObject({ ok: false, error: 'INVALID_INPUT' });

    expect(
      exec(
        {
          op: 'update',
          action: 'dismiss',
          localDate: '2026-12-31',
          expectedRev: 1,
          mutationId: 'm_dismiss_1',
        },
        { actorId: 'other_profile' },
      ).reply,
    ).toMatchObject({ ok: false, error: 'INVALID_INPUT' });

    // Read-only reconciliation checks actorId and canManage
    expect(
      reconcileRecallMutation(state, 'm_dismiss_1', {
        actorId: 'workbench_actor_a',
        canManage: true,
        canImport: true,
      }),
    ).toMatchObject({
      mutationId: 'm_dismiss_1',
      recallRev: 2,
      superseded: true,
    });
    expect(
      reconcileRecallMutation(state, 'm_dismiss_1', {
        actorId: 'other_profile',
        canManage: true,
        canImport: true,
      }),
    ).toBeNull();
    expect(
      reconcileRecallMutation(state, 'm_dismiss_1', {
        actorId: 'workbench_actor_a',
        canManage: false,
        canImport: true,
      }),
    ).toBeNull();

    // `hidePost` rejects non-existent/foreign posts, hides verified self post, and `pruneDeletedTimelinePostFromRecall` removes deleted post IDs
    expect(
      exec({
        op: 'update',
        action: 'hidePost',
        postId: 'non_existent',
        expectedRev: 3,
        mutationId: 'm_hide_bad',
      }).reply,
    ).toMatchObject({ ok: false, error: 'INVALID_POST_ID' });

    const hide1 = exec({
      op: 'update',
      action: 'hidePost',
      postId: 'p1',
      expectedRev: 3,
      mutationId: 'm_hide_p1',
    });
    expect(expectOk(hide1.reply).totalCount).toBe(1);
    expect(pruneDeletedTimelinePostFromRecall(state, 'p1')?.hiddenPostIds).toEqual([]);

    const show1 = exec({
      op: 'update',
      action: 'showPost',
      postId: 'p1',
      expectedRev: 4,
      mutationId: 'm_show_p1',
    });
    expect(expectOk(show1.reply).totalCount).toBe(2);

    // `muteDate` / `unmuteDate`
    const muted = exec({
      op: 'update',
      action: 'muteDate',
      monthDay: '12-31',
      expectedRev: 5,
      mutationId: 'm_mute_today',
    });
    expect(expectOk(muted.reply).muted).toBe(true);
    expect(expectOk(muted.reply).totalCount).toBe(0);

    const unmuted = exec({
      op: 'update',
      action: 'unmuteDate',
      monthDay: '12-31',
      expectedRev: 6,
      mutationId: 'm_unmute_today',
    });
    expect(expectOk(unmuted.reply).muted).toBe(false);
    expect(expectOk(unmuted.reply).totalCount).toBe(2);

    // `disable` turns off recall and disables host plan; `enable` does NOT auto-restore host notification plan
    const disabled = exec({
      op: 'update',
      action: 'disable',
      expectedRev: 7,
      mutationId: 'm_disable',
    });
    expect(expectOk(disabled.reply).enabled).toBe(false);
    expect(host?.enabled).toBe(false);

    const reenabled = exec({
      op: 'update',
      action: 'enable',
      expectedRev: 8,
      mutationId: 'm_enable',
    });
    expect(expectOk(reenabled.reply).enabled).toBe(true);
    expect(host?.enabled).toBe(false);

    // `clear` requires both canManage AND canImport, sets `clear: true`, resets preferences & hidden lists, and preserves `occupiedDay`!
    expect(
      exec(
        { op: 'update', action: 'clear', expectedRev: 9, mutationId: 'm_clear_no_imp' },
        { canImport: false },
      ).reply,
    ).toMatchObject({ ok: false, error: 'FORBIDDEN' });

    state.occupiedDay = '2026-12-31';
    state.hiddenPostIds = ['p1'];
    const cleared = exec({
      op: 'update',
      action: 'clear',
      expectedRev: 9,
      mutationId: 'm_clear_ok',
    });
    expect(cleared.clear).toBe(true);
    expect(expectOk(cleared.reply).totalCount).toBe(0);
    expect(state.hiddenPostIds).toEqual([]);
    expect(state.mutedMonthDays).toEqual([]);
    expect(state.lastSeenDate).toBeNull();
    expect(state.dismissal).toBeNull();
    expect(state.occupiedDay).toBe('2026-12-31');

    // Delivery delegation through `runRecallCommand`: privacy-preserving click messages on expired or unauthorized click
    const expiredClick = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 99,
        op: 'click',
        token: 'expired_tok',
      },
      ledger: makeLedger({ recall: state }),
      posts,
      host,
      context: makeContext(),
    });
    expect(expiredClick.reply).toEqual({
      ok: false,
      code: 'STALE_CONTEXT',
      error: '这条提醒已过期',
    });

    const unauthorizedClick = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 100,
        op: 'click',
        token: 'any_tok',
      },
      ledger: makeLedger({ recall: state }),
      posts,
      host,
      context: makeContext({ canNotify: false }),
    });
    expect(unauthorizedClick.reply).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      error: '请重新选择有权查看的本机账号',
    });
  });

  it('fails closed on corrupted recall/host state, rejects tampered import replays & stale expectedRev, and scrubs clear receipts without restarting stopped switches', () => {
    // 1. Standard FIPS 180-4 SHA-256 sanity
    expect(recallSha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(recallSha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );

    // 2. Corrupted or future-version `ledger.recall` and corrupted `host` fail closed on ALL read/write/delivery ops
    const secretPost = makeStoredPost({
      postId: 'secret_hidden_post_777',
      publishedDate: '2025-12-31',
      text: '绝不可因状态损坏而重现的已隐藏往事',
    });
    const corruptRecall: RecallState = {
      ...createDefaultRecallState(OWNER_A),
      recallRev: -1,
    };
    const futureFormatRecall: RecallState = Object.assign(createDefaultRecallState(OWNER_A), {
      schemaVersion: 99,
    });

    for (const badState of [corruptRecall, futureFormatRecall]) {
      const badLedger = makeLedger({ recall: badState });
      for (const op of ['summary', 'list', 'detail', 'hidden', 'month', 'update', 'import', 'plan', 'tick', 'click'] as const) {
        const res = runRecallCommand({
          request: {
            partitionId: PART_A,
            authorityEpoch: 2,
            querySeq: 1,
            op,
            ...(op === 'detail' ? { postId: 'secret_hidden_post_777' } : {}),
            ...(op === 'update'
              ? { action: 'seen', localDate: '2026-12-31', expectedRev: 0, mutationId: 'm_bad' }
              : {}),
            ...(op === 'import' ? { posts: [secretPost] } : {}),
            ...(op === 'click' ? { token: 'tok_1' } : {}),
          },
          ledger: badLedger,
          posts: [secretPost],
          context: makeContext({ token: 'tok_1' }),
        });
        expect(res.reply).toMatchObject({ ok: false, error: 'CORRUPT_RECALL_STATE' });
        expect(res.state).toBeUndefined();
        expect(res.host).toBeUndefined();
        expect(res.upserts).toBeUndefined();
        expect(res.clear).toBeUndefined();
      }
    }

    const corruptHost: RecallHostState = {
      planPartitionId: PART_A,
      planEpoch: 2,
      occupiedDay: 'corrupted-date',
    };
    const corruptHostTick = runRecallCommand({
      request: { partitionId: PART_A, authorityEpoch: 2, querySeq: 2, op: 'tick' },
      ledger: makeLedger(),
      posts: [secretPost],
      host: corruptHost,
      context: makeContext({ token: 'tok_2' }),
    });
    expect(corruptHostTick.reply).toMatchObject({ ok: false, error: 'CORRUPT_RECALL_HOST' });
    expect(corruptHostTick.host).toBeUndefined();

    // Conflicting `ledger.stableAccountId` vs `ledger.recall.ownerAccountId` fails closed on ALL read/write/delivery ops
    const conflictingOwnerLedger = makeLedger({
      stableAccountId: OWNER_A,
      recall: createDefaultRecallState(OWNER_OTHER),
    });
    for (const op of ['summary', 'list', 'month', 'hidden', 'update', 'import', 'plan', 'tick'] as const) {
      expect(
        runRecallCommand({
          request: {
            partitionId: PART_A,
            authorityEpoch: 2,
            querySeq: 3,
            op,
            ...(op === 'update'
              ? { action: 'seen', localDate: '2026-12-31', expectedRev: 0, mutationId: 'm_conf' }
              : {}),
            ...(op === 'import' ? { posts: [secretPost] } : {}),
          },
          ledger: conflictingOwnerLedger,
          posts: [secretPost],
          context: makeContext({ token: 'tok_3' }),
        }).reply,
      ).toMatchObject({ ok: false, error: 'ACCOUNT_MISMATCH' });
    }
    expect(
      runRecallCommand({
        request: { partitionId: PART_A, authorityEpoch: 2, querySeq: 4, op: 'click', token: 'tok_3' },
        ledger: conflictingOwnerLedger,
        posts: [secretPost],
        context: makeContext({ token: 'tok_3' }),
      }).reply,
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      error: '请重新选择有权查看的本机账号',
    });

    // 3. Import full-payload replay tamper detection & stale expectedRev=0 rejection
    const unboundLedger = makeLedger({ stableAccountId: null });
    const batchPosts: StoredTimelineRecord[] = [
      makeStoredPost({ postId: 'imp_1', publishedDate: '2025-12-31', text: '首条' }),
      makeStoredPost({ postId: 'imp_2', publishedDate: '2024-12-31', text: '中间第二条' }),
      makeStoredPost({ postId: 'imp_3', publishedDate: '2023-12-31', text: '末条' }),
    ];
    const originalImportReq: RecallRequest = {
      partitionId: PART_A,
      authorityEpoch: 2,
      querySeq: 10,
      op: 'import',
      expectedRev: 0,
      localDate: '2026-12-31',
      mutationId: 'mut_imp_batch',
      ownerAccountId: OWNER_A,
      confirmOwner: true,
      posts: batchPosts,
    };

    const imp1 = runRecallCommand({
      request: originalImportReq,
      ledger: unboundLedger,
      posts: [],
      context: makeContext(),
    });
    expect(expectOk(imp1.reply).recallRev).toBe(1);
    let currentState = imp1.state!;
    let currentPosts = imp1.upserts ?? [];

    // Exact replay with original expectedRev=0 succeeds idempotently and stays at rev=1
    const impReplayExact = runRecallCommand({
      request: originalImportReq,
      ledger: makeLedger({ stableAccountId: null, recall: currentState }),
      posts: currentPosts,
      context: makeContext(),
    });
    expect(expectOk(impReplayExact.reply).recallRev).toBe(1);
    expect(impReplayExact.state).toBeUndefined();

    // Receipt MUST NEVER persist raw post text or post IDs on disk
    const serializedReceipts = JSON.stringify(currentState.receipts);
    expect(serializedReceipts).not.toContain('首条');
    expect(serializedReceipts).not.toContain('中间第二条');
    expect(serializedReceipts).not.toContain('imp_2');

    // Replaying same mutationId while dropping expectedRev (有 -> 无), changing expectedRev (0 -> 1),
    // changing actorId, changing ownerAccountId, or mutating ANY business field on a middle post MUST fail
    const { expectedRev: _droppedRev, ...importWithoutExpectedRev } = originalImportReq;
    void _droppedRev;
    expect(
      runRecallCommand({
        request: importWithoutExpectedRev,
        ledger: makeLedger({ stableAccountId: null, recall: currentState }),
        posts: currentPosts,
        context: makeContext(),
      }).reply,
    ).toMatchObject({ ok: false, error: 'INVALID_INPUT' });

    expect(
      runRecallCommand({
        request: { ...originalImportReq, expectedRev: 1 },
        ledger: makeLedger({ stableAccountId: null, recall: currentState }),
        posts: currentPosts,
        context: makeContext(),
      }).reply,
    ).toMatchObject({ ok: false, error: 'INVALID_INPUT' });

    expect(
      runRecallCommand({
        request: { ...originalImportReq, ownerAccountId: OWNER_OTHER },
        ledger: makeLedger({ stableAccountId: null, recall: currentState }),
        posts: currentPosts,
        context: makeContext(),
      }).reply,
    ).toMatchObject({ ok: false, error: 'INVALID_INPUT' });

    expect(
      runRecallCommand({
        request: originalImportReq,
        ledger: makeLedger({ stableAccountId: null, recall: currentState }),
        posts: currentPosts,
        context: makeContext({ actorId: 'another_actor' }),
      }).reply,
    ).toMatchObject({ ok: false, error: 'INVALID_INPUT' });

    for (const mutatedMiddleField of [
      { text: '中间第二条 modified' },
      { postId: 'foreign_mid' },
      { authorAccountId: OWNER_OTHER },
      { publishedDate: '2024-12-30', publishedMonth: '2024-12' },
      { publishedAtMs: 12345 },
      { isExcerpt: true },
      { codeSnippet: 'const x = 1;' },
      { externalLinks: [{ url: 'https://github.com/example/tampered', label: 'tampered' }] },
      { source: 'web_passive' as const },
    ]) {
      const mutatedPosts = batchPosts.map((p, idx) =>
        idx === 1 ? { ...p, ...mutatedMiddleField } : p,
      );
      expect(
        runRecallCommand({
          request: { ...originalImportReq, posts: mutatedPosts },
          ledger: makeLedger({ stableAccountId: null, recall: currentState }),
          posts: currentPosts,
          context: makeContext(),
        }).reply,
      ).toMatchObject({ ok: false, error: 'INVALID_INPUT' });
    }

    // Import WITHOUT expectedRev (e.g. passive capture with mutationId):
    // succeeds when valid, replays idempotently without expectedRev, and rejects replay if expectedRev is later added (无 -> 有)
    const passiveNoExpectedRevReq: RecallRequest = {
      partitionId: PART_A,
      authorityEpoch: 2,
      querySeq: 10,
      op: 'import',
      mutationId: 'mut_imp_no_expected_rev',
      posts: [
        makeStoredPost({
          postId: 'imp_passive_1',
          publishedDate: '2025-12-31',
          text: '无 expectedRev 被动增量记录',
          source: 'web_passive',
        }),
      ],
    };
    const impNoRev = runRecallCommand({
      request: passiveNoExpectedRevReq,
      ledger: makeLedger({ stableAccountId: null, recall: currentState }),
      posts: currentPosts,
      context: makeContext(),
    });
    expect(expectOk(impNoRev.reply).recallRev).toBe(2);
    currentState = impNoRev.state!;
    currentPosts = [...currentPosts, ...(impNoRev.upserts ?? [])];

    expect(
      expectOk(
        runRecallCommand({
          request: passiveNoExpectedRevReq,
          ledger: makeLedger({ stableAccountId: null, recall: currentState }),
          posts: currentPosts,
          context: makeContext(),
        }).reply,
      ).recallRev,
    ).toBe(2);

    expect(
      runRecallCommand({
        request: { ...passiveNoExpectedRevReq, expectedRev: 1 },
        ledger: makeLedger({ stableAccountId: null, recall: currentState }),
        posts: currentPosts,
        context: makeContext(),
      }).reply,
    ).toMatchObject({ ok: false, error: 'INVALID_INPUT' });

    // Stale or future expectedRev on new imports (with or without mutationId) MUST fail REV_CONFLICT
    expect(
      runRecallCommand({
        request: {
          partitionId: PART_A,
          authorityEpoch: 2,
          querySeq: 10,
          op: 'import',
          expectedRev: 0,
          posts: [makeStoredPost({ postId: 'imp_stale_no_mut', publishedDate: '2022-12-31' })],
        },
        ledger: makeLedger({ stableAccountId: null, recall: currentState }),
        posts: currentPosts,
        context: makeContext(),
      }).reply,
    ).toMatchObject({ ok: false, error: 'REV_CONFLICT' });

    // A NEW import carrying stale expectedRev=0 when state.recallRev===1 MUST fail REV_CONFLICT (never bump 1 -> 2)
    const staleExpectedRevImport = runRecallCommand({
      request: {
        ...originalImportReq,
        mutationId: 'mut_imp_new_stale',
        expectedRev: 0,
        posts: [makeStoredPost({ postId: 'imp_4', publishedDate: '2022-12-31' })],
      },
      ledger: makeLedger({ stableAccountId: null, recall: currentState }),
      posts: currentPosts,
      context: makeContext(),
    });
    expect(staleExpectedRevImport.reply).toMatchObject({ ok: false, error: 'REV_CONFLICT' });
    expect(staleExpectedRevImport.state).toBeUndefined();

    // 4. Hide secret post, disable passive & timeline switches, then clear:
    // - Does NOT restart disabled passiveEnabled / timelineEnabled,
    // - Preserves bound ownerAccountId (even when ledger.stableAccountId is null),
    // - Scrubs 'secret_hidden_post_777' and 'hidePost' from persisted receipts,
    // - After simulated restart, replaying pre-clear import or hidePost does NOT re-write or resurrect posts.
    currentPosts = [...currentPosts, secretPost];
    const hideSecret = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 11,
        op: 'update',
        action: 'hidePost',
        postId: 'secret_hidden_post_777',
        expectedRev: currentState.recallRev,
        mutationId: 'mut_hide_secret',
      },
      ledger: makeLedger({ stableAccountId: null, recall: currentState }),
      posts: currentPosts,
      context: makeContext(),
    });
    currentState = hideSecret.state!;

    const stopPassive = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 12,
        op: 'update',
        action: 'disablePassive',
        expectedRev: currentState.recallRev,
        mutationId: 'mut_stop_passive',
      },
      ledger: makeLedger({ stableAccountId: null, recall: currentState }),
      posts: currentPosts,
      context: makeContext(),
    });
    currentState = stopPassive.state!;

    const stopTimeline = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 13,
        op: 'update',
        action: 'disableTimeline',
        expectedRev: currentState.recallRev,
        mutationId: 'mut_stop_timeline',
      },
      ledger: makeLedger({ stableAccountId: null, recall: currentState }),
      posts: currentPosts,
      context: makeContext(),
    });
    currentState = stopTimeline.state!;
    expect(currentState.passiveEnabled).toBe(false);
    expect(currentState.timelineEnabled).toBe(false);

    const clearRes = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 14,
        op: 'update',
        action: 'clear',
        expectedRev: currentState.recallRev,
        mutationId: 'mut_clear_all',
      },
      ledger: makeLedger({ stableAccountId: null, recall: currentState }),
      posts: currentPosts,
      context: makeContext(),
    });
    expect(clearRes.clear).toBe(true);
    const persistedAfterClear = JSON.parse(JSON.stringify(clearRes.state!)) as RecallState;

    expect(persistedAfterClear.passiveEnabled).toBe(false);
    expect(persistedAfterClear.timelineEnabled).toBe(false);
    expect(persistedAfterClear.ownerAccountId).toBe(OWNER_A);
    expect(persistedAfterClear.hiddenPostIds).toEqual([]);
    // Sensitive postId and 'hidePost' action must be completely absent from serialized receipts
    expect(JSON.stringify(persistedAfterClear)).not.toContain('secret_hidden_post_777');
    expect(JSON.stringify(persistedAfterClear)).not.toContain('hidePost');
    // Reconciling the `clear` receipt itself requires both canManage and canImport
    expect(
      reconcileRecallMutation(persistedAfterClear, 'mut_clear_all', {
        actorId: 'workbench_actor_a',
        canManage: true,
        canImport: false,
      }),
    ).toBeNull();
    expect(
      reconcileRecallMutation(persistedAfterClear, 'mut_clear_all', {
        actorId: 'workbench_actor_a',
        canManage: true,
        canImport: true,
      }),
    ).toMatchObject({
      mutationId: 'mut_clear_all',
      action: 'clear',
      superseded: false,
    });
    expect(
      reconcileRecallMutation(corruptRecall, 'mut_clear_all', {
        actorId: 'workbench_actor_a',
        canManage: true,
        canImport: true,
      }),
    ).toBeNull();

    // Simulate process restart with empty timeline store + persistedAfterClear:
    // Replaying pre-clear import does NOT re-import posts (returns superseded: true, no upserts/state)
    const replayPreClearImport = runRecallCommand({
      request: originalImportReq,
      ledger: makeLedger({ stableAccountId: null, recall: persistedAfterClear }),
      posts: [],
      context: makeContext(),
    });
    expect(expectOk(replayPreClearImport.reply).superseded).toBe(true);
    expect(expectOk(replayPreClearImport.reply).imported).toBe(0);
    expect(replayPreClearImport.upserts).toBeUndefined();
    expect(replayPreClearImport.state).toBeUndefined();

    // Foreign account still blocked after clear because ownerAccountId was preserved
    const reenabledTimelineState: RecallState = { ...persistedAfterClear, timelineEnabled: true };
    const foreignImportAfterClear = runRecallCommand({
      request: {
        partitionId: PART_A,
        authorityEpoch: 2,
        querySeq: 15,
        op: 'import',
        ownerAccountId: OWNER_OTHER,
        confirmOwner: true,
        posts: [makeStoredPost({ postId: 'f1', publishedDate: '2025-12-31', authorAccountId: OWNER_OTHER })],
      },
      ledger: makeLedger({ stableAccountId: null, recall: reenabledTimelineState }),
      posts: [],
      context: makeContext(),
    });
    expect(foreignImportAfterClear.reply).toMatchObject({ ok: false, error: 'ACCOUNT_MISMATCH' });

    // Attempting `showPost` on cleared post cannot restore it
    expect(
      runRecallCommand({
        request: {
          partitionId: PART_A,
          authorityEpoch: 2,
          querySeq: 16,
          op: 'update',
          action: 'showPost',
          postId: 'secret_hidden_post_777',
          expectedRev: reenabledTimelineState.recallRev,
          mutationId: 'mut_try_resurrect',
        },
        ledger: makeLedger({ stableAccountId: null, recall: reenabledTimelineState }),
        posts: [],
        context: makeContext(),
      }).reply,
    ).toMatchObject({ ok: false, error: 'INVALID_POST_ID' });
  });
});
