import { describe, expect, it } from 'vitest';
import {
  appendInsightsSurfaceActions,
  createInsightsFeedSessionState,
  createInsightsSearchSeqTracker,
  createInsightsSurfaceBatchBuffer,
  deriveBookmarkCreatedInsightsDelta,
  deriveBookmarkMarkedReadInsightsDelta,
  derivePromptOpenedInsightsDelta,
  deriveReadingRecordedInsightsDelta,
  deriveReminderConfirmedInsightsDelta,
  deriveReminderOpenedInsightsDelta,
  deriveTimelineAddedInsightsDelta,
  discardInsightsSurfaceBatchBuffer,
  evaluateInsightsReferenceShown,
  evaluateInsightsSearchCompletion,
  evaluateInsightsSearchResultAction,
  evaluateZeroHeightCollapseCandidate,
  flushDueInsightsSurfaceBatch,
  inspectInsightsPayloadPrivacy,
  invalidateInsightsFeedSession,
  recordInsightsFeedCandidate,
  recordInsightsFeedManualHide,
  recordInsightsFeedProtectionRevert,
  recordInsightsFeedTemporaryReveal,
  scheduleInsightsSearchDebounce,
  settleInsightsFeedSession,
} from '@xh/domain';
import type { InsightsOneTimeActionCredential } from '@xh/domain';

