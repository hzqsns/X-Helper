import { bridge } from '../runtime/bridge';
import { createDesktopRecallPort } from '../runtime/recall-port';
import { useEffect, useMemo, useRef, useState } from 'react';
import '../shared/ui02.css';
import { QuickPaletteView } from '../pages/palette/PalettePage';
import { ReferenceCardView } from '../pages/reference-card/ReferenceCardView';
import { DesktopWorkbenchView } from './WorkbenchLayout';
import type { DesktopBootstrapState } from '../../ipc/registry';

const searchParams = new URLSearchParams(window.location.search);
const windowRole = searchParams.get('window') ?? 'workbench';
const urlPaletteInstanceId = Number(searchParams.get('instanceId') ?? '0') || 0;

function isSearchInputTrulyPlayable(): boolean {
  if (document.visibilityState !== 'visible' || !document.hasFocus()) {
    return false;
  }
  const active = document.activeElement;
  return (
    active instanceof HTMLInputElement &&
    active.dataset.xhSearchInput === 'true' &&
    !active.disabled &&
    !active.readOnly
  );
}

export function DesktopRoot() {
  const [state, setState] = useState<DesktopBootstrapState | null>(null);
  const stateRef = useRef<DesktopBootstrapState | null>(null);
  const reportedKeysRef = useRef<Set<string>>(new Set());
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const recallPort = useMemo(
    () =>
      windowRole === 'workbench' && typeof bridge?.listRecallPartitions === 'function'
        ? createDesktopRecallPort(bridge)
        : undefined,
    [],
  );

  stateRef.current = state;

  useEffect(() => {
    void bridge.getBootstrapState().then(setState);
    return bridge.onStateUpdate(setState);
  }, []);

  useEffect(() => {
    if (!state) return;
    document.body.classList.toggle('xh-dark', state.prefs.theme === 'dark');
    document.documentElement.setAttribute('data-xh-theme', state.prefs.theme);
  }, [state]);

  useEffect(() => {
    if (windowRole !== 'palette') return;

    const tryReportFocus = () => {
      const cur = stateRef.current;
      if (!cur) return;
      const nonce = cur.paletteSession?.wakeupNonce ?? cur.wakeupNonce;
      const instanceId = cur.paletteSession?.paletteInstanceId ?? urlPaletteInstanceId;
      if (nonce <= 0 || instanceId <= 0) return;

      const key = `${instanceId}:${nonce}`;
      if (reportedKeysRef.current.has(key) || inFlightKeysRef.current.has(key)) return;
      if (!isSearchInputTrulyPlayable()) return;

      inFlightKeysRef.current.add(key);
      void bridge
        .reportPaletteInputFocused({ wakeupNonce: nonce, paletteInstanceId: instanceId })
        .then(res => {
          inFlightKeysRef.current.delete(key);
          if (res.accepted) {
            reportedKeysRef.current.add(key);
          }
        })
        .catch(() => {
          inFlightKeysRef.current.delete(key);
        });
    };

    const scheduleCheck = () => {
      requestAnimationFrame(tryReportFocus);
    };

    window.addEventListener('focus', scheduleCheck);
    document.addEventListener('focusin', scheduleCheck);
    document.addEventListener('visibilitychange', scheduleCheck);
    scheduleCheck();

    return () => {
      window.removeEventListener('focus', scheduleCheck);
      document.removeEventListener('focusin', scheduleCheck);
      document.removeEventListener('visibilitychange', scheduleCheck);
    };
  }, [state?.wakeupNonce, state?.paletteSession?.wakeupNonce, state?.selectedPartitionId]);

  if (!state) return null;

  if (windowRole === 'palette') {
    return (
      <QuickPaletteView
        theme={state.prefs.theme}
        partitions={state.partitions}
        records={state.records}
        revision={state.revision}
        search={state.storageStatus === 'ready' ? bridge.searchPartition : undefined}
        selectedPartitionId={state.selectedPartitionId}
        onSelectPartition={id => void bridge.selectPartition(id)}
        storageStatus={state.storageStatus}
        nowMs={state.clockNowMs}
        wakeupNonce={state.paletteSession?.wakeupNonce ?? state.wakeupNonce}
        initialQueryBuffer={state.paletteSession?.initialQueryBuffer}
        host={{
          copyText: text => bridge.copyText(text),
          openExternalHttps: url => bridge.openExternalHttps(url),
          pinToReferenceWindow: async row => {
            await bridge.pinReferenceCard(row);
          },
          updateBookmarkStatus: async (row, status) => {
            const res = await bridge.updateBookmarkStatus({
              partitionId: row.partitionId,
              postId: row.postId,
              saveId: row.saveId,
              status,
            });
            setState(res.state);
            if (!res.ok) throw new Error(res.error);
          },
          openWorkbenchSection: async sec => {
            await bridge.openWorkbenchSection(
              sec === 'settings' ? 'settings' : sec === 'recall' ? 'recall' : 'library',
            );
          },
          dismissAndRestoreFocus: reason => bridge.dismissPalette(reason),
        }}
      />
    );
  }

  if (windowRole === 'reference') {
    return (
      <ReferenceCardView
        key={state.activeReferenceCard?.cardId ?? 'empty'}
        theme={state.prefs.theme}
        card={state.activeReferenceCard}
        currentDesktopPartitionId={state.selectedPartitionId}
        onCopyText={text => bridge.copyText(text)}
        onSaveCard={async (cardId, confirmCrossPartition) => {
          const res = await bridge.saveReferenceCard({ cardId, confirmCrossPartition });
          setState(prev => (prev?.activeReferenceCard?.cardId === cardId ? res.state : prev));
          return res;
        }}
        onCloseDestroy={async cardId => {
          await bridge.closeReferenceCard(cardId);
        }}
      />
    );
  }

  return (
    <DesktopWorkbenchView
      key={state.navigationSeq}
      activeSection={state.activeWorkbenchSection}
      prefs={state.prefs}
      partitions={state.partitions}
      records={state.records}
      revision={state.revision}
      search={state.storageStatus === 'ready' ? bridge.searchPartition : undefined}
      queryInsights={state.storageStatus === 'ready' ? bridge.getBookmarkLiveInsights : undefined}
      recallPort={recallPort}
      recallInvalidationSeq={state.recallInvalidationSeq}
      recallNotice={state.recallNotice}
      onDismissRecallNotice={async () => {
        if (typeof bridge.clearRecallNotice === 'function') {
          const next = await bridge.clearRecallNotice();
          setState(next);
        }
      }}
      selectedPartitionId={state.selectedPartitionId}
      storageStatus={state.storageStatus}
      nowMs={state.clockNowMs}
      metrics={state.metrics}
      activeReferenceSummary={state.activeReferenceSummary}
      onSelectPartition={id => void bridge.selectPartition(id)}
      onChangeTheme={async theme => {
        await bridge.setTheme(theme);
      }}
      onChangeShortcut={async shortcut => {
        const res = await bridge.setShortcut(shortcut);
        return {
          ok: res.ok,
          error: res.error,
          activeShortcut: res.activeShortcut,
          rolledBack: res.rolledBack,
        };
      }}
      onToggleSimulatedPairing={async () => {
        await bridge.toggleSimulatedPairing();
      }}
      onToggleDiagnostics={async enabled => {
        await bridge.setDiagnosticsEnabled(enabled);
      }}
      onClearDiagnostics={async () => {
        await bridge.clearDiagnostics();
      }}
      onSummonPalette={() => bridge.summonPalette('workbench_ui')}
      onPinReferenceCard={async row => {
        await bridge.pinReferenceCard(row);
      }}
      onCopyText={text => bridge.copyText(text)}
      onOpenExternal={url => bridge.openExternalHttps(url)}
      onUpdateBookmarkStatus={async (row, status) => {
        const res = await bridge.updateBookmarkStatus({
          partitionId: row.partitionId,
          postId: row.postId,
          saveId: row.saveId,
          status,
        });
        setState(res.state);
        if (!res.ok) throw new Error(res.error);
      }}
    />
  );
}
