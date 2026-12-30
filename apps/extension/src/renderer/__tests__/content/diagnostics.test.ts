import { describe, expect, it } from 'vitest';
import { createFeedDiagnostics, formatDiagnosticSummaryText } from '../../content/diagnostics';
import { evaluateFilterVerdict } from '@xh/domain';
import type { Post, Settings } from '@xh/domain';

const settings: Settings = {
  enabled: true,
  blocked: ['spammer', 'followed_in_list', 'unknown_in_list', 'allowed_in_list', 'reader'],
  allowed: ['allowed_in_list'],
};

const mkPost = (id: string, author: string, relation: Post['relation'], viaOtherAccount = false): Post => ({
  id,
  author,
  relation,
  viaOtherAccount,
});

describe('ephemeral unified-denominator feed diagnostics (T-P1-03)', () => {
  it('stays completely inert while default off and wipes memory on stop', () => {
    const diag = createFeedDiagnostics();
    expect(diag.isActive()).toBe(false);
    expect(
      diag.recordEvaluation({
        node: {},
        post: mkPost('1', 'spammer', 'not-following'),
        verdict: 'should_mask',
        inCentralBand: true,
      }),
    ).toBeNull();
    expect(diag.exportSummary().feedPostSeen.totalEnteredCentralBand).toBe(0);

    diag.start();
    diag.recordEvaluation({
      node: {},
      post: mkPost('1', 'spammer', 'not-following'),
      verdict: 'should_mask',
      inCentralBand: true,
    });
    expect(diag.exportSummary().feedPostSeen.totalEnteredCentralBand).toBe(1);

    diag.stop();
    const afterStop = diag.exportSummary();
    expect(afterStop.status).toBe('idle');
    expect(afterStop.feedPostSeen.totalEnteredCentralBand).toBe(0);
  });

  it('excludes off-screen pre-judgments from denominator until entering central band and deduplicates re-scrolls', () => {
    const diag = createFeedDiagnostics();
    diag.start();
    const node = {};
    const post = mkPost('101', 'spammer', 'not-following');

    // Off-screen evaluation: must NOT increment central band denominator yet
    expect(
      diag.recordEvaluation({
        node,
        post,
        verdict: evaluateFilterVerdict('reader', settings, post),
        inCentralBand: false,
        nowMs: 100,
      }),
    ).toBeNull();
    expect(diag.exportSummary().feedPostSeen.totalEnteredCentralBand).toBe(0);

    // Enters central band -> assigned sampleSeq 1
    const seq1 = diag.recordEvaluation({
      node,
      post,
      verdict: 'should_mask',
      inCentralBand: true,
      nowMs: 200,
    });
    expect(seq1).toBe(1);

    // Scroll back and forth 3 times -> still 1 unique outer post in denominator
    for (let i = 0; i < 3; i++) {
      expect(
        diag.recordEvaluation({
          node,
          post,
          verdict: 'should_mask',
          inCentralBand: true,
          nowMs: 300 + i * 50,
        }),
      ).toBe(1);
    }
    expect(diag.exportSummary().feedPostSeen.totalEnteredCentralBand).toBe(1);
  });

  it('separates programmatic unseen mask revert from human-visible flash (>16ms)', () => {
    const diag = createFeedDiagnostics();
    diag.start();

    // Case A: Masked and reverted within 5ms (before a full 16ms frame) -> unseen programmatic revert
    const pFast = mkPost('201', 'spammer', 'not-following');
    diag.recordEvaluation({ node: {}, post: pFast, verdict: 'should_mask', inCentralBand: true, nowMs: 1000 });
    diag.recordMaskApplied({ postId: '201', heightDriftPx: 0, inCentralBand: true, nowMs: 1000 });
    diag.recordMaskRevertedByClue({
      postId: '201',
      newVerdict: 'repost_protected',
      inCentralBand: true,
      nowMs: 1005,
    });

    // Case B: Masked in central band for 45ms before late repost clue arrives -> human-visible flash
    const pFlash = mkPost('202', 'spammer', 'not-following');
    diag.recordEvaluation({ node: {}, post: pFlash, verdict: 'should_mask', inCentralBand: true, nowMs: 2000 });
    diag.recordMaskApplied({ postId: '202', heightDriftPx: 0, inCentralBand: true, nowMs: 2000 });
    diag.recordMaskRevertedByClue({
      postId: '202',
      newVerdict: 'repost_protected',
      inCentralBand: true,
      nowMs: 2045,
    });

    const summary = diag.exportSummary();
    expect(summary.initialVerdicts.should_mask).toBe(2);
    expect(summary.finalVerdicts.repost_protected).toBe(2);
    expect(summary.maskApplied.revertedProgrammaticUnseen).toBe(1);
    expect(summary.maskApplied.revertedHumanVisibleFlash).toBe(1);
    expect(summary.maskApplied.currentlyMasked).toBe(0);
  });

  it('counts unparsed no-ID outer cards without fabricating IDs and marks interrupted runs incomplete', () => {
    const diag = createFeedDiagnostics();
    diag.start();
    const brokenNode = {};
    diag.recordEvaluation({
      node: brokenNode,
      nodeSignature: 'promo card A',
      post: null,
      verdict: null,
      inCentralBand: true,
    });
    // Same node re-checked -> still 1
    diag.recordEvaluation({
      node: brokenNode,
      nodeSignature: 'promo card A',
      post: null,
      verdict: null,
      inCentralBand: true,
    });
    // Virtual list reuses unparsed node for different unparsed content -> flagged ambiguous_revisit
    diag.recordEvaluation({
      node: brokenNode,
      nodeSignature: 'different unparsed card B',
      post: null,
      verdict: null,
      inCentralBand: true,
    });

    diag.markIncomplete('account_switch');
    const summary = diag.exportSummary();
    expect(summary.status).toBe('incomplete');
    expect(summary.incompleteReason).toBe('account_switch');
    expect(summary.feedPostSeen.enteredNoIdManual).toBe(1);
    expect(summary.feedPostSeen.ambiguousRevisit).toBe(1);

    const text = formatDiagnosticSummaryText(summary);
    expect(text).toContain('incomplete (account_switch)');
    expect(text).not.toContain('@spammer');
  });
});
