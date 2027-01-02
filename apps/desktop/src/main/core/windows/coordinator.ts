import { percentile } from '../diagnostics/percentile';
import type { SearchResultRow } from '@xh/contracts';
import type { ReferenceCardData } from '../../../ipc/registry';
import type {
  DesktopRuntimeMetrics,
  ReferenceCardSummary,
  WakeupBucketStats,
  WakeupFailureReason,
  WakeupLatencyKind,
  WakeupSourceSummary,
  WakeupTriggerSource,
} from '../../../ipc/registry';

export interface WindowPort {
  isVisible(): boolean;
  isFocused(): boolean;
  isDestroyed(): boolean;
  show(): void;
  showInactive(): void;
  hide(): void;
  focus(): void;
  blur(): void;
  destroy(): void;
}

export interface PaletteWindowHandle {
  win: WindowPort;
  instanceId: number;
}

export interface ReferenceRenderWebContentsPort {
  isLoadingMainFrame(): boolean;
  getURL(): string;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

export interface ReferenceRenderWindowPort {
  isDestroyed(): boolean;
  webContents: ReferenceRenderWebContentsPort;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
}

export const DEFAULT_REFERENCE_READY_TIMEOUT_MS = 1500;

export function buildReferenceCardRenderCheckScript(
  expectedCardId: string,
  timeoutMs: number,
): string {
  const m = /^ref_(\d+)$/.exec(expectedCardId);
  const expectedSeq = m ? Number(m[1]) : 0;
  const boundedTimeoutMs = Math.max(10, Math.floor(timeoutMs));
  return `new Promise(resolve => {
    const expected = ${JSON.stringify(expectedCardId)};
    const expectedSeq = ${expectedSeq};
    let settled = false;
    let obs = null;
    let timer = null;
    const finish = status => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (obs !== null) {
        obs.disconnect();
        obs = null;
      }
      resolve(status);
    };
    const inspectDom = () => {
      const id = document.querySelector('.xh-refcard')?.getAttribute('data-xh-card-id') || '';
      if (!id) return false;
      if (id === expected) {
        finish('matched');
        return true;
      }
      const seqMatch = /^ref_(\\d+)$/.exec(id);
      if (expectedSeq > 0 && seqMatch && Number(seqMatch[1]) > expectedSeq) {
        finish('superseded');
        return true;
      }
      return false;
    };
    if (inspectDom()) return;
    obs = new MutationObserver(() => {
      inspectDom();
    });
    timer = setTimeout(() => {
      finish('timeout');
    }, ${boundedTimeoutMs});
    const root = document.documentElement || document;
    obs.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-xh-card-id'],
    });
    inspectDom();
  })`;
}

export async function waitUntilReferenceWindowLoaded(params: {
  expectedCardId: string;
  getReferenceWindow: () => ReferenceRenderWindowPort | null;
  getActiveCard: () => ReferenceCardData | null;
  isQuitting: () => boolean;
  pushBootstrapState: (refWin: ReferenceRenderWindowPort) => void;
  timeoutMs?: number;
  nowMs?: () => number;
}): Promise<void> {
  const { expectedCardId } = params;
  const getNowMs = params.nowMs ?? (() => Date.now());
  const totalTimeoutMs = Math.max(20, params.timeoutMs ?? DEFAULT_REFERENCE_READY_TIMEOUT_MS);
  const refWin = params.getReferenceWindow();
  if (!refWin || refWin.isDestroyed() || params.isQuitting()) {
    throw new Error('REFERENCE_WINDOW_UNAVAILABLE');
  }
  const activeAtStart = params.getActiveCard();
  if (!activeAtStart) {
    throw new Error('REFERENCE_WINDOW_CLOSED_BEFORE_RENDER');
  }
  if (activeAtStart.cardId !== expectedCardId) {
    throw new Error('REFERENCE_CARD_SUPERSEDED');
  }

  const deadlineMs = getNowMs() + totalTimeoutMs;

  if (
    refWin.webContents.isLoadingMainFrame() ||
    !refWin.webContents.getURL().includes('window=reference')
  ) {
    const remainingLoadMs = Math.max(10, deadlineMs - getNowMs());
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        if (!refWin.isDestroyed()) {
          refWin.webContents.removeListener('did-finish-load', onLoaded);
          refWin.webContents.removeListener('did-fail-load', onFailed);
          refWin.webContents.removeListener('render-process-gone', onFailed);
        }
        refWin.removeListener('closed', onFailed);
      };
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onFailed = () => {
        cleanup();
        reject(new Error('REFERENCE_WINDOW_LOAD_FAILED'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('REFERENCE_WINDOW_LOAD_TIMEOUT'));
      }, remainingLoadMs);
      refWin.webContents.once('did-finish-load', onLoaded);
      refWin.webContents.once('did-fail-load', onFailed);
      refWin.webContents.once('render-process-gone', onFailed);
      refWin.once('closed', onFailed);
    });
  }

  if (refWin.isDestroyed() || params.isQuitting()) {
    throw new Error('REFERENCE_WINDOW_CLOSED_BEFORE_RENDER');
  }
  const activeAfterLoad = params.getActiveCard();
  if (!activeAfterLoad) {
    throw new Error('REFERENCE_WINDOW_CLOSED_BEFORE_RENDER');
  }
  if (activeAfterLoad.cardId !== expectedCardId) {
    throw new Error('REFERENCE_CARD_SUPERSEDED');
  }

  params.pushBootstrapState(refWin);

  const remainingRenderMs = Math.max(10, deadlineMs - getNowMs());
  const checkScript = buildReferenceCardRenderCheckScript(expectedCardId, remainingRenderMs);

  const renderStatus = await new Promise<string>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(fallbackTimer);
      if (!refWin.isDestroyed()) {
        refWin.webContents.removeListener('did-fail-load', onFailed);
        refWin.webContents.removeListener('render-process-gone', onFailed);
      }
      refWin.removeListener('closed', onFailed);
    };
    const onFailed = () => {
      cleanup();
      reject(new Error('REFERENCE_WINDOW_RENDER_ABORTED'));
    };
    // Safety fallback if the renderer process freezes completely; under normal timeout,
    // checkScript's internal timer fires first at remainingRenderMs and disconnects its MutationObserver.
    const fallbackTimer = setTimeout(() => {
      cleanup();
      reject(new Error('REFERENCE_WINDOW_RENDER_TIMEOUT'));
    }, remainingRenderMs + 250);

    refWin.webContents.once('did-fail-load', onFailed);
    refWin.webContents.once('render-process-gone', onFailed);
    refWin.once('closed', onFailed);

    refWin.webContents
      .executeJavaScript(checkScript, true)
      .then(val => {
        cleanup();
        resolve(typeof val === 'string' ? val : 'failed');
      })
      .catch(() => {
        cleanup();
        reject(new Error('REFERENCE_WINDOW_EXEC_FAILED'));
      });
  });

  if (renderStatus === 'superseded') {
    throw new Error('REFERENCE_CARD_SUPERSEDED');
  }
  if (renderStatus !== 'matched') {
    const activeOnTimeout = params.getActiveCard();
    if (activeOnTimeout && activeOnTimeout.cardId !== expectedCardId) {
      throw new Error('REFERENCE_CARD_SUPERSEDED');
    }
    throw new Error('REFERENCE_WINDOW_RENDER_TIMEOUT');
  }
  if (refWin.isDestroyed() || params.isQuitting()) {
    throw new Error('REFERENCE_WINDOW_NOT_RENDERED');
  }
  const finalActive = params.getActiveCard();
  if (!finalActive) {
    throw new Error('REFERENCE_WINDOW_NOT_RENDERED');
  }
  if (finalActive.cardId !== expectedCardId) {
    throw new Error('REFERENCE_CARD_SUPERSEDED');
  }
}

