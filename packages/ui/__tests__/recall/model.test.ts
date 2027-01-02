import { describe, expect, it } from 'vitest';
import {
  isRecallRequest,
  isValidRecallMutationId,
  type RecallReplySuccess,
  type StoredTimelineRecord,
} from '@xh/contracts';
import type { NormalizedArchiveTimelinePost } from '@xh/domain/timeline';
import {
  buildNeighborOrder,
  buildSafeXStatusUrl,
  chunkImportPostsForFrame,
  classifyRecallError,
  createRecallMutationId,
  formatFullDateLabel,
  formatMonthDayLabel,
  formatRelativeYearLabel,
  formatSourceBadge,
  formatUserFacingArchiveError,
  formatYearMonthLabel,
  groupTimelineRecordsByYear,
  isConfirmedThreadRecord,
  isPlanDeliveryUnconfirmed,
  mergePaginatedRecallItems,
  parseInitialRecallGateNotice,
  partitionYearFilterOptions,
  resolvePartitionGrantUiMode,
  resolveReturnAnchorTarget,
  shiftYearMonth,
} from '../../recall/model';

function makeArchivePost(id: string, text: string): NormalizedArchiveTimelinePost {
  return {
    partitionId: 'part_01mori',
    postId: id,
    authorAccountId: '10001',
    isSelfAuthor: true,
    authorHandle: 'mori',
    authorName: 'Mori',
    publishedDate: '2023-12-31',
    publishedMonth: '2023-12',
    publishedAtMs: 1704000000000,
    text,
    isExcerpt: false,
    externalLinks: [{ url: 'https://example.com/notes', label: 'example.com/notes' }],
    source: 'official_archive',
    postKind: 'self_original',
    updatedAtMs: 1704000000000,
  };
}

function makeRecord(
  overrides: Partial<StoredTimelineRecord> & { postId: string; publishedDate: string },
): StoredTimelineRecord {
  const { postId, publishedDate, ...rest } = overrides;
  return {
    partitionId: 'part_01mori',
    postId,
    authorHandle: 'mori',
    authorName: 'Mori',
    publishedDate,
    publishedMonth: publishedDate.slice(0, 7),
    text: `Synthetic post ${postId}`,
    isExcerpt: false,
    externalLinks: [],
    source: 'official_archive',
    updatedAtMs: 1704000000000,
    ...rest,
  };
}

function makeReplyStub(overrides?: Partial<RecallReplySuccess>): RecallReplySuccess {
  return {
    ok: true,
    partitionId: 'part_01mori',
    authorityEpoch: 1,
    querySeq: 1,
    recallRev: 0,
    localDate: '2026-12-31',
    enabled: true,
    timelineEnabled: true,
    passiveEnabled: true,
    ownerAccountId: '10001',
    seen: false,
    dismissed: false,
    muted: false,
    hasHistory: false,
    yearCount: 0,
    totalCount: 0,
    years: [],
    items: [],
    ...overrides,
  };
}

