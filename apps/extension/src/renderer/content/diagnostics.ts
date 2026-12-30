import type { FilterVerdict, Post } from '@xh/domain/filtering';
export type DiagnosticRunStatus = 'idle' | 'active' | 'incomplete';
export type IncompleteReason = 'account_switch' | 'route_leave' | 'tab_unload';

export interface DiagnosticSummary {
  status: DiagnosticRunStatus;
  incompleteReason: IncompleteReason | null;
  feedPostSeen: {
    totalEnteredCentralBand: number;
    enteredParsedOk: number;
    enteredNoIdManual: number;
    ambiguousRevisit: number;
  };
  initialVerdicts: Record<FilterVerdict, number>;
  finalVerdicts: Record<FilterVerdict, number>;
  maskApplied: {
    currentlyMasked: number;
    maskedEqualHeight: number;
    errHeightDriftGt1px: number;
    revertedProgrammaticUnseen: number;
    revertedHumanVisibleFlash: number;
  };
  maskRevealed: {
    tempReveal: number;
  };
}

const ALL_VERDICTS: readonly FilterVerdict[] = [
  'self',
  'whitelist',
  'following',
  'repost_protected',
  'relation_unknown',
  'not_matched',
  'should_mask',
];

function emptyVerdictCounts(): Record<FilterVerdict, number> {
  return {
    self: 0,
    whitelist: 0,
    following: 0,
    repost_protected: 0,
    relation_unknown: 0,
    not_matched: 0,
    should_mask: 0,
  };
}

interface SampleRecord {
  sampleSeq: number;
  initialVerdict: FilterVerdict;
  finalVerdict: FilterVerdict;
  maskedEqualHeight: boolean;
  heightDriftErr: boolean;
  currentlyMasked: boolean;
  maskVisibleSinceMs: number | null;
}

interface OffscreenStage {
  initialVerdict: FilterVerdict;
  latestVerdict: FilterVerdict;
  maskedAtMs: number | null;
  heightDriftPx: number | null;
}

const VISIBLE_FLASH_THRESHOLD_MS = 16;