export interface CoordinatorHostAdapter {
  nowMs: () => number;
  isMac: boolean;
  ensurePaletteWindow: () => PaletteWindowHandle;
  getPaletteWindow: () => PaletteWindowHandle | null;
  ensureReferenceWindow: () => WindowPort;
  getReferenceWindow: () => WindowPort | null;
  clearEphemeralReferenceSession?: () => void;
  ensureWorkbenchWindow: () => WindowPort;
  getWorkbenchWindow: () => WindowPort | null;
  /** Called ONLY when no other own window (Reference/Workbench) is visible and external focus must be restored. */
  hideAppForExternalFocus: () => void;
  onBroadcastState: () => void;
  initialDiagnosticsEnabled?: boolean;
  wakeupTimeoutMs?: number;
  idleDestroyDelayMs?: number;
}

const MAX_DIAGNOSTIC_SAMPLES = 200;
const DEFAULT_WAKEUP_TIMEOUT_MS = 1500;
/** Default 5-minute idle eviction balances fast burst re-summons with ~46 MiB memory reclamation when idle. */
export const DEFAULT_IDLE_DESTROY_DELAY_MS = 5 * 60 * 1000;

interface MutableBucket {
  attempts: number;
  succeeded: number;
  failed: {
    timeout: number;
    cancelled: number;
    superseded: number;
  };
  samplesMs: number[];
}

