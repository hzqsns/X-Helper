import { describe, expect, it } from 'vitest';
import type { AuthorityLedgerRecord, PairingGrant } from '@xh/contracts';
import {
  applyInsightsClear,
  applyInsightsSetEnabled,
  authorizeInsightsOperation,
  canCleanSourceInsightsAfterMigration,
  createInsightsPartitionState,
  INSIGHTS_FORMAT_VERSION,
  INSIGHTS_GRANT_FORMAT_VERSION,
  INSIGHTS_MIGRATION_PROTOCOL_VERSION,
  negotiateInsightsMigrationPreflight,
  reconcileInsightsAdminMutation,
  resolveApprovedInsightsScope,
  resolveEffectivePairingInsightsScope,
  resolveInsightsMigrationCommit,
  revokeOrDowngradeProfileInsightsGrant,
  updatePairingCapabilitiesWithoutAutoUpgrade,
  validateInsightsAdminReceipt,
  validateInsightsMigrationPayload,
  validateInsightsPartitionDailyBucket,
  verifyInsightsPartitionBinding,
} from '@xh/domain';
import type {
  InsightsMigrationSessionDescriptor,
  InsightsPairingGrantRecord,
  InsightsPartitionDailyBucket,
} from '@xh/domain';

function makeLedger(overrides: Partial<AuthorityLedgerRecord> = {}): AuthorityLedgerRecord {
  return {
    partitionId: 'part_01alice',
    displayHandle: 'alice',
    displayName: 'Alice',
    stableAccountId: 'acct_alice_01',
    mode: 'SHARED_SQLITE',
    authorityEpoch: 2,
    activeMigrationId: null,
    migrationPhase: 'IDLE',
    footprintState: 'off',
    dailyDigestEnabled: true,
    clearEpoch: 1,
    footprintMutationRev: 0,
    updatedAtMs: Date.UTC(2026, 11, 30, 6, 0, 0),
    ...overrides,
  };
}

function makePairingGrant(overrides: Partial<PairingGrant> = {}): PairingGrant {
  return {
    pairingId: 'pair_01',
    profileLabel: 'Profile A',
    partitionId: 'part_01alice',
    stableAccountId: 'acct_alice_01',
    displayHandle: 'alice',
    sessionEpoch: 2,
    authRev: 1,
    capabilities: ['read_search'],
    createdAtMs: Date.UTC(2026, 11, 20, 0, 0, 0),
    revokedAtMs: null,
    ...overrides,
  };
}

