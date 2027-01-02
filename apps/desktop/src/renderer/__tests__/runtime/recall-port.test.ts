// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { createDesktopRecallPort } from '../../runtime/recall-port';
import type { DesktopBootstrapState } from '../../../ipc/registry';
import type { RecallReply, RecallRequest } from '@xh/contracts';

function makeState(overrides: Partial<DesktopBootstrapState> = {}): DesktopBootstrapState {
  return {
    prefs: {
      theme: 'light',
      shortcut: 'Alt+Shift+Space',
      shortcutRegistered: true,
      shortcutError: null,
      launchAtLogin: false,
      simulatedPairingState: 'unpaired_sample',
    },
    selectedPartitionId: 'part_01mori',
    storageStatus: 'ready',
    partitions: [],
    revision: 1,
    records: [],
    activeReferenceSummary: null,
    activeReferenceCard: null,
    paletteSession: null,
    navigationSeq: 0,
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

describe('createDesktopRecallPort', () => {
  it('forwards external invalidations, suppresses self-mutation echo, and discards late read responses across partition switches', async () => {
    let pushListener: ((state: DesktopBootstrapState) => void) | null = null;
    let resolvePendingRead: ((reply: RecallReply) => void) | null = null;
    let resolvePendingMutation: ((reply: RecallReply) => void) | null = null;

    const okReply: RecallReply = {
      ok: true,
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      querySeq: 1,
      recallRev: 2,
      localDate: '2026-12-31',
      enabled: true,
      timelineEnabled: true,
      passiveEnabled: true,
      ownerAccountId: 'acct_mori',
      seen: true,
      dismissed: false,
      muted: false,
      hasHistory: true,
      yearCount: 1,
      totalCount: 1,
      years: [{ year: 2025, count: 1 }],
      items: [],
    };

    const port = createDesktopRecallPort({
      listRecallPartitions: vi.fn(async () => []),
      grantRecallManagement: vi.fn(async () => true),
      requestRecallNotificationPermission: vi.fn(async () => false),
      onStateUpdate: listener => {
        pushListener = listener;
        return () => {
          pushListener = null;
        };
      },
      runRecall: vi.fn((req: RecallRequest) => {
        if (req.op === 'list') {
          return new Promise<RecallReply>(resolve => {
            resolvePendingRead = resolve;
          });
        }
        if (req.op === 'update') {
          return new Promise<RecallReply>(resolve => {
            resolvePendingMutation = resolve;
          });
        }
        return Promise.resolve(okReply);
      }),
    });

    let subCalls = 0;
    const unsub = port.subscribe!(() => {
      subCalls += 1;
    });

    // Initial baseline snapshot does not fire invalidation
    pushListener!(makeState({ recallInvalidationSeq: 1 }));
    expect(subCalls).toBe(0);

    // Theme/shortcut broadcast with unchanged recallInvalidationSeq does NOT fire invalidation
    pushListener!(makeState({ recallInvalidationSeq: 1, revision: 2 }));
    expect(subCalls).toBe(0);

    // External wakeup bumping recallInvalidationSeq DOES fire invalidation
    pushListener!(makeState({ recallInvalidationSeq: 2 }));
    expect(subCalls).toBe(1);

    // Self-mutation echo while update is in flight is suppressed
    const mutationPromise = port.run({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      querySeq: 2,
      op: 'update',
      action: 'seen',
      expectedRev: 1,
      localDate: '2026-12-31',
      mutationId: 'mut_1',
    });
    pushListener!(makeState({ recallInvalidationSeq: 3 }));
    expect(subCalls).toBe(1);
    resolvePendingMutation!(okReply);
    await mutationPromise;

    // Late read query across desktop partition switch is rejected as STALE_CONTEXT
    const readPromise = port.run({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      querySeq: 3,
      op: 'list',
    });
    pushListener!(makeState({ selectedPartitionId: 'part_02alice', recallInvalidationSeq: 4 }));
    expect(subCalls).toBe(2);
    resolvePendingRead!(okReply);
    const readOutcome = await readPromise;
    expect(readOutcome.ok).toBe(false);

    unsub();
    expect(pushListener).toBeNull();
  });
});