interface MutableSourceBucket {
  attempts: number;
  succeeded: number;
  failedTotal: number;
  samplesMs: number[];
}

function createEmptyBucket(): MutableBucket {
  return {
    attempts: 0,
    succeeded: 0,
    failed: { timeout: 0, cancelled: 0, superseded: 0 },
    samplesMs: [],
  };
}

function createEmptySourceBucket(): MutableSourceBucket {
  return {
    attempts: 0,
    succeeded: 0,
    failedTotal: 0,
    samplesMs: [],
  };
}

function snapshotBucket(b: MutableBucket): WakeupBucketStats {
  return {
    attempts: b.attempts,
    succeeded: b.succeeded,
    failed: { ...b.failed },
    samplesMs: [...b.samplesMs],
    lastMs: b.samplesMs.length > 0 ? b.samplesMs[b.samplesMs.length - 1]! : null,
    p50Ms: percentile(b.samplesMs, 50),
    p95Ms: percentile(b.samplesMs, 95),
  };
}

function snapshotSourceBucket(b: MutableSourceBucket): WakeupSourceSummary {
  return {
    attempts: b.attempts,
    succeeded: b.succeeded,
    failedTotal: b.failedTotal,
    lastMs: b.samplesMs.length > 0 ? b.samplesMs[b.samplesMs.length - 1]! : null,
    p50Ms: percentile(b.samplesMs, 50),
    p95Ms: percentile(b.samplesMs, 95),
  };
}

function sameReferenceRowSnapshot(a: SearchResultRow, b: SearchResultRow): boolean {
  if (
    a.partitionId !== b.partitionId ||
    a.postId !== b.postId ||
    a.postUrl !== b.postUrl ||
    a.authorHandle !== b.authorHandle ||
    a.authorName !== b.authorName ||
    a.publishedDate !== b.publishedDate ||
    a.text !== b.text ||
    a.isExcerpt !== b.isExcerpt ||
    (a.codeSnippet ?? undefined) !== (b.codeSnippet ?? undefined) ||
    a.isSyntheticSample !== b.isSyntheticSample ||
    a.externalLinks.length !== b.externalLinks.length
  ) {
    return false;
  }
  for (let i = 0; i < a.externalLinks.length; i += 1) {
    const la = a.externalLinks[i]!;
    const lb = b.externalLinks[i]!;
    if (la.url !== lb.url || la.label !== lb.label || Boolean(la.isShortLink) !== Boolean(lb.isShortLink)) {
      return false;
    }
  }
  return true;
}

function canReuseActiveCardIdentity(
  active: ReferenceCardData | null,
  incoming: Omit<ReferenceCardData, 'cardId'> & { cardId?: string },
): active is ReferenceCardData {
  if (!active || incoming.cardId) return false;
  return (
    active.sourcePartitionId === incoming.sourcePartitionId &&
    active.sourceDisplayHandle === incoming.sourceDisplayHandle &&
    (active.originPairingId ?? undefined) === (incoming.originPairingId ?? undefined) &&
    sameReferenceRowSnapshot(active.row, incoming.row)
  );
}

