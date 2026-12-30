import { describe, expect, it, vi } from 'vitest';
import { createWindowCoordinator } from '../../../core/windows/coordinator';
import type { PaletteWindowHandle, WindowPort } from '../../../core/windows/coordinator';
import { PHASE1_SYNTHETIC_PARTITIONS, PHASE1_SYNTHETIC_RECORDS, SYNTHETIC_BASE_NOW_MS } from '../../../../../../../tests/fixtures/demo';
import { searchSinglePartition } from '@xh/domain';

function createFakeWindow(options?: { focusable?: boolean }): WindowPort & {
  state: { visible: boolean; focused: boolean; destroyed: boolean; showInactiveCalls: number };
} {
  const focusable = options?.focusable ?? true;
  const state = { visible: false, focused: false, destroyed: false, showInactiveCalls: 0 };
  return {
    state,
    isVisible: () => !state.destroyed && state.visible,
    isFocused: () => !state.destroyed && state.focused,
    isDestroyed: () => state.destroyed,
    show: () => {
      if (state.destroyed) return;
      state.visible = true;
    },
    showInactive: () => {
      if (state.destroyed) return;
      state.visible = true;
      state.showInactiveCalls += 1;
      // showInactive MUST NOT grab keyboard focus!
    },
    hide: () => {
      state.visible = false;
      state.focused = false;
    },
    focus: () => {
      if (state.destroyed || !focusable) return;
      state.focused = true;
    },
    blur: () => {
      state.focused = false;
    },
    destroy: () => {
      state.visible = false;
      state.focused = false;
      state.destroyed = true;
    },
  };
}

