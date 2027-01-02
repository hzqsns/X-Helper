import { describe, expect, it } from 'vitest';
import {
  createDefaultRecallState,
  type PairingGrant,
  type RecallState,
  type StoredTimelineRecord,
} from '@xh/contracts';
import {
  canonicalizeMigrationBundle,
  hasRecallManagementGrant,
  hasRecallState,
  mergeMigratedTimelineRecords,
  mergeRecallState,
  migrationRequiresRecallGrant,
  resolveMigratedRecallState,
  verifyMigrationRecallIntegrity,
} from '@xh/domain/migration';

const PART_A = 'part_a_mori';
const OWNER_A = '1874000000000000042';

function makeGrant(overrides: Partial<PairingGrant> = {}): PairingGrant {
  return {
    pairingId: 'pair_01',
    profileLabel: 'Default Chrome',
    partitionId: PART_A,
    stableAccountId: OWNER_A,
    displayHandle: 'mori',
    sessionEpoch: 1,
    authRev: 10,
    capabilities: ['read_search', 'manage_settings', 'import_delete'],
    createdAtMs: 1_700_000_000_000,
    revokedAtMs: null,
    ...overrides,
  };
}

function makeTimelineRow(
  overrides: Partial<StoredTimelineRecord> & Pick<StoredTimelineRecord, 'postId'>,
): StoredTimelineRecord {
  return {
    partitionId: PART_A,
    authorHandle: 'mori',
    authorName: 'Mori',
    publishedDate: '2025-12-31',
    publishedMonth: '2025-12',
    text: '默认档案完整正文',
    isExcerpt: false,
    externalLinks: [],
    source: 'official_archive',
    updatedAtMs: 1000,
    publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
    authorAccountId: OWNER_A,
    ...overrides,
  };
}