interface PendingWakeup {
  nonce: number;
  paletteInstanceId: number;
  source: WakeupTriggerSource;
  kind: WakeupLatencyKind;
  startedAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Coordinates the 3 desktop windows (`PaletteWindow`, `ReferenceWindow`, `WorkbenchWindow`)
 * with strict focus attribution, stale-receipt guards, ephemeral card isolation, and controllable idle eviction.
 */
export function createWindowCoordinator(host: CoordinatorHostAdapter) {
  let diagnosticsEnabled = host.initialDiagnosticsEnabled ?? false;
  const wakeupTimeoutMs = host.wakeupTimeoutMs ?? DEFAULT_WAKEUP_TIMEOUT_MS;
  let idleDestroyDelayMs = host.idleDestroyDelayMs ?? DEFAULT_IDLE_DESTROY_DELAY_MS;

  let activeReferenceCard: ReferenceCardData | null = null;
  let referenceCardSeq = 0;

  let wakeupNonce = 0;
  let completedNonce: number | null = null;
  let pendingWakeup: PendingWakeup | null = null;
  let hasEverSummonedPalette = false;

  let appColdStartReadyMs: number | null = null;
  let idleEvictionCount = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimerGeneration = 0;
  let inFlightPaletteOps = 0;

  let byKind: Record<WakeupLatencyKind, MutableBucket> = {
    cold_first: createEmptyBucket(),
    warm_hidden: createEmptyBucket(),
    rebuilt_after_destroy: createEmptyBucket(),
  };

  let bySource: Record<WakeupTriggerSource, MutableSourceBucket> = {
    global_shortcut: createEmptySourceBucket(),
    tray_menu: createEmptySourceBucket(),
    workbench_ui: createEmptySourceBucket(),
    ipc_test: createEmptySourceBucket(),
  };

  let wasExternalAppActiveBeforePalette = false;
  let suppressNextBlurDismiss = false;

  function cancelPendingWakeupTimer(pw: PendingWakeup | null) {
    if (pw?.timer) {
      clearTimeout(pw.timer);
      pw.timer = null;
    }
  }

  function cancelIdleEvictionTimer() {
    idleTimerGeneration += 1;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function resetDiagnosticBuckets() {
    byKind = {
      cold_first: createEmptyBucket(),
      warm_hidden: createEmptyBucket(),
      rebuilt_after_destroy: createEmptyBucket(),
    };
    bySource = {
      global_shortcut: createEmptySourceBucket(),
      tray_menu: createEmptySourceBucket(),
      workbench_ui: createEmptySourceBucket(),
      ipc_test: createEmptySourceBucket(),
    };
  }

  function recordAttemptStart(kind: WakeupLatencyKind, source: WakeupTriggerSource) {
    if (!diagnosticsEnabled) return;
    byKind[kind].attempts += 1;
    bySource[source].attempts += 1;
  }

  function recordAttemptFailure(pw: PendingWakeup, reason: WakeupFailureReason) {
    cancelPendingWakeupTimer(pw);
    if (!diagnosticsEnabled) return;
    byKind[pw.kind].failed[reason] += 1;
    bySource[pw.source].failedTotal += 1;
  }

  function recordAttemptSuccess(pw: PendingWakeup, elapsedMs: number) {
    cancelPendingWakeupTimer(pw);
    if (!diagnosticsEnabled) return;
    const kb = byKind[pw.kind];
    kb.succeeded += 1;
    kb.samplesMs.push(elapsedMs);
    if (kb.samplesMs.length > MAX_DIAGNOSTIC_SAMPLES) kb.samplesMs.shift();

    const sb = bySource[pw.source];
    sb.succeeded += 1;
    sb.samplesMs.push(elapsedMs);
    if (sb.samplesMs.length > MAX_DIAGNOSTIC_SAMPLES) sb.samplesMs.shift();
  }

  function failCurrentPendingIfAny(reason: WakeupFailureReason) {
    if (!pendingWakeup) return;
    const pw = pendingWakeup;
    pendingWakeup = null;
    recordAttemptFailure(pw, reason);
  }

  function isOwnWindowFocused(): boolean {
    const pal = host.getPaletteWindow()?.win ?? null;
    const wins = [pal, host.getReferenceWindow(), host.getWorkbenchWindow()];
    return wins.some(w => !!w && !w.isDestroyed() && w.isFocused());
  }

  function hasOtherVisibleOwnWindows(): boolean {
    const refWin = host.getReferenceWindow();
    const wbWin = host.getWorkbenchWindow();
    const refVisible = !!refWin && !refWin.isDestroyed() && refWin.isVisible();
    const wbVisible = !!wbWin && !wbWin.isDestroyed() && wbWin.isVisible();
    return refVisible || wbVisible;
  }

  function scheduleIdleEviction(targetInstanceId: number) {
    cancelIdleEvictionTimer();
    if (idleDestroyDelayMs <= 0) return;
    const expectedGen = idleTimerGeneration;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (expectedGen !== idleTimerGeneration) return;
      const current = host.getPaletteWindow();
      if (!current || current.instanceId !== targetInstanceId) return;
      const { win } = current;
      if (win.isDestroyed() || win.isVisible() || win.isFocused()) return;
      if (pendingWakeup !== null || inFlightPaletteOps > 0) return;
      win.destroy();
      idleEvictionCount += 1;
      host.onBroadcastState();
    }, idleDestroyDelayMs);
    idleTimer.unref?.();
  }

