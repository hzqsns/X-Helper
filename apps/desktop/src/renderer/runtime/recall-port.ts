import type { RecallPartition, RecallPort, RecallReply, RecallRequest } from '@xh/contracts';
import type { DesktopBootstrapState, XHelperDesktopBridge } from '../../ipc/registry';

export type DesktopRecallBridgeSlice = Pick<
  XHelperDesktopBridge,
  | 'listRecallPartitions'
  | 'runRecall'
  | 'grantRecallManagement'
  | 'requestRecallNotificationPermission'
  | 'onStateUpdate'
>;

function isMutatingRecallOp(op: RecallRequest['op']): boolean {
  return op === 'update' || op === 'import' || op === 'schedule';
}

function isReadRecallOp(op: RecallRequest['op']): boolean {
  return (
    op === 'summary' ||
    op === 'list' ||
    op === 'hidden' ||
    op === 'detail' ||
    op === 'month' ||
    op === 'plan'
  );
}

/**
 * Adapts the privileged `workbench` IPC bridge into `@xh/contracts`'s `RecallPort`.
 *
 * - Never touches `window` global directly outside `runtime/bridge.ts`.
 * - Suppresses self-echo invalidations caused by this port's own in-flight mutations so pagination,
 *   draft inputs, and undo toasts inside `RecallWorkbench` are not disrupted, while immediately forwarding
 *   external invalidations (wakeup, midnight/timezone rollover, partition switch, pairing/permission change).
 * - Guards read queries against stale late arrivals across hard context shifts (`storageStatus` / partition switch).
 */
export function createDesktopRecallPort(desktopBridge: DesktopRecallBridgeSlice): RecallPort {
  const listeners = new Set<() => void>();
  let detachBridge: (() => void) | null = null;

  let trackedInvalidationSeq: number | undefined;
  let trackedStorageStatus: DesktopBootstrapState['storageStatus'] | undefined;
  let trackedSelectedPartitionId: string | null | undefined;
  let inFlightSelfMutations = 0;
  let hardContextEpoch = 0;

  function handleBootstrapPush(state: DesktopBootstrapState): void {
    const nextSeq = state.recallInvalidationSeq;
    const nextStorage = state.storageStatus;
    const nextSelected = state.selectedPartitionId;

    const storageChanged =
      trackedStorageStatus !== undefined && trackedStorageStatus !== nextStorage;
    const selectedChanged =
      trackedSelectedPartitionId !== undefined && trackedSelectedPartitionId !== nextSelected;
    const seqChanged =
      trackedInvalidationSeq !== undefined && nextSeq !== undefined && nextSeq !== trackedInvalidationSeq;

    trackedInvalidationSeq = nextSeq;
    trackedStorageStatus = nextStorage;
    trackedSelectedPartitionId = nextSelected;

    if (storageChanged || selectedChanged) {
      hardContextEpoch += 1;
      for (const listener of [...listeners]) {
        listener();
      }
      return;
    }

    if (seqChanged && inFlightSelfMutations === 0) {
      for (const listener of [...listeners]) {
        listener();
      }
    }
  }

  function ensureBridgeSubscription(): void {
    if (detachBridge !== null || listeners.size === 0) return;
    detachBridge = desktopBridge.onStateUpdate(handleBootstrapPush);
  }

  function teardownBridgeSubscriptionIfUnused(): void {
    if (listeners.size === 0 && detachBridge !== null) {
      const off = detachBridge;
      detachBridge = null;
      off();
    }
  }

  return {
    async partitions(): Promise<RecallPartition[]> {
      return await desktopBridge.listRecallPartitions();
    },

    async run(request: RecallRequest): Promise<RecallReply> {
      const mutating = isMutatingRecallOp(request.op);
      const epochBefore = hardContextEpoch;
      if (mutating) {
        inFlightSelfMutations += 1;
      }
      try {
        const reply = await desktopBridge.runRecall(request);
        if (isReadRecallOp(request.op) && hardContextEpoch !== epochBefore) {
          return {
            ok: false,
            code: 'STALE_CONTEXT',
            error: '请重新选择有权查看的本机账号',
          };
        }
        return reply;
      } finally {
        if (mutating) {
          inFlightSelfMutations = Math.max(0, inFlightSelfMutations - 1);
        }
      }
    },

    async grant(partitionId: string): Promise<boolean> {
      return await desktopBridge.grantRecallManagement(partitionId);
    },

    async requestPermission(): Promise<boolean> {
      return await desktopBridge.requestRecallNotificationPermission();
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      ensureBridgeSubscription();
      return () => {
        listeners.delete(listener);
        teardownBridgeSubscriptionIfUnused();
      };
    },
  };
}
