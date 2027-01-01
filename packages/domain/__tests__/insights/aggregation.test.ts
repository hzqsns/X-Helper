import { describe, expect, it } from 'vitest';
import type { AuthorityLedgerRecord, PairingGrant } from '@xh/contracts';
import {
  accumulateInsightsAuthorityDelta,
  accumulateInsightsAuthorityDeltaIsolated,
  accumulateInsightsSurfaceBatch,
  addCalendarDays,
  createInsightsConnectionSeqState,
  createInsightsPartitionState,
  INSIGHTS_GRANT_FORMAT_VERSION,
  projectInsightsMetricSamples,
  queryPartitionInsightsHistory,
  recordInsightsIsolatedGap,
  resetInsightsConnectionSeq,
} from '@xh/domain';
import type {
  InsightsPairingGrantRecord,
  InsightsPartitionBindingSnapshot,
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

function makeGrant(overrides: Partial<PairingGrant> = {}): PairingGrant {
  return {
    pairingId: 'pair_01',
    profileLabel: 'Profile A',
    partitionId: 'part_01alice',
    stableAccountId: 'acct_alice_01',
    displayHandle: 'alice',
    sessionEpoch: 2,
    authRev: 1,
    capabilities: ['read_search', 'write_bookmarks'],
    createdAtMs: Date.UTC(2026, 11, 20, 0, 0, 0),
    revokedAtMs: null,
    ...overrides,
  };
}

function makeConfirmedBinding(
  overrides: {
    snapshot?: Partial<InsightsPartitionBindingSnapshot>;
    contextVersion?: number;
    stableAccountId?: string | null;
    viewerHandle?: string | null;
    identityUncertain?: boolean;
    sessionId?: string | null;
    tabId?: number | null;
    documentId?: string | null;
  } = {},
) {
  const contextVersion = overrides.contextVersion ?? 1;
  return {
    snapshot: {
      partitionId: 'part_01alice',
      partitionDisplayHandle: 'alice',
      partitionStableAccountId: 'acct_alice_01',
      userConfirmedBinding: true,
      currentContextVersion: contextVersion,
      ...overrides.snapshot,
    },
    live: {
      requestedPartitionId: 'part_01alice',
      contextVersion,
      stableAccountId:
        overrides.stableAccountId !== undefined ? overrides.stableAccountId : 'acct_alice_01',
      viewerHandle: overrides.viewerHandle !== undefined ? overrides.viewerHandle : 'alice',
      ...(overrides.identityUncertain !== undefined
        ? { identityUncertain: overrides.identityUncertain }
        : {}),
      ...(overrides.sessionId !== undefined ? { sessionId: overrides.sessionId } : {}),
      ...(overrides.tabId !== undefined ? { tabId: overrides.tabId } : {}),
      ...(overrides.documentId !== undefined ? { documentId: overrides.documentId } : {}),
    },
  };
}

describe('F08 partition daily bucket historical aggregation, replay protection, isolated degradation & query projection', () => {
  it('enforces per-connection batchSeq replay/order/gap rules, cross-midnight drop, sealed EXT_IDB block, and partition-isolated 90-day pruning', () => {
    const extLedger = makeLedger({ mode: 'EXT_IDB', authorityEpoch: 1 });
    const sharedLedger = makeLedger({ mode: 'SHARED_SQLITE', authorityEpoch: 2 });
    const stateRes = createInsightsPartitionState({
      partitionId: 'part_01alice',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    });
    expect(stateRes.ok).toBe(true);
    if (!stateRes.ok) return;

    const nowMs = Date.UTC(2026, 11, 30, 6, 0, 0); // 2026-12-30 14:00 Asia/Shanghai
    const today = '2026-12-30';
    const actor = { kind: 'local_trusted' as const, hostRole: 'extension_feed' as const };
    const binding = makeConfirmedBinding();

    // Pre-populate an expired 90-day-old bucket on part_01alice AND a bucket on sibling part_02mori
    const startingBuckets: InsightsPartitionDailyBucket[] = [
      {
        partitionId: 'part_01alice',
        localDate: addCalendarDays(today, -90),
        groupCoverage: { feed: 'observed' },
        counts: { masked_posts_count: 99 },
      },
      {
        partitionId: 'part_02mori',
        localDate: addCalendarDays(today, -90),
        groupCoverage: { feed: 'observed' },
        counts: { masked_posts_count: 77 },
      },
    ];

    let seqTracker = createInsightsConnectionSeqState({
      connectionId: 'conn_1',
      source: 'extension_feed',
      partitionId: 'part_01alice',
    });

    // Batch #1 succeeds on EXT_IDB with confirmed binding, prunes ONLY part_01alice's 90d bucket, leaves part_02mori untouched
    const b1 = accumulateInsightsSurfaceBatch({
      ledger: extLedger,
      expectedMode: 'EXT_IDB',
      state: stateRes.state,
      buckets: startingBuckets,
      seqTracker,
      actor,
      binding,
      connectionId: 'conn_1',
      nowMs,
      batch: {
        partitionId: 'part_01alice',
        authorityEpoch: 1,
        expectedInsightsRev: 1,
        contextVersion: 1,
        source: 'extension_feed',
        boundLocalDate: today,
        batchSeq: 1,
        deltas: { masked_posts_count: 14, manual_hides_count: 1, temporary_reveals_count: 3 },
      },
    });
    expect(b1.ok).toBe(true);
    if (!b1.ok) return;
    expect(b1.expiredPrunedCount).toBe(1);
    expect(b1.todayBucket.counts.masked_posts_count).toBe(14);
    expect(b1.todayBucket.groupCoverage.feed).toBe('observed');
    expect(b1.buckets.find(b => b.partitionId === 'part_02mori')?.counts.masked_posts_count).toBe(
      77,
    );
    seqTracker = b1.seqTracker;

    // Duplicate replay of batchSeq: 1 -> DUPLICATE_BATCH_SEQ, counts stay 14!
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: extLedger,
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: b1.buckets,
        seqTracker,
        actor,
        binding,
        connectionId: 'conn_1',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          contextVersion: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 14 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'DUPLICATE_BATCH_SEQ' });

    // Batch #3 skipping #2 -> accepted with sequence gap, degrades feed group coverage to 'partial'!
    const b3 = accumulateInsightsSurfaceBatch({
      ledger: extLedger,
      expectedMode: 'EXT_IDB',
      state: stateRes.state,
      buckets: b1.buckets,
      seqTracker,
      actor,
      binding,
      connectionId: 'conn_1',
      nowMs,
      batch: {
        partitionId: 'part_01alice',
        authorityEpoch: 1,
        expectedInsightsRev: 1,
        contextVersion: 1,
        source: 'extension_feed',
        boundLocalDate: today,
        batchSeq: 3,
        deltas: { masked_posts_count: 14 },
      },
    });
    expect(b3.ok).toBe(true);
    if (!b3.ok) return;
    expect(b3.todayBucket.counts.masked_posts_count).toBe(28);
    expect(b3.todayBucket.groupCoverage.feed).toBe('partial');

    // Out-of-order late batchSeq: 2 -> OUT_OF_ORDER_BATCH_SEQ
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: extLedger,
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: b3.buckets,
        seqTracker: b3.seqTracker,
        actor,
        binding,
        connectionId: 'conn_1',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          contextVersion: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 2,
          deltas: { masked_posts_count: 5 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'OUT_OF_ORDER_BATCH_SEQ' });

    // Connection reset discards old connection numbers and rejects old connectionId
    const newTracker = resetInsightsConnectionSeq({
      newConnectionId: 'conn_2',
      source: 'extension_feed',
      partitionId: 'part_01alice',
    });
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: extLedger,
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: b3.buckets,
        seqTracker: newTracker,
        actor,
        binding,
        connectionId: 'conn_1',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          contextVersion: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 4,
          deltas: { masked_posts_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'STALE_CONNECTION' });

    // Cross-midnight late batch bound to yesterday is dropped without backfilling yesterday or today
    const afterMidnightMs = Date.UTC(2026, 11, 30, 16, 0, 5); // 2026-12-31 00:00:05 Asia/Shanghai
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: extLedger,
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: b3.buckets,
        seqTracker: newTracker,
        actor,
        binding,
        connectionId: 'conn_2',
        nowMs: afterMidnightMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          contextVersion: 1,
          source: 'extension_feed',
          boundLocalDate: '2026-12-30',
          batchSeq: 1,
          deltas: { masked_posts_count: 5 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'STALE_PAST_DAY' });

    // Architecture Redline #7: attempting to write to sealed EXT_IDB after switching to SHARED_SQLITE returns FROZEN_SEALED_BACKUP
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: sharedLedger, // mode === 'SHARED_SQLITE'
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: b3.buckets,
        seqTracker: newTracker,
        actor,
        binding,
        connectionId: 'conn_2',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 2,
          expectedInsightsRev: 1,
          contextVersion: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'FROZEN_SEALED_BACKUP' });

    // Migration freeze blocks writes
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: makeLedger({ mode: 'EXT_IDB', authorityEpoch: 1, migrationPhase: 'FWD_COPY_VERIFY' }),
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: b3.buckets,
        seqTracker: newTracker,
        actor,
        binding,
        connectionId: 'conn_2',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          contextVersion: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'MIGRATION_FROZEN' });
  });

  it('verifies valid bindings, cross-role/cross-mode rejection, unconfirmed web / stale identity rejection, and top-level batch privacy guards (day-actor regressions)', () => {
    const nowMs = Date.UTC(2026, 11, 30, 6, 0, 0);
    const today = '2026-12-30';
    const sharedLedger = makeLedger({ mode: 'SHARED_SQLITE', authorityEpoch: 2 });
    const extLedger = makeLedger({ mode: 'EXT_IDB', authorityEpoch: 1 });
    const handleOnlyExtLedger = makeLedger({
      mode: 'EXT_IDB',
      authorityEpoch: 1,
      stableAccountId: null,
    });
    const stateRes = createInsightsPartitionState({
      partitionId: 'part_01alice',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    });
    expect(stateRes.ok).toBe(true);
    if (!stateRes.ok) return;

    const participateGrant: InsightsPairingGrantRecord = {
      grant: makeGrant({
        pairingId: 'pair_part',
        capabilities: ['read_search', 'send_ref_card'],
      }),
      insightsScope: 'participate',
      insightsAuthRev: 1,
      grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
    };
    const viewOnlyGrant: InsightsPairingGrantRecord = {
      grant: makeGrant({
        pairingId: 'pair_view',
        capabilities: ['read_search', 'send_ref_card'],
      }),
      insightsScope: 'view',
      insightsAuthRev: 1,
      grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
    };
    const tokenPart = {
      pairingId: 'pair_part',
      partitionId: 'part_01alice',
      sessionEpoch: 2,
      authRev: 1,
    };
    const tokenView = {
      pairingId: 'pair_view',
      partitionId: 'part_01alice',
      sessionEpoch: 2,
      authRev: 1,
    };

    // --- A. Positive Cases: Properly bound web feed (EXT_IDB & SHARED_SQLITE paired_profile) + local Desktop surfaces ---
    // 1. EXT_IDB handle-only ephemeral session confirmation succeeds
    const handleBinding = {
      snapshot: {
        partitionId: 'part_01alice',
        partitionDisplayHandle: 'alice',
        partitionStableAccountId: null,
        userConfirmedBinding: true,
        currentContextVersion: 2,
        handleSessionConfirmed: true,
        confirmedSessionId: 'sw_1',
        confirmedTabId: 11,
        confirmedDocumentId: 'doc_11',
      },
      live: {
        requestedPartitionId: 'part_01alice',
        contextVersion: 2,
        viewerHandle: '@Alice',
        sessionId: 'sw_1',
        tabId: 11,
        documentId: 'doc_11',
      },
    };
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: handleOnlyExtLedger,
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'c_ext_h',
          source: 'extension_feed',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'extension_feed' },
        binding: handleBinding,
        connectionId: 'c_ext_h',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          contextVersion: 2,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 3 },
        },
      }).ok,
    ).toBe(true);

    // 2. SHARED_SQLITE paired_profile (participate + read_search) + confirmed stableAccountId binding succeeds
    const sharedFeedOk = accumulateInsightsSurfaceBatch({
      ledger: sharedLedger,
      expectedMode: 'SHARED_SQLITE',
      state: stateRes.state,
      buckets: [],
      seqTracker: createInsightsConnectionSeqState({
        connectionId: 'c_shared_feed',
        source: 'extension_feed',
        partitionId: 'part_01alice',
      }),
      actor: {
        kind: 'paired_profile',
        hostRole: 'extension_feed',
        grants: [participateGrant],
        token: tokenPart,
        expectedInsightsAuthRev: 1,
      },
      binding: makeConfirmedBinding({ contextVersion: 4 }),
      connectionId: 'c_shared_feed',
      nowMs,
      batch: {
        partitionId: 'part_01alice',
        authorityEpoch: 2,
        expectedInsightsRev: 1,
        contextVersion: 4,
        source: 'extension_feed',
        boundLocalDate: today,
        batchSeq: 1,
        deltas: { masked_posts_count: 2 },
      },
    });
    expect(sharedFeedOk.ok).toBe(true);

    // 3. SHARED_SQLITE local Desktop palette & Desktop Main reference (with participating webSender) succeed
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: sharedLedger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'c_desk_pal',
          source: 'desktop_palette',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'palette' },
        connectionId: 'c_desk_pal',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 2,
          expectedInsightsRev: 1,
          source: 'desktop_palette',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { searches_count: 2, empty_searches_count: 1 },
        },
      }).ok,
    ).toBe(true);

    expect(
      accumulateInsightsSurfaceBatch({
        ledger: sharedLedger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'c_desk_ref',
          source: 'desktop_main_reference',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'desktop_main_reference' },
        webSender: {
          grants: [participateGrant],
          token: tokenPart,
          expectedInsightsAuthRev: 1,
        },
        connectionId: 'c_desk_ref',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 2,
          expectedInsightsRev: 1,
          source: 'desktop_main_reference',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { reference_shown_count: 1 },
        },
      }).ok,
    ).toBe(true);

    // --- B. Negative Cases: Exact 4 day-actor.mjs regressions + full cross-role & cross-mode matrix ---
    // 1. workbench reporting extension_feed -> FORBIDDEN
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: sharedLedger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'conn_1',
          source: 'extension_feed',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'workbench' },
        connectionId: 'conn_1',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 2,
          expectedInsightsRev: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 2. extension_feed without binding -> UNBOUND_PARTITION (on both SHARED_SQLITE and EXT_IDB!)
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: sharedLedger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'conn_1',
          source: 'extension_feed',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'extension_feed' },
        connectionId: 'conn_1',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 2,
          expectedInsightsRev: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'UNBOUND_PARTITION' });

    expect(
      accumulateInsightsSurfaceBatch({
        ledger: extLedger,
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'conn_1',
          source: 'extension_feed',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'extension_feed' },
        connectionId: 'conn_1',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'UNBOUND_PARTITION' });

    // 3. SHARED_SQLITE local_trusted claiming extension_feed EVEN WITH valid binding -> FORBIDDEN (must be paired_profile with participate!)
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: sharedLedger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'conn_1',
          source: 'extension_feed',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'extension_feed' },
        binding: makeConfirmedBinding(),
        connectionId: 'conn_1',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 2,
          expectedInsightsRev: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 4. extension_feed reporting desktop_palette, palette reporting desktop_workbench, paired_profile reporting desktop_workbench, EXT_IDB reporting desktop_palette, view-only webSender -> all FORBIDDEN
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: sharedLedger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'conn_1',
          source: 'desktop_palette',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'extension_feed' },
        connectionId: 'conn_1',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 2,
          expectedInsightsRev: 1,
          source: 'desktop_palette',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { searches_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    expect(
      accumulateInsightsSurfaceBatch({
        ledger: sharedLedger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'conn_pal_wb',
          source: 'desktop_workbench',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'palette' },
        connectionId: 'conn_pal_wb',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 2,
          expectedInsightsRev: 1,
          source: 'desktop_workbench',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { searches_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    expect(
      accumulateInsightsSurfaceBatch({
        ledger: sharedLedger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'conn_pair_desk',
          source: 'desktop_workbench',
          partitionId: 'part_01alice',
        }),
        actor: {
          kind: 'paired_profile',
          hostRole: 'workbench',
          grants: [participateGrant],
          token: tokenPart,
          expectedInsightsAuthRev: 1,
        },
        connectionId: 'conn_pair_desk',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 2,
          expectedInsightsRev: 1,
          source: 'desktop_workbench',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { searches_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    expect(
      accumulateInsightsSurfaceBatch({
        ledger: extLedger,
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'conn_ext_desk',
          source: 'desktop_workbench',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'workbench' },
        connectionId: 'conn_ext_desk',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          source: 'desktop_workbench',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { searches_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    expect(
      accumulateInsightsSurfaceBatch({
        ledger: sharedLedger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'c_desk_ref_view',
          source: 'desktop_main_reference',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'desktop_main_reference' },
        webSender: {
          grants: [viewOnlyGrant],
          token: tokenView,
          expectedInsightsAuthRev: 1,
        },
        connectionId: 'c_desk_ref_view',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 2,
          expectedInsightsRev: 1,
          source: 'desktop_main_reference',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { reference_shown_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // --- C. Negative Cases: Stale identity (A -> B -> A), spoofed ledger accountId, expired handle session ---
    // Stale batch.contextVersion: 1 after A(1) -> B(2) -> A(3)
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: extLedger,
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'c_stale_batch',
          source: 'extension_feed',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'extension_feed' },
        binding: makeConfirmedBinding({ contextVersion: 3 }),
        connectionId: 'c_stale_batch',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          contextVersion: 1, // stale batch from first A!
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'STALE_CONTEXT_VERSION' });

    // Spoofed snapshot trying to null out or alter ledger.stableAccountId -> ACCOUNT_ID_CONFLICT
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: extLedger, // stableAccountId: 'acct_alice_01'
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'c_spoof_acct',
          source: 'extension_feed',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'extension_feed' },
        binding: makeConfirmedBinding({
          snapshot: { partitionStableAccountId: 'acct_intruder_99' },
          stableAccountId: 'acct_intruder_99',
        }),
        connectionId: 'c_spoof_acct',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_ID_CONFLICT' });

    // Handle-only session after reload (documentId changed) -> HANDLE_SESSION_EXPIRED
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: handleOnlyExtLedger,
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'c_expired_doc',
          source: 'extension_feed',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'extension_feed' },
        binding: {
          ...handleBinding,
          live: { ...handleBinding.live, documentId: 'doc_reloaded_12' },
        },
        connectionId: 'c_expired_doc',
        nowMs,
        batch: {
          partitionId: 'part_01alice',
          authorityEpoch: 1,
          expectedInsightsRev: 1,
          contextVersion: 2,
          source: 'extension_feed',
          boundLocalDate: today,
          batchSeq: 1,
          deltas: { masked_posts_count: 1 },
        },
      }),
    ).toMatchObject({ ok: false, code: 'HANDLE_SESSION_EXPIRED' });

    // --- D. Negative Cases: Batch & input top-level strict key whitelist and privacy guards ---
    for (const [forbiddenKey, forbiddenVal] of [
      ['text', 'forbidden post text'],
      ['postId', '190012345'],
      ['url', 'https://x.com/alice/status/1'],
      ['query', 'secret search'],
      ['authorHandle', '@alice'],
      ['localDate', '2026-12-29'],
      ['timestampMs', nowMs],
      ['deviceId', 'dev_uuid'],
      ['telemetry', { enabled: true }],
    ] as const) {
      expect(
        accumulateInsightsSurfaceBatch({
          ledger: extLedger,
          expectedMode: 'EXT_IDB',
          state: stateRes.state,
          buckets: [],
          seqTracker: createInsightsConnectionSeqState({
            connectionId: 'c_priv',
            source: 'extension_feed',
            partitionId: 'part_01alice',
          }),
          actor: { kind: 'local_trusted', hostRole: 'extension_feed' },
          binding: makeConfirmedBinding(),
          connectionId: 'c_priv',
          nowMs,
          batch: Object.assign(
            {
              partitionId: 'part_01alice',
              authorityEpoch: 1,
              expectedInsightsRev: 1,
              source: 'extension_feed',
              boundLocalDate: today,
              batchSeq: 1,
              deltas: { masked_posts_count: 1 },
            },
            { [forbiddenKey]: forbiddenVal },
          ),
        }),
      ).toMatchObject({
        ok: false,
        code: 'FORBIDDEN_CONTENT_FIELD',
        offendingKey: forbiddenKey,
      });
    }

    // Unknown structural key at batch top-level -> INVALID_PAYLOAD_SHAPE
    expect(
      accumulateInsightsSurfaceBatch({
        ledger: extLedger,
        expectedMode: 'EXT_IDB',
        state: stateRes.state,
        buckets: [],
        seqTracker: createInsightsConnectionSeqState({
          connectionId: 'c_shape',
          source: 'extension_feed',
          partitionId: 'part_01alice',
        }),
        actor: { kind: 'local_trusted', hostRole: 'extension_feed' },
        binding: makeConfirmedBinding(),
        connectionId: 'c_shape',
        nowMs,
        batch: Object.assign(
          {
            partitionId: 'part_01alice',
            authorityEpoch: 1,
            expectedInsightsRev: 1,
            source: 'extension_feed',
            boundLocalDate: today,
            batchSeq: 1,
            deltas: { masked_posts_count: 1 },
          },
          { customTag: 'abc' },
        ),
      }),
    ).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD_SHAPE',
      offendingKey: 'customTag',
    });

    // Top-level input carrying forbidden text on authority accumulate or history query -> FORBIDDEN_CONTENT_FIELD
    expect(
      accumulateInsightsAuthorityDelta(
        Object.assign(
          {
            ledger: sharedLedger,
            expectedMode: 'SHARED_SQLITE' as const,
            state: stateRes.state,
            buckets: [],
            actor: { kind: 'local_trusted' as const, hostRole: 'authority_tx' as const },
            requiredBusinessCapability: 'write_bookmarks' as const,
            partitionId: 'part_01alice',
            authorityEpoch: 2,
            commitNowMs: nowMs,
            deltas: { 'bookmarks_added_count.manual_only': 1 },
          },
          { text: 'forbidden' },
        ),
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN_CONTENT_FIELD', offendingKey: 'text' });
  });

  it('verifies F08-06 & §6.1–6.2 authoritative accumulation: non-participating profile skip, paused-start skip, and sticky partial degradation on isolated stats failure', () => {
    const ledger = makeLedger();
    const stateRes = createInsightsPartitionState({
      partitionId: 'part_01alice',
      timeZone: 'Asia/Shanghai',
      enabled: true,
      insightsRev: 3,
    });
    expect(stateRes.ok).toBe(true);
    if (!stateRes.ok) return;

    const nowMs = Date.UTC(2026, 11, 30, 6, 0, 0);
    const localTxActor = { kind: 'local_trusted' as const, hostRole: 'authority_tx' as const };

    // 1. Paired profile with write_bookmarks but view-only insights scope: business succeeds, insights skipped cleanly
    const viewOnlyProfileActor = {
      kind: 'paired_profile' as const,
      hostRole: 'authority_tx' as const,
      grants: [
        {
          grant: makeGrant(),
          insightsScope: 'view',
          insightsAuthRev: 1,
          grantFormatVersion: INSIGHTS_GRANT_FORMAT_VERSION,
        },
      ],
      token: {
        pairingId: 'pair_01',
        partitionId: 'part_01alice',
        sessionEpoch: 2,
        authRev: 1,
      },
      expectedInsightsAuthRev: 1,
    };
    const nonPartRes = accumulateInsightsAuthorityDelta({
      ledger,
      expectedMode: 'SHARED_SQLITE',
      state: stateRes.state,
      buckets: [],
      actor: viewOnlyProfileActor,
      requiredBusinessCapability: 'write_bookmarks',
      partitionId: 'part_01alice',
      authorityEpoch: 2,
      commitNowMs: nowMs,
      deltas: { 'bookmarks_added_count.manual_only': 1 },
    });
    expect(nonPartRes).toEqual({
      ok: true,
      applied: false,
      skippedReason: 'caller_not_participating',
      localDate: null,
      buckets: [],
    });

    // 2. Operation initiated while paused (capturedInsightsEnabled: false) or at older insightsRev (capturedInsightsRev: 2 < 3) skips count when committed after re-open
    expect(
      accumulateInsightsAuthorityDelta({
        ledger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        actor: localTxActor,
        requiredBusinessCapability: 'write_bookmarks',
        partitionId: 'part_01alice',
        authorityEpoch: 2,
        commitNowMs: nowMs,
        deltas: { 'bookmarks_added_count.manual_only': 1 },
        capturedInsightsEnabled: false,
      }),
    ).toMatchObject({ ok: true, applied: false, skippedReason: 'insights_disabled' });

    expect(
      accumulateInsightsAuthorityDelta({
        ledger,
        expectedMode: 'SHARED_SQLITE',
        state: stateRes.state,
        buckets: [],
        actor: localTxActor,
        requiredBusinessCapability: 'write_bookmarks',
        partitionId: 'part_01alice',
        authorityEpoch: 2,
        commitNowMs: nowMs,
        deltas: { 'bookmarks_added_count.manual_only': 1 },
        capturedInsightsRev: 2,
      }),
    ).toMatchObject({ ok: true, applied: false, skippedReason: 'stale_insights_rev' });

    // 3. F08-06: Today already has 4 bookmarks; isolated stats error preserves businessMayCommit: true, keeps 4, marks 'partial', and subsequent +2 keeps 'partial' ("6 次 · 部分记录")
    const seed4 = accumulateInsightsAuthorityDelta({
      ledger,
      expectedMode: 'SHARED_SQLITE',
      state: stateRes.state,
      buckets: [],
      actor: localTxActor,
      requiredBusinessCapability: 'write_bookmarks',
      partitionId: 'part_01alice',
      authorityEpoch: 2,
      commitNowMs: nowMs,
      deltas: { 'bookmarks_added_count.manual_only': 4 },
    });
    expect(seed4.ok && seed4.applied).toBe(true);
    if (!seed4.ok) return;

    const isolatedFailure = accumulateInsightsAuthorityDeltaIsolated({
      ledger,
      expectedMode: 'SHARED_SQLITE',
      state: stateRes.state,
      buckets: seed4.buckets,
      actor: localTxActor,
      requiredBusinessCapability: 'write_bookmarks',
      partitionId: 'part_01alice',
      authorityEpoch: 2,
      commitNowMs: nowMs,
      deltas: { 'bookmarks_added_count.manual_only': -1 }, // malformed internal stats output
      fallbackGroups: ['bookmarks'],
    });
    expect(isolatedFailure.businessMayCommit).toBe(true);
    expect(isolatedFailure.statsApplied).toBe(false);
    expect(isolatedFailure.degradedToPartial).toBe(true);
    expect(isolatedFailure.buckets[0]).toEqual({
      partitionId: 'part_01alice',
      localDate: '2026-12-30',
      groupCoverage: { bookmarks: 'partial' },
      counts: { 'bookmarks_added_count.manual_only': 4 },
    });

    // Subsequent valid +2 on same day keeps sticky 'partial' coverage!
    const laterSuccess = accumulateInsightsAuthorityDelta({
      ledger,
      expectedMode: 'SHARED_SQLITE',
      state: stateRes.state,
      buckets: isolatedFailure.buckets,
      actor: localTxActor,
      requiredBusinessCapability: 'write_bookmarks',
      partitionId: 'part_01alice',
      authorityEpoch: 2,
      commitNowMs: nowMs,
      deltas: { 'bookmarks_added_count.native_linked': 2 },
    });
    expect(laterSuccess.ok && laterSuccess.applied).toBe(true);
    if (laterSuccess.ok) {
      expect(laterSuccess.buckets[0]).toEqual({
        partitionId: 'part_01alice',
        localDate: '2026-12-30',
        groupCoverage: { bookmarks: 'partial' },
        counts: {
          'bookmarks_added_count.manual_only': 4,
          'bookmarks_added_count.native_linked': 2,
        },
      });
    }

    // Gap-only day before any count was recorded -> value projects to null (not fabricated 0)
    const gapOnly = recordInsightsIsolatedGap({
      state: stateRes.state,
      buckets: [],
      affectedGroups: ['feed'],
      nowMs,
    });
    expect(gapOnly.ok).toBe(true);
    if (gapOnly.ok) {
      const proj = projectInsightsMetricSamples({
        partitionId: 'part_01alice',
        buckets: gapOnly.buckets,
        metric: 'masked_posts_count',
      });
      expect(proj).toEqual({
        ok: true,
        samples: [{ localDate: '2026-12-30', coverage: 'partial', value: null }],
      });
    }
  });

  it('projects atomic & derived rollups, search zero-result rate (1/6 -> 16.7%), and fixed 30-day live bookmark ratios across isolated partitions', () => {
    const ledger = makeLedger();
    const stateRes = createInsightsPartitionState({
      partitionId: 'part_01alice',
      timeZone: 'Asia/Shanghai',
      enabled: true,
      insightsRev: 2,
    });
    expect(stateRes.ok).toBe(true);
    if (!stateRes.ok) return;

    const nowMs = Date.UTC(2026, 11, 30, 6, 0, 0); // 2026-12-30 Asia/Shanghai
    const buckets: InsightsPartitionDailyBucket[] = [
      {
        partitionId: 'part_01alice',
        localDate: '2026-12-29',
        groupCoverage: { bookmarks: 'observed', search: 'observed' },
        counts: {
          'bookmarks_added_count.manual_only': 2,
          searches_count: 4,
          empty_searches_count: 1,
          'verified_recall_actions_count.copy_link': 2,
          'verified_recall_actions_count.copy_text': 2,
        },
      },
      {
        partitionId: 'part_01alice',
        localDate: '2026-12-30',
        groupCoverage: { bookmarks: 'observed', search: 'observed' },
        counts: {
          'bookmarks_added_count.native_linked': 1,
          rereads_completed_count: 1,
          searches_count: 2,
          'verified_recall_actions_count.copy_post_url': 1,
          'verified_recall_actions_count.open_post': 2,
        },
      },
      {
        partitionId: 'part_02mori',
        localDate: '2026-12-30',
        groupCoverage: { bookmarks: 'observed', search: 'observed' },
        counts: {
          'bookmarks_added_count.manual_only': 500,
          searches_count: 500,
        },
      },
    ];

    const queryRes = queryPartitionInsightsHistory({
      ledger,
      expectedMode: 'SHARED_SQLITE',
      state: stateRes.state,
      buckets,
      actor: { kind: 'local_trusted', hostRole: 'workbench' },
      partitionId: 'part_01alice',
      authorityEpoch: 2,
      querySeq: 9,
      windowDays: 7,
      nowMs,
      metrics: [
        'bookmarks_added_count',
        'bookmarks_added_count.manual_only',
        'bookmarks_added_count.native_linked',
        'rereads_completed_count',
        'searches_count',
        'empty_searches_count',
        'verified_recall_actions_count',
      ],
      activeBookmarks: [
        { savedAtMs: nowMs - 86_400_000, status: 'read' },
        { savedAtMs: nowMs - 70_000_000, status: 'read' },
        { savedAtMs: nowMs - 60_000_000, status: 'read' },
        { savedAtMs: nowMs - 50_000_000, status: 'archived' },
        { savedAtMs: nowMs - 40_000_000, status: 'archived' },
        { savedAtMs: nowMs - 30_000_000, status: 'unread' },
        { savedAtMs: nowMs - 20_000_000, status: 'unread' },
        { savedAtMs: nowMs - 10_000_000, status: 'unread' },
      ],
    });

    expect(queryRes.ok).toBe(true);
    if (!queryRes.ok) return;

    expect(queryRes.report.metrics.bookmarks_added_count?.summary.total).toBe(3);
    expect(queryRes.report.metrics['bookmarks_added_count.manual_only']?.summary.total).toBe(2);
    expect(queryRes.report.metrics['bookmarks_added_count.native_linked']?.summary.total).toBe(1);
    expect(queryRes.report.metrics.rereads_completed_count?.summary.total).toBe(1);
    expect(queryRes.report.metrics.searches_count?.summary.total).toBe(6);
    expect(queryRes.report.metrics.empty_searches_count?.summary.total).toBe(1);
    expect(queryRes.report.metrics.verified_recall_actions_count?.summary.total).toBe(7);

    // Zero-result rate: 1 / 6 = 16.7% (AC-F08-03), zero contamination from sibling part_02mori (500)!
    expect(queryRes.report.searchZeroResultRate).toEqual({
      hasSample: true,
      numerator: 1,
      denominator: 6,
      fractionText: '1/6',
      percentage: 16.7,
      percentageText: '16.7%',
    });

    // Fixed 30-day live bookmark ratios stay 3/8 (37.5%) and 5/8 (62.5%) even when windowDays === 7!
    expect(queryRes.report.liveBookmarks30d?.readingCompletionRate.percentageText).toBe('37.5%');
    expect(queryRes.report.liveBookmarks30d?.processedRate.percentageText).toBe('62.5%');
  });
});