describe('F05 cross-endpoint migration recall permissions, sealed replacement & active target merge (AC-F05-12, 15)', () => {
  it('never infers recallManagementGranted from high authRev and exempts default/empty recall bundles from extra grant', () => {
    // High authRev without explicit recallManagementGranted -> false (`QUALITY-AND-RELEASE.md §5.1`)
    expect(hasRecallManagementGrant(makeGrant({ authRev: 999 }))).toBe(false);
    expect(
      hasRecallManagementGrant(makeGrant({ authRev: 999, recallManagementGranted: false })),
    ).toBe(false);

    // Low authRev with explicit recallManagementGranted: true + read_search + manage_settings -> true
    expect(
      hasRecallManagementGrant(makeGrant({ authRev: 1, recallManagementGranted: true })),
    ).toBe(true);

    // Missing read_search, missing manage_settings, or revoked grant -> false even if flag is true
    expect(
      hasRecallManagementGrant(
        makeGrant({ capabilities: ['manage_settings'], recallManagementGranted: true }),
      ),
    ).toBe(false);
    expect(
      hasRecallManagementGrant(
        makeGrant({ capabilities: ['read_search'], recallManagementGranted: true }),
      ),
    ).toBe(false);
    expect(
      hasRecallManagementGrant(
        makeGrant({ recallManagementGranted: true, revokedAtMs: 1_700_000_001_000 }),
      ),
    ).toBe(false);

    // Migration gate: empty/default recall requires NO recall management grant; hidden/non-default state requires grant
    const defaultOnly = createDefaultRecallState(OWNER_A);
    expect(hasRecallState(defaultOnly)).toBe(false);
    expect(
      migrationRequiresRecallGrant({
        sourceRecall: undefined,
        targetRecall: undefined,
        replacingSealedTarget: true,
      }),
    ).toBe(false);
    expect(
      migrationRequiresRecallGrant({
        sourceRecall: defaultOnly,
        targetRecall: undefined,
        replacingSealedTarget: true,
      }),
    ).toBe(false);

    const withHidden: RecallState = { ...defaultOnly, hiddenPostIds: ['p1'] };
    expect(
      migrationRequiresRecallGrant({
        sourceRecall: withHidden,
        targetRecall: undefined,
        replacingSealedTarget: true,
      }),
    ).toBe(true);
    expect(
      migrationRequiresRecallGrant({
        sourceRecall: defaultOnly,
        targetRecall: withHidden,
        replacingSealedTarget: false,
      }),
    ).toBe(true);
  });

  it('replaces sealed backups directly without resurrecting old flags, and merges active targets deterministically (disabled wins, union hiding, later dates, explicit target restoreToday)', () => {
    const staleSealedTarget: RecallState = {
      ...createDefaultRecallState(OWNER_A),
      recallRev: 9,
      enabled: false,
      hiddenPostIds: ['old_sealed_post'],
      mutedMonthDays: ['01-01'],
    };
    const authoritativeSource: RecallState = {
      ...createDefaultRecallState(OWNER_A),
      recallRev: 3,
      enabled: true,
      hiddenPostIds: ['fresh_post'],
    };

    // 1. Sealed replacement (first forward switch or reverse switch): exact clone of source, zero sealed resurrection
    const replaced = resolveMigratedRecallState({
      replacingSealedTarget: true,
      target: staleSealedTarget,
      source: authoritativeSource,
      localDate: '2026-12-31',
    });
    expect(replaced).toEqual(authoritativeSource);
    expect(replaced).not.toBe(authoritativeSource);

    expect(
      resolveMigratedRecallState({
        replacingSealedTarget: true,
        target: staleSealedTarget,
        source: undefined,
        localDate: '2026-12-31',
      }),
    ).toBeUndefined();

    // 2. Active shared target merge (`QUALITY-AND-RELEASE.md §5.1` 并发与恢复):
    // Source dismissed today, but active target explicitly ran `restoreToday` (`dismissed: false`) -> stays expanded!
    const activeTarget: RecallState = {
      ownerAccountId: OWNER_A,
      recallRev: 5,
      enabled: true,
      timelineEnabled: true,
      passiveEnabled: true,
      hiddenPostIds: ['p2', 'p1'],
      mutedMonthDays: ['10-01'],
      lastSeenDate: '2026-12-30',
      dismissal: { localDate: '2026-12-31', dismissed: false },
      occupiedDay: '2026-12-31',
      receipts: [
        {
          mutationId: 'm_target',
          op: 'update',
          action: 'restoreToday',
          target: '2026-12-31',
          actorId: 'desktop',
          authRev: 1,
          recallRev: 5,
          appliedAtMs: 200,
        },
      ],
    };

    const incomingProfile: RecallState = {
      ownerAccountId: OWNER_A,
      recallRev: 8,
      enabled: false, // Disabled wins!
      timelineEnabled: true,
      passiveEnabled: false, // Disabled wins!
      hiddenPostIds: ['p3', 'p1'],
      mutedMonthDays: ['02-29', '10-01'],
      lastSeenDate: '2026-12-31', // Later date wins!
      dismissal: { localDate: '2026-12-31', dismissed: true }, // Must NOT override active target's explicit restoreToday!
      occupiedDay: '2026-12-28',
      receipts: [
        {
          mutationId: 'm_source',
          op: 'update',
          action: 'disable',
          target: '*',
          actorId: 'pair_02',
          authRev: 2,
          recallRev: 8,
          appliedAtMs: 150,
        },
      ],
    };

    const merged = mergeRecallState(activeTarget, incomingProfile, '2026-12-31');
    expect(merged).toBeDefined();
    expect(merged?.recallRev).toBe(9);
    expect(merged?.enabled).toBe(false);
    expect(merged?.timelineEnabled).toBe(true);
    expect(merged?.passiveEnabled).toBe(false);
    expect(merged?.hiddenPostIds).toEqual(['p1', 'p2', 'p3']);
    expect(merged?.mutedMonthDays).toEqual(['02-29', '10-01']);
    expect(merged?.lastSeenDate).toBe('2026-12-31');
    expect(merged?.occupiedDay).toBe('2026-12-31');
    expect(merged?.dismissal).toEqual({ localDate: '2026-12-31', dismissed: false });
    expect(merged?.receipts.map(r => r.mutationId)).toEqual(['m_source', 'm_target']);

    // When active target has no today dismissal, today's source dismissal is accepted, while stale yesterday source dismissal is dropped
    const targetNoTodayDismiss: RecallState = {
      ...activeTarget,
      dismissal: { localDate: '2026-12-29', dismissed: false },
    };
    expect(
      mergeRecallState(targetNoTodayDismiss, incomingProfile, '2026-12-31')?.dismissal,
    ).toEqual({ localDate: '2026-12-31', dismissed: true });

    const sourceStaleDismiss: RecallState = {
      ...incomingProfile,
      dismissal: { localDate: '2026-12-30', dismissed: true },
    };
    expect(mergeRecallState(targetNoTodayDismiss, sourceStaleDismiss, '2026-12-31')?.dismissal).toBeNull();
  });

  it('merges migrated timeline records without downgrading full text, fixed publishedDate, or timestamps', () => {
    const existingTarget = [
      makeTimelineRow({
        postId: '100',
        publishedDate: '2025-12-31',
        publishedAtMs: null,
        text: '桌面库已存完整长文，缺少精确毫秒时间',
        isExcerpt: false,
        source: 'official_archive',
        externalLinks: [{ url: 'https://github.com/a/one', label: 'a/one' }],
      }),
    ];
    const incomingSource = [
      makeTimelineRow({
        postId: '100',
        publishedDate: '2026-01-01', // Must NOT overwrite target's valid '2025-12-31'
        publishedAtMs: Date.UTC(2025, 11, 31, 16, 30, 0), // Fills missing publishedAtMs!
        text: '网页折叠短节选……',
        isExcerpt: true,
        source: 'web_passive',
        externalLinks: [{ url: 'https://github.com/b/two', label: 'b/two' }],
      }),
    ];

    const mergedRecords = mergeMigratedTimelineRecords({
      partitionId: PART_A,
      replacingSealedTarget: false,
      existing: existingTarget,
      incoming: incomingSource,
    });
    expect(mergedRecords).toHaveLength(1);
    expect(mergedRecords[0]).toMatchObject({
      postId: '100',
      publishedDate: '2025-12-31',
      publishedMonth: '2025-12',
      publishedAtMs: Date.UTC(2025, 11, 31, 16, 30, 0),
      text: '桌面库已存完整长文，缺少精确毫秒时间',
      isExcerpt: false,
      source: 'official_archive',
    });
    expect(mergedRecords[0]?.externalLinks.map(l => l.url)).toEqual([
      'https://github.com/a/one',
      'https://github.com/b/two',
    ]);

    expect(typeof canonicalizeMigrationBundle).toBe('function');
  });

  it('rejects cross-account stable-ID conflicts and corrupted state across migration helpers while preserving unverified legacy timeline rows', () => {
    const OWNER_B = '1874000000000000999';
    const stateA: RecallState = {
      ...createDefaultRecallState(OWNER_A),
      hiddenPostIds: ['a_hidden'],
    };
    const stateB: RecallState = {
      ...createDefaultRecallState(OWNER_B),
      hiddenPostIds: ['b_hidden'],
    };

    // Different immutable ownerAccountId MUST NOT merge hidden sets
    expect(() => mergeRecallState(stateA, stateB, '2026-12-31')).toThrow(/ACCOUNT_MISMATCH/);
    expect(() =>
      resolveMigratedRecallState({
        replacingSealedTarget: true,
        target: stateA,
        source: stateB,
        localDate: '2026-12-31',
      }),
    ).toThrow(/ACCOUNT_MISMATCH/);

    // Corrupted RecallState MUST throw instead of resetting to defaults
    const corrupt = { ...stateA, recallRev: -1 } as RecallState;
    expect(hasRecallState(corrupt)).toBe(true);
    expect(() => mergeRecallState(corrupt, undefined, '2026-12-31')).toThrow(/CORRUPT_RECALL_STATE/);
    expect(
      verifyMigrationRecallIntegrity({
        partitionId: PART_A,
        targetRecall: corrupt,
      }),
    ).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
      error: 'CORRUPT_RECALL_STATE',
    });

    // Conflicting non-null authorAccountId in incoming timelines rejects the whole bundle
    expect(
      verifyMigrationRecallIntegrity({
        partitionId: PART_A,
        targetStableAccountId: OWNER_A,
        incomingTimelines: [makeTimelineRow({ postId: 'foreign_row', authorAccountId: OWNER_B })],
      }),
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      error: 'ACCOUNT_MISMATCH',
    });
    expect(() =>
      mergeMigratedTimelineRecords({
        partitionId: PART_A,
        replacingSealedTarget: false,
        expectedOwnerAccountId: OWNER_A,
        existing: [makeTimelineRow({ postId: '1', authorAccountId: OWNER_A })],
        incoming: [makeTimelineRow({ postId: '2', authorAccountId: OWNER_B })],
      }),
    ).toThrow(/ACCOUNT_MISMATCH/);

    // Legacy unverified rows (authorAccountId: null) migrate intact alongside verified owner rows without stamping verified ID
    const legacyUnverified = makeTimelineRow({
      postId: 'legacy_old',
      authorAccountId: null,
      text: '未携带稳定 ID 的旧时间轴记录',
    });
    const verifiedSelf = makeTimelineRow({
      postId: 'verified_self',
      authorAccountId: OWNER_A,
    });
    expect(
      verifyMigrationRecallIntegrity({
        partitionId: PART_A,
        targetStableAccountId: OWNER_A,
        existingTimelines: [legacyUnverified],
        incomingTimelines: [verifiedSelf],
      }),
    ).toEqual({
      ok: true,
      resolvedOwnerAccountId: OWNER_A,
    });

    const migrated = mergeMigratedTimelineRecords({
      partitionId: PART_A,
      replacingSealedTarget: false,
      expectedOwnerAccountId: OWNER_A,
      existing: [legacyUnverified],
      incoming: [verifiedSelf],
    });
    expect(migrated.find(r => r.postId === 'legacy_old')?.authorAccountId).toBeNull();
    expect(migrated.find(r => r.postId === 'verified_self')?.authorAccountId).toBe(OWNER_A);
  });
});