describe('F08 pure deduplication & surface batching rules (AC-F08-02, 03, 09, 10 & F08-02, 03, 08)', () => {
  it('verifies AC-F08-02: 30 outer posts with 5 remounts & 2 late protection reverts + 1 manual hide + 3 reveals -> 28 / 1 / 3 with zero post IDs leaked', () => {
    let session = createInsightsFeedSessionState({
      sessionId: 'sess_feed_01',
      partitionId: 'part_01alice',
      contextVersion: 1,
      diagnosticMode: false,
    });

    // 30 eligible outer posts enter central reading band
    for (let i = 1; i <= 30; i++) {
      session = recordInsightsFeedCandidate(session, {
        ephemeralSlotKey: `slot_${i}`,
        isOuterPost: true,
        enteredReadingBand: true,
      });
    }

    // Remount 5 of those 30 outer posts + mount nested quote cards / protected posts / off-screen preloads
    for (let i = 1; i <= 5; i++) {
      session = recordInsightsFeedCandidate(session, {
        ephemeralSlotKey: `slot_${i}`,
        isOuterPost: true,
        enteredReadingBand: true,
      });
    }
    session = recordInsightsFeedCandidate(session, {
      ephemeralSlotKey: 'nested_quote_1',
      isOuterPost: false,
      enteredReadingBand: true,
    });
    session = recordInsightsFeedCandidate(session, {
      ephemeralSlotKey: 'protected_1',
      isOuterPost: true,
      isProtectedPost: true,
      enteredReadingBand: true,
    });
    session = recordInsightsFeedCandidate(session, {
      ephemeralSlotKey: 'offscreen_preload_1',
      isOuterPost: true,
      enteredReadingBand: false,
    });

    // Late protection resolution auto-reverts 2 staged candidates before settlement
    session = recordInsightsFeedProtectionRevert(session, 'slot_29');
    session = recordInsightsFeedProtectionRevert(session, 'slot_30');

    // Manual hide: 1 real + 1 cancelled menu + 1 duplicate render
    session = recordInsightsFeedManualHide(session, { confirmedHiddenOnPage: true });
    session = recordInsightsFeedManualHide(session, {
      confirmedHiddenOnPage: true,
      isMenuExposureOrCancel: true,
    });
    session = recordInsightsFeedManualHide(session, {
      confirmedHiddenOnPage: true,
      isDuplicateRender: true,
    });

    // Temporary reveal: 3 real + 1 full-page reveal + 1 programmatic restore + 1 DOM reuse (does NOT subtract from 28!)
    for (let i = 0; i < 3; i++) {
      session = recordInsightsFeedTemporaryReveal(session, { bodyBecameVisible: true });
    }
    session = recordInsightsFeedTemporaryReveal(session, {
      bodyBecameVisible: true,
      isFullPageReveal: true,
    });
    session = recordInsightsFeedTemporaryReveal(session, {
      bodyBecameVisible: true,
      isProgrammaticRestore: true,
    });
    session = recordInsightsFeedTemporaryReveal(session, {
      bodyBecameVisible: true,
      isDomReuse: true,
    });

    const settled = settleInsightsFeedSession(session);
    expect(settled.deltas).toEqual({
      masked_posts_count: 28,
      manual_hides_count: 1,
      temporary_reveals_count: 3,
    });
    expect(settled.coverage).toBe('observed');
    expect(inspectInsightsPayloadPrivacy(settled.deltas)).toEqual({ ok: true });

    // Re-mounting an already-settled outer post in the same page session does NOT count a second time
    const afterRemount = recordInsightsFeedCandidate(settled.state, {
      ephemeralSlotKey: 'slot_1',
      isOuterPost: true,
      enteredReadingBand: true,
    });
    expect(settleInsightsFeedSession(afterRemount).deltas).toEqual({});

    // Diagnostic mode & invalidated sessions produce 0 counts
    let diagSession = createInsightsFeedSessionState({
      sessionId: 'sess_diag',
      partitionId: 'part_01alice',
      contextVersion: 1,
      diagnosticMode: true,
    });
    diagSession = recordInsightsFeedCandidate(diagSession, {
      ephemeralSlotKey: 'slot_d1',
      isOuterPost: true,
      enteredReadingBand: true,
    });
    expect(settleInsightsFeedSession(diagSession).deltas).toEqual({});

    let switchedSession = createInsightsFeedSessionState({
      sessionId: 'sess_switch',
      partitionId: 'part_01alice',
      contextVersion: 1,
    });
    switchedSession = recordInsightsFeedCandidate(switchedSession, {
      ephemeralSlotKey: 'slot_unsettled',
      isOuterPost: true,
      enteredReadingBand: true,
    });
    switchedSession = invalidateInsightsFeedSession(switchedSession);
    expect(settleInsightsFeedSession(switchedSession).deltas).toEqual({});
  });

  it('verifies F08-02 zero-height collapse rules: default anchor disabled degrades to partial, controlled fixture counts 6 of 10 and rejects reflow/reuse/jump/revert/missing-ref', () => {
    // 1. Production default (`zeroHeightAnchorEnabled === false`): off-screen zero-height collapse never fabricates counts and marks coverage 'partial'
    let defaultSession = createInsightsFeedSessionState({
      sessionId: 'sess_zh_off',
      partitionId: 'part_01alice',
      contextVersion: 1,
    });
    expect(defaultSession.zeroHeightAnchorEnabled).toBe(false);
    defaultSession = recordInsightsFeedCandidate(defaultSession, {
      ephemeralSlotKey: 'zh_off_1',
      isOuterPost: true,
      enteredReadingBand: false,
      zeroHeightCollapse: {
        identityContinuous: true,
        referenceLayoutStable: true,
        crossedByUserScroll: true,
      },
    });
    // Direct collapse with prior reading-band evidence still counts
    defaultSession = recordInsightsFeedCandidate(defaultSession, {
      ephemeralSlotKey: 'zh_prior_band',
      isOuterPost: true,
      enteredReadingBand: false,
      zeroHeightCollapse: {
        hadReadingBandEvidenceBeforeCollapse: true,
        identityContinuous: true,
        referenceLayoutStable: true,
        crossedByUserScroll: false,
      },
    });
    const settledDefault = settleInsightsFeedSession(defaultSession);
    expect(settledDefault.deltas).toEqual({ masked_posts_count: 1 });
    expect(settledDefault.coverage).toBe('partial');
    expect(settledDefault.anchorDegraded).toBe(true);

    // 2. Controlled offline fixture (`zeroHeightAnchorEnabled: true`): 10 pre-mounted rows, only first 6 crossed by scroll
    let verifiedSession = createInsightsFeedSessionState({
      sessionId: 'sess_zh_on',
      partitionId: 'part_01alice',
      contextVersion: 1,
      zeroHeightAnchorEnabled: true,
    });
    for (let row = 1; row <= 10; row++) {
      verifiedSession = recordInsightsFeedCandidate(verifiedSession, {
        ephemeralSlotKey: `row_${row}`,
        isOuterPost: true,
        enteredReadingBand: false,
        zeroHeightCollapse: {
          identityContinuous: true,
          referenceLayoutStable: true,
          crossedByUserScroll: row <= 6,
        },
      });
    }
    // Reflow/translateY-only, virtual row reuse, fast jump, and protection revert all count 0
    for (const [key, evidence] of [
      [
        'reflow_only',
        {
          identityContinuous: true,
          referenceLayoutStable: true,
          crossedByUserScroll: true,
          translateYOnly: true,
        },
      ],
      [
        'row_reused',
        {
          identityContinuous: false,
          referenceLayoutStable: true,
          crossedByUserScroll: true,
        },
      ],
      [
        'fast_jump',
        {
          identityContinuous: true,
          referenceLayoutStable: true,
          crossedByUserScroll: true,
          jumpedWithoutContinuousScroll: true,
        },
      ],
      [
        'prot_revert',
        {
          identityContinuous: true,
          referenceLayoutStable: true,
          crossedByUserScroll: true,
          revertedByProtection: true,
        },
      ],
    ] as const) {
      verifiedSession = recordInsightsFeedCandidate(verifiedSession, {
        ephemeralSlotKey: key,
        isOuterPost: true,
        enteredReadingBand: false,
        zeroHeightCollapse: evidence,
      });
    }
    const settledVerified = settleInsightsFeedSession(verifiedSession);
    expect(settledVerified.deltas).toEqual({ masked_posts_count: 6 });
    expect(settledVerified.coverage).toBe('observed');

    // Missing adjacent reference marks coverageGap: true -> 'partial' without counting
    expect(
      evaluateZeroHeightCollapseCandidate({
        zeroHeightAnchorEnabled: true,
        evidence: {
          identityContinuous: true,
          referenceLayoutStable: false,
          crossedByUserScroll: true,
        },
      }),
    ).toEqual({
      eligible: false,
      coverageGap: true,
      reason: 'missing_or_unstable_reference',
    });
  });

  it('verifies F08-02 batch coalescing: 41 primary actions within 5s yield batches of 20, 20, and 1 at 5s deadline, then null idle timer and clean disconnect discard', () => {
    const t0 = Date.UTC(2026, 11, 30, 8, 0, 0);
    let buffer = createInsightsSurfaceBatchBuffer({
      source: 'extension_feed',
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      insightsRev: 1,
      contextVersion: 1,
      boundLocalDate: '2026-12-30',
    });

    const emittedSizes: number[] = [];
    const emittedSeqs: number[] = [];

    for (let i = 0; i < 41; i++) {
      const step = appendInsightsSurfaceActions(buffer, {
        deltas: { masked_posts_count: 1 },
        nowMs: t0 + i * 100, // 0s .. 4.0s (< 5s)
      });
      expect(step.ok).toBe(true);
      if (!step.ok) return;
      buffer = step.buffer;
      for (const b of step.readyBatches) {
        emittedSizes.push(b.primaryActionCount);
        emittedSeqs.push(b.batchSeq);
      }
    }

    // First two batches (20, 20) emitted immediately; 1 action pending until t0 + 4000 + 5000
    expect(emittedSizes).toEqual([20, 20]);
    expect(emittedSeqs).toEqual([1, 2]);
    expect(buffer.pending?.primaryActionCount).toBe(1);

    // Before 5s deadline -> not flushed yet
    const beforeDue = flushDueInsightsSurfaceBatch(buffer, t0 + 8_999);
    expect(beforeDue.flushedBatch).toBeNull();
    expect(beforeDue.nextWakeAtMs).toBe(t0 + 9_000);

    // At 5s deadline -> final batch of 1 emitted, then idle for 10s has nextWakeAtMs === null ("空闲不唤醒")
    const atDue = flushDueInsightsSurfaceBatch(buffer, t0 + 9_000);
    expect(atDue.flushedBatch?.primaryActionCount).toBe(1);
    expect(atDue.flushedBatch?.batchSeq).toBe(3);
    expect(atDue.nextWakeAtMs).toBeNull();
    expect(flushDueInsightsSurfaceBatch(atDue.buffer, t0 + 19_000)).toEqual({
      buffer: atDue.buffer,
      flushedBatch: null,
      nextWakeAtMs: null,
    });

    // Background interrupt / disconnect discards pending batch without persisting or resending
    const pendingStep = appendInsightsSurfaceActions(atDue.buffer, {
      deltas: { manual_hides_count: 3 },
      nowMs: t0 + 20_000,
    });
    expect(pendingStep.ok).toBe(true);
    if (pendingStep.ok) {
      const discarded = discardInsightsSurfaceBatchBuffer(pendingStep.buffer);
      expect(discarded.pending).toBeNull();
      expect(flushDueInsightsSurfaceBatch(discarded, t0 + 30_000).flushedBatch).toBeNull();
    }
  });

  it('verifies F08-08 & AC-F08-03 search completion target scope intersection and early result-action settlement before 500ms', () => {
    let tracker = createInsightsSearchSeqTracker({
      partitionId: 'part_01alice',
      contextVersion: 2,
    });

    // 1. Footprints disabled ('off'): searching 'all' intersects to ['bookmarks', 'timeline']; both succeed with 0 matches -> +1 search, +1 empty
    const s1 = evaluateInsightsSearchCompletion(tracker, {
      partitionId: 'part_01alice',
      contextVersion: 2,
      querySeq: 1,
      settlementTrigger: 'debounce_settled',
      requestedSources: ['bookmarks', 'timeline', 'footprints'],
      enabledSourcesAtStart: ['bookmarks', 'timeline'],
      succeededSources: ['bookmarks', 'timeline'],
      matchCount: 0,
    });
    expect(s1.countable).toBe(true);
    expect(s1.deltas).toEqual({ searches_count: 1, empty_searches_count: 1 });
    tracker = s1.tracker;

    // 2. Searching only 'bookmarks' with 0 matches -> +1 search, +1 empty (cumulative 2 searches, 2 empty)
    const s2 = evaluateInsightsSearchCompletion(tracker, {
      partitionId: 'part_01alice',
      contextVersion: 2,
      querySeq: 2,
      settlementTrigger: 'explicit_submit',
      requestedSources: ['bookmarks'],
      enabledSourcesAtStart: ['bookmarks', 'timeline'],
      succeededSources: ['bookmarks'],
      matchCount: 0,
    });
    expect(s2.countable).toBe(true);
    expect(s2.deltas).toEqual({ searches_count: 1, empty_searches_count: 1 });
    tracker = s2.tracker;

    // 3. Unique selected source disabled ('footprints' only while off), enabled target failure, frozen, unauthorized, unselected, pagination, auto-refresh, IME composing -> all 0!
    expect(
      evaluateInsightsSearchCompletion(tracker, {
        partitionId: 'part_01alice',
        contextVersion: 2,
        querySeq: 3,
        settlementTrigger: 'explicit_submit',
        requestedSources: ['footprints'],
        enabledSourcesAtStart: ['bookmarks', 'timeline'],
        succeededSources: [],
        matchCount: 0,
      }),
    ).toMatchObject({ countable: false, reason: 'empty_enabled_scope', deltas: {} });

    expect(
      evaluateInsightsSearchCompletion(tracker, {
        partitionId: 'part_01alice',
        contextVersion: 2,
        querySeq: 4,
        settlementTrigger: 'explicit_submit',
        requestedSources: ['bookmarks', 'timeline'],
        enabledSourcesAtStart: ['bookmarks', 'timeline'],
        succeededSources: ['bookmarks'], // timeline failed!
        matchCount: 0,
      }),
    ).toMatchObject({ countable: false, reason: 'target_failed_or_incomplete', deltas: {} });

    for (const excluded of [
      { isMigrationFrozen: true },
      { isUnauthorized: true },
      { isOffline: true },
      { isPagination: true },
      { isAutoRefresh: true },
      { isImeComposing: true },
      { isBlankQuery: true },
      { isCommandMode: true },
    ]) {
      expect(
        evaluateInsightsSearchCompletion(tracker, {
          partitionId: 'part_01alice',
          contextVersion: 2,
          querySeq: 5,
          settlementTrigger: 'debounce_settled',
          requestedSources: ['bookmarks'],
          enabledSourcesAtStart: ['bookmarks'],
          succeededSources: ['bookmarks'],
          matchCount: 3,
          ...excluded,
        }).countable,
      ).toBe(false);
    }

    expect(
      evaluateInsightsSearchCompletion(tracker, {
        partitionId: null,
        contextVersion: 2,
        querySeq: 6,
        settlementTrigger: 'explicit_submit',
        requestedSources: ['bookmarks'],
        enabledSourcesAtStart: ['bookmarks'],
        succeededSources: ['bookmarks'],
        matchCount: 1,
      }),
    ).toMatchObject({ countable: false, reason: 'partition_unselected_or_mismatch' });

    // 4. F08-08 early result-action settlement: user copies result at 200ms (< 500ms); timer firing after 500ms yields 0 duplicate count
    const tStart = Date.UTC(2026, 11, 30, 9, 0, 0);
    tracker = scheduleInsightsSearchDebounce(tracker, { querySeq: 10, nowMs: tStart });
    expect(tracker.pendingTimerDueAtMs).toBe(tStart + 500);

    const earlySettle = evaluateInsightsSearchCompletion(tracker, {
      partitionId: 'part_01alice',
      contextVersion: 2,
      querySeq: 10,
      settlementTrigger: 'early_result_action',
      requestedSources: ['bookmarks'],
      enabledSourcesAtStart: ['bookmarks'],
      succeededSources: ['bookmarks'],
      matchCount: 4,
    });
    expect(earlySettle.countable).toBe(true);
    expect(earlySettle.deltas).toEqual({ searches_count: 1 });
    expect(earlySettle.tracker.pendingTimerQuerySeq).toBeNull();

    const lateTimerFire = evaluateInsightsSearchCompletion(earlySettle.tracker, {
      partitionId: 'part_01alice',
      contextVersion: 2,
      querySeq: 10,
      settlementTrigger: 'debounce_settled',
      requestedSources: ['bookmarks'],
      enabledSourcesAtStart: ['bookmarks'],
      succeededSources: ['bookmarks'],
      matchCount: 4,
    });
    expect(lateTimerFire).toMatchObject({
      countable: false,
      reason: 'duplicate_or_superseded_query_seq',
      deltas: {},
    });
  });

  it('verifies AC-F08-03 & F08-03 verified result actions (Markdown -> copy_text, one-time credentials) and pinned reference card rules', () => {
    const consumed = new Set<string>();
    const actions: Array<
      ['copy_link' | 'copy_post_url' | 'copy_text' | 'copy_markdown' | 'open_post', string]
    > = [
      ['copy_link', 'cred_1'],
      ['copy_link', 'cred_2'],
      ['copy_post_url', 'cred_3'],
      ['copy_text', 'cred_4'],
      ['copy_markdown', 'cred_5'],
      ['open_post', 'cred_6'],
      ['open_post', 'cred_7'],
    ];

    const tally: Record<string, number> = {};
    for (const [action, credId] of actions) {
      const cred: InsightsOneTimeActionCredential = {
        credentialId: credId,
        hostRole: 'desktop_palette',
        partitionId: 'part_01alice',
        contextVersion: 1,
        querySeq: 5,
        allowedActions: ['copy_link', 'copy_post_url', 'copy_text', 'copy_markdown', 'open_post'],
      };
      const res = evaluateInsightsSearchResultAction({
        credential: cred,
        consumedCredentialIds: consumed,
        callerRole: 'desktop_palette',
        origin: 'search_result',
        partitionId: 'part_01alice',
        contextVersion: 1,
        activeQuerySeq: 5,
        action,
        hostExecutionConfirmed: true,
      });
      expect(res.countable).toBe(true);
      if (res.consumedCredentialId) consumed.add(res.consumedCredentialId);
      for (const [k, v] of Object.entries(res.deltas)) {
        tally[k] = (tally[k] ?? 0) + (v ?? 0);
      }
    }

    // AC-F08-03: 2 copy_link, 1 copy_post_url, 2 copy_text (1 plain + 1 markdown), 2 open_post (total 7)
    expect(tally).toEqual({
      'verified_recall_actions_count.copy_link': 2,
      'verified_recall_actions_count.copy_post_url': 1,
      'verified_recall_actions_count.copy_text': 2,
      'verified_recall_actions_count.open_post': 2,
    });

    // Replaying cred_1, generic copy, reference card copy, forged role, stale querySeq, or failed execution -> all 0
    const sampleCred: InsightsOneTimeActionCredential = {
      credentialId: 'cred_1',
      hostRole: 'desktop_palette',
      partitionId: 'part_01alice',
      contextVersion: 1,
      querySeq: 5,
      allowedActions: ['copy_link'],
    };
    expect(
      evaluateInsightsSearchResultAction({
        credential: sampleCred,
        consumedCredentialIds: consumed,
        callerRole: 'desktop_palette',
        origin: 'search_result',
        partitionId: 'part_01alice',
        contextVersion: 1,
        activeQuerySeq: 5,
        action: 'copy_link',
        hostExecutionConfirmed: true,
      }).reason,
    ).toBe('credential_already_consumed');

    const freshCred: InsightsOneTimeActionCredential = {
      ...sampleCred,
      credentialId: 'cred_fresh',
    };
    expect(
      evaluateInsightsSearchResultAction({
        credential: freshCred,
        consumedCredentialIds: consumed,
        callerRole: 'desktop_palette',
        origin: 'reference_card',
        partitionId: 'part_01alice',
        contextVersion: 1,
        activeQuerySeq: 5,
        action: 'copy_link',
        hostExecutionConfirmed: true,
      }).reason,
    ).toBe('excluded_origin');
    expect(
      evaluateInsightsSearchResultAction({
        credential: freshCred,
        consumedCredentialIds: consumed,
        callerRole: 'reference_window',
        origin: 'search_result',
        partitionId: 'part_01alice',
        contextVersion: 1,
        activeQuerySeq: 5,
        action: 'copy_link',
        hostExecutionConfirmed: true,
      }).reason,
    ).toBe('forbidden_role');
    expect(
      evaluateInsightsSearchResultAction({
        credential: freshCred,
        consumedCredentialIds: consumed,
        callerRole: 'desktop_palette',
        origin: 'search_result',
        partitionId: 'part_01alice',
        contextVersion: 1,
        activeQuerySeq: 5,
        action: 'copy_link',
        hostExecutionConfirmed: false,
      }).reason,
    ).toBe('execution_not_confirmed');

    // Reference card shown: local_pin (1) + web_send with participate (1) = 2; auto-restore, duplicate reqId, & send-only profile = 0
    const seenReqs = new Set<string>();
    const rLocal = evaluateInsightsReferenceShown({
      hostRole: 'desktop_main_reference',
      trigger: 'local_pin',
      reqId: 'req_1',
      countedReqIds: seenReqs,
      uiReadyConfirmed: true,
    });
    expect(rLocal.countable).toBe(true);
    if (rLocal.countedReqId) seenReqs.add(rLocal.countedReqId);

    const rWebParticipate = evaluateInsightsReferenceShown({
      hostRole: 'desktop_main_reference',
      trigger: 'web_send',
      reqId: 'req_2',
      countedReqIds: seenReqs,
      uiReadyConfirmed: true,
      dt01Connected: true,
      senderHasSendRefCard: true,
      senderInsightsScope: 'participate',
    });
    expect(rWebParticipate.countable).toBe(true);
    if (rWebParticipate.countedReqId) seenReqs.add(rWebParticipate.countedReqId);

    expect(
      evaluateInsightsReferenceShown({
        hostRole: 'desktop_main_reference',
        trigger: 'web_send',
        reqId: 'req_2',
        countedReqIds: seenReqs,
        uiReadyConfirmed: true,
        dt01Connected: true,
        senderHasSendRefCard: true,
        senderInsightsScope: 'participate',
      }).reason,
    ).toBe('duplicate_req_id');

    expect(
      evaluateInsightsReferenceShown({
        hostRole: 'desktop_main_reference',
        trigger: 'web_send',
        reqId: 'req_send_only',
        countedReqIds: seenReqs,
        uiReadyConfirmed: true,
        dt01Connected: true,
        senderHasSendRefCard: true,
        senderInsightsScope: 'none',
      }).reason,
    ).toBe('sender_not_participating');

    expect(
      evaluateInsightsReferenceShown({
        hostRole: 'desktop_main_reference',
        trigger: 'account_switch_restore',
        reqId: 'req_restore',
        countedReqIds: seenReqs,
        uiReadyConfirmed: true,
      }).reason,
    ).toBe('excluded_trigger');
  });

  it('verifies AC-F08-03, 09, 10 authoritative business transition deduplication (bookmarks, rereads, timeline, reading, reminders, digest/reencounter)', () => {
    // Bookmarks: manual new -> +1 manual; replay -> 0; native enrichment on same saveId -> 0; delete + manual resave new saveId -> +1 manual; native new -> +1 native
    expect(
      deriveBookmarkCreatedInsightsDelta({
        previousSaveId: null,
        committedSaveId: 'save_01',
        trigger: 'manual',
      }),
    ).toEqual({ 'bookmarks_added_count.manual_only': 1 });
    expect(
      deriveBookmarkCreatedInsightsDelta({
        previousSaveId: 'save_01',
        committedSaveId: 'save_01',
        trigger: 'manual',
        isReplayOrSuperseded: true,
      }),
    ).toEqual({});
    expect(
      deriveBookmarkCreatedInsightsDelta({
        previousSaveId: 'save_01',
        committedSaveId: 'save_01',
        trigger: 'x_native_sync',
      }),
    ).toEqual({});
    expect(
      deriveBookmarkCreatedInsightsDelta({
        previousSaveId: null,
        committedSaveId: 'save_02_after_delete',
        trigger: 'manual',
      }),
    ).toEqual({ 'bookmarks_added_count.manual_only': 1 });
    expect(
      deriveBookmarkCreatedInsightsDelta({
        previousSaveId: null,
        committedSaveId: 'save_03_native',
        trigger: 'x_native_sync',
      }),
    ).toEqual({ 'bookmarks_added_count.native_linked': 1 });

    // Rereads: unread -> read (1), consecutive read -> read (0), direct unread -> archived (0), notification click (0), read -> unread -> read (+1)
    expect(
      deriveBookmarkMarkedReadInsightsDelta({
        previousStatus: 'unread',
        nextStatus: 'read',
        sameSaveGeneration: true,
        isUserInitiated: true,
      }),
    ).toEqual({ rereads_completed_count: 1 });
    expect(
      deriveBookmarkMarkedReadInsightsDelta({
        previousStatus: 'read',
        nextStatus: 'read',
        sameSaveGeneration: true,
        isUserInitiated: true,
      }),
    ).toEqual({});
    expect(
      deriveBookmarkMarkedReadInsightsDelta({
        previousStatus: 'unread',
        nextStatus: 'archived',
        sameSaveGeneration: true,
        isUserInitiated: true,
      }),
    ).toEqual({});
    expect(
      deriveBookmarkMarkedReadInsightsDelta({
        previousStatus: 'unread',
        nextStatus: 'read',
        sameSaveGeneration: true,
        isUserInitiated: false,
      }),
    ).toEqual({});

    // AC-F08-09 Timeline & Reading: archive 20, re-import 0, web 2, duplicate enrichment 0; reading active 1, paused/off/stale clearEpoch 0
    expect(
      deriveTimelineAddedInsightsDelta({ source: 'official_archive', netAddedSelfCount: 20 }),
    ).toEqual({ timeline_imported_count: 20 });
    expect(
      deriveTimelineAddedInsightsDelta({ source: 'official_archive', netAddedSelfCount: 0 }),
    ).toEqual({});
    expect(
      deriveTimelineAddedInsightsDelta({ source: 'web_passive', netAddedSelfCount: 2 }),
    ).toEqual({ timeline_observed_count: 2 });
    expect(
      deriveTimelineAddedInsightsDelta({
        source: 'official_archive',
        netAddedSelfCount: 20,
        isMigration: true,
      }),
    ).toEqual({});

    expect(
      deriveReadingRecordedInsightsDelta({
        footprintState: 'active',
        requestClearEpoch: 3,
        ledgerClearEpoch: 3,
        acceptedNewSession: true,
      }),
    ).toEqual({ reading_sessions_count: 1 });
    expect(
      deriveReadingRecordedInsightsDelta({
        footprintState: 'off',
        requestClearEpoch: 3,
        ledgerClearEpoch: 3,
        acceptedNewSession: true,
      }),
    ).toEqual({});
    expect(
      deriveReadingRecordedInsightsDelta({
        footprintState: 'paused',
        requestClearEpoch: 3,
        ledgerClearEpoch: 3,
        acceptedNewSession: true,
      }),
    ).toEqual({});
    expect(
      deriveReadingRecordedInsightsDelta({
        footprintState: 'active',
        requestClearEpoch: 2,
        ledgerClearEpoch: 3,
        acceptedNewSession: true,
      }),
    ).toEqual({});

    // AC-F08-10 Reminders, Digest & Re-encounter
    expect(
      deriveReminderConfirmedInsightsDelta({
        previousState: 'delivering',
        nextState: 'accepted',
        expectedReminderRev: 4,
        committedReminderRev: 4,
      }),
    ).toEqual({ reminders_delivered_count: 1 });
    expect(
      deriveReminderConfirmedInsightsDelta({
        previousState: 'delivering',
        nextState: 'accepted',
        expectedReminderRev: 4,
        committedReminderRev: 4,
        isDuplicateCallback: true,
      }),
    ).toEqual({});
    expect(
      deriveReminderConfirmedInsightsDelta({
        previousState: 'due',
        nextState: 'delivering',
        expectedReminderRev: 4,
        committedReminderRev: 4,
      }),
    ).toEqual({});

    const openedKeys = new Set<string>();
    const open1 = deriveReminderOpenedInsightsDelta({
      reminderId: 'rem_01',
      reminderRev: 4,
      reminderState: 'accepted',
      openedGenerationKeys: openedKeys,
    });
    expect(open1.countable).toBe(true);
    expect(open1.deltas).toEqual({ reminders_opened_count: 1 });
    if (open1.generationKey) openedKeys.add(open1.generationKey);

    const open2 = deriveReminderOpenedInsightsDelta({
      reminderId: 'rem_01',
      reminderRev: 4,
      reminderState: 'accepted',
      openedGenerationKeys: openedKeys,
    });
    expect(open2.countable).toBe(false);
    expect(open2.deltas).toEqual({});

    expect(
      derivePromptOpenedInsightsDelta({ kind: 'digest', trigger: 'user_expand' }),
    ).toEqual({ digest_opens_count: 1 });
    expect(
      derivePromptOpenedInsightsDelta({
        kind: 'digest',
        trigger: 'user_expand',
        alreadyCountedInCurrentOpenCycle: true,
      }),
    ).toEqual({});
    expect(
      derivePromptOpenedInsightsDelta({ kind: 'digest', trigger: 'refresh' }),
    ).toEqual({});
    expect(
      derivePromptOpenedInsightsDelta({ kind: 'reencounter', trigger: 'user_expand' }),
    ).toEqual({ reencounter_opens_count: 1 });
    expect(
      derivePromptOpenedInsightsDelta({ kind: 'reencounter', trigger: 'auto_expose' }),
    ).toEqual({});

    // Strict envelope & privacy checks reject smuggled text/query/url/postId in dedup helpers
    const buf = createInsightsSurfaceBatchBuffer({
      source: 'extension_feed',
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      insightsRev: 1,
      contextVersion: 1,
      boundLocalDate: '2026-12-30',
    });
    expect(
      appendInsightsSurfaceActions(
        buf,
        Object.assign(
          { deltas: { masked_posts_count: 1 }, nowMs: Date.UTC(2026, 11, 30, 8, 0, 0) },
          { text: 'forbidden' },
        ),
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN_CONTENT_FIELD', offendingKey: 'text' });

    const seqTracker = createInsightsSearchSeqTracker({
      partitionId: 'part_01alice',
      contextVersion: 1,
    });
    expect(
      evaluateInsightsSearchCompletion(
        seqTracker,
        Object.assign(
          {
            partitionId: 'part_01alice',
            contextVersion: 1,
            querySeq: 1,
            settlementTrigger: 'explicit_submit' as const,
            requestedSources: ['bookmarks' as const],
            enabledSourcesAtStart: ['bookmarks' as const],
            succeededSources: ['bookmarks' as const],
            matchCount: 2,
          },
          { query: 'secret keyword' },
        ),
      ),
    ).toMatchObject({ countable: false, reason: 'invalid_envelope_or_forbidden_content' });

    expect(
      evaluateInsightsSearchResultAction(
        Object.assign(
          {
            credential: null,
            consumedCredentialIds: new Set<string>(),
            callerRole: 'desktop_palette',
            origin: 'search_result' as const,
            partitionId: 'part_01alice',
            contextVersion: 1,
            activeQuerySeq: 1,
            action: 'copy_text' as const,
            hostExecutionConfirmed: true,
          },
          { text: 'copied secret post text' },
        ),
      ),
    ).toMatchObject({ countable: false, reason: 'invalid_envelope_or_forbidden_content' });

    expect(
      evaluateInsightsReferenceShown(
        Object.assign(
          {
            hostRole: 'desktop_main_reference',
            trigger: 'local_pin' as const,
            reqId: 'req_99',
            countedReqIds: new Set<string>(),
            uiReadyConfirmed: true,
          },
          { postId: 'post_99' },
        ),
      ),
    ).toMatchObject({ countable: false, reason: 'invalid_envelope_or_forbidden_content' });
  });
});
