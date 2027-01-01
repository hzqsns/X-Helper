import { describe, expect, it } from 'vitest';
import { validArgument } from '../../../../ipc/handlers/validate';

describe('validArgument for getBookmarkLiveInsights, recall IPC, and openWorkbenchSection', () => {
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

  it('allows library, settings, and recall in openWorkbenchSection while rejecting insights and unknown', () => {
    expect(validArgument('openWorkbenchSection', 'library')).toBe(true);
    expect(validArgument('openWorkbenchSection', 'settings')).toBe(true);
    expect(validArgument('openWorkbenchSection', 'recall')).toBe(true);
    expect(validArgument('openWorkbenchSection', 'insights')).toBe(false);
    expect(validArgument('openWorkbenchSection', 'unknown')).toBe(false);
  });

  it('validates recall workbench IPC methods and blocks host-only delivery transitions or smuggled context', () => {
    expect(validArgument('listRecallPartitions', undefined)).toBe(true);
    expect(validArgument('listRecallPartitions', {})).toBe(false);
    expect(validArgument('requestRecallNotificationPermission', undefined)).toBe(true);
    expect(validArgument('requestRecallNotificationPermission', true)).toBe(false);
    expect(validArgument('clearRecallNotice', undefined)).toBe(true);
    expect(validArgument('clearRecallNotice', 'x')).toBe(false);

    expect(validArgument('grantRecallManagement', 'part_01mori')).toBe(true);
    expect(validArgument('grantRecallManagement', 'invalid')).toBe(false);

    expect(
      validArgument('runRecall', {
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: 1,
        op: 'summary',
      }),
    ).toBe(true);
    expect(
      validArgument('runRecall', {
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: 2,
        op: 'schedule',
        planVersion: 0,
        enabled: true,
        time: '09:00',
      }),
    ).toBe(true);

    // Host-internal delivery ops MUST be rejected at IPC boundary
    for (const forbiddenOp of ['tick', 'verify', 'settle', 'click'] as const) {
      expect(
        validArgument('runRecall', {
          partitionId: 'part_01mori',
          authorityEpoch: 1,
          querySeq: 3,
          op: forbiddenOp,
        }),
      ).toBe(false);
    }

    // Token, outcome, or smuggled RecallContext fields MUST be rejected
    expect(
      validArgument('runRecall', {
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: 4,
        op: 'summary',
        token: 'tok_12345678',
      }),
    ).toBe(false);
    expect(
      validArgument('runRecall', {
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: 4,
        op: 'summary',
        outcome: 'accepted',
      }),
    ).toBe(false);
    expect(
      validArgument('runRecall', {
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: 4,
        op: 'summary',
        nowMs: 1700000000000,
      }),
    ).toBe(false);
    expect(
      validArgument('runRecall', {
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: 4,
        op: 'summary',
        timeZone: 'Asia/Shanghai',
      }),
    ).toBe(false);
  });
});