describe('F08 partition binding, six-capability × insights scope auth, rev-guarded toggle/clear, single-slot receipt & migration rules', () => {
  it('verifies F08-01 & AC-F08-04 binding start-point, stableAccountId conflict, handle-only session expiry, and A -> B -> A stale rejection', () => {
    // Unbound filtering-only user -> UNBOUND_PARTITION (zero persistence)
    expect(
      verifyInsightsPartitionBinding(
        {
          partitionId: null,
          partitionDisplayHandle: 'mori',
          partitionStableAccountId: null,
          userConfirmedBinding: false,
          currentContextVersion: 1,
        },
        {
          requestedPartitionId: 'part_01mori',
          contextVersion: 1,
          viewerHandle: 'mori',
        },
      ),
    ).toMatchObject({ ok: false, code: 'UNBOUND_PARTITION' });

    // Renamed @mori collision: same @mori handle, different verified stableAccountId -> ACCOUNT_ID_CONFLICT
    expect(
      verifyInsightsPartitionBinding(
        {
          partitionId: 'part_01mori',
          partitionDisplayHandle: 'mori',
          partitionStableAccountId: 'acct_original_100',
          userConfirmedBinding: true,
          currentContextVersion: 1,
        },
        {
          requestedPartitionId: 'part_01mori',
          contextVersion: 1,
          viewerHandle: 'mori',
          stableAccountId: 'acct_new_owner_999',
        },
      ),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_ID_CONFLICT' });

    // A (v1) -> B (v2) -> A (v3): late batch from first A (contextVersion: 1) MUST be rejected!
    const reboundASnapshot = {
      partitionId: 'part_01alice',
      partitionDisplayHandle: 'alice',
      partitionStableAccountId: 'acct_alice_01',
      userConfirmedBinding: true,
      currentContextVersion: 3,
    };
    expect(
      verifyInsightsPartitionBinding(reboundASnapshot, {
        requestedPartitionId: 'part_01alice',
        contextVersion: 1,
        stableAccountId: 'acct_alice_01',
      }),
    ).toMatchObject({ ok: false, code: 'STALE_CONTEXT_VERSION' });

    expect(
      verifyInsightsPartitionBinding(reboundASnapshot, {
        requestedPartitionId: 'part_01alice',
        contextVersion: 3,
        stableAccountId: 'acct_alice_01',
      }),
    ).toEqual({
      ok: true,
      partitionId: 'part_01alice',
      continuity: 'verified_stable_account_id',
    });

    // Handle-only session requires explicit session/tab/document confirmation and expires on reload/tab-close/uncertainty
    const handleBinding = {
      partitionId: 'part_02mori',
      partitionDisplayHandle: '@Mori',
      partitionStableAccountId: null,
      userConfirmedBinding: true,
      currentContextVersion: 2,
      handleSessionConfirmed: true,
      confirmedSessionId: 'sw_sess_1',
      confirmedTabId: 42,
      confirmedDocumentId: 'doc_1',
    };
    expect(
      verifyInsightsPartitionBinding(handleBinding, {
        requestedPartitionId: 'part_02mori',
        contextVersion: 2,
        viewerHandle: 'mori',
        sessionId: 'sw_sess_1',
        tabId: 42,
        documentId: 'doc_1',
      }),
    ).toEqual({
      ok: true,
      partitionId: 'part_02mori',
      continuity: 'ephemeral_handle_session',
    });

    // Reloaded documentId -> HANDLE_SESSION_EXPIRED
    expect(
      verifyInsightsPartitionBinding(handleBinding, {
        requestedPartitionId: 'part_02mori',
        contextVersion: 2,
        viewerHandle: 'mori',
        sessionId: 'sw_sess_1',
        tabId: 42,
        documentId: 'doc_2_reloaded',
      }),
    ).toMatchObject({ ok: false, code: 'HANDLE_SESSION_EXPIRED' });

    // Identity uncertain -> IDENTITY_UNCERTAIN
    expect(
      verifyInsightsPartitionBinding(handleBinding, {
        requestedPartitionId: 'part_02mori',
        contextVersion: 2,
        viewerHandle: 'mori',
        identityUncertain: true,
        sessionId: 'sw_sess_1',
        tabId: 42,
        documentId: 'doc_1',
      }),
    ).toMatchObject({ ok: false, code: 'IDENTITY_UNCERTAIN' });

    // Cross-check against authoritative ledger blocks spoofed/erased stableAccountId, spoofed handle, stale batchContextVersion, and extra text
    const aliceLedger = makeLedger({
      partitionId: 'part_01alice',
      displayHandle: 'alice',
      stableAccountId: 'acct_alice_01',
    });
    expect(
      verifyInsightsPartitionBinding(
        {
          partitionId: 'part_01alice',
          partitionDisplayHandle: 'alice',
          partitionStableAccountId: 'acct_forged_other',
          userConfirmedBinding: true,
          currentContextVersion: 3,
        },
        {
          requestedPartitionId: 'part_01alice',
          contextVersion: 3,
          stableAccountId: 'acct_forged_other',
        },
        { ledger: aliceLedger },
      ),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_ID_CONFLICT' });

    expect(
      verifyInsightsPartitionBinding(
        reboundASnapshot,
        {
          requestedPartitionId: 'part_01alice',
          contextVersion: 3,
          stableAccountId: 'acct_alice_01',
        },
        { ledger: aliceLedger, batchContextVersion: 1 },
      ),
    ).toMatchObject({ ok: false, code: 'STALE_CONTEXT_VERSION' });

    expect(
      verifyInsightsPartitionBinding(
        reboundASnapshot,
        Object.assign(
          {
            requestedPartitionId: 'part_01alice',
            contextVersion: 3,
            stableAccountId: 'acct_alice_01',
          },
          { text: 'forbidden' },
        ),
        { ledger: aliceLedger },
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN_CONTENT_FIELD', offendingKey: 'text' });
  });

  it('verifies F08-04 & AC-F08-04 six-capability × insights scope matrix, default unchecked, no auto-upgrade, and single-profile revocation', () => {
    // Unchecked default & send_ref_card-only profile always yield 'none'
    expect(
      resolveApprovedInsightsScope({
        capabilities: ['read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
        userCheckedShareOption: false,
        requestedScope: 'participate',
        trustedUiConfirmedScope: 'participate',
      }),
    ).toBe('none');
    expect(
      resolveApprovedInsightsScope({
        capabilities: ['send_ref_card'],
        userCheckedShareOption: true,
        requestedScope: 'participate',
        trustedUiConfirmedScope: 'participate',
      }),
    ).toBe('none');
    // Trusted UI narrows 'participate' -> 'view', never widens 'view' -> 'participate'
    expect(
      resolveApprovedInsightsScope({
        capabilities: ['read_search'],
        userCheckedShareOption: true,
        requestedScope: 'participate',
        trustedUiConfirmedScope: 'view',
      }),
    ).toBe('view');
    expect(
      resolveApprovedInsightsScope({
        capabilities: ['read_search'],
        userCheckedShareOption: true,
        requestedScope: 'view',
        trustedUiConfirmedScope: 'participate',
      }),
    ).toBe('view');

    // Legacy / unknown grant format version resolves to 'none'
    const legacyGrant: InsightsPairingGrantRecord = {
      grant: makePairingGrant({ capabilities: ['read_search', 'manage_settings'] }),
      insightsScope: 'participate',
    };
    expect(resolveEffectivePairingInsightsScope(legacyGrant)).toBe('none');

    // Adding business capabilities NEVER auto-upgrades 'view' to 'participate'
    const viewRecord: InsightsPairingGrantRecord = {
      grant: makePairingGrant({ pairingId: 'pair_view', capabilities: ['read_search'] }),
      insightsScope: 'view',
      insightsAuthRev: 1,
      grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
    };
    const upgradedBiz = updatePairingCapabilitiesWithoutAutoUpgrade(
      viewRecord,
      ['read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
      2,
    );
    expect(resolveEffectivePairingInsightsScope(upgradedBiz)).toBe('view');

    // Profile matrix: send-only, view-only, participate+read_search+write_bookmarks (no manage_settings), participate+manage_settings (no import_delete), full participate
    const sendOnlyRec: InsightsPairingGrantRecord = {
      grant: makePairingGrant({ pairingId: 'p_send', capabilities: ['send_ref_card'] }),
      insightsScope: 'participate',
      insightsAuthRev: 1,
      grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
    };
    const viewOnlyRec: InsightsPairingGrantRecord = {
      grant: makePairingGrant({
        pairingId: 'p_view',
        capabilities: ['read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
      }),
      insightsScope: 'view',
      insightsAuthRev: 1,
      grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
    };
    const partNoManageRec: InsightsPairingGrantRecord = {
      grant: makePairingGrant({
        pairingId: 'p_part_rw',
        capabilities: ['read_search', 'write_bookmarks'],
      }),
      insightsScope: 'participate',
      insightsAuthRev: 1,
      grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
    };
    const partManageNoDeleteRec: InsightsPairingGrantRecord = {
      grant: makePairingGrant({
        pairingId: 'p_part_mgr',
        capabilities: ['read_search', 'manage_settings'],
      }),
      insightsScope: 'participate',
      insightsAuthRev: 1,
      grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
    };
    const partFullRec: InsightsPairingGrantRecord = {
      grant: makePairingGrant({
        pairingId: 'p_part_full',
        capabilities: ['read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
      }),
      insightsScope: 'participate',
      insightsAuthRev: 1,
      grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
    };
    const allGrants = [
      sendOnlyRec,
      viewOnlyRec,
      partNoManageRec,
      partManageNoDeleteRec,
      partFullRec,
    ];

    const actorFor = (
      pairingId: string,
      hostRole:
        | 'workbench'
        | 'extension_feed'
        | 'authority_tx'
        | 'migration_coordinator'
        | 'popup'
        | 'reference_window',
      grants = allGrants,
    ) => ({
      kind: 'paired_profile' as const,
      hostRole,
      grants,
      token: {
        pairingId,
        partitionId: 'part_01alice',
        sessionEpoch: 2,
        authRev: 1,
      },
      expectedInsightsAuthRev: 1,
    });

    // send-only cannot view or accumulate
    expect(authorizeInsightsOperation(actorFor('p_send', 'workbench'), 'view_summary').ok).toBe(
      false,
    );

    // view-only CAN view_summary in workbench, CANNOT accumulate, toggle, or clear
    expect(authorizeInsightsOperation(actorFor('p_view', 'workbench'), 'view_summary').ok).toBe(
      true,
    );
    expect(authorizeInsightsOperation(actorFor('p_view', 'popup'), 'view_summary').ok).toBe(false);
    expect(
      authorizeInsightsOperation(actorFor('p_view', 'extension_feed'), 'accumulate_surface').ok,
    ).toBe(false);
    expect(authorizeInsightsOperation(actorFor('p_view', 'workbench'), 'set_enabled').ok).toBe(
      false,
    );

    // participate + read_search + write_bookmarks (no manage_settings) CAN accumulate surface & bookmark business, CANNOT toggle or clear
    expect(
      authorizeInsightsOperation(actorFor('p_part_rw', 'extension_feed'), 'accumulate_surface').ok,
    ).toBe(true);
    expect(
      authorizeInsightsOperation(actorFor('p_part_rw', 'authority_tx'), 'accumulate_business', {
        requiredBusinessCapability: 'write_bookmarks',
      }).ok,
    ).toBe(true);
    expect(authorizeInsightsOperation(actorFor('p_part_rw', 'workbench'), 'set_enabled').ok).toBe(
      false,
    );

    // participate + manage_settings (no import_delete) CAN set_enabled, CANNOT clear_history
    expect(
      authorizeInsightsOperation(actorFor('p_part_mgr', 'workbench'), 'set_enabled').ok,
    ).toBe(true);
    expect(
      authorizeInsightsOperation(actorFor('p_part_mgr', 'workbench'), 'clear_history', {
        userConfirmed: true,
      }).ok,
    ).toBe(false);

    // full participate requires explicit userConfirmed: true for clear_history, and NEVER gets device-level storage
    expect(
      authorizeInsightsOperation(actorFor('p_part_full', 'workbench'), 'clear_history', {
        userConfirmed: false,
      }),
    ).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED' });
    expect(
      authorizeInsightsOperation(actorFor('p_part_full', 'workbench'), 'clear_history', {
        userConfirmed: true,
      }).ok,
    ).toBe(true);
    expect(
      authorizeInsightsOperation(actorFor('p_part_full', 'workbench'), 'view_device_storage').ok,
    ).toBe(false);

    // Single-profile revocation invalidates p_part_full's in-flight token while keeping p_part_rw valid
    const afterRevoke = revokeOrDowngradeProfileInsightsGrant({
      grants: allGrants,
      targetPairingId: 'p_part_full',
      action: { type: 'revoke_pairing', revokedAtMs: Date.UTC(2026, 11, 30, 8, 0, 0) },
    });
    expect(
      authorizeInsightsOperation(actorFor('p_part_full', 'workbench', [...afterRevoke]), 'view_summary'),
    ).toMatchObject({ ok: false, code: 'UNPAIRED' });
    expect(
      authorizeInsightsOperation(
        actorFor('p_part_rw', 'extension_feed', [...afterRevoke]),
        'accumulate_surface',
      ).ok,
    ).toBe(true);

    // Cross-role & cross-mode checks in authorizeInsightsOperation
    expect(
      authorizeInsightsOperation(
        { kind: 'local_trusted', hostRole: 'workbench' },
        'accumulate_surface',
        { expectedMode: 'SHARED_SQLITE', surfaceSource: 'extension_feed' },
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(
      authorizeInsightsOperation(
        { kind: 'local_trusted', hostRole: 'extension_feed' },
        'accumulate_surface',
        { expectedMode: 'SHARED_SQLITE', surfaceSource: 'desktop_palette' },
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(
      authorizeInsightsOperation(
        { kind: 'local_trusted', hostRole: 'extension_feed' },
        'accumulate_surface',
        { expectedMode: 'SHARED_SQLITE', surfaceSource: 'extension_feed' },
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(
      authorizeInsightsOperation(actorFor('p_part_rw', 'workbench'), 'accumulate_surface', {
        expectedMode: 'SHARED_SQLITE',
        surfaceSource: 'desktop_workbench',
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(
      authorizeInsightsOperation(actorFor('p_part_rw', 'extension_feed'), 'accumulate_surface', {
        expectedMode: 'EXT_IDB',
        surfaceSource: 'extension_feed',
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(
      authorizeInsightsOperation(actorFor('p_part_rw', 'extension_feed'), 'accumulate_surface', {
        expectedMode: 'SHARED_SQLITE',
        surfaceSource: 'extension_feed',
        ledgerStableAccountId: 'acct_different_owner',
      }),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_ID_CONFLICT' });
  });

  it('verifies F08-05 & AC-F08-05 single-slot admin receipt privacy, rev concurrency, mid-day degradation, clear replay safety, and reconciliation', () => {
    // Rejects bookmark-shaped receipts containing postId, saveId, or timestamp
    expect(
      validateInsightsAdminReceipt({
        mutationId: 'mut_1',
        operation: 'clear',
        resultingRev: 2,
        postId: 'post_123',
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN_CONTENT_FIELD' });
    expect(
      validateInsightsAdminReceipt({
        mutationId: 'mut_1',
        operation: 'clear',
        resultingRev: 2,
        updatedAtMs: 1_700_000_000_000,
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN_CONTENT_FIELD' });

    const ledger = makeLedger();
    const initRes = createInsightsPartitionState({
      partitionId: 'part_01alice',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    });
    expect(initRes.ok).toBe(true);
    if (!initRes.ok) return;

    const nowMs = Date.UTC(2026, 11, 30, 6, 0, 0); // 2026-12-30 in Asia/Shanghai
    const localWorkbench = { kind: 'local_trusted' as const, hostRole: 'workbench' as const };
    const initialBuckets: InsightsPartitionDailyBucket[] = [
      {
        partitionId: 'part_01alice',
        localDate: '2026-12-30',
        groupCoverage: { feed: 'observed' },
        counts: { masked_posts_count: 5 },
      },
      {
        partitionId: 'part_02mori',
        localDate: '2026-12-30',
        groupCoverage: { feed: 'observed' },
        counts: { masked_posts_count: 9 },
      },
    ];

    // Same-value setEnabled(true) is a no-op without bumping rev
    const noopRes = applyInsightsSetEnabled({
      ledger,
      expectedMode: 'SHARED_SQLITE',
      state: initRes.state,
      buckets: initialBuckets,
      actor: localWorkbench,
      partitionId: 'part_01alice',
      authorityEpoch: 2,
      expectedInsightsRev: 1,
      enabled: true,
      mutationId: 'mut_noop',
      nowMs,
    });
    expect(noopRes.ok && noopRes.unchanged && noopRes.state.insightsRev === 1).toBe(true);

    // Pausing mid-day bumps rev 1 -> 2, preserves count 5, and marks today's feed coverage 'partial' (sibling partition untouched!)
    const pauseRes = applyInsightsSetEnabled({
      ledger,
      expectedMode: 'SHARED_SQLITE',
      state: initRes.state,
      buckets: initialBuckets,
      actor: localWorkbench,
      partitionId: 'part_01alice',
      authorityEpoch: 2,
      expectedInsightsRev: 1,
      enabled: false,
      mutationId: 'mut_pause_1',
      nowMs,
    });
    expect(pauseRes.ok).toBe(true);
    if (!pauseRes.ok) return;
    expect(pauseRes.state.insightsRev).toBe(2);
    expect(pauseRes.state.insightsEnabled).toBe(false);
    expect(pauseRes.buckets[0]).toEqual({
      partitionId: 'part_01alice',
      localDate: '2026-12-30',
      groupCoverage: { feed: 'partial' },
      counts: { masked_posts_count: 5 },
    });
    expect(pauseRes.buckets[1]).toEqual(initialBuckets[1]);

    // Exact replay of mut_pause_1 returns replayed: true; same mutationId with different params -> MUTATION_ID_CONFLICT
    const replayPause = applyInsightsSetEnabled({
      ledger,
      expectedMode: 'SHARED_SQLITE',
      state: pauseRes.state,
      buckets: pauseRes.buckets,
      actor: localWorkbench,
      partitionId: 'part_01alice',
      authorityEpoch: 2,
      expectedInsightsRev: 1,
      enabled: false,
      mutationId: 'mut_pause_1',
      nowMs,
    });
    expect(replayPause.ok && replayPause.replayed).toBe(true);

    expect(
      applyInsightsSetEnabled({
        ledger,
        expectedMode: 'SHARED_SQLITE',
        state: pauseRes.state,
        buckets: pauseRes.buckets,
        actor: localWorkbench,
        partitionId: 'part_01alice',
        authorityEpoch: 2,
        expectedInsightsRev: 1,
        enabled: true, // different target!
        mutationId: 'mut_pause_1',
        nowMs,
      }),
    ).toMatchObject({ ok: false, code: 'MUTATION_ID_CONFLICT' });

    // Concurrent clear submitted at stale expectedInsightsRev: 1 fails with INSIGHTS_REV_CONFLICT & outcomeUnconfirmed: true
    expect(
      applyInsightsClear({
        ledger,
        expectedMode: 'SHARED_SQLITE',
        state: pauseRes.state,
        buckets: pauseRes.buckets,
        actor: localWorkbench,
        partitionId: 'part_01alice',
        authorityEpoch: 2,
        expectedInsightsRev: 1,
        mutationId: 'mut_concurrent_clear',
        userConfirmed: true,
      }),
    ).toMatchObject({
      ok: false,
      code: 'INSIGHTS_REV_CONFLICT',
      outcomeUnconfirmed: true,
      currentInsightsRev: 2,
      currentInsightsEnabled: false,
    });

    // Clear at rev 2 -> rev 3 deletes ONLY part_01alice buckets, preserves insightsEnabled: false and part_02mori buckets
    const clearRes = applyInsightsClear({
      ledger,
      expectedMode: 'SHARED_SQLITE',
      state: pauseRes.state,
      buckets: pauseRes.buckets,
      actor: localWorkbench,
      partitionId: 'part_01alice',
      authorityEpoch: 2,
      expectedInsightsRev: 2,
      mutationId: 'mut_clear_2',
      userConfirmed: true,
    });
    expect(clearRes.ok).toBe(true);
    if (!clearRes.ok) return;
    expect(clearRes.state.insightsRev).toBe(3);
    expect(clearRes.state.insightsEnabled).toBe(false);
    expect(clearRes.buckets).toEqual([initialBuckets[1]]);

    // Read-only reconciliation after lost clear ack confirms 'confirmed_applied'
    expect(
      reconcileInsightsAdminMutation({
        ledger,
        state: clearRes.state,
        query: {
          partitionId: 'part_01alice',
          expectedAuthorityEpoch: 2,
          expectedInsightsRev: 2,
          mutationId: 'mut_clear_2',
          operation: 'clear',
        },
      }),
    ).toEqual({
      status: 'confirmed_applied',
      currentAuthorityEpoch: 2,
      currentInsightsRev: 3,
      currentInsightsEnabled: false,
    });

    // If a new bucket was recorded at rev 3 and an old duplicate clear (mut_clear_2, expectedRev 2) is replayed,
    // replay returns idempotently WITHOUT deleting the new rev-3 bucket!
    const bucketsWithNewPostClear: InsightsPartitionDailyBucket[] = [
      ...clearRes.buckets,
      {
        partitionId: 'part_01alice',
        localDate: '2026-12-30',
        groupCoverage: { feed: 'observed' },
        counts: { masked_posts_count: 1 },
      },
    ];
    const replayedClear = applyInsightsClear({
      ledger,
      expectedMode: 'SHARED_SQLITE',
      state: clearRes.state,
      buckets: bucketsWithNewPostClear,
      actor: localWorkbench,
      partitionId: 'part_01alice',
      authorityEpoch: 2,
      expectedInsightsRev: 2,
      mutationId: 'mut_clear_2',
      userConfirmed: true,
    });
    expect(replayedClear.ok && replayedClear.replayed).toBe(true);
    if (replayedClear.ok) {
      expect(replayedClear.buckets).toHaveLength(2);
    }
  });

  it('verifies AC-F08-06 & §5.2 bidirectional migration preflight, payload guard, [3,5] paused round-trip, business-only target, active shared target (11 vs 8), and source cleanup gate', () => {
    const coordinatorActor = {
      kind: 'local_trusted' as const,
      hostRole: 'migration_coordinator' as const,
    };

    // Old peer without explicit preflight capability is blocked before freezing
    expect(
      negotiateInsightsMigrationPreflight({
        direction: 'forward',
        includeInsights: true,
        targetHasActiveAuthority: false,
        initiatorProtocolVersions: [INSIGHTS_MIGRATION_PROTOCOL_VERSION],
        responderProtocolVersions: null,
        initiatorFormatVersions: [INSIGHTS_FORMAT_VERSION],
        responderFormatVersions: null,
        actor: coordinatorActor,
        partitionId: 'part_01alice',
        dualEndPreviewConfirmed: true,
        sourceHasStoredInsights: true,
        localSourceDisposalConfirmed: false,
      }),
    ).toMatchObject({ ok: false, code: 'PREFLIGHT_INCOMPATIBLE' });

    // Business-only migration when source has 60 days of insights requires explicit local disposal confirmation
    expect(
      negotiateInsightsMigrationPreflight({
        direction: 'forward',
        includeInsights: false,
        targetHasActiveAuthority: false,
        initiatorProtocolVersions: [INSIGHTS_MIGRATION_PROTOCOL_VERSION],
        responderProtocolVersions: [INSIGHTS_MIGRATION_PROTOCOL_VERSION],
        initiatorFormatVersions: [INSIGHTS_FORMAT_VERSION],
        responderFormatVersions: [INSIGHTS_FORMAT_VERSION],
        actor: coordinatorActor,
        partitionId: 'part_01alice',
        dualEndPreviewConfirmed: true,
        sourceHasStoredInsights: true,
        localSourceDisposalConfirmed: false,
      }),
    ).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED' });

    // Active shared store still serving another Profile cannot be treated as disposable source
    expect(
      negotiateInsightsMigrationPreflight({
        direction: 'reverse',
        includeInsights: false,
        targetHasActiveAuthority: false,
        initiatorProtocolVersions: [INSIGHTS_MIGRATION_PROTOCOL_VERSION],
        responderProtocolVersions: [INSIGHTS_MIGRATION_PROTOCOL_VERSION],
        initiatorFormatVersions: [INSIGHTS_FORMAT_VERSION],
        responderFormatVersions: [INSIGHTS_FORMAT_VERSION],
        actor: coordinatorActor,
        partitionId: 'part_01alice',
        dualEndPreviewConfirmed: true,
        sourceHasStoredInsights: true,
        localSourceDisposalConfirmed: true,
        sourceServesOtherActiveProfiles: true,
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // AC-F08-06: preset [3, 5] buckets while paused (insightsEnabled: false), validate & commit forward -> sum 8 conserved & stays paused
    const sessionInclude: InsightsMigrationSessionDescriptor = {
      migrationId: 'mig_fwd_01',
      protocolVersion: INSIGHTS_MIGRATION_PROTOCOL_VERSION,
      direction: 'forward',
      formatVersion: INSIGHTS_FORMAT_VERSION,
      includeInsights: true,
      targetHasActiveAuthority: false,
      pairingId: 'pair_01',
      partitionId: 'part_01alice',
      authRev: 1,
      insightsAuthRev: 1,
      fromEpoch: 1,
    };
    const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
    const rawSnapshot = {
      formatVersion: INSIGHTS_FORMAT_VERSION,
      settings: {
        insightsEnabled: false,
        insightsRev: 4,
        insightsTimeZone: 'Asia/Shanghai',
      },
      buckets: [
        {
          partitionId: 'part_01alice',
          localDate: '2026-12-29',
          groupCoverage: { feed: 'observed' },
          counts: { masked_posts_count: 3 },
        },
        {
          partitionId: 'part_01alice',
          localDate: '2026-12-30',
          groupCoverage: { feed: 'observed' },
          counts: { masked_posts_count: 5 },
        },
      ],
    };

    const payloadRes = validateInsightsMigrationPayload({
      session: sessionInclude,
      receivedSession: sessionInclude,
      insightsPayload: rawSnapshot,
      nowMs,
    });
    expect(payloadRes.ok).toBe(true);
    if (!payloadRes.ok) return;

    const commitInclude = resolveInsightsMigrationCommit({
      session: sessionInclude,
      validatedPayload: payloadRes.payload,
      existingTargetState: null,
      allTargetBuckets: [],
      targetLocalTimeZone: 'UTC',
    });
    expect(commitInclude.ok).toBe(true);
    if (commitInclude.ok) {
      expect(commitInclude.state.insightsEnabled).toBe(false);
      expect(commitInclude.state.insightsRev).toBe(4);
      expect(commitInclude.state.insightsTimeZone).toBe('Asia/Shanghai');
      expect(commitInclude.state.lastAdminReceipt).toBeNull();
      const total = commitInclude.buckets.reduce(
        (sum, b) => sum + (b.counts.masked_posts_count ?? 0),
        0,
      );
      expect(total).toBe(8);
    }

    // Smuggling lastAdminReceipt or smuggling insights when includeInsights: false -> rejected!
    expect(
      validateInsightsMigrationPayload({
        session: sessionInclude,
        receivedSession: sessionInclude,
        insightsPayload: { ...rawSnapshot, lastAdminReceipt: { mutationId: 'm1', operation: 'clear', resultingRev: 4 } },
        nowMs,
      }),
    ).toMatchObject({ ok: false, code: 'MIGRATION_PAYLOAD_MISMATCH' });

    const sessionBizOnly: InsightsMigrationSessionDescriptor = {
      ...sessionInclude,
      migrationId: 'mig_biz_02',
      includeInsights: false,
    };
    expect(
      validateInsightsMigrationPayload({
        session: sessionBizOnly,
        receivedSession: sessionBizOnly,
        insightsPayload: rawSnapshot,
        nowMs,
      }),
    ).toMatchObject({ ok: false, code: 'MIGRATION_PAYLOAD_MISMATCH' });

    // Business-only commit initializes target with empty buckets and insightsEnabled: false
    const commitBizOnly = resolveInsightsMigrationCommit({
      session: sessionBizOnly,
      validatedPayload: null,
      existingTargetState: null,
      allTargetBuckets: [],
      targetLocalTimeZone: 'UTC',
    });
    expect(commitBizOnly.ok).toBe(true);
    if (commitBizOnly.ok) {
      expect(commitBizOnly.state.insightsEnabled).toBe(false);
      expect(commitBizOnly.buckets).toEqual([]);
    }

    // Active shared target has 11; joining source (8) must preserve 11 and target settings unchanged
    const existingSharedState = createInsightsPartitionState({
      partitionId: 'part_01alice',
      timeZone: 'America/New_York',
      enabled: true,
      insightsRev: 7,
    });
    expect(existingSharedState.ok).toBe(true);
    if (!existingSharedState.ok) return;

    const existingSharedBuckets: InsightsPartitionDailyBucket[] = [
      {
        partitionId: 'part_01alice',
        localDate: '2026-12-30',
        groupCoverage: { feed: 'observed' },
        counts: { masked_posts_count: 11 },
      },
    ];
    const joinSession: InsightsMigrationSessionDescriptor = {
      ...sessionBizOnly,
      migrationId: 'mig_join_03',
      targetHasActiveAuthority: true,
    };
    const commitJoin = resolveInsightsMigrationCommit({
      session: joinSession,
      validatedPayload: null,
      existingTargetState: existingSharedState.state,
      allTargetBuckets: existingSharedBuckets,
      targetLocalTimeZone: 'UTC',
    });
    expect(commitJoin).toEqual({
      ok: true,
      state: existingSharedState.state,
      buckets: existingSharedBuckets,
    });

    // Generic `{ ok: true }` receipt is NEVER enough to clean source insights
    expect(
      canCleanSourceInsightsAfterMigration({
        session: sessionInclude,
        sourceServesOtherActiveProfiles: false,
        localDisposalConfirmed: true,
        commitReceipt: { ok: true },
      }),
    ).toBe(false);
    expect(
      canCleanSourceInsightsAfterMigration({
        session: sessionInclude,
        sourceServesOtherActiveProfiles: false,
        localDisposalConfirmed: false,
        commitReceipt: {
          ok: true,
          migrationId: 'mig_fwd_01',
          direction: 'forward',
          partitionId: 'part_01alice',
          fromEpoch: 1,
          toEpoch: 2,
          includeInsightsConfirmed: true,
          formatVersionConfirmed: INSIGHTS_FORMAT_VERSION,
          insightsChecksumVerified: true,
          insightsWriteCommitted: true,
        },
      }),
    ).toBe(true);

    // Bucket shape validator blocks counts in unobserved groups
    expect(
      validateInsightsPartitionDailyBucket({
        partitionId: 'part_01alice',
        localDate: '2026-12-30',
        groupCoverage: { feed: 'unobserved' },
        counts: { masked_posts_count: 1 },
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_BUCKET_SHAPE' });
  });
});
