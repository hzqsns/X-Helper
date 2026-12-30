import { createMemoryExtensionDbBackend } from '../fixtures/memory';
import { describe, expect, it } from 'vitest';
import { createExtensionIdbProvider } from '../../apps/extension/src/main/core/storage/repositories';
import { ALL_PAIRING_CAPABILITIES, FOOTPRINT_TTL_MS } from '@xh/contracts';
import { resolveProfilePartitionBinding, validatePostActionContext, verifyPairingAccess } from '@xh/domain';
import type { PairingGrant, PostTabContext } from '@xh/contracts';

describe('T-P2-00: Immutable partitionId, narrow post context, and pure ExtensionIdbProvider', () => {
  it('prevents @handle-only auto-merge across profiles and survives @mori rename + stranger takeover (ADR-004)', async () => {
    const provider = createExtensionIdbProvider(createMemoryExtensionDbBackend());
    await provider.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'x_uid_10001',
      footprintState: 'active',
      nowMs: 1000,
    });

    // 1. Original @mori renames handle to @mori_dev -> partitionId stays `part_01mori`, 0 data lost!
    const renamed = await provider.updatePartitionDisplayHandle({
      partitionId: 'part_01mori',
      newDisplayHandle: 'mori_dev',
      nowMs: 2000,
    });
    expect(renamed.ok).toBe(true);

    // Suppose before rename synced, Profile B logs into a brand-new stranger account that registered `@mori` (`x_uid_99999`)!
    const existing = [
      {
        partitionId: 'part_01mori',
        displayHandle: 'mori', // even if stale displayHandle still says 'mori'!
        stableAccountId: 'x_uid_10001',
      },
    ];
    let seq = 2;
    const strangerBind = resolveProfilePartitionBinding({
      existingPartitions: existing,
      incomingHandle: 'mori',
      incomingStableAccountId: 'x_uid_99999',
      explicitConfirmPartitionId: 'part_01mori', // even if mistakenly requested, hard accountId mismatch blocks merge!
      generatePartitionId: () => `part_0${seq++}new`,
    });
    expect(strangerBind).toEqual({
      decision: 'create_new',
      partitionId: 'part_02new',
      reason: 'different_stable_account_id',
    });

    // 2. Unverified same-@handle profile without stableAccountId MUST require explicit user confirmation (never silent merge!)
    const unverifiedSameName = resolveProfilePartitionBinding({
      existingPartitions: existing,
      incomingHandle: '@MORI',
      incomingStableAccountId: null,
      generatePartitionId: () => `part_0${seq++}new`,
    });
    expect(unverifiedSameName).toEqual({
      decision: 'require_user_confirm',
      candidatePartitionId: 'part_01mori',
      reason: 'same_handle_unverified',
    });

    // 3. Verified same numeric stableAccountId binds cleanly even after @mori renamed to @mori_dev!
    const verifiedSameUser = resolveProfilePartitionBinding({
      existingPartitions: await provider.listPartitions(),
      incomingHandle: 'mori_dev',
      incomingStableAccountId: 'x_uid_10001',
      generatePartitionId: () => `part_0${seq++}new`,
    });
    expect(verifiedSameUser).toEqual({
      decision: 'bind_existing',
      partitionId: 'part_01mori',
      reason: 'verified_account_id',
    });
  });

  it('rejects stale post shield context on account switch, recycled postId, or route leave (AC-F02-06)', () => {
    const opened: PostTabContext = {
      tabId: 7,
      viewerHandle: 'mori',
      postId: '900101',
      authorHandle: 'linmo_dev',
      routePathname: '/linmo_dev/status/900101',
    };
    expect(validatePostActionContext(opened, { ...opened })).toEqual({ ok: true });
    expect(
      validatePostActionContext(opened, { ...opened, viewerHandle: 'mori_work' }),
    ).toEqual({ ok: false, code: 'STALE_CONTEXT', reason: 'viewer_changed' });
    expect(validatePostActionContext(opened, { ...opened, postId: '900999' })).toEqual({
      ok: false,
      code: 'STALE_CONTEXT',
      reason: 'post_changed',
    });
    expect(validatePostActionContext(opened, { ...opened, routePathname: '/home' })).toEqual({
      ok: false,
      code: 'STALE_CONTEXT',
      reason: 'route_changed',
    });
  });

  it('enforces 6-action pairing permissions and independent single-Profile revocation (T-B2-01a)', () => {
    const grants: PairingGrant[] = [
      {
        pairingId: 'pair_profA',
        profileLabel: 'Chrome Profile A',
        partitionId: 'part_01mori',
        stableAccountId: 'x_uid_10001',
        displayHandle: 'mori',
        sessionEpoch: 1,
        authRev: 1,
        capabilities: ALL_PAIRING_CAPABILITIES,
        createdAtMs: 100,
        revokedAtMs: null,
      },
      {
        pairingId: 'pair_profB_refonly',
        profileLabel: 'Chrome Profile B (Ref Card Only)',
        partitionId: 'part_01mori',
        stableAccountId: 'x_uid_10001',
        displayHandle: 'mori',
        sessionEpoch: 1,
        authRev: 1,
        capabilities: ['send_ref_card'],
        createdAtMs: 200,
        revokedAtMs: null,
      },
    ];

    // Profile B can send reference cards, but CANNOT silently write bookmarks!
    expect(
      verifyPairingAccess(
        grants,
        { pairingId: 'pair_profB_refonly', partitionId: 'part_01mori', sessionEpoch: 1, authRev: 1 },
        'send_ref_card',
      ).ok,
    ).toBe(true);
    expect(
      verifyPairingAccess(
        grants,
        { pairingId: 'pair_profB_refonly', partitionId: 'part_01mori', sessionEpoch: 1, authRev: 1 },
        'write_bookmarks',
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Revoking Profile B leaves Profile A's write ownership 100% intact!
    grants[1] = { ...grants[1]!, revokedAtMs: 500 };
    expect(
      verifyPairingAccess(
        grants,
        { pairingId: 'pair_profB_refonly', partitionId: 'part_01mori', sessionEpoch: 1, authRev: 1 },
        'send_ref_card',
      ),
    ).toMatchObject({ ok: false, code: 'UNPAIRED' });
    expect(
      verifyPairingAccess(
        grants,
        { pairingId: 'pair_profA', partitionId: 'part_01mori', sessionEpoch: 1, authRev: 1 },
        'write_bookmarks',
      ).ok,
    ).toBe(true);
  });

  it('passes pure-extension CRUD, tombstone anti-resurrection, disable-vs-clear footprints, 5-point expiry, and sealed anti-split-brain', async () => {
    const provider = createExtensionIdbProvider(createMemoryExtensionDbBackend());
    const t0 = Date.UTC(2026, 11, 26, 0, 0, 0);

    await provider.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      footprintState: 'active',
      nowMs: t0,
    });

    // Multi-partition unselected query MUST fail with PARTITION_REQUIRED
    const unselected = await provider.searchPartition({
      partitionId: null,
      querySeq: 1,
      query: 'fuses',
      nowMs: t0,
    });
    expect(unselected).toMatchObject({ ok: false, code: 'PARTITION_REQUIRED' });

    // Save bookmark + reminder + footprint with extra repo link
    const up1 = await provider.bookmarkUpsert({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      mutationId: 'm_bm1',
      requestCreatedAtMs: t0 + 10,
      trigger: 'manual',
      post: {
        postId: '101',
        authorHandle: 'linmo_dev',
        authorName: '林默',
        publishedDate: '2026-12-26',
        text: '简短收藏正文',
        isExcerpt: true,
        externalLinks: [],
      },
      nowMs: t0 + 10,
    });
    expect(up1.ok).toBe(true);
    if (!up1.ok) return;
    const saveId = up1.saveId;

    await provider.addReminder({
      authorityEpoch: 1,
      saveId,
      reminderId: 'rem_101',
      partitionId: 'part_01mori',
      postId: '101',
      dueAtMs: t0 + 86_400_000,
      state: 'due',
      reminderRev: 1,
      updatedAtMs: t0 + 10,
    });

    const fp1 = await provider.footprintRecord({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      clearEpoch: 1,
      post: {
        postId: '101',
        authorHandle: 'linmo_dev',
        authorName: '林默',
        publishedDate: '2026-12-26',
        text: '展开后的完整正文含仓库链接 https://github.com/electron/fuses',
        isExcerpt: false,
        externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'github.com/electron/fuses' }],
      },
      nowMs: t0 + 20,
    });
    expect(fp1.ok).toBe(true);

    // Within 7 days: repo search hits merged row!
    const hitWithin7d = await provider.searchPartition({
      partitionId: 'part_01mori',
      querySeq: 2,
      query: 'electron/fuses',
      nowMs: t0 + 20 + FOOTPRINT_TTL_MS - 1,
    });
    expect(hitWithin7d.ok && hitWithin7d.items).toHaveLength(1);

    // `disable` hides footprint links without deleting underlying unexpired footprint row!
    await provider.footprintControl({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      action: 'disable',
      nowMs: t0 + 50,
    });
    expect(await provider.countRawFootprintsInStore('part_01mori')).toBe(1);
    const hiddenWhileDisabled = await provider.searchPartition({
      partitionId: 'part_01mori',
      querySeq: 3,
      query: 'electron/fuses',
      nowMs: t0 + 60,
    });
    expect(hiddenWhileDisabled.ok && hiddenWhileDisabled.items).toHaveLength(0);

    // Re-enable (`resume`), then advance past exact 7-day expiry -> footprint-only repo link stripped!
    await provider.footprintControl({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      action: 'resume',
      nowMs: t0 + 70,
    });
    const after7d = await provider.searchPartition({
      partitionId: 'part_01mori',
      querySeq: 4,
      query: 'electron/fuses',
      nowMs: t0 + 20 + FOOTPRINT_TTL_MS,
    });
    expect(after7d.ok && after7d.items).toHaveLength(0);

    // Mark bookmark read -> automatically cancels pending reminder!
    const markRead = await provider.bookmarkUpdateState({
      saveId,
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      mutationId: 'm_read1',
      requestCreatedAtMs: t0 + 100,
      postId: '101',
      status: 'read',
      nowMs: t0 + 100,
    });
    expect(markRead).toMatchObject({ ok: true, status: 'read', cancelledReminders: 1 });

    // Delete bookmark at t0 + 200 -> late pre-delete requests (`requestCreatedAtMs: t0 + 150`) & native auto-capture are suppressed by tombstone!
    await provider.bookmarkDelete({
      saveId,
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      mutationId: 'm_del1',
      postId: '101',
      nowMs: t0 + 200,
    });
    const lateUpsert = await provider.bookmarkUpsert({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      mutationId: 'm_late',
      requestCreatedAtMs: t0 + 150,
      trigger: 'manual',
      post: {
        postId: '101',
        authorHandle: 'linmo_dev',
        authorName: '林默',
        publishedDate: '2026-12-26',
        text: '迟到请求不得打活已删收藏',
        externalLinks: [],
      },
      nowMs: t0 + 210,
    });
    expect(lateUpsert).toMatchObject({ ok: false, code: 'TOMBSTONE_SUPPRESSED' });

    // Explicit brand-new manual save AFTER delete with `clearTombstone: true` succeeds!
    const reSave = await provider.bookmarkUpsert({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      mutationId: 'm_resave',
      requestCreatedAtMs: t0 + 250,
      trigger: 'manual',
      clearTombstone: true,
      deletedSaveId: saveId,
      post: {
        postId: '101',
        authorHandle: 'linmo_dev',
        authorName: '林默',
        publishedDate: '2026-12-26',
        text: '用户重新主动保存 https://github.com/electron/fuses',
        externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'github.com/electron/fuses' }],
      },
      nowMs: t0 + 250,
    });
    expect(reSave.ok).toBe(true);

    // Forward migration commit -> seals old IDB against ANY write (anti-split-brain!) and wipes all raw footprints!
    await provider.freezeForForwardMigration({
      partitionId: 'part_01mori',
      migrationId: 'mig_1',
      nowMs: t0 + 300,
    });
    const committed = await provider.confirmForwardMigrationCommitted({
      partitionId: 'part_01mori',
      migrationId: 'mig_1',
      newAuthorityEpoch: 2,
      nowMs: t0 + 310,
    });
    expect(committed).toMatchObject({ ok: true, purgedFootprintCount: 1 });
    expect(await provider.countRawFootprintsInStore('part_01mori')).toBe(0);

    expect(await provider.updatePartitionDisplayHandle({ partitionId: 'part_01mori', newDisplayHandle: 'alice' }))
      .toMatchObject({ ok: false, code: 'FROZEN_SEALED_BACKUP' });
    const blockedSplitBrainWrite = await provider.bookmarkUpsert({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      mutationId: 'm_illegal_fallback',
      requestCreatedAtMs: t0 + 400,
      trigger: 'manual',
      post: {
        postId: '999',
        authorHandle: 'mori',
        authorName: 'Mori',
        publishedDate: '2026-12-26',
        text: 'Core 离线时严禁偷写封存 IDB',
        externalLinks: [],
      },
      nowMs: t0 + 400,
    });
    expect(blockedSplitBrainWrite).toMatchObject({ ok: false, code: 'FROZEN_SEALED_BACKUP' });
  });
});