export function createFeedDiagnostics() {
  let status: DiagnosticRunStatus = 'idle';
  let incompleteReason: IncompleteReason | null = null;
  let nextSampleSeq = 1;

  let samplesByPostId = new Map<string, SampleRecord>();
  let stagedOffscreen = new Map<string, OffscreenStage>();
  let seenNoIdNodes = new WeakSet<object>();
  let noIdLastSignature = new WeakMap<object, string>();
  let enteredNoIdManual = 0;
  let ambiguousRevisit = 0;
  let revertedProgrammaticUnseen = 0;
  let revertedHumanVisibleFlash = 0;
  let tempRevealCount = 0;

  function wipeMemory() {
    nextSampleSeq = 1;
    samplesByPostId = new Map();
    stagedOffscreen = new Map();
    seenNoIdNodes = new WeakSet();
    noIdLastSignature = new WeakMap();
    enteredNoIdManual = 0;
    ambiguousRevisit = 0;
    revertedProgrammaticUnseen = 0;
    revertedHumanVisibleFlash = 0;
    tempRevealCount = 0;
  }

  function promoteIfNeeded(postId: string, verdict: FilterVerdict, nowMs: number): SampleRecord {
    const existing = samplesByPostId.get(postId);
    if (existing) {
      existing.finalVerdict = verdict;
      if (existing.currentlyMasked && existing.maskVisibleSinceMs === null) {
        existing.maskVisibleSinceMs = nowMs;
      }
      return existing;
    }
    const staged = stagedOffscreen.get(postId);
    stagedOffscreen.delete(postId);
    const drift = staged?.heightDriftPx ?? null;
    const record: SampleRecord = {
      sampleSeq: nextSampleSeq++,
      initialVerdict: staged ? staged.initialVerdict : verdict,
      finalVerdict: verdict,
      maskedEqualHeight: drift !== null && drift <= 1,
      heightDriftErr: drift !== null && drift > 1,
      currentlyMasked: staged?.maskedAtMs !== null && staged?.maskedAtMs !== undefined && verdict === 'should_mask',
      maskVisibleSinceMs: staged?.maskedAtMs !== null && staged?.maskedAtMs !== undefined ? nowMs : null,
    };
    samplesByPostId.set(postId, record);
    return record;
  }

  return {
    start() {
      wipeMemory();
      status = 'active';
      incompleteReason = null;
    },

    stop() {
      wipeMemory();
      status = 'idle';
      incompleteReason = null;
    },

    markIncomplete(reason: IncompleteReason) {
      if (status !== 'active') return;
      status = 'incomplete';
      incompleteReason = reason;
    },

    isActive(): boolean {
      return status === 'active';
    },

    getStatus(): DiagnosticRunStatus {
      return status;
    },

    recordEvaluation(input: {
      node: object;
      nodeSignature?: string;
      post: Post | null;
      verdict: FilterVerdict | null;
      inCentralBand: boolean;
      nowMs?: number;
    }): number | null {
      if (status !== 'active') return null;
      const nowMs = input.nowMs ?? Date.now();

      if (!input.post || !input.verdict) {
        if (!input.inCentralBand) return null;
        const sig = input.nodeSignature ?? 'unparsed';
        const prevSig = noIdLastSignature.get(input.node);
        if (!seenNoIdNodes.has(input.node)) {
          seenNoIdNodes.add(input.node);
          noIdLastSignature.set(input.node, sig);
          enteredNoIdManual += 1;
        } else if (prevSig !== undefined && prevSig !== sig) {
          noIdLastSignature.set(input.node, sig);
          ambiguousRevisit += 1;
        }
        return null;
      }

      const postId = input.post.id;
      if (!input.inCentralBand) {
        const existingSample = samplesByPostId.get(postId);
        if (existingSample) {
          existingSample.finalVerdict = input.verdict;
          return existingSample.sampleSeq;
        }
        const prev = stagedOffscreen.get(postId);
        if (prev) {
          prev.latestVerdict = input.verdict;
        } else {
          stagedOffscreen.set(postId, {
            initialVerdict: input.verdict,
            latestVerdict: input.verdict,
            maskedAtMs: null,
            heightDriftPx: null,
          });
        }
        return null;
      }

      return promoteIfNeeded(postId, input.verdict, nowMs).sampleSeq;
    },

    recordMaskApplied(input: {
      postId: string;
      heightDriftPx: number;
      inCentralBand: boolean;
      nowMs?: number;
    }) {
      if (status !== 'active') return;
      const nowMs = input.nowMs ?? Date.now();
      const driftErr = input.heightDriftPx > 1;

      if (!input.inCentralBand && !samplesByPostId.has(input.postId)) {
        const prev = stagedOffscreen.get(input.postId) ?? {
          initialVerdict: 'should_mask' as const,
          latestVerdict: 'should_mask' as const,
          maskedAtMs: nowMs,
          heightDriftPx: input.heightDriftPx,
        };
        prev.maskedAtMs = nowMs;
        prev.heightDriftPx = input.heightDriftPx;
        stagedOffscreen.set(input.postId, prev);
        return;
      }

      const rec = promoteIfNeeded(input.postId, 'should_mask', nowMs);
      rec.currentlyMasked = true;
      rec.maskVisibleSinceMs = input.inCentralBand ? (rec.maskVisibleSinceMs ?? nowMs) : null;
      if (driftErr) {
        rec.heightDriftErr = true;
        rec.maskedEqualHeight = false;
      } else if (!rec.heightDriftErr) {
        rec.maskedEqualHeight = true;
      }
    },

    recordMaskRevertedByClue(input: {
      postId: string;
      newVerdict: FilterVerdict;
      inCentralBand: boolean;
      nowMs?: number;
    }) {
      if (status !== 'active') return;
      const nowMs = input.nowMs ?? Date.now();
      const staged = stagedOffscreen.get(input.postId);
      if (staged && !samplesByPostId.has(input.postId)) {
        staged.latestVerdict = input.newVerdict;
        if (staged.maskedAtMs !== null) {
          staged.maskedAtMs = null;
          staged.heightDriftPx = null;
          if (input.inCentralBand) {
            promoteIfNeeded(input.postId, input.newVerdict, nowMs);
            revertedProgrammaticUnseen += 1;
          }
        }
        return;
      }

      const rec = samplesByPostId.get(input.postId);
      if (!rec) return;
      rec.finalVerdict = input.newVerdict;
      if (rec.currentlyMasked) {
        const visibleDuration =
          rec.maskVisibleSinceMs !== null ? nowMs - rec.maskVisibleSinceMs : 0;
        if (rec.maskVisibleSinceMs !== null && visibleDuration >= VISIBLE_FLASH_THRESHOLD_MS) {
          revertedHumanVisibleFlash += 1;
        } else {
          revertedProgrammaticUnseen += 1;
        }
        rec.currentlyMasked = false;
        rec.maskVisibleSinceMs = null;
      }
    },

    recordUserReveal(postId: string) {
      if (status !== 'active') return;
      if (samplesByPostId.has(postId)) {
        const rec = samplesByPostId.get(postId)!;
        rec.currentlyMasked = false;
        rec.maskVisibleSinceMs = null;
      }
      tempRevealCount += 1;
    },

    exportSummary(): DiagnosticSummary {
      const initialVerdicts = emptyVerdictCounts();
      const finalVerdicts = emptyVerdictCounts();
      let currentlyMasked = 0;
      let maskedEqualHeight = 0;
      let errHeightDriftGt1px = 0;

      for (const rec of samplesByPostId.values()) {
        initialVerdicts[rec.initialVerdict] += 1;
        finalVerdicts[rec.finalVerdict] += 1;
        if (rec.currentlyMasked) currentlyMasked += 1;
        if (rec.maskedEqualHeight) maskedEqualHeight += 1;
        if (rec.heightDriftErr) errHeightDriftGt1px += 1;
      }

      const enteredParsedOk = samplesByPostId.size;
      return {
        status,
        incompleteReason,
        feedPostSeen: {
          totalEnteredCentralBand: enteredParsedOk + enteredNoIdManual,
          enteredParsedOk,
          enteredNoIdManual,
          ambiguousRevisit,
        },
        initialVerdicts,
        finalVerdicts,
        maskApplied: {
          currentlyMasked,
          maskedEqualHeight,
          errHeightDriftGt1px,
          revertedProgrammaticUnseen,
          revertedHumanVisibleFlash,
        },
        maskRevealed: {
          tempReveal: tempRevealCount,
        },
      };
    },
  };
}

