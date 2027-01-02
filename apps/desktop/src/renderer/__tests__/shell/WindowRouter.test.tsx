// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { DesktopBootstrapState } from '../../../ipc/registry';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.replaceChildren();
  vi.resetModules();
  vi.doUnmock('../../runtime/bridge');
});

function makeBootstrapState(overrides: Partial<DesktopBootstrapState> = {}): DesktopBootstrapState {
  return {
    prefs: {
      theme: 'light',
      shortcut: 'Alt+Shift+Space',
      shortcutRegistered: true,
      shortcutError: null,
      launchAtLogin: false,
      simulatedPairingState: 'unpaired_sample',
    },
    selectedPartitionId: null,
    storageStatus: 'ready',
    partitions: [
      {
        partitionId: 'part_01mori',
        displayHandle: 'mori',
        displayName: 'Mori',
        footprintState: 'active',
        dailyDigestEnabled: true,
      },
    ],
    revision: 1,
    records: [],
    activeReferenceSummary: null,
    activeReferenceCard: null,
    paletteSession: null,
    navigationSeq: 1,
    activeWorkbenchSection: 'recall',
    recallInvalidationSeq: 1,
    recallNotice: null,
    wakeupNonce: 0,
    metrics: {
      diagnosticsEnabled: false,
      appColdStartReadyMs: null,
      coldFirstWakeupMs: null,
      warmWakeupCount: 0,
      lastWarmWakeupMs: null,
      warmWakeupMedianMs: null,
      rebuiltWakeupMedianMs: null,
      byKind: {
        cold_first: { attempts: 0, succeeded: 0, failed: { timeout: 0, cancelled: 0, superseded: 0 }, samplesMs: [], lastMs: null, p50Ms: null, p95Ms: null },
        warm_hidden: { attempts: 0, succeeded: 0, failed: { timeout: 0, cancelled: 0, superseded: 0 }, samplesMs: [], lastMs: null, p50Ms: null, p95Ms: null },
        rebuilt_after_destroy: { attempts: 0, succeeded: 0, failed: { timeout: 0, cancelled: 0, superseded: 0 }, samplesMs: [], lastMs: null, p50Ms: null, p95Ms: null },
      },
      bySource: {
        global_shortcut: { attempts: 0, succeeded: 0, failedTotal: 0, lastMs: null, p50Ms: null, p95Ms: null },
        tray_menu: { attempts: 0, succeeded: 0, failedTotal: 0, lastMs: null, p50Ms: null, p95Ms: null },
        workbench_ui: { attempts: 0, succeeded: 0, failedTotal: 0, lastMs: null, p50Ms: null, p95Ms: null },
        ipc_test: { attempts: 0, succeeded: 0, failedTotal: 0, lastMs: null, p50Ms: null, p95Ms: null },
      },
      idleEvictionDelayMs: 300_000,
      idleEvictionCount: 0,
      paletteInstanceId: 0,
      paletteRendererAlive: false,
      referenceRendererAlive: false,
      workbenchRendererAlive: true,
      referenceWindowVisible: false,
      paletteWindowVisible: false,
    },
    ...overrides,
  };
}

describe('DesktopRoot production renderer router', () => {
  it('mounts DesktopWorkbenchView on recall section with real RecallPort wired through runtime bridge', async () => {
    const listRecallPartitions = vi.fn(async () => [
      {
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        displayHandle: 'mori',
        stableAccountId: 'acct_mori',
        mode: 'SHARED_SQLITE' as const,
        canManage: true,
        canImport: true,
        canNotify: true,
      },
    ]);

    vi.doMock('../../runtime/bridge', () => ({
      bridge: {
        getBootstrapState: vi.fn(async () => makeBootstrapState()),
        onStateUpdate: vi.fn(() => () => {}),
        listRecallPartitions,
        runRecall: vi.fn(async () => ({ ok: false, error: 'CORE_UNAVAILABLE' })),
        grantRecallManagement: vi.fn(async () => true),
        requestRecallNotificationPermission: vi.fn(async () => false),
        clearRecallNotice: vi.fn(async () => makeBootstrapState()),
        searchPartition: vi.fn(),
        getBookmarkLiveInsights: vi.fn(),
        selectPartition: vi.fn(async () => makeBootstrapState()),
        setTheme: vi.fn(async () => makeBootstrapState()),
        setShortcut: vi.fn(async () => ({ ok: true, activeShortcut: 'Alt+Shift+Space', rolledBack: false, state: makeBootstrapState() })),
        toggleSimulatedPairing: vi.fn(async () => makeBootstrapState()),
        copyText: vi.fn(async () => {}),
        openExternalHttps: vi.fn(async () => ({ ok: true })),
        summonPalette: vi.fn(async () => {}),
        dismissPalette: vi.fn(async () => {}),
        pinReferenceCard: vi.fn(async () => makeBootstrapState()),
        saveReferenceCard: vi.fn(),
        closeReferenceCard: vi.fn(),
        updateBookmarkStatus: vi.fn(),
        openWorkbenchSection: vi.fn(async () => {}),
        reportPaletteInputFocused: vi.fn(async () => ({ accepted: true })),
        setDiagnosticsEnabled: vi.fn(async () => makeBootstrapState()),
        clearDiagnostics: vi.fn(async () => makeBootstrapState()),
        getDiagnosticsMetrics: vi.fn(),
      },
    }));

    const { DesktopRoot } = await import('../../shell/WindowRouter');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<DesktopRoot />);
    });

    expect(container.querySelector('[data-testid="desktop-recall-pane"]')).not.toBeNull();
    expect(listRecallPartitions).toHaveBeenCalled();
    expect(container.querySelector('[data-testid="recall-partition"]')).not.toBeNull();

    await act(async () => root.unmount());
  });
});