  return {
    recordColdStartReady(elapsedMs: number) {
      appColdStartReadyMs = Math.round(elapsedMs * 100) / 100;
    },

    isDiagnosticsEnabled(): boolean {
      return diagnosticsEnabled;
    },

    setDiagnosticsEnabled(enabled: boolean) {
      diagnosticsEnabled = enabled;
      if (!enabled) {
        failCurrentPendingIfAny('cancelled');
        resetDiagnosticBuckets();
      }
      host.onBroadcastState();
    },

    clearDiagnostics() {
      failCurrentPendingIfAny('cancelled');
      resetDiagnosticBuckets();
      host.onBroadcastState();
    },

    notifyPartitionSwitched(nextPartitionId?: string | null, options?: { broadcast?: boolean }) {
      // PRIVACY-AND-METRICS.md §2 #3: wipe ephemeral diagnostic session on account/partition switch
      if (diagnosticsEnabled) {
        failCurrentPendingIfAny('cancelled');
        resetDiagnosticBuckets();
      }
      // DESIGN-SYSTEM.md §4 #2: default-hide other partitions' ephemeral reference cards on account switch
      if (nextPartitionId !== undefined && activeReferenceCard) {
        const refWin = host.getReferenceWindow();
        if (refWin && !refWin.isDestroyed()) {
          if (activeReferenceCard.sourcePartitionId !== nextPartitionId) {
            refWin.hide();
          } else {
            refWin.showInactive();
          }
        }
        if (options?.broadcast ?? true) {
          host.onBroadcastState();
        }
      }
    },

    setIdleDestroyDelayMs(delayMs: number) {
      idleDestroyDelayMs = Math.max(0, Math.floor(delayMs));
      const pal = host.getPaletteWindow();
      if (pal && !pal.win.isDestroyed() && !pal.win.isVisible()) {
        scheduleIdleEviction(pal.instanceId);
      } else {
        cancelIdleEvictionTimer();
      }
    },

    beginPaletteOperation(): () => void {
      inFlightPaletteOps += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        inFlightPaletteOps = Math.max(0, inFlightPaletteOps - 1);
      };
    },

    getActiveReferenceCard(): ReferenceCardData | null {
      return activeReferenceCard;
    },

    getActiveReferenceSummary(): ReferenceCardSummary | null {
      if (!activeReferenceCard) return null;
      return {
        cardId: activeReferenceCard.cardId,
        sourcePartitionId: activeReferenceCard.sourcePartitionId,
        sourceDisplayHandle: activeReferenceCard.sourceDisplayHandle,
      };
    },

    getWakeupNonce(): number {
      return wakeupNonce;
    },

