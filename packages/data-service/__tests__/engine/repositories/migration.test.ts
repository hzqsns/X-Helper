import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultRecallState, type PartitionMigrationBundle, type RecallContext } from '@xh/contracts';
import { SqliteCoreEngine } from '../../../engine/database';
import { computeBundleSha256 } from '../../../engine/models';

function makeEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'xh-recall-mig-'));
  const engine = new SqliteCoreEngine({
    dbPath: join(dir, 'core.sqlite'),
    mediaDir: join(dir, 'media'),
  });
  return { dir, engine };
}

function makeContext(nowMs: number): RecallContext {
  return {
    nowMs,
    timeZone: 'UTC',
    canManage: true,
    canImport: true,
    canNotify: true,
    permissionGranted: true,
    actorId: 'desktop',
    authRev: 1,
  };
}

describe('SQLite migration repository for F05 recall state, timelines, and host plan isolation', () => {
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

  it('merges recall state and timeline records into active SHARED_SQLITE, rebinds active desktop plan to new epoch, and never exports host state on reverse migration', () => {
    const ctx = makeEngine();
    active.push(ctx);
    const { engine } = ctx;
    const nowMs = Date.UTC(2026, 11, 31, 8, 0, 0);

    // 1. Setup active `SHARED_SQLITE` partition with full archive post, hidden `p_target_hide`, explicit `restoreToday`, and active Desktop reminder plan
    engine.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      nowMs,
    });
    engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 1,
        op: 'import',
        ownerAccountId: 'acct_mori_101',
        posts: [
          {
            partitionId: 'part_01mori',
            postId: 'p_keep_full',
            authorHandle: 'mori',
            authorName: 'Mori',
            authorAccountId: 'acct_mori_101',
            publishedDate: '2025-12-31',
            publishedMonth: '2025-12',
            publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
            text: 'Complete archive text on active desktop core',
            isExcerpt: false,
            externalLinks: [],
            source: 'official_archive',
            updatedAtMs: nowMs,
          },
          {
            partitionId: 'part_01mori',
            postId: 'p_target_hide',
            authorHandle: 'mori',
            authorName: 'Mori',
            authorAccountId: 'acct_mori_101',
            publishedDate: '2023-12-31',
            publishedMonth: '2023-12',
            publishedAtMs: null,
            text: 'Hidden on target',
            isExcerpt: false,
            externalLinks: [],
            source: 'official_archive',
            updatedAtMs: nowMs,
          },
        ],
      },
      makeContext(nowMs),
    );

    const hideTarget = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 2,
        op: 'update',
        action: 'hidePost',
        postId: 'p_target_hide',
        expectedRev: 1,
        mutationId: 'm_target_hide',
      },
      makeContext(nowMs),
    );
    expect(hideTarget.ok).toBe(true);

    // Dismiss then restoreToday on active target (`dismissed: false` must win over incoming `dismissed: true`!)
    engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 3,
        op: 'update',
        action: 'dismiss',
        localDate: '2026-12-31',
        expectedRev: 2,
        mutationId: 'm_target_dismiss',
      },
      makeContext(nowMs),
    );
    engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 4,
        op: 'update',
        action: 'restoreToday',
        localDate: '2026-12-31',
        expectedRev: 3,
        mutationId: 'm_target_restore',
      },
      makeContext(nowMs),
    );

    // Enable Desktop reminder plan on `part_01mori` (epoch 2)
    const planRes = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 5, op: 'plan' },
      makeContext(nowMs),
    );
    expect(planRes.ok).toBe(true);
    engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 6,
        op: 'schedule',
        enabled: true,
        time: '09:30',
        planVersion: planRes.ok ? (planRes.plan?.version ?? 0) : 0,
      },
      makeContext(nowMs),
    );
    expect(engine.getRecallHost()).toMatchObject({
      planPartitionId: 'part_01mori',
      planEpoch: 2,
      enabled: true,
      time: '09:30',
    });

    // 2. Incoming Profile B merges into active `SHARED_SQLITE`:
    // - Carries short web excerpt for `p_keep_full` (must NOT downgrade full text or timestamp!)
    // - Carries new post `p_from_b` + `hiddenPostIds: ['p_from_b']` + `dismissal: { localDate: '2026-12-31', dismissed: true }`
    const sourceRecall = {
      ...createDefaultRecallState('acct_mori_101'),
      recallRev: 2,
      hiddenPostIds: ['p_from_b'],
      mutedMonthDays: ['05-01'],
      dismissal: { localDate: '2026-12-31', dismissed: true },
      occupiedDay: '2026-12-30',
    };
    const bundle: PartitionMigrationBundle = {
      partitionId: 'part_01mori',
      migrationId: 'mig_merge_b',
      fromEpoch: 1,
      settings: {
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 1,
        footprintMutationRev: 0,
        recall: sourceRecall,
      },
      bookmarks: [],
      footprints: [],
      timelines: [
        {
          partitionId: 'part_01mori',
          postId: 'p_keep_full',
          authorHandle: 'mori',
          authorName: 'Mori',
          authorAccountId: 'acct_mori_101',
          publishedDate: '2025-12-31',
          publishedMonth: '2025-12',
          publishedAtMs: null,
          text: 'Short excerpt...',
          isExcerpt: true,
          externalLinks: [{ url: 'https://github.com/example/extra', label: 'example/extra' }],
          source: 'web_passive',
          updatedAtMs: nowMs + 50,
        },
        {
          partitionId: 'part_01mori',
          postId: 'p_from_b',
          authorHandle: 'mori',
          authorName: 'Mori',
          authorAccountId: 'acct_mori_101',
          publishedDate: '2022-12-31',
          publishedMonth: '2022-12',
          publishedAtMs: null,
          text: 'From Profile B',
          isExcerpt: false,
          externalLinks: [],
          source: 'official_archive',
          updatedAtMs: nowMs + 50,
        },
      ],
      reminders: [],
      tombstones: [],
    };
    const sha = computeBundleSha256(bundle);
    expect(
      engine.stageForwardMigration({
        displayHandle: 'mori',
        stableAccountId: 'acct_mori_101',
        bundle,
        expectedSha256: sha,
        nowMs: nowMs + 100,
      }),
    ).toMatchObject({ ok: true });

    const committed = engine.commitForwardMigration({
      partitionId: 'part_01mori',
      migrationId: 'mig_merge_b',
      timeZone: 'UTC',
      nowMs: nowMs + 200,
    });
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    expect(committed.ledger.authorityEpoch).toBe(3);
    expect(committed.ledger.recall?.hiddenPostIds).toEqual(['p_from_b', 'p_target_hide']);
    expect(committed.ledger.recall?.mutedMonthDays).toEqual(['05-01']);
    // Active target's explicit `restoreToday` (`dismissed: false`) preserved!
    expect(committed.ledger.recall?.dismissal).toEqual({
      localDate: '2026-12-31',
      dismissed: false,
    });

    // Desktop reminder plan stayed enabled and rebound to `planEpoch: 3`!
    expect(engine.getRecallHost()).toMatchObject({
      planPartitionId: 'part_01mori',
      planEpoch: 3,
      enabled: true,
      time: '09:30',
    });

    // Full archive text & timestamp preserved while merging new external link
    const afterList = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 3, querySeq: 10, op: 'list' },
      makeContext(nowMs + 300),
    );
    expect(afterList.ok).toBe(true);
    if (afterList.ok) {
      expect(afterList.dismissed).toBe(false);
      expect(afterList.items.map(i => i.postId)).toEqual(['p_keep_full']);
      expect(afterList.items[0]?.text).toBe('Complete archive text on active desktop core');
      expect(afterList.items[0]?.publishedAtMs).toBe(Date.UTC(2025, 11, 31, 9, 0, 0));
      expect(afterList.items[0]?.externalLinks).toHaveLength(1);
    }

    // 3. Reverse migration exports `settings.recall` & `timelines`, NEVER exports `RecallHostState`, and disables Desktop plan on commit
    const exported = engine.freezeAndExportForReverseMigration({
      partitionId: 'part_01mori',
      migrationId: 'rev_1',
      nowMs: nowMs + 400,
    });
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.bundle.settings.recall?.hiddenPostIds).toEqual(['p_from_b', 'p_target_hide']);
    expect('host' in exported.bundle).toBe(false);
    expect(JSON.stringify(exported.bundle)).not.toContain('09:30');

    // Frozen during reverse migration -> `recall` rejects with `MIGRATION_FROZEN`
    expect(
      engine.recall(
        { partitionId: 'part_01mori', authorityEpoch: 3, querySeq: 11, op: 'summary' },
        makeContext(nowMs + 410),
      ),
    ).toMatchObject({ ok: false, error: 'MIGRATION_FROZEN' });

    const revDone = engine.commitReverseMigration('part_01mori', 'rev_1', nowMs + 500);
    expect(revDone.ok).toBe(true);
    expect(engine.getRecallHost()?.enabled).toBe(false);
  });

  it('stops active desktop reminder plan when merging a source with recall disabled', () => {
    const ctx = makeEngine();
    active.push(ctx);
    const { engine } = ctx;
    const nowMs = Date.UTC(2026, 11, 31, 8, 0, 0);

    engine.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      nowMs,
    });
    const plan0 = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 1, op: 'plan' },
      makeContext(nowMs),
    );
    engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 2,
        op: 'schedule',
        enabled: true,
        time: '09:00',
        planVersion: plan0.ok ? (plan0.plan?.version ?? 0) : 0,
      },
      makeContext(nowMs),
    );
    expect(engine.getRecallHost()?.enabled).toBe(true);

    const bundle: PartitionMigrationBundle = {
      partitionId: 'part_01mori',
      migrationId: 'mig_disable',
      fromEpoch: 1,
      settings: {
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 1,
        footprintMutationRev: 0,
        recall: {
          ...createDefaultRecallState('acct_mori_101'),
          recallRev: 1,
          enabled: false,
        },
      },
      bookmarks: [],
      footprints: [],
      timelines: [],
      reminders: [],
      tombstones: [],
    };
    engine.stageForwardMigration({
      displayHandle: 'mori',
      bundle,
      expectedSha256: computeBundleSha256(bundle),
      nowMs: nowMs + 10,
    });
    const committed = engine.commitForwardMigration({
      partitionId: 'part_01mori',
      migrationId: 'mig_disable',
      timeZone: 'UTC',
      nowMs: nowMs + 20,
    });
    expect(committed.ok).toBe(true);
    expect(committed.ok && committed.ledger.recall?.enabled).toBe(false);
    expect(engine.getRecallHost()?.enabled).toBe(false);
  });

  it('rejects whole migration bundles on stableAccountId / ownerAccountId / authorAccountId conflicts while preserving legacy unverified posts', () => {
    const ctx = makeEngine();
    active.push(ctx);
    const { engine } = ctx;
    const nowMs = Date.UTC(2026, 11, 31, 8, 0, 0);

    engine.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      nowMs,
    });
    engine.ensurePartition({
      partitionId: 'part_02other',
      displayHandle: 'other_mori',
      stableAccountId: 'acct_other_999',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      nowMs,
    });

    // 1. Conflicting `bundle.settings.recall.ownerAccountId` (`acct_other_999` vs `acct_mori_101`) -> whole bundle rejected (zero bookmarks/timelines mixed in!)
    const conflictOwnerBundle: PartitionMigrationBundle = {
      partitionId: 'part_01mori',
      migrationId: 'mig_bad_owner',
      fromEpoch: 1,
      settings: {
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 1,
        footprintMutationRev: 0,
        recall: {
          ...createDefaultRecallState('acct_other_999'),
          recallRev: 1,
          hiddenPostIds: ['foreign_hide'],
        },
      },
      bookmarks: [
        {
          saveId: 'sv_foreign',
          partitionId: 'part_01mori',
          postId: 'bm_foreign_1',
          authorHandle: 'mori',
          authorName: 'Foreign Mori',
          publishedDate: '2026-12-20',
          text: 'Foreign bookmark that must never enter search or bm_items',
          isExcerpt: false,
          externalLinks: [],
          mediaSha256s: [],
          savedDate: '2026-12-20',
          savedAtMs: nowMs,
          status: 'unread',
          statusUpdatedAtMs: nowMs,
          updatedRev: 1,
          lastMutationId: 'mut_foreign_bm',
        },
      ],
      footprints: [],
      timelines: [],
      reminders: [],
      tombstones: [],
    };
    expect(
      engine.stageForwardMigration({
        displayHandle: 'mori',
        bundle: conflictOwnerBundle,
        expectedSha256: computeBundleSha256(conflictOwnerBundle),
        nowMs,
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(engine.getBookmark('part_01mori', 'bm_foreign_1')).toBeNull();
    expect(engine.getAuthorityState('part_01mori')?.migrationPhase).toBe('IDLE');

    // 2. Conflicting non-null `authorAccountId` inside `bundle.timelines` -> whole bundle rejected!
    const conflictPostBundle: PartitionMigrationBundle = {
      ...conflictOwnerBundle,
      migrationId: 'mig_bad_post_acct',
      settings: {
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 1,
        footprintMutationRev: 0,
      },
      timelines: [
        {
          partitionId: 'part_01mori',
          postId: 'tm_bad_acct',
          authorHandle: 'mori',
          authorName: 'Mori',
          authorAccountId: 'acct_intruder_777',
          publishedDate: '2025-12-31',
          publishedMonth: '2025-12',
          publishedAtMs: null,
          text: 'Intruder timeline post',
          isExcerpt: false,
          externalLinks: [],
          source: 'official_archive',
          updatedAtMs: nowMs,
        },
      ],
    };
    expect(
      engine.stageForwardMigration({
        displayHandle: 'mori',
        bundle: conflictPostBundle,
        expectedSha256: computeBundleSha256(conflictPostBundle),
        nowMs,
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(engine.getBookmark('part_01mori', 'bm_foreign_1')).toBeNull();

    // 3. Valid mixed bundle: verified self post (`acct_mori_101`) + legacy unverified post (`authorAccountId: null`)
    //    -> migrates cleanly, keeps legacy post searchable with `authorAccountId: null` without promoting it to Recall!
    const validMixedBundle: PartitionMigrationBundle = {
      partitionId: 'part_01mori',
      migrationId: 'mig_valid_mixed',
      fromEpoch: 1,
      settings: {
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 1,
        footprintMutationRev: 0,
        recall: createDefaultRecallState('acct_mori_101'),
      },
      bookmarks: [],
      footprints: [],
      timelines: [
        {
          partitionId: 'part_01mori',
          postId: 'tm_verified',
          authorHandle: 'mori',
          authorName: 'Mori',
          authorAccountId: 'acct_mori_101',
          publishedDate: '2025-12-31',
          publishedMonth: '2025-12',
          publishedAtMs: null,
          text: 'Verified memory needle_verified',
          isExcerpt: false,
          externalLinks: [],
          source: 'official_archive',
          updatedAtMs: nowMs,
        },
        {
          partitionId: 'part_01mori',
          postId: 'tm_legacy_null',
          authorHandle: 'mori',
          authorName: 'Mori',
          authorAccountId: null,
          publishedDate: '2024-12-31',
          publishedMonth: '2024-12',
          publishedAtMs: null,
          text: 'Legacy unverified memory needle_legacy',
          isExcerpt: false,
          externalLinks: [],
          source: 'official_archive',
          updatedAtMs: nowMs,
        },
      ],
      reminders: [],
      tombstones: [],
    };
    expect(
      engine.stageForwardMigration({
        displayHandle: 'mori',
        bundle: validMixedBundle,
        expectedSha256: computeBundleSha256(validMixedBundle),
        nowMs,
      }),
    ).toMatchObject({ ok: true });
    expect(
      engine.commitForwardMigration({
        partitionId: 'part_01mori',
        migrationId: 'mig_valid_mixed',
        timeZone: 'UTC',
        nowMs: nowMs + 10,
      }),
    ).toMatchObject({ ok: true });

    // Legacy post is NOT dropped from unified search, yet stays unverified (`authorAccountId: null`) and excluded from Recall!
    const searchRes = engine.searchPartition({
      partitionId: 'part_01mori',
      querySeq: 1,
      query: 'needle_legacy',
      scope: 'timeline',
      nowMs: nowMs + 20,
    });
    expect(searchRes.ok && searchRes.items.map(i => i.postId)).toEqual(['tm_legacy_null']);

    const recallRes = engine.recall(
      { partitionId: 'part_01mori', authorityEpoch: 3, querySeq: 2, op: 'list' },
      makeContext(nowMs + 20),
    );
    expect(recallRes.ok && recallRes.items.map(i => i.postId)).toEqual(['tm_verified']);
  });
});
