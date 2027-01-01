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

it('only accepts scoped desktop bookmark changes bound to a save generation and authority epoch', () => {
  const change = {
    partitionId: 'part_01mori', postId: '1234', saveId: 'save-1234', authorityEpoch: 2, status: 'archived', expectedStatus: 'unread',
  };
  for (const status of ['archived', 'read', 'unread']) {
    expect(validArgument('updateBookmarkStatus', { ...change, status, expectedStatus: status === 'unread' ? 'read' : 'unread' })).toBe(true);
  }
  for (const mismatch of [
    { partitionId: '../' }, { postId: '' }, { saveId: undefined }, { saveId: '' }, { saveId: 'a:b' },
    { saveId: 'x'.repeat(129) }, { authorityEpoch: undefined }, { authorityEpoch: 0 }, { authorityEpoch: 1.5 },
    { expectedStatus: undefined }, { expectedStatus: 'deleted' }, { expectedStatus: 'archived' },
    { status: 'deleted' }, { mutationId: 'forged' }, { requestCreatedAtMs: 1 }, { nowMs: 1 },
  ]) {
    expect(validArgument('updateBookmarkStatus', { ...change, ...mismatch })).toBe(false);
  }
});

it('requires the exact delete target without renderer mutation IDs, clocks or wildcard fields', () => {
  const target = {
    partitionId: 'part_01mori', postId: '1234', saveId: 'save_1234', authorityEpoch: 2, expectedStatus: 'unread',
  };
  for (const expectedStatus of ['unread', 'read', 'archived']) {
    expect(validArgument('deleteBookmark', { ...target, expectedStatus })).toBe(true);
  }
  for (const mismatch of [
    { saveId: undefined }, { saveId: 'a:b' }, { partitionId: '' }, { postId: '*' }, { expectedStatus: 'any' },
    { authorityEpoch: -1 }, { nowMs: 2 }, { mutationId: 'forged' }, { status: 'read' }, { confirmed: true },
  ]) {
    expect(validArgument('deleteBookmark', { ...target, ...mismatch })).toBe(false);
  }
  expect(validArgument('deleteBookmark', { partitionId: target.partitionId })).toBe(false);
  expect(validArgument('deleteBookmark', null)).toBe(false);
});

it('allows one opaque reference restoration token but no renderer tombstone overrides', () => {
  const save = { cardId: 'ref_11', confirmCrossPartition: false };
  expect(validArgument('saveReferenceCard', save)).toBe(true);
  expect(validArgument('saveReferenceCard', { ...save, restoreToken: 'desk_ref_11' })).toBe(true);
  for (const extras of [{ deletedSaveId: 'old' }, { clearTombstone: true }, { restoreToken: '' },
    { restoreToken: 'x'.repeat(129) }, { authorityEpoch: 1 }, { requestCreatedAtMs: 1 }]) {
    expect(validArgument('saveReferenceCard', { ...save, ...extras })).toBe(false);
  }
});