    /**
     * Entry timestamp `entryStartedAtMs` MUST be captured at the shortcut/menu entry
     * BEFORE `ensurePaletteWindow()` creates or loads the BrowserWindow.
     */
    summonPalette(
      source: WakeupTriggerSource = 'workbench_ui',
      entryStartedAtMs?: number,
    ): number {
      const startedAtMs = entryStartedAtMs ?? host.nowMs();
      cancelIdleEvictionTimer();

      const existing = host.getPaletteWindow();
      const existedAlive = !!existing && !existing.win.isDestroyed();

      if (existedAlive && existing!.win.isVisible() && existing!.win.isFocused() && !pendingWakeup) {
        this.dismissPalette('escape_cancel');
        return wakeupNonce;
      }

      if (pendingWakeup) {
        failCurrentPendingIfAny('superseded');
      }

      wasExternalAppActiveBeforePalette = !isOwnWindowFocused();

      let kind: WakeupLatencyKind;
      if (!hasEverSummonedPalette) {
        hasEverSummonedPalette = true;
        kind = 'cold_first';
      } else if (!existedAlive) {
        kind = 'rebuilt_after_destroy';
      } else {
        kind = 'warm_hidden';
      }

      const { win: pal, instanceId } = host.ensurePaletteWindow();
      wakeupNonce += 1;
      const nonce = wakeupNonce;
      recordAttemptStart(kind, source);

      const pw: PendingWakeup = {
        nonce,
        paletteInstanceId: instanceId,
        source,
        kind,
        startedAtMs,
        timer: null,
      };
      if (wakeupTimeoutMs > 0) {
        pw.timer = setTimeout(() => {
          if (pendingWakeup?.nonce === nonce) {
            pendingWakeup = null;
            recordAttemptFailure(pw, 'timeout');
            host.onBroadcastState();
          }
        }, wakeupTimeoutMs);
        pw.timer.unref?.();
      }
      pendingWakeup = pw;

      pal.show();
      pal.focus();
      host.onBroadcastState();
      return nonce;
    },

    reportPaletteInputFocused(input: {
      wakeupNonce: number;
      paletteInstanceId: number;
      senderMatchesPalette: boolean;
    }): { accepted: boolean; reason?: string } {
      if (!input.senderMatchesPalette) {
        return { accepted: false, reason: 'untrusted_sender' };
      }
      if (completedNonce === input.wakeupNonce) {
        return { accepted: false, reason: 'duplicate_receipt' };
      }
      if (!pendingWakeup) {
        return { accepted: false, reason: 'no_pending_wakeup' };
      }
      if (pendingWakeup.nonce !== input.wakeupNonce) {
        return { accepted: false, reason: 'stale_nonce' };
      }
      if (pendingWakeup.paletteInstanceId !== input.paletteInstanceId) {
        return { accepted: false, reason: 'stale_window_instance' };
      }

      const current = host.getPaletteWindow();
      if (!current || current.instanceId !== input.paletteInstanceId || current.win.isDestroyed()) {
        return { accepted: false, reason: 'window_destroyed' };
      }
      if (!current.win.isVisible() || !current.win.isFocused()) {
        return { accepted: false, reason: 'window_not_visible_or_focused' };
      }

      const pw = pendingWakeup;
      pendingWakeup = null;
      completedNonce = input.wakeupNonce;
      const elapsed = Math.max(0, Math.round((host.nowMs() - pw.startedAtMs) * 100) / 100);
      recordAttemptSuccess(pw, elapsed);
      host.onBroadcastState();
      return { accepted: true };
    },

    dismissPalette(reason: 'copy_complete' | 'escape_cancel' | 'external_blur') {
      if (pendingWakeup) {
        failCurrentPendingIfAny('cancelled');
      }

      const current = host.getPaletteWindow();
      const pal = current?.win ?? null;
      if (!current || !pal || pal.isDestroyed() || !pal.isVisible()) return;

      suppressNextBlurDismiss = true;
      try {
        if (reason === 'external_blur') {
          // User actively clicked another window -> hide palette only, never override their new focus!
          pal.hide();
        } else if (wasExternalAppActiveBeforePalette) {
          // Enter or Esc returning to external fullscreen/normal editor:
          // Never call app.hide() when ReferenceWindow or WorkbenchWindow is visible,
          // otherwise ReferenceWindow would vanish!
          pal.blur();
          pal.hide();
          if (host.isMac && !hasOtherVisibleOwnWindows()) {
            host.hideAppForExternalFocus();
          }
        } else {
          pal.hide();
        }
      } finally {
        suppressNextBlurDismiss = false;
      }

      scheduleIdleEviction(current.instanceId);
      host.onBroadcastState();
    },