describe('Focus timing attribution, false-focus counterexample & wakeup failure denominators (§1)', () => {
  it('rejects hidden-window activeElement counterexample, late/duplicate/stale receipts, and tracks superseded/cancelled/timeout & source buckets', () => {
    vi.useFakeTimers();
    try {
      let clock = 1000;
      let instanceSeq = 0;
      let palette: (PaletteWindowHandle & { win: ReturnType<typeof createFakeWindow> }) | null = null;
      let reference: ReturnType<typeof createFakeWindow> | null = null;
      let workbench: ReturnType<typeof createFakeWindow> | null = null;

      // Pre-warmed hidden PaletteWindow (simulates hidden window already having activeElement === INPUT!)
      const ensurePalette = () => {
        if (!palette || palette.win.isDestroyed()) {
          instanceSeq += 1;
          // Window creation itself costs 18ms before ensurePaletteWindow returns!
          clock += 18;
          palette = { win: createFakeWindow(), instanceId: instanceSeq };
        }
        return palette;
      };
      ensurePalette();

      const coord = createWindowCoordinator({
        nowMs: () => clock,
        isMac: true,
        initialDiagnosticsEnabled: true,
        wakeupTimeoutMs: 500,
        idleDestroyDelayMs: 1200,
        ensurePaletteWindow: ensurePalette,
        getPaletteWindow: () => (palette && !palette.win.isDestroyed() ? palette : null),
        ensureReferenceWindow: () =>
          reference && !reference.isDestroyed()
            ? reference
            : (reference = createFakeWindow({ focusable: false })),
        getReferenceWindow: () => reference,
        ensureWorkbenchWindow: () =>
          workbench && !workbench.isDestroyed() ? workbench : (workbench = createFakeWindow()),
        getWorkbenchWindow: () => workbench,
        hideAppForExternalFocus: () => {},
        onBroadcastState: () => {},
      });

      // 1. Astra counterexample: hidden pre-warmed window sends focus receipt while visible=false & focused=false
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: 0,
          paletteInstanceId: palette!.instanceId,
          senderMatchesPalette: true,
        }),
      ).toEqual({ accepted: false, reason: 'no_pending_wakeup' });

      // 2. Cold first wakeup via global_shortcut: entry timestamp t=2000 captured BEFORE show/focus
      clock = 2000;
      const n1 = coord.summonPalette('global_shortcut', 2000);
      // Suppose OS hasn't granted focus yet (focused=false while visible=true) -> MUST reject!
      palette!.win.blur();
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: n1,
          paletteInstanceId: palette!.instanceId,
          senderMatchesPalette: true,
        }),
      ).toEqual({ accepted: false, reason: 'window_not_visible_or_focused' });

      // Spoofed sender (e.g. from workbench window) -> MUST reject!
      palette!.win.focus();
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: n1,
          paletteInstanceId: palette!.instanceId,
          senderMatchesPalette: false,
        }),
      ).toEqual({ accepted: false, reason: 'untrusted_sender' });

      // Real focus arrives at t=2036 -> accepted once!
      clock = 2036;
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: n1,
          paletteInstanceId: palette!.instanceId,
          senderMatchesPalette: true,
        }),
      ).toEqual({ accepted: true });

      // Duplicate receipt for same nonce -> rejected, never double-counted!
      clock = 2040;
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: n1,
          paletteInstanceId: palette!.instanceId,
          senderMatchesPalette: true,
        }),
      ).toEqual({ accepted: false, reason: 'duplicate_receipt' });

      expect(coord.getMetrics().byKind.cold_first).toMatchObject({
        attempts: 1,
        succeeded: 1,
        samplesMs: [36],
        p50Ms: 36,
        p95Ms: 36,
      });

      // 3. Dismiss & test cancelled + late receipt after dismiss
      coord.dismissPalette('escape_cancel');
      clock = 3000;
      const n2 = coord.summonPalette('tray_menu', 3000);
      // Dismissed before focus receipt arrived!
      coord.dismissPalette('escape_cancel');
      // Late receipt arrives after window already dismissed -> rejected, counted in failed.cancelled!
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: n2,
          paletteInstanceId: palette!.instanceId,
          senderMatchesPalette: true,
        }),
      ).toEqual({ accepted: false, reason: 'no_pending_wakeup' });
      expect(coord.getMetrics().byKind.warm_hidden).toMatchObject({
        attempts: 1,
        succeeded: 0,
        failed: { timeout: 0, cancelled: 1, superseded: 0 },
      });
      expect(coord.getMetrics().bySource.tray_menu).toMatchObject({
        attempts: 1,
        succeeded: 0,
        failedTotal: 1,
      });

      // 4. Rapid consecutive wakeups (superseded) & timeout
      clock = 4000;
      const n3 = coord.summonPalette('global_shortcut', 4000);
      palette!.win.blur(); // not focused yet so next summon doesn't toggle-hide
      clock = 4010;
      const n4 = coord.summonPalette('global_shortcut', 4010);
      expect(n4).toBeGreaterThan(n3);
      // n3 receipt arrives late -> stale_nonce!
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: n3,
          paletteInstanceId: palette!.instanceId,
          senderMatchesPalette: true,
        }),
      ).toEqual({ accepted: false, reason: 'stale_nonce' });

      // Let n4 time out without receiving focus receipt!
      vi.advanceTimersByTime(550);
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: n4,
          paletteInstanceId: palette!.instanceId,
          senderMatchesPalette: true,
        }),
      ).toEqual({ accepted: false, reason: 'no_pending_wakeup' });

      expect(coord.getMetrics().byKind.warm_hidden).toMatchObject({
        attempts: 3,
        succeeded: 0,
        failed: { timeout: 1, cancelled: 1, superseded: 1 },
      });

      // 5. Idle eviction & rebuild latency (entry clock captured BEFORE 18ms window creation!)
      coord.dismissPalette('escape_cancel');
      const oldInstanceId = palette!.instanceId;
      // Advance 600ms (< 1200ms), summon & dismiss again -> old timer must NOT kill new session prematurely!
      vi.advanceTimersByTime(600);
      clock = 5200;
      const n5 = coord.summonPalette('global_shortcut', 5200);
      clock = 5215;
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: n5,
          paletteInstanceId: oldInstanceId,
          senderMatchesPalette: true,
        }).accepted,
      ).toBe(true);
      coord.dismissPalette('copy_complete');

      // Advance 700ms (total 1300ms since first dismiss, only 700ms since second dismiss) -> still alive!
      vi.advanceTimersByTime(700);
      expect(palette!.win.isDestroyed()).toBe(false);

      // Advance remaining 550ms -> idle eviction destroys hidden PaletteWindow!
      vi.advanceTimersByTime(550);
      expect(palette!.win.isDestroyed()).toBe(true);
      expect(coord.getMetrics().idleEvictionCount).toBe(1);

      // Next summon starts entry clock at t=7000 BEFORE ensurePaletteWindow adds +18ms build time!
      clock = 7000;
      const n6 = coord.summonPalette('global_shortcut', 7000);
      const newInstanceId = palette!.instanceId;
      expect(newInstanceId).toBe(oldInstanceId + 1);

      // Stale receipt claiming oldInstanceId -> rejected!
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: n6,
          paletteInstanceId: oldInstanceId,
          senderMatchesPalette: true,
        }),
      ).toEqual({ accepted: false, reason: 'stale_window_instance' });

      // Ready at clock = 7000 + 18 (window create) + 44 (HTML/React focus) = 7062 -> total 62ms (includes 18ms window build!)
      clock = 7062;
      expect(
        coord.reportPaletteInputFocused({
          wakeupNonce: n6,
          paletteInstanceId: newInstanceId,
          senderMatchesPalette: true,
        }),
      ).toEqual({ accepted: true });

      expect(coord.getMetrics().byKind.rebuilt_after_destroy).toMatchObject({
        attempts: 1,
        succeeded: 1,
        samplesMs: [62],
        p50Ms: 62,
        p95Ms: 62,
      });

      // 6. Partition switch or disabling diagnostics wipes all memory samples immediately
      coord.notifyPartitionSwitched();
      expect(coord.getMetrics().byKind.cold_first.attempts).toBe(0);
      expect(coord.getMetrics().byKind.rebuilt_after_destroy.samplesMs).toHaveLength(0);

      coord.setDiagnosticsEnabled(false);
      expect(coord.getMetrics().diagnosticsEnabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

});

