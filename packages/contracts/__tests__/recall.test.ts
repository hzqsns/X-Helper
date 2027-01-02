import { describe, expect, it } from 'vitest';
import {
  MAX_RECALL_PAYLOAD_BYTES,
  RECALL_OPS,
  RECALL_UPDATE_ACTIONS,
  cloneRecallState,
  createDefaultRecallState,
  hasRecallState,
  isRecallDeliveryOp,
  isRecallRequest,
  isValidRecallState,
  migrationSettings,
  recallUtf8ByteLength,
  validMigrationSettings,
  type MigrationSettings,
  type RecallRequest,
  type RecallState,
  type StoredTimelineRecord,
} from '@xh/contracts';

function makeValidTimelineRecord(
  overrides: Partial<StoredTimelineRecord> = {},
): StoredTimelineRecord {
  return {
    partitionId: 'part_01mori',
    postId: '187400100200300',
    authorHandle: 'mori',
    authorName: 'Mori',
    publishedDate: '2025-12-31',
    publishedMonth: '2025-12',
    text: '往年今日合成测试正文',
    isExcerpt: false,
    externalLinks: [{ url: 'https://github.com/example/repo', label: 'github.com/example/repo' }],
    source: 'official_archive',
    updatedAtMs: 1_767_168_000_000,
    publishedAtMs: 1_767_168_000_000,
    authorAccountId: '1874000000000000042',
    ...overrides,
  };
}

