import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PartitionMigrationBundle, RecallContext, StoredTimelineRecord } from '@xh/contracts';
import { createIndexedDbExtensionBackend } from '../../../core/storage/idb-backend';
import { createExtensionIdbProvider } from '../../../core/storage/repositories';
import { getIdbRecallHost, runIdbRecall } from '../../../core/storage/recall';
import { installIdbHarness, type IdbHarnessController } from './idb-harness';

let harness: IdbHarnessController;

beforeEach(() => {
  harness = installIdbHarness();
});

afterEach(() => {
  harness.uninstall();
});

function makeContext(overrides: Partial<RecallContext> = {}): RecallContext {
  return {
    nowMs: Date.UTC(2026, 11, 31, 2, 0, 0),
    timeZone: 'Asia/Shanghai',
    canManage: true,
    canImport: true,
    canNotify: true,
    permissionGranted: true,
    actorId: 'ext-workbench',
    authRev: 1,
    ...overrides,
  };
}

function makeVerifiedPost(
  partitionId: string,
  ownerAccountId: string,
  postId: string,
  publishedDate: string,
  text: string,
  publishedAtMs: number | null = Date.UTC(2025, 11, 31, 1, 0, 0),
): StoredTimelineRecord {
  return {
    partitionId,
    postId,
    authorHandle: 'mori',
    authorName: 'Mori',
    publishedDate,
    publishedMonth: publishedDate.slice(0, 7),
    text,
    isExcerpt: false,
    externalLinks: [],
    source: 'official_archive',
    updatedAtMs: 1_000,
    publishedAtMs,
    authorAccountId: ownerAccountId,
  };
}