export function formatDiagnosticSummaryText(summary: DiagnosticSummary): string {
  const verdictLines = ALL_VERDICTS.map(
    v => `  ${v}: initial=${summary.initialVerdicts[v]}, final=${summary.finalVerdicts[v]}`,
  ).join('\n');
  return [
    `[X-Helper 本机临时诊断汇总 · 零隐私纯计数]`,
    `status: ${summary.status}${summary.incompleteReason ? ` (${summary.incompleteReason})` : ''}`,
    `central_band_outer_posts: ${summary.feedPostSeen.totalEnteredCentralBand} (parsed=${summary.feedPostSeen.enteredParsedOk}, no_id=${summary.feedPostSeen.enteredNoIdManual}, ambiguous_revisit=${summary.feedPostSeen.ambiguousRevisit})`,
    `verdicts:\n${verdictLines}`,
    `masks: active=${summary.maskApplied.currentlyMasked}, equal_height=${summary.maskApplied.maskedEqualHeight}, height_drift_gt_1px=${summary.maskApplied.errHeightDriftGt1px}, reverted_unseen=${summary.maskApplied.revertedProgrammaticUnseen}, reverted_visible_flash=${summary.maskApplied.revertedHumanVisibleFlash}`,
    `reveals: temp_reveal=${summary.maskRevealed.tempReveal}`,
  ].join('\n');
}
