import { describe, expect, it } from 'vitest';
import { PHASE1_SYNTHETIC_PARTITIONS, PHASE1_SYNTHETIC_RECORDS, SYNTHETIC_BASE_NOW_MS } from '../../../../tests/fixtures/demo';
import {
  classifyResultEnterAction,
  isSafeHttpsUrl,
  normalizeRepoKey,
  parseMonthQuery,
  searchSinglePartition,
} from '@xh/domain';
describe('single-partition search, repo recall & UI-02 shared components (F04/DT-02)', () => {
  it('enforces explicit partition selection when multiple partitions exist and never leaks data (AC-F04-01)', () => {
    const res = searchSinglePartition({
      partitionId: null,
      partitions: PHASE1_SYNTHETIC_PARTITIONS,
      records: PHASE1_SYNTHETIC_RECORDS,
      query: '',
      nowMs: SYNTHETIC_BASE_NOW_MS,
    });
    expect(res.status).toBe('partition_required');
    expect(res.items).toHaveLength(0);
    expect(res.dailyDigest).toHaveLength(0);
  });

  it('normalizes GitHub URLs and owner/repo queries and strips expired footprint-only links (AC-DT02-02)', () => {
    expect(normalizeRepoKey('https://github.com/electron/fuses/issues/12?foo=1')).toBe('electron/fuses');
    expect(normalizeRepoKey('WXT-dev/WXT')).toBe('wxt-dev/wxt');

    // Valid repo hit in part_01mori
    const hit = searchSinglePartition({
      partitionId: 'part_01mori',
      partitions: PHASE1_SYNTHETIC_PARTITIONS,
      records: PHASE1_SYNTHETIC_RECORDS,
      query: 'https://github.com/electron/fuses/blob/main/README.md',
      nowMs: SYNTHETIC_BASE_NOW_MS,
    });
    expect(hit.items).toHaveLength(1);
    expect(hit.items[0]?.postId).toBe('900101');
    // Merged both bookmark & footprint badges onto 1 row!
    expect(hit.items[0]?.memoryBadges.bookmarkSavedDate).toBe('2026-12-25');
    expect(hit.items[0]?.memoryBadges.footprintSeenLabel).toBeDefined();

    // Cross-partition isolation: open-telemetry repo in part_02work MUST NOT appear in part_01mori!
    const isolated = searchSinglePartition({
      partitionId: 'part_01mori',
      partitions: PHASE1_SYNTHETIC_PARTITIONS,
      records: PHASE1_SYNTHETIC_RECORDS,
      query: 'open-telemetry/opentelemetry-collector',
      nowMs: SYNTHETIC_BASE_NOW_MS,
    });
    expect(isolated.items).toHaveLength(0);

    // Expired footprint link stripping: postId 900124 has an older linkless bookmark, while
    // `expired-org/ghost-repo` ONLY existed in an expired 9-day-old footprint -> MUST NOT match!
    const expiredRepo = searchSinglePartition({
      partitionId: 'part_01mori',
      partitions: PHASE1_SYNTHETIC_PARTITIONS,
      records: PHASE1_SYNTHETIC_RECORDS,
      query: 'expired-org/ghost-repo',
      nowMs: SYNTHETIC_BASE_NOW_MS,
    });
    expect(expiredRepo.items).toHaveLength(0);
    // Yet the standalone bookmark summary on 900124 is still intact when searching its own text!
    const keptBookmark = searchSinglePartition({
      partitionId: 'part_01mori',
      partitions: PHASE1_SYNTHETIC_PARTITIONS,
      records: PHASE1_SYNTHETIC_RECORDS,
      query: '简短收藏摘要',
      nowMs: SYNTHETIC_BASE_NOW_MS,
    });
    expect(keptBookmark.items).toHaveLength(1);
    expect(keptBookmark.items[0]?.externalLinks).toHaveLength(0);

    // Exact 7-day expiry boundary on footprint-only sample `oven-sh/bun` (postId 900107, fpDaysAgo=4 -> expires at +3 days)
    const bunRec = PHASE1_SYNTHETIC_RECORDS.find(r => r.postId === '900107')!;
    const bunExpiresAt = bunRec.footprintSnapshot!.expiresAtMs;
    expect(
      searchSinglePartition({
        partitionId: 'part_01mori',
        partitions: PHASE1_SYNTHETIC_PARTITIONS,
        records: PHASE1_SYNTHETIC_RECORDS,
        query: 'https://github.com/oven-sh/bun/issues/42',
        nowMs: bunExpiresAt - 1,
      }).items,
    ).toHaveLength(1);
    expect(
      searchSinglePartition({
        partitionId: 'part_01mori',
        partitions: PHASE1_SYNTHETIC_PARTITIONS,
        records: PHASE1_SYNTHETIC_RECORDS,
        query: 'https://github.com/oven-sh/bun/issues/42',
        nowMs: bunExpiresAt,
      }).items,
    ).toHaveLength(0);
    expect(
      searchSinglePartition({
        partitionId: 'part_01mori',
        partitions: PHASE1_SYNTHETIC_PARTITIONS,
        records: PHASE1_SYNTHETIC_RECORDS,
        query: 'https://github.com/oven-sh/bun/issues/42',
        nowMs: bunExpiresAt + 1,
      }).items,
    ).toHaveLength(0);
  });

  it('parses natural Chinese month commands and blocks dangerous non-https external URLs', () => {
    expect(parseMonthQuery('去年6月', 2026)).toBe('2025-06');
    expect(parseMonthQuery('去年六月', 2026)).toBe('2025-06');
    expect(parseMonthQuery('2025-06', 2026)).toBe('2025-06');

    expect(isSafeHttpsUrl('https://github.com/electron/fuses')).toBe(true);
    expect(isSafeHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpsUrl('file:///etc/passwd')).toBe(false);

    // 4-tier Enter decision check
    const allMori = searchSinglePartition({
      partitionId: 'part_01mori',
      partitions: PHASE1_SYNTHETIC_PARTITIONS,
      records: PHASE1_SYNTHETIC_RECORDS,
      query: '',
      nowMs: SYNTHETIC_BASE_NOW_MS,
    }).items;
    const singleLinkRow = allMori.find(r => r.postId === '900101')!;
    const multiLinkRow = allMori.find(r => r.postId === '900103')!;
    const excerptShortRow = allMori.find(r => r.postId === '900104')!;
    const maliciousLinkRow = allMori.find(r => r.postId === '900109')!;

    expect(classifyResultEnterAction(singleLinkRow).kind).toBe('copy_single_link');
    expect(classifyResultEnterAction(multiLinkRow).kind).toBe('choose_multiple_links');
    expect(classifyResultEnterAction(excerptShortRow)).toEqual({
      kind: 'open_action_menu',
      reason: 'excerpt_incomplete',
    });
    // javascript: link is filtered out, treated as no_external_link -> opens action menu safely!
    expect(classifyResultEnterAction(maliciousLinkRow)).toEqual({
      kind: 'open_action_menu',
      reason: 'no_external_link',
    });
  });

});