describe('ExtensionIdbProvider F05 cross-domain mutationId protection, migration export/reverse, and anti-spoofing', () => {
  it('enforces bidirectional per-partition mutationId conflict protection between bookmarks and recall (DATA-AND-CONTRACTS.md §4.2.1)', async () => {
    const backend = createIndexedDbExtensionBackend('mut_conflict_db');
    const provider = createExtensionIdbProvider(backend);
    const partA = 'part_mut_a';
    const partB = 'part_mut_b';

    await provider.ensurePartition({
      partitionId: partA,
      displayHandle: 'mori',
      stableAccountId: 'uid_mut_a',
      nowMs: 1_000,
    });
    await provider.ensurePartition({
      partitionId: partB,
      displayHandle: 'alice',
      stableAccountId: 'uid_mut_b',
      nowMs: 1_000,
    });

    // 1. Bookmark uses `shared_mut_bm` -> Recall `update` and `import` with `shared_mut_bm` on partA MUST fail!
    const bmSaved = await provider.bookmarkUpsert({
      partitionId: partA,
      authorityEpoch: 1,
      mutationId: 'shared_mut_bm',
      requestCreatedAtMs: 1_100,
      nowMs: 1_100,
      trigger: 'manual',
      post: {
        postId: '101',
        authorHandle: 'mori',
        authorName: 'Mori',
        publishedDate: '2026-12-30',
        text: 'Saved bookmark',
        externalLinks: [],
      },
    });
    expect(bmSaved.ok).toBe(true);
    if (!bmSaved.ok) return;

    const recallCollideUpdate = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'update',
        action: 'disable',
        expectedRev: 0,
        mutationId: 'shared_mut_bm',
      },
      makeContext(),
    );
    expect(recallCollideUpdate).toMatchObject({ ok: false, error: 'INVALID_INPUT' });

    const recallCollideImport = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 2,
        op: 'import',
        mutationId: 'shared_mut_bm',
        ownerAccountId: 'uid_mut_a',
        posts: [makeVerifiedPost(partA, 'uid_mut_a', 'r1', '2025-12-31', 'Recall post')],
      },
      makeContext(),
    );
    expect(recallCollideImport).toMatchObject({ ok: false, error: 'INVALID_INPUT' });

    // Same `shared_mut_bm` on independent `partB` is isolated and allowed!
    const partBIsolated = await runIdbRecall(
      backend,
      {
        partitionId: partB,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'update',
        action: 'disable',
        expectedRev: 0,
        mutationId: 'shared_mut_bm',
      },
      makeContext(),
    );
    expect(partBIsolated.ok).toBe(true);

    // 2. Recall uses `shared_mut_recall` -> Bookmark `upsert`, `updateState`, and `delete` with `shared_mut_recall` on partA MUST fail!
    const recallWrite = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 3,
        op: 'update',
        action: 'muteDate',
        monthDay: '12-31',
        expectedRev: 0,
        mutationId: 'shared_mut_recall',
      },
      makeContext(),
    );
    expect(recallWrite.ok).toBe(true);

    expect(
      await provider.bookmarkUpsert({
        partitionId: partA,
        authorityEpoch: 1,
        mutationId: 'shared_mut_recall',
        requestCreatedAtMs: 1_200,
        nowMs: 1_200,
        trigger: 'manual',
        post: {
          postId: '202',
          authorHandle: 'mori',
          authorName: 'Mori',
          publishedDate: '2026-12-30',
          text: 'Colliding bookmark upsert',
          externalLinks: [],
        },
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

    expect(
      await provider.bookmarkUpdateState({
        partitionId: partA,
        authorityEpoch: 1,
        saveId: bmSaved.saveId,
        mutationId: 'shared_mut_recall',
        requestCreatedAtMs: 1_200,
        nowMs: 1_200,
        postId: '101',
        status: 'read',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

    expect(
      await provider.bookmarkDelete({
        partitionId: partA,
        authorityEpoch: 1,
        saveId: bmSaved.saveId,
        mutationId: 'shared_mut_recall',
        nowMs: 1_200,
        postId: '101',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
  });

  it('exports clean recall state & timelines without leaking recallHost, handles abort/commit host invalidation, reverse migration index rebuild, stale recall clearing, and disaster recovery (AC-F05-12, AC-F05-15)', async () => {
    const backend = createIndexedDbExtensionBackend('mig_recall_db');
    const provider = createExtensionIdbProvider(backend);
    const partId = 'part_mig_f05';
    const ownerId = 'uid_mig_101';

    await provider.ensurePartition({
      partitionId: partId,
      displayHandle: 'mori',
      stableAccountId: ownerId,
      footprintState: 'active',
      nowMs: 1_000,
    });

    await provider.footprintRecord({
      partitionId: partId,
      authorityEpoch: 1,
      clearEpoch: 1,
      nowMs: 1_500,
      post: {
        postId: 'fp_1',
        authorHandle: 'alice',
        authorName: 'Alice',
        publishedDate: '2026-12-30',
        text: 'Active footprint before migration',
        externalLinks: [],
      },
    });

    // Import 2 past posts, hide 1 post, enable 09:00 schedule, and occupy + settle notification token
    await runIdbRecall(
      backend,
      {
        partitionId: partId,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: ownerId,
        posts: [
          makeVerifiedPost(partId, ownerId, 'keep_2025', '2025-12-31', 'Visible 2025 memory'),
          makeVerifiedPost(partId, ownerId, 'hide_2024', '2024-12-31', 'Hidden 2024 memory'),
        ],
      },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 10, 0) }),
    );
    await runIdbRecall(
      backend,
      {
        partitionId: partId,
        authorityEpoch: 1,
        querySeq: 2,
        op: 'update',
        action: 'hidePost',
        postId: 'hide_2024',
        expectedRev: 1,
        mutationId: 'mut_hide_mig',
      },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 15, 0) }),
    );
    await runIdbRecall(
      backend,
      {
        partitionId: partId,
        authorityEpoch: 1,
        querySeq: 3,
        op: 'schedule',
        planVersion: 0,
        enabled: true,
        time: '09:00',
      },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 20, 0), permissionGranted: true }),
    );
    await runIdbRecall(
      backend,
      { partitionId: partId, authorityEpoch: 1, querySeq: 4, op: 'tick' },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 1, 1, 0),
        permissionGranted: true,
        token: 'tok_secret_host_only',
      }),
    );
    await runIdbRecall(
      backend,
      {
        partitionId: partId,
        authorityEpoch: 1,
        querySeq: 5,
        op: 'settle',
        token: 'tok_secret_host_only',
        outcome: 'accepted',
      },
      makeContext({
        nowMs: Date.UTC(2026, 11, 31, 1, 1, 1),
        permissionGranted: true,
        token: 'tok_secret_host_only',
      }),
    );

    // 1. Freeze for forward migration: exports `settings.recall` & clean `timelines`, ZERO `recallHost` leakage!
    const freeze1 = await provider.freezeForForwardMigration({
      partitionId: partId,
      migrationId: 'mig_fwd_abort',
      nowMs: Date.UTC(2026, 11, 31, 2, 0, 0),
    });
    expect(freeze1.ok).toBe(true);
    if (!freeze1.ok) return;

    expect(freeze1.bundle.settings.recall).toMatchObject({
      ownerAccountId: ownerId,
      hiddenPostIds: ['hide_2024'],
      occupiedDay: '2026-12-31',
    });
    expect(freeze1.bundle.timelines).toHaveLength(2);
    for (const exportedTm of freeze1.bundle.timelines) {
      expect(Object.keys(exportedTm)).not.toContain('__xhRecallMd');
      expect(Object.keys(exportedTm)).not.toContain('__xhRecallYear');
    }
    const serializedBundle = JSON.stringify(freeze1.bundle);
    expect(serializedBundle).not.toContain('tok_secret_host_only');
    expect(serializedBundle).not.toContain('planPartitionId');

    // During freeze, active token was invalidated (`pendingWithdrawToken`) while plan `enabled` stayed recoverable
    const hostDuringFreeze = await getIdbRecallHost(backend);
    expect(hostDuringFreeze?.enabled).toBe(true);
    expect(hostDuringFreeze?.clickToken).toBeNull();
    expect(hostDuringFreeze?.pendingWithdrawToken).toBe('tok_secret_host_only');

    // Aborting forward copy restores `EXT_IDB` and keeps original plan enabled!
    const aborted = await provider.abortForwardMigration({
      partitionId: partId,
      migrationId: 'mig_fwd_abort',
      nowMs: Date.UTC(2026, 11, 31, 2, 5, 0),
    });
    expect(aborted.ok).toBe(true);
    expect((await getIdbRecallHost(backend))?.enabled).toBe(true);

    // 2. Re-freeze & commit forward migration -> seals IDB, purges footprints, disables host plan, retains host occupiedDay!
    const freeze2 = await provider.freezeForForwardMigration({
      partitionId: partId,
      migrationId: 'mig_fwd_commit',
      nowMs: Date.UTC(2026, 11, 31, 2, 10, 0),
    });
    expect(freeze2.ok).toBe(true);
    if (!freeze2.ok) return;

    const committedFwd = await provider.confirmForwardMigrationCommitted({
      partitionId: partId,
      migrationId: 'mig_fwd_commit',
      newAuthorityEpoch: 2,
      nowMs: Date.UTC(2026, 11, 31, 2, 15, 0),
    });
    expect(committedFwd).toMatchObject({ ok: true, purgedFootprintCount: 1 });
    expect(await provider.countRawFootprintsInStore(partId)).toBe(0);

    const hostAfterFwdCommit = await getIdbRecallHost(backend);
    expect(hostAfterFwdCommit?.enabled).toBe(false);
    expect(hostAfterFwdCommit?.occupiedDay).toBe('2026-12-31');

    // 3. Reverse migration validation: malformed `settings.recall` is rejected in `stageReverseMigrationBundle`
    const badReverseBundle: PartitionMigrationBundle = {
      ...freeze2.bundle,
      migrationId: 'mig_rev_bad',
      fromEpoch: 2,
      settings: {
        ...freeze2.bundle.settings,
        recall: {
          ownerAccountId: null,
          recallRev: -1,
          enabled: true,
          timelineEnabled: true,
          passiveEnabled: true,
          hiddenPostIds: [],
          mutedMonthDays: ['99-99'],
          lastSeenDate: 'not-a-valid-date',
          dismissal: null,
          occupiedDay: null,
          receipts: [],
        },
      },
    };
    expect(
      await provider.stageReverseMigrationBundle({
        bundle: badReverseBundle,
        nowMs: Date.UTC(2026, 11, 31, 3, 0, 0),
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

    // 4. Valid reverse migration with new desktop timeline post rebuilds v3 compound indexes & keeps host schedule off
    const reverseBundleWithNewPost: PartitionMigrationBundle = {
      ...freeze2.bundle,
      migrationId: 'mig_rev_1',
      fromEpoch: 2,
      footprints: [],
      timelines: [
        ...freeze2.bundle.timelines,
        makeVerifiedPost(
          partId,
          ownerId,
           'desk_added_2022',
          '2022-12-31',
          'Post added while on Desktop Core',
          Date.UTC(2022, 11, 31, 9, 0, 0),
        ),
      ],
    };
    expect(
      await provider.stageReverseMigrationBundle({
        bundle: reverseBundleWithNewPost,
        nowMs: Date.UTC(2026, 11, 31, 3, 10, 0),
      }),
    ).toMatchObject({ ok: true });
    expect(
      await provider.commitReverseMigration({
        partitionId: partId,
        migrationId: 'mig_rev_1',
        newAuthorityEpoch: 3,
        nowMs: Date.UTC(2026, 11, 31, 3, 15, 0),
      }),
    ).toMatchObject({ ok: true });

    harness.stats.reset();
    const afterReverseList = await runIdbRecall(
      backend,
      { partitionId: partId, authorityEpoch: 3, querySeq: 10, op: 'list' },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 3, 20, 0) }),
    );
    expect(afterReverseList.ok).toBe(true);
    if (afterReverseList.ok) {
      expect(afterReverseList.items.map(i => i.postId)).toEqual(['keep_2025', 'desk_added_2022']);
    }
    expect(harness.stats.getAllCallsByStore.get('timelines') ?? 0).toBe(0);
    expect((await getIdbRecallHost(backend))?.enabled).toBe(false);

    // 5. Reverse migration when Core cleared `settings.recall === undefined` MUST NOT resurrect stale sealed `ledger.recall`!
    await provider.freezeForForwardMigration({
      partitionId: partId,
      migrationId: 'mig_fwd_2',
      nowMs: Date.UTC(2026, 11, 31, 4, 0, 0),
    });
    await provider.confirmForwardMigrationCommitted({
      partitionId: partId,
      migrationId: 'mig_fwd_2',
      newAuthorityEpoch: 4,
      nowMs: Date.UTC(2026, 11, 31, 4, 5, 0),
    });

    const cleanSettingsBundle: PartitionMigrationBundle = {
      partitionId: partId,
      migrationId: 'mig_rev_clean',
      fromEpoch: 4,
      settings: {
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 2,
        footprintMutationRev: 0,
      },
      bookmarks: [],
      footprints: [],
      timelines: [
        makeVerifiedPost(partId, ownerId, 'hide_2024', '2024-12-31', 'Previously hidden post'),
        {
          partitionId: partId,
          postId: 'legacy_no_owner_2021',
          authorHandle: 'mori',
          authorName: 'Mori',
          publishedDate: '2021-12-31',
          publishedMonth: '2021-12',
          text: 'Unverified legacy timeline post preserved across reverse migration',
          isExcerpt: false,
          externalLinks: [],
          source: 'official_archive',
          updatedAtMs: 1_000,
          publishedAtMs: null,
          authorAccountId: null,
        },
      ],
      reminders: [],
      tombstones: [],
    };
    await provider.stageReverseMigrationBundle({
      bundle: cleanSettingsBundle,
      nowMs: Date.UTC(2026, 11, 31, 4, 10, 0),
    });
    await provider.commitReverseMigration({
      partitionId: partId,
      migrationId: 'mig_rev_clean',
      newAuthorityEpoch: 5,
      nowMs: Date.UTC(2026, 11, 31, 4, 15, 0),
    });

    const ledgerAfterCleanReverse = await provider.getAuthorityState(partId);
    expect(ledgerAfterCleanReverse?.recall).toBeUndefined();
    const visibleAfterCleanReverse = await runIdbRecall(
      backend,
      { partitionId: partId, authorityEpoch: 5, querySeq: 20, op: 'list' },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 4, 20, 0) }),
    );
    // Verified `hide_2024` is visible in Recall; unverified `legacy_no_owner_2021` kept `authorAccountId: null` (searchable, not in Recall)!
    expect(
      visibleAfterCleanReverse.ok && visibleAfterCleanReverse.items.map(i => i.postId),
    ).toEqual(['hide_2024']);
    const legacySearchAfterReverse = await provider.searchPartition({
      partitionId: partId,
      querySeq: 21,
      query: 'Unverified legacy timeline post',
      scope: 'timeline',
      nowMs: Date.UTC(2026, 11, 31, 4, 21, 0),
    });
    expect(legacySearchAfterReverse.ok && legacySearchAfterReverse.items).toHaveLength(1);

    // 6. Seal again, then test disaster recovery into a brand-new `partitionId` AND verify conflicting reverse migration is blocked!
    await provider.freezeForForwardMigration({
      partitionId: partId,
      migrationId: 'mig_fwd_3',
      nowMs: Date.UTC(2026, 11, 31, 4, 25, 0),
    });
    await provider.confirmForwardMigrationCommitted({
      partitionId: partId,
      migrationId: 'mig_fwd_3',
      newAuthorityEpoch: 6,
      nowMs: Date.UTC(2026, 11, 31, 4, 30, 0),
    });

    const recovered = await provider.recoverFromSealedBackupToNewPartition({
      sealedPartitionId: partId,
      newPartitionId: 'part_recovered_f05',
      acknowledgePointInTimeLossWarning: true,
      nowMs: Date.UTC(2026, 11, 31, 4, 31, 0),
    });
    expect(recovered).toMatchObject({ ok: true, recoveredFootprints: 0 });
    harness.stats.reset();
    const recoveredList = await runIdbRecall(
      backend,
      { partitionId: 'part_recovered_f05', authorityEpoch: 1, querySeq: 1, op: 'list' },
      makeContext({ nowMs: Date.UTC(2026, 11, 31, 4, 32, 0) }),
    );
    expect(recoveredList.ok && recoveredList.items.map(i => i.postId)).toEqual(['hide_2024']);
    expect(harness.stats.getAllCallsByStore.get('timelines') ?? 0).toBe(0);

    // Attempting to reverse-migrate `partId` (`uid_mig_101`) while `part_recovered_f05` (`uid_mig_101`) is active MUST fail closed (`ACCOUNT_MISMATCH`)!
    expect(
      await provider.stageReverseMigrationBundle({
        bundle: { ...cleanSettingsBundle, migrationId: 'mig_rev_dup_active', fromEpoch: 6 },
        nowMs: Date.UTC(2026, 11, 31, 4, 35, 0),
      }),
    ).toEqual({ ok: false, code: 'FORBIDDEN', error: 'ACCOUNT_MISMATCH' });
  });

  it('rejects whole migration bundles on stableAccountId / ownerAccountId / authorAccountId conflicts or corrupt recall state with zero partial pollution', async () => {
    const backend = createIndexedDbExtensionBackend('mig_identity_conflict_db');
    const provider = createExtensionIdbProvider(backend);
    const partId = 'part_conflict_guard';
    const ownerReal = 'uid_real_alice';
    const ownerForeign = 'uid_stranger_same_handle';

    await provider.ensurePartition({
      partitionId: partId,
      displayHandle: 'alice',
      stableAccountId: ownerReal,
      footprintState: 'active',
      nowMs: 1_000,
    });
    await runIdbRecall(
      backend,
      {
        partitionId: partId,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: ownerReal,
        posts: [makeVerifiedPost(partId, ownerReal, 'orig_1', '2025-12-31', 'Original Alice post')],
      },
      makeContext(),
    );

    // 1. Corrupt `ledger.recall` blocks `summarizeForwardMigration` and `freezeForForwardMigration` BEFORE freezing, preserving raw recall!
    const goodLedger = await provider.getAuthorityState(partId);
    const writeRawLedger = async (val: unknown) => {
      const db = await backend.openNativeDatabase!();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('ledgers', 'readwrite');
          tx.objectStore('ledgers').put(val, partId);
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    };
    const corruptRecallObj = { brokenFutureField: true, hiddenPostIds: ['orig_1'] };
    await writeRawLedger({ ...goodLedger, recall: corruptRecallObj });

    expect(await provider.summarizeForwardMigration({ partitionId: partId })).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
      error: 'CORRUPT_RECALL_STATE',
    });
    expect(
      await provider.freezeForForwardMigration({
        partitionId: partId,
        migrationId: 'mig_corrupt_block',
      }),
    ).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
      error: 'CORRUPT_RECALL_STATE',
    });
    // Partition remained `IDLE` and raw corrupt `recall` was NOT overwritten!
    expect(await provider.getAuthorityState(partId)).toMatchObject({
      migrationPhase: 'IDLE',
      recall: corruptRecallObj,
    });

    // Restore valid ledger, switch to `SHARED_SQLITE`, then test reverse migration stable ID conflict whole-bundle rejection!
    await writeRawLedger(goodLedger);
    const frozen = await provider.freezeForForwardMigration({
      partitionId: partId,
      migrationId: 'mig_to_shared',
      nowMs: 2_000,
    });
    expect(frozen.ok).toBe(true);
    if (!frozen.ok) return;
    await provider.confirmForwardMigrationCommitted({
      partitionId: partId,
      migrationId: 'mig_to_shared',
      newAuthorityEpoch: 2,
      nowMs: 2_500,
    });

    // 2a. Conflicting `settings.recall.ownerAccountId` (`uid_stranger_same_handle` vs `uid_real_alice`) + Trojan bookmark -> whole bundle rejected!
    const foreignOwnerBundle: PartitionMigrationBundle = {
      ...frozen.bundle,
      migrationId: 'mig_rev_foreign_owner',
      fromEpoch: 2,
      settings: {
        ...frozen.bundle.settings,
        recall: {
          ...frozen.bundle.settings.recall!,
          ownerAccountId: ownerForeign,
        },
      },
      bookmarks: [
        {
          saveId: 'trojan_save_1',
          partitionId: partId,
          postId: 'trojan_bm_1',
          authorHandle: 'alice',
          authorName: 'Alice',
          publishedDate: '2026-12-30',
          text: 'Trojan bookmark that must never enter reverseStaging on account conflict',
          isExcerpt: false,
          externalLinks: [],
          mediaSha256s: [],
          savedDate: '2026-12-30',
          savedAtMs: 3_000,
          status: 'unread',
          statusUpdatedAtMs: 3_000,
          updatedRev: 1,
          lastMutationId: 'm_trojan',
        },
      ],
    };
    expect(
      await provider.stageReverseMigrationBundle({
        bundle: foreignOwnerBundle,
        nowMs: 3_000,
      }),
    ).toEqual({ ok: false, code: 'FORBIDDEN', error: 'ACCOUNT_MISMATCH' });

    // 2b. Conflicting `timelines[i].authorAccountId` (`uid_stranger_same_handle`) -> whole bundle rejected!
    const foreignAuthorPostBundle: PartitionMigrationBundle = {
      ...frozen.bundle,
      migrationId: 'mig_rev_foreign_author',
      fromEpoch: 2,
      bookmarks: foreignOwnerBundle.bookmarks,
      timelines: [
        ...frozen.bundle.timelines,
        makeVerifiedPost(partId, ownerForeign, 'foreign_post_9', '2024-12-31', 'Foreign account post'),
      ],
    };
    expect(
      await provider.stageReverseMigrationBundle({
        bundle: foreignAuthorPostBundle,
        nowMs: 3_100,
      }),
    ).toEqual({ ok: false, code: 'FORBIDDEN', error: 'ACCOUNT_MISMATCH' });

    // Zero partial staging, zero trojan bookmarks, ledger stays `SHARED_SQLITE` + `IDLE`!
    expect(await backend.read(s => s.reverseStaging.size, { tables: ['reverseStaging'] })).toBe(0);
    expect(await provider.getBookmark(partId, 'trojan_bm_1')).toBeNull();
    expect(await provider.getAuthorityState(partId)).toMatchObject({
      mode: 'SHARED_SQLITE',
      migrationPhase: 'IDLE',
      stableAccountId: ownerReal,
    });
  });

  it('prevents legacy unverified timelineImportBatch writes from forging ownerAccountId recall eligibility or polluting existing verified authorAccountId posts', async () => {
    const backend = createIndexedDbExtensionBackend('anti_spoof_db');
    const provider = createExtensionIdbProvider(backend);
    const partId = 'part_spoof_guard';

    await provider.ensurePartition({
      partitionId: partId,
      displayHandle: 'mori',
      stableAccountId: 'uid_real_owner',
      nowMs: 1_000,
    });

    // 1. Legacy `timelineImportBatch` only checks `@handle` (`mori`), lacking immutable `authorAccountId` proof
    const legacyImp = await provider.timelineImportBatch({
      partitionId: partId,
      authorityEpoch: 1,
      nowMs: 2_000,
      posts: [
        {
          postId: 'unverified_1',
          authorHandle: 'mori',
          authorName: 'Mori',
          publishedDate: '2025-12-31',
          text: 'Unverified short',
          isExcerpt: true,
          externalLinks: [],
          source: 'official_archive',
        },
      ],
    });
    expect(legacyImp).toEqual({ ok: true, added: 1, updated: 0, skipped: 0 });

    // Pure legacy record (authorAccountId === null) can still be updated by legacy `timelineImportBatch`, while staying out of Recall
    const legacyUpgrade = await provider.timelineImportBatch({
      partitionId: partId,
      authorityEpoch: 1,
      nowMs: 2_500,
      posts: [
        {
          postId: 'unverified_1',
          authorHandle: 'mori',
          authorName: 'Mori',
          publishedDate: '2025-12-31',
          text: 'Unverified handle-only timeline post expanded',
          isExcerpt: false,
          externalLinks: [],
          source: 'official_archive',
        },
      ],
    });
    expect(legacyUpgrade).toEqual({ ok: true, added: 0, updated: 1, skipped: 0 });

    // Search still finds it in ordinary timeline scope, but F05 Recall MUST NOT treat unverified handle-only row as self!
    const searchRes = await provider.searchPartition({
      partitionId: partId,
      querySeq: 1,
      query: 'Unverified',
      scope: 'timeline',
      nowMs: 3_000,
    });
    expect(searchRes.ok && searchRes.items).toHaveLength(1);

    const recallBeforeVerified = await runIdbRecall(
      backend,
      { partitionId: partId, authorityEpoch: 1, querySeq: 1, op: 'list' },
      makeContext(),
    );
    expect(recallBeforeVerified).toMatchObject({
      ok: true,
      totalCount: 0,
      hasHistory: false,
      emptyReason: 'no_timeline_history',
    });

    // 2. Import a verified F05 post (`authorAccountId: 'uid_real_owner'`) with short excerpt text
    const verifiedImp = await runIdbRecall(
      backend,
      {
        partitionId: partId,
        authorityEpoch: 1,
        querySeq: 2,
        op: 'import',
        ownerAccountId: 'uid_real_owner',
        posts: [
          {
            ...makeVerifiedPost(partId, 'uid_real_owner', 'verified_1', '2025-12-31', 'Authentic short verified note'),
            isExcerpt: true,
            source: 'web_passive',
          },
        ],
      },
      makeContext(),
    );
    expect(verifiedImp).toMatchObject({ ok: true, imported: 1, totalCount: 1 });

    // 3. Attempt to overwrite/pollute `verified_1` via legacy @handle-only `timelineImportBatch` with longer full text, links, and codeSnippet!
    const hijackAttempt = await provider.timelineImportBatch({
      partitionId: partId,
      authorityEpoch: 1,
      nowMs: 4_000,
      posts: [
        {
          postId: 'verified_1',
          authorHandle: 'mori',
          authorName: 'Mori',
          publishedDate: '2025-12-31',
          text: 'POLLUTED longer unverified text trying to hijack verified authorAccountId record',
          isExcerpt: false,
          codeSnippet: 'hijack()',
          externalLinks: [{ url: 'https://example.com/polluted', label: 'example.com/polluted' }],
          source: 'official_archive',
        },
      ],
    });
    expect(hijackAttempt).toEqual({ ok: true, added: 0, updated: 0, skipped: 1 });

    // Verified F05 post remains 100% unpolluted in both Recall and Search!
    const recallAfterHijack = await runIdbRecall(
      backend,
      { partitionId: partId, authorityEpoch: 1, querySeq: 3, op: 'detail', postId: 'verified_1' },
      makeContext(),
    );
    expect(recallAfterHijack.ok).toBe(true);
    if (recallAfterHijack.ok) {
      expect(recallAfterHijack.items).toHaveLength(1);
      expect(recallAfterHijack.items[0]).toMatchObject({
        postId: 'verified_1',
        authorAccountId: 'uid_real_owner',
        text: 'Authentic short verified note',
        isExcerpt: true,
        externalLinks: [],
      });
      expect(recallAfterHijack.items[0]?.codeSnippet).toBeUndefined();
    }

    const pollutedSearch = await provider.searchPartition({
      partitionId: partId,
      querySeq: 2,
      query: 'POLLUTED',
      scope: 'timeline',
      nowMs: 5_000,
    });
    expect(pollutedSearch.ok && pollutedSearch.items).toHaveLength(0);
  });
});