    handlePaletteWindowBlur() {
      if (suppressNextBlurDismiss) return;
      this.dismissPalette('external_blur');
    },

    pinReferenceCard(card: Omit<ReferenceCardData, 'cardId'> & { cardId?: string }): ReferenceCardData {
      let uniqueCardId: string;
      if (card.cardId) {
        uniqueCardId = card.cardId;
      } else if (canReuseActiveCardIdentity(activeReferenceCard, card)) {
        uniqueCardId = activeReferenceCard.cardId;
      } else {
        referenceCardSeq += 1;
        uniqueCardId = `ref_${referenceCardSeq}`;
      }
      activeReferenceCard = {
        ...card,
        cardId: uniqueCardId,
      };
      const refWin = host.ensureReferenceWindow();
      refWin.showInactive();
      host.onBroadcastState();
      return activeReferenceCard;
    },

    closeReferenceCard(cardId?: string): { closed: boolean; reason?: string } {
      if (cardId && (!activeReferenceCard || activeReferenceCard.cardId !== cardId)) {
        return { closed: false, reason: 'stale_card_id' };
      }
      activeReferenceCard = null;
      const refWin = host.getReferenceWindow();
      if (refWin && !refWin.isDestroyed()) {
        refWin.destroy();
      }
      host.clearEphemeralReferenceSession?.();
      host.onBroadcastState();
      return { closed: true };
    },

    openWorkbench() {
      const wb = host.ensureWorkbenchWindow();
      wb.show();
      wb.focus();
      host.onBroadcastState();
    },

    closeWorkbenchAndFreeRenderer() {
      const wb = host.getWorkbenchWindow();
      if (wb && !wb.isDestroyed()) {
        wb.destroy();
      }
      host.onBroadcastState();
    },

    wipeAllEphemeralOnQuit() {
      cancelIdleEvictionTimer();
      failCurrentPendingIfAny('cancelled');
      activeReferenceCard = null;
      resetDiagnosticBuckets();
      host.clearEphemeralReferenceSession?.();
    },

    getMetrics(): DesktopRuntimeMetrics {
      const wb = host.getWorkbenchWindow();
      const ref = host.getReferenceWindow();
      const pal = host.getPaletteWindow();
      const coldSnap = snapshotBucket(byKind.cold_first);
      const warmSnap = snapshotBucket(byKind.warm_hidden);
      const rebuiltSnap = snapshotBucket(byKind.rebuilt_after_destroy);

      return {
        diagnosticsEnabled,
        appColdStartReadyMs,
        coldFirstWakeupMs: diagnosticsEnabled ? coldSnap.lastMs : null,
        warmWakeupCount: diagnosticsEnabled ? warmSnap.succeeded : 0,
        lastWarmWakeupMs: diagnosticsEnabled ? warmSnap.lastMs : null,
        warmWakeupMedianMs: diagnosticsEnabled ? warmSnap.p50Ms : null,
        rebuiltWakeupMedianMs: diagnosticsEnabled ? rebuiltSnap.p50Ms : null,
        byKind: {
          cold_first: coldSnap,
          warm_hidden: warmSnap,
          rebuilt_after_destroy: rebuiltSnap,
        },
        bySource: {
          global_shortcut: snapshotSourceBucket(bySource.global_shortcut),
          tray_menu: snapshotSourceBucket(bySource.tray_menu),
          workbench_ui: snapshotSourceBucket(bySource.workbench_ui),
          ipc_test: snapshotSourceBucket(bySource.ipc_test),
        },
        idleEvictionDelayMs: idleDestroyDelayMs,
        idleEvictionCount,
        paletteInstanceId: pal?.instanceId ?? 0,
        paletteRendererAlive: !!pal && !pal.win.isDestroyed(),
        referenceRendererAlive: !!ref && !ref.isDestroyed(),
        workbenchRendererAlive: !!wb && !wb.isDestroyed(),
        referenceWindowVisible: !!ref && !ref.isDestroyed() && ref.isVisible(),
        paletteWindowVisible: !!pal && !pal.win.isDestroyed() && pal.win.isVisible(),
      };
    },
  };
}