describe('3-Window Coexistence, ReferenceCard destroy & stale-close protection (T-D1-01 / §2)', () => {
  it('destroys ReferenceWindow on close, ignores stale cardId close on rapid switch, and never calls app.hide() while Reference/Workbench visible', () => {
    let clock = 100;
    let instanceSeq = 0;
    let palette: (PaletteWindowHandle & { win: ReturnType<typeof createFakeWindow> }) | null = null;
    let reference: ReturnType<typeof createFakeWindow> | null = null;
    let workbench: ReturnType<typeof createFakeWindow> | null = null;
    const hideAppForExternalFocus = vi.fn();
    const clearEphemeralReferenceSession = vi.fn();

    const coord = createWindowCoordinator({
      nowMs: () => clock,
      isMac: true,
      initialDiagnosticsEnabled: true,
      idleDestroyDelayMs: 0,
      ensurePaletteWindow: () => {
        if (!palette || palette.win.isDestroyed()) {
          instanceSeq += 1;
          palette = { win: createFakeWindow(), instanceId: instanceSeq };
        }
        return palette;
      },
      getPaletteWindow: () => (palette && !palette.win.isDestroyed() ? palette : null),
      ensureReferenceWindow: () =>
        reference && !reference.isDestroyed()
          ? reference
          : (reference = createFakeWindow({ focusable: false })),
      getReferenceWindow: () => reference,
      clearEphemeralReferenceSession,
      ensureWorkbenchWindow: () =>
        workbench && !workbench.isDestroyed() ? workbench : (workbench = createFakeWindow()),
      getWorkbenchWindow: () => workbench,
      hideAppForExternalFocus,
      onBroadcastState: () => {},
    });

    const rows = searchSinglePartition({
      partitionId: 'part_01mori',
      partitions: PHASE1_SYNTHETIC_PARTITIONS,
      records: PHASE1_SYNTHETIC_RECORDS,
      query: '',
      nowMs: SYNTHETIC_BASE_NOW_MS,
    }).items;

    coord.openWorkbench();
    workbench!.blur(); // External Fullscreen VS Code is active!

    // Pin Card A
    const cardA = coord.pinReferenceCard({
      sourcePartitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      row: rows[0]!,
    });
    expect(reference!.isVisible()).toBe(true);
    expect(reference!.isFocused()).toBe(false);

    // Rapidly switch to Card B -> assigns distinct cardId
    const cardB = coord.pinReferenceCard({
      sourcePartitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      row: rows[1]!,
    });
    expect(cardB.cardId).not.toBe(cardA.cardId);

    // Stale close receipt from Card A MUST NOT close Card B!
    expect(coord.closeReferenceCard(cardA.cardId)).toEqual({
      closed: false,
      reason: 'stale_card_id',
    });
    expect(coord.getActiveReferenceCard()?.cardId).toBe(cardB.cardId);
    expect(reference!.isDestroyed()).toBe(false);

    // Summon & dismiss Palette over external editor -> ReferenceWindow & Workbench remain visible, app.hide() NOT called
    const n1 = coord.summonPalette('global_shortcut', 100);
    clock = 128;
    expect(
      coord.reportPaletteInputFocused({
        wakeupNonce: n1,
        paletteInstanceId: palette!.instanceId,
        senderMatchesPalette: true,
      }).accepted,
    ).toBe(true);
    coord.dismissPalette('copy_complete');
    expect(palette!.win.isVisible()).toBe(false);
    expect(reference!.isVisible()).toBe(true);
    expect(hideAppForExternalFocus).not.toHaveBeenCalled();

    // Switching desktop account/partition default-hides other accounts' ReferenceWindow without destroying card state;
    // switching back restores it non-focusably via showInactive()!
    const inactiveCallsBeforeSwitch = reference!.state.showInactiveCalls;
    coord.notifyPartitionSwitched('part_02work');
    expect(reference!.isVisible()).toBe(false);
    expect(reference!.isDestroyed()).toBe(false);
    expect(coord.getActiveReferenceCard()?.cardId).toBe(cardB.cardId);

    coord.notifyPartitionSwitched('part_01mori');
    expect(reference!.isVisible()).toBe(true);
    expect(reference!.isFocused()).toBe(false);
    expect(reference!.state.showInactiveCalls).toBe(inactiveCallsBeforeSwitch + 1);

    // Reverse migration removing sole partition transitions effective selection to null -> hides ReferenceWindow without destroying!
    coord.notifyPartitionSwitched(null, { broadcast: false });
    expect(reference!.isVisible()).toBe(false);
    expect(reference!.isDestroyed()).toBe(false);
    expect(coord.getActiveReferenceCard()?.cardId).toBe(cardB.cardId);

    // Restoring partition A restores ReferenceWindow via showInactive() without stealing focus!
    coord.notifyPartitionSwitched('part_01mori', { broadcast: false });
    expect(reference!.isVisible()).toBe(true);
    expect(reference!.isFocused()).toBe(false);

    // Close Card B -> destroys ReferenceWindow Renderer and clears ephemeral session!
    expect(coord.closeReferenceCard(cardB.cardId)).toEqual({ closed: true });
    expect(coord.getActiveReferenceCard()).toBeNull();
    expect(reference!.isDestroyed()).toBe(true);
    expect(clearEphemeralReferenceSession).toHaveBeenCalledOnce();

    // Re-pinning after destroy creates a brand-new ReferenceWindow cleanly
    const firstRefWin = reference;
    const cardC = coord.pinReferenceCard({
      sourcePartitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      row: rows[0]!,
    });
    expect(reference).not.toBe(firstRefWin);
    expect(reference!.isDestroyed()).toBe(false);
    expect(reference!.isVisible()).toBe(true);

    // Close both ReferenceCard and Workbench -> next external Palette dismiss cleanly calls hideAppForExternalFocus
    coord.closeReferenceCard(cardC.cardId);
    coord.closeWorkbenchAndFreeRenderer();
    coord.summonPalette('global_shortcut', 200);
    coord.dismissPalette('escape_cancel');
    expect(hideAppForExternalFocus).toHaveBeenCalledOnce();
  });
});
