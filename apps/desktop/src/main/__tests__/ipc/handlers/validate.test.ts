import { describe, expect, it } from 'vitest';
import { validArgument } from '../../../../ipc/handlers/validate';

describe('validArgument for getBookmarkLiveInsights and openWorkbenchSection', () => {
  it('accepts strictly bounded { partitionId, querySeq } and rejects extra/smuggled fields', () => {
    expect(
      validArgument('getBookmarkLiveInsights', {
        partitionId: 'part_01mori',
        querySeq: 1,
      }),
    ).toBe(true);
    expect(
      validArgument('getBookmarkLiveInsights', {
        partitionId: 'part_01mori',
        querySeq: 0,
      }),
    ).toBe(true);

    // Renderer MUST NOT smuggle nowMs, timeZone, or expectedAuthorityEpoch
    expect(
      validArgument('getBookmarkLiveInsights', {
        partitionId: 'part_01mori',
        querySeq: 1,
        nowMs: 1700000000000,
      }),
    ).toBe(false);
    expect(
      validArgument('getBookmarkLiveInsights', {
        partitionId: 'part_01mori',
        querySeq: 1,
        timeZone: 'UTC',
      }),
    ).toBe(false);
    expect(
      validArgument('getBookmarkLiveInsights', {
        partitionId: 'part_01mori',
        querySeq: 1,
        expectedAuthorityEpoch: 2,
      }),
    ).toBe(false);

    // Malformed partitionId / querySeq / container shapes
    expect(validArgument('getBookmarkLiveInsights', null)).toBe(false);
    expect(validArgument('getBookmarkLiveInsights', undefined)).toBe(false);
    expect(validArgument('getBookmarkLiveInsights', [])).toBe(false);
    expect(
      validArgument('getBookmarkLiveInsights', {
        partitionId: '',
        querySeq: 1,
      }),
    ).toBe(false);
    expect(
      validArgument('getBookmarkLiveInsights', {
        partitionId: '../escape',
        querySeq: 1,
      }),
    ).toBe(false);
    expect(
      validArgument('getBookmarkLiveInsights', {
        partitionId: 'part_01mori',
        querySeq: -1,
      }),
    ).toBe(false);
    expect(
      validArgument('getBookmarkLiveInsights', {
        partitionId: 'part_01mori',
        querySeq: 1.5,
      }),
    ).toBe(false);
  });

  it('keeps openWorkbenchSection restricted to library and settings only', () => {
    expect(validArgument('openWorkbenchSection', 'library')).toBe(true);
    expect(validArgument('openWorkbenchSection', 'settings')).toBe(true);
    expect(validArgument('openWorkbenchSection', 'insights')).toBe(false);
    expect(validArgument('openWorkbenchSection', 'unknown')).toBe(false);
  });
});