describe('F05 recall contracts, wire frame guards & migration settings validation', () => {
  it('validates all RecallRequest ops, actions, optional fields, and rejects unknown keys or >1 MiB frames', () => {
    for (const op of RECALL_OPS) {
      expect(
        isRecallRequest({
          partitionId: 'part_01mori',
          authorityEpoch: 1,
          querySeq: 1,
          op,
        }),
      ).toBe(true);
    }

    for (const action of RECALL_UPDATE_ACTIONS) {
      expect(
        isRecallRequest({
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 10,
          op: 'update',
          action,
          mutationId: `mut_${action}`,
          expectedRev: 0,
        }),
      ).toBe(true);
    }

    expect(isRecallDeliveryOp('plan')).toBe(true);
    expect(isRecallDeliveryOp('click')).toBe(true);
    expect(isRecallDeliveryOp('summary')).toBe(false);

    const validImportReq: RecallRequest = {
      partitionId: 'part_01mori',
      authorityEpoch: 3,
      querySeq: 7,
      op: 'import',
      ownerAccountId: '1874000000000000042',
      confirmOwner: true,
      mutationId: 'imp_batch_01',
      posts: [makeValidTimelineRecord({ isQuote: true, postKind: 'self_quote' })],
    };
    expect(isRecallRequest(validImportReq)).toBe(true);

    // Rejects smuggled keys, invalid ops/actions, control chars, bad time format, unsafe URLs
    expect(isRecallRequest(null)).toBe(false);
    expect(isRecallRequest([])).toBe(false);
    expect(
      isRecallRequest({
        ...validImportReq,
        bundle: {},
      }),
    ).toBe(false);
    expect(
      isRecallRequest({
        ...validImportReq,
        host: { planPartitionId: 'part_01mori', planEpoch: 1 },
      }),
    ).toBe(false);
    expect(
      isRecallRequest({
        partitionId: 'invalid-partition',
        authorityEpoch: 1,
        querySeq: 1,
        op: 'summary',
      }),
    ).toBe(false);
    expect(
      isRecallRequest({
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: 1,
        op: 'sql_exec',
      }),
    ).toBe(false);
    expect(
      isRecallRequest({
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: 1,
        op: 'update',
        action: 'dropTable',
      }),
    ).toBe(false);
    expect(
      isRecallRequest({
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: 1,
        op: 'schedule',
        time: '25:99',
      }),
    ).toBe(false);
    expect(
      isRecallRequest({
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: '@mori',
      }),
    ).toBe(false);
    expect(
      isRecallRequest({
        ...validImportReq,
        posts: [
          makeValidTimelineRecord({
            externalLinks: [{ url: 'javascript:alert(1)', label: 'xss' }],
          }),
        ],
      }),
    ).toBe(false);

    // Rejects > 1 MiB UTF-8 frame (e.g. 400,000 3-byte CJK chars > 1,048,572 bytes)
    const oversizedImport = {
      ...validImportReq,
      posts: [makeValidTimelineRecord({ text: '汉'.repeat(360_000) })],
    };
    expect(recallUtf8ByteLength(JSON.stringify(oversizedImport))).toBeGreaterThan(
      MAX_RECALL_PAYLOAD_BYTES,
    );
    expect(isRecallRequest(oversizedImport)).toBe(false);
  });

  it('tracks default vs non-default RecallState in hasRecallState and validates migrationSettings compatibly', () => {
    expect(hasRecallState(undefined)).toBe(false);

    const fresh = createDefaultRecallState('1874000000000000042');
    expect(isValidRecallState(fresh)).toBe(true);
    // Purely bound ownerAccountId / bumped recallRev from timeline import alone is still default recall preferences
    expect(hasRecallState({ ...fresh, recallRev: 2 })).toBe(false);

    expect(hasRecallState({ ...fresh, enabled: false })).toBe(true);
    expect(hasRecallState({ ...fresh, timelineEnabled: false })).toBe(true);
    expect(hasRecallState({ ...fresh, passiveEnabled: false })).toBe(true);
    expect(hasRecallState({ ...fresh, hiddenPostIds: ['101'] })).toBe(true);
    expect(hasRecallState({ ...fresh, mutedMonthDays: ['12-31'] })).toBe(true);
    expect(hasRecallState({ ...fresh, lastSeenDate: '2026-12-31' })).toBe(true);
    expect(
      hasRecallState({
        ...fresh,
        dismissal: { localDate: '2026-12-31', dismissed: false },
      }),
    ).toBe(true);
    expect(hasRecallState({ ...fresh, occupiedDay: '2026-12-31' })).toBe(true);
    expect(
      hasRecallState({
        ...fresh,
        receipts: [
          {
            mutationId: 'm1',
            op: 'update',
            action: 'seen',
            target: '2026-12-31',
            actorId: 'local_workbench',
            authRev: 1,
            recallRev: 1,
            appliedAtMs: 1_767_168_000_000,
          },
        ],
      }),
    ).toBe(true);

    // Legacy migrationSettings without `recall` omits `recall` key for byte-identical SHA-256 compatibility
    const legacySettings: MigrationSettings = {
      footprintState: 'off',
      dailyDigestEnabled: true,
      clearEpoch: 1,
      footprintMutationRev: 0,
    };
    const projectedLegacy = migrationSettings(legacySettings);
    expect(Object.keys(projectedLegacy)).toEqual([
      'footprintState',
      'dailyDigestEnabled',
      'clearEpoch',
      'footprintMutationRev',
    ]);
    expect(validMigrationSettings(projectedLegacy)).toBe(true);

    // With `recall` present, deep-clones and validates all fields while rejecting smuggled host state or invalid dates
    const populatedRecall: RecallState = {
      ...fresh,
      recallRev: 3,
      hiddenPostIds: ['101'],
      mutedMonthDays: ['02-29'],
      lastSeenDate: '2026-12-31',
      dismissal: { localDate: '2026-12-31', dismissed: true },
      occupiedDay: '2026-12-31',
      receipts: [
        {
          mutationId: 'mut_01',
          op: 'update',
          action: 'hidePost',
          target: '101',
          expectedRev: 2,
          actorId: 'pair_01',
          authRev: 4,
          recallRev: 3,
          appliedAtMs: 1_767_168_000_000,
        },
      ],
    };
    const withRecall = migrationSettings({ ...legacySettings, recall: populatedRecall });
    expect(validMigrationSettings(withRecall)).toBe(true);
    expect(withRecall.recall).toEqual(populatedRecall);
    expect(withRecall.recall).not.toBe(populatedRecall);

    const cloned = cloneRecallState(populatedRecall);
    cloned.hiddenPostIds.push('999');
    expect(populatedRecall.hiddenPostIds).toEqual(['101']);

    // Rejects invalid calendar dates, invalid MM-DD, clearedRev > recallRev, and smuggled host fields
    expect(
      validMigrationSettings({
        ...legacySettings,
        recall: { ...populatedRecall, mutedMonthDays: ['02-30'] },
      }),
    ).toBe(false);
    expect(
      validMigrationSettings({
        ...legacySettings,
        recall: { ...populatedRecall, lastSeenDate: '2025-02-29' },
      }),
    ).toBe(false);
    expect(
      validMigrationSettings({
        ...legacySettings,
        recall: { ...populatedRecall, clearedRev: 99 },
      }),
    ).toBe(false);
    expect(
      isValidRecallState({
        ...populatedRecall,
        planPartitionId: 'part_01mori',
      }),
    ).toBe(false);

    // Future-version or corrupted RecallState passed through cloneRecallState / migrationSettings
    // MUST NOT have unknown keys silently stripped to become a valid state (`first-review.md` 共同阻断项)
    const futureFormatState: RecallState = Object.assign(cloneRecallState(populatedRecall), {
      schemaVersion: 99,
    });
    expect(isValidRecallState(futureFormatState)).toBe(false);
    const projectedFuture = migrationSettings({ ...legacySettings, recall: futureFormatState });
    expect(isValidRecallState(projectedFuture.recall)).toBe(false);
    expect(validMigrationSettings(projectedFuture)).toBe(false);
    expect(hasRecallState(projectedFuture.recall)).toBe(true);
  });
});