describe('F05 recall UI pure model helpers', () => {
  it('formats Gregorian dates, relative years, and shifts months across year boundaries', () => {
    expect(formatMonthDayLabel('2026-12-31')).toBe('12 月 31 日');
    expect(formatMonthDayLabel('02-29')).toBe('2 月 29 日');
    expect(formatFullDateLabel('2025-12-31')).toBe('2025 年 12 月 31 日');
    expect(formatYearMonthLabel('2025-01')).toBe('2025 年 1 月');
    expect(formatRelativeYearLabel(2026, 2025)).toBe('1 年前');
    expect(formatRelativeYearLabel(2026, 2021)).toBe('5 年前');

    expect(shiftYearMonth('2025-01', -1)).toBe('2024-12');
    expect(shiftYearMonth('2024-12', 1)).toBe('2025-01');
    expect(shiftYearMonth('invalid', 1)).toBeNull();
  });

  it('merges paginated items without duplicates and groups cross-page items under single year headers', () => {
    const page1 = [
      makeRecord({ postId: '101', publishedDate: '2025-12-31' }),
      makeRecord({ postId: '102', publishedDate: '2023-12-31' }),
    ];
    const page2 = [
      makeRecord({ postId: '102', publishedDate: '2023-12-31' }),
      makeRecord({ postId: '103', publishedDate: '2023-12-31' }),
      makeRecord({ postId: '104', publishedDate: '2021-12-31' }),
    ];
    const merged = mergePaginatedRecallItems(page1, page2);
    expect(merged.map(i => i.postId)).toEqual(['101', '102', '103', '104']);

    const groups = groupTimelineRecordsByYear(
      merged,
      [
        { year: 2025, count: 1 },
        { year: 2023, count: 2 },
        { year: 2021, count: 2 },
      ],
      '2026-12-31',
    );
    expect(groups).toHaveLength(3);
    expect(groups[1]?.year).toBe(2023);
    expect(groups[1]?.fullDateLabel).toBe('2023 年 12 月 31 日');
    expect(groups[1]?.items.map(i => i.postId)).toEqual(['102', '103']);
    expect(groups[2]?.totalCount).toBe(2);
  });

  it('keeps All + selected year inline and moves excess years into overflow selector', () => {
    const years = [
      { year: 2025, count: 2 },
      { year: 2024, count: 1 },
      { year: 2023, count: 1 },
      { year: 2022, count: 3 },
      { year: 2020, count: 1 },
      { year: 2018, count: 2 },
    ];
    const partitioned = partitionYearFilterOptions(years, 2018, 4);
    expect(partitioned.inlineYears.some(y => y.year === 2018)).toBe(true);
    expect(partitioned.inlineYears).toHaveLength(4);
    expect(partitioned.overflowYears.map(y => y.year)).toEqual([2022, 2020]);
  });

  it('chunks archive posts within both item count and wire frame byte limits', () => {
    const largeText = '山海晨雾安静阅读测试记录 '.repeat(200);
    const posts = Array.from({ length: 45 }, (_, idx) =>
      makeArchivePost(String(20000 + idx), `${idx}:${largeText}`),
    );
    const chunks = chunkImportPostsForFrame(posts, 20, 32 * 1024);
    expect(chunks.length).toBeGreaterThan(2);

    let total = 0;
    for (const [idx, chunk] of chunks.entries()) {
      expect(chunk.length).toBeLessThanOrEqual(20);
      total += chunk.length;
      for (const item of chunk) {
        expect(typeof item.updatedAtMs).toBe('number');
        expect(item.updatedAtMs).toBe(1704000000000);
      }
      const req = {
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: idx + 1,
        op: 'import' as const,
        posts: chunk,
        ownerAccountId: '10001',
        confirmOwner: true,
        mutationId: `ui-import-${idx}`,
      };
      expect(isRecallRequest(req)).toBe(true);
    }
    expect(total).toBe(45);
  });

  it('resolves paired EXT_IDB pre-migration grant states, notification click gate notices, AC-F05-16 unconfirmed delivery, and read vs write FORBIDDEN', () => {
    const baseExt = {
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      displayHandle: 'mori',
      stableAccountId: '10001',
      mode: 'EXT_IDB' as const,
      canManage: true,
      canImport: true,
      canNotify: true,
    };
    const statefulReply = makeReplyStub({ recallRev: 2, seen: true });

    // Unpaired EXT_IDB does not show grant entry
    expect(resolvePartitionGrantUiMode(baseExt, statefulReply, false)).toEqual({ kind: 'none' });

    // Paired EXT_IDB without recallManagementGranted shows pre-migration grant entry
    expect(
      resolvePartitionGrantUiMode({ ...baseExt, paired: true }, statefulReply, false),
    ).toEqual({
      kind: 'paired_ext_needs_grant',
      hasStatefulRecall: true,
    });

    // Paired EXT_IDB after grant (either via contract flag or session grant) hides grant entry
    expect(
      resolvePartitionGrantUiMode(
        { ...baseExt, paired: true, recallManagementGranted: true },
        statefulReply,
        false,
      ),
    ).toEqual({ kind: 'none' });
    expect(
      resolvePartitionGrantUiMode({ ...baseExt, paired: true }, statefulReply, true),
    ).toEqual({ kind: 'none' });

    // Paired EXT_IDB missing base manage_settings shows desktop pairing hint without button
    expect(
      resolvePartitionGrantUiMode(
        { ...baseExt, paired: true, hasManageSettings: false },
        statefulReply,
        false,
      ),
    ).toEqual({ kind: 'missing_base_permission' });

    // Desktop unmigrated EXT_IDB stub
    expect(
      resolvePartitionGrantUiMode(
        { ...baseExt, canManage: false, canImport: false, canNotify: false },
        null,
        false,
      ),
    ).toEqual({ kind: 'desktop_unmigrated_ext' });

    // URL notification-click gate notices (AC-F05-17)
    expect(parseInitialRecallGateNotice('?section=recall&recallNotice=expired')).toBe(
      '这条提醒已过期',
    );
    expect(parseInitialRecallGateNotice('?section=recall&recallNotice=reselect')).toBe(
      '请重新选择有权查看的本机账号',
    );
    expect(parseInitialRecallGateNotice('?section=recall&recallNotice=frozen')).toBe(
      '资料迁移中，回顾已暂停',
    );

    // AC-F05-16 crash-before-settle unconfirmed delivery check
    expect(
      isPlanDeliveryUnconfirmed(null, {
        enabled: true,
        time: '09:00',
        version: 1,
        otherPartition: false,
        clockError: false,
        deliveryState: 'delivering',
      }),
    ).toBe(true);
    expect(
      isPlanDeliveryUnconfirmed(makeReplyStub({ emptyReason: 'delivery_unconfirmed' }), null),
    ).toBe(true);

    // Read FORBIDDEN wipes to account reselect, write FORBIDDEN keeps read-only notice, corrupt state fail-closes
    expect(classifyRecallError('FORBIDDEN', 'read').kind).toBe('reselect_account');
    expect(classifyRecallError('FORBIDDEN', 'write').kind).toBe('forbidden_manage');
    expect(classifyRecallError('CORRUPT_RECALL_STATE', 'read').kind).toBe('corrupt_state');
  });

  it('validates X status links, confirmed self-threads, return anchor fallback, and standard error copy', () => {
    expect(buildSafeXStatusUrl('@mori', '18740012345')).toBe(
      'https://x.com/mori/status/18740012345',
    );
    expect(buildSafeXStatusUrl('bad handle!', '18740012345')).toBeNull();
    expect(buildSafeXStatusUrl('mori', 'non-numeric-id')).toBeNull();

    expect(formatSourceBadge('official_archive')).toBe('X 档案');
    expect(formatSourceBadge('web_passive')).toBe('网页收录');

    const unconfirmedReply = makeRecord({
      postId: '201',
      publishedDate: '2025-12-31',
      isReply: true,
      inReplyToAccountId: '10001',
      isConfirmedSelfThread: false,
    });
    const confirmedSelfThread = makeRecord({
      postId: '202',
      publishedDate: '2025-12-31',
      isReply: true,
      inReplyToAccountId: '10001',
      isConfirmedSelfThread: true,
    });
    expect(isConfirmedThreadRecord(unconfirmedReply, '10001')).toBe(false);
    expect(isConfirmedThreadRecord(confirmedSelfThread, '10001')).toBe(true);
    expect(isConfirmedThreadRecord(confirmedSelfThread, '99999')).toBe(false);

    const neighbors = buildNeighborOrder(['p1', 'p2', 'p3', 'p4'], 1);
    expect(neighbors).toEqual(['p3', 'p1', 'p4']);
    expect(resolveReturnAnchorTarget(['p1', 'p3', 'p4'], 'p2', neighbors)).toEqual({
      targetPostId: 'p3',
      disappeared: true,
    });

    expect(classifyRecallError('MIGRATION_FROZEN').message).toBe('资料迁移中，回顾已暂停');
    expect(classifyRecallError('CORE_UNAVAILABLE').message).toBe(
      '桌面服务不可用，暂时无法读取回顾',
    );
    expect(classifyRecallError('TIMEOUT_UNCONFIRMED').message).toBe('状态待核对');
    expect(classifyRecallError('CLICK_EXPIRED').message).toBe('这条提醒已过期');
    expect(classifyRecallError('EPOCH_MISMATCH').message).toBe(
      '请重新选择有权查看的本机账号',
    );
    expect(classifyRecallError('INVALID_INPUT').message).toBe(
      '暂时无法完成这项操作，请刷新后重试',
    );
    expect(classifyRecallError('INVALID_INPUT').message).not.toContain('INVALID_INPUT');
    expect(
      classifyRecallError('请求编号已用于同一分区的其他操作').message,
    ).not.toContain('分区');
    expect(
      formatUserFacingArchiveError('档案 accountId 与目标分区 ownerAccountId 不一致'),
    ).not.toMatch(/分区|ownerAccountId/);

    const ids = new Set(Array.from({ length: 64 }, () => createRecallMutationId('showPost')));
    expect(ids.size).toBe(64);
    for (const id of ids) {
      expect(isValidRecallMutationId(id)).toBe(true);
      expect(id).toMatch(
        /^showPost-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    }
  });
});
