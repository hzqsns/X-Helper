// Extension-side Shared Core RPC Provider (`SHARED_SQLITE` mode) + Chrome 105+ 60s Idle Port Manager.
// - Reuses a single active Native Messaging port across consecutive operations within a session
// - Actively calls `port.disconnect()` after 60s of zero in-flight traffic so MV3 Service Worker can sleep
// - Distinguishes `CORE_UNAVAILABLE` (definite not saved -> "已存到 X，本机未保存。启动 X-Helper 后可重试")
//   from `TIMEOUT_UNCONFIRMED` ("已存到 X，本机保存状态待核对", reconciled read-only by `mutationId`)
// - NEVER falls back to writing frozen `ExtensionIdbProvider` (zero split-brain!).
// Zero Node / Electron / DOM / React imports.

import type { AuthRequestToken, AuthorityLedgerRecord, BookmarkDeleteInput, BookmarkUpdateStateInput, BookmarkUpsertInput, FootprintControlInput, FootprintRecordInput, SearchPartitionInput, SearchPartitionResult, StorageErrorCode, StorageResult, StoredBookmarkRecord, TimelineImportBatchInput } from '@xh/contracts';

export const DEFAULT_NATIVE_PORT_IDLE_MS = 60_000;
export const DEFAULT_RPC_TIMEOUT_MS = 2_000;

export interface NativeMessagingPortLike {
  postMessage(msg: unknown): void;
  disconnect(): void;
  onMessage(listener: (msg: unknown) => void): void;
  onDisconnect(listener: (reason?: string) => void): void;
}

export interface SharedCorePortManagerOptions {
  connectNative: () => NativeMessagingPortLike;
  idleDisconnectMs?: number;
  rpcTimeoutMs?: number;
  onPortActivityChange?: (connected: boolean) => void;
  onAuthorityChangedBroadcast?: (ev: {
    partitionId: string;
    mode: 'EXT_IDB' | 'SHARED_SQLITE';
    authorityEpoch: number;
  }) => void;
}

interface PendingRpc {
  resolve: (msg: Record<string, unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function createSharedCoreRpcClient(options: SharedCorePortManagerOptions) {
  const idleDisconnectMs = options.idleDisconnectMs ?? DEFAULT_NATIVE_PORT_IDLE_MS;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;

  let activePort: NativeMessagingPortLike | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let reqCounter = 0;
  const inFlight = new Map<string, PendingRpc>();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleDisconnectIfDrained() {
    clearIdleTimer();
    if (!activePort || inFlight.size > 0 || idleDisconnectMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activePort && inFlight.size === 0) {
        const p = activePort;
        activePort = null;
        p.disconnect();
        options.onPortActivityChange?.(false);
      }
    }, idleDisconnectMs);
  }

  function handlePortDisconnected(notStarted: boolean) {
    clearIdleTimer();
    activePort = null;
    options.onPortActivityChange?.(false);
    // Only explicit launch failures prove that the Host never accepted a write.
    const pending = [...inFlight.entries()];
    inFlight.clear();
    for (const [reqId, entry] of pending) {
      clearTimeout(entry.timer);
      entry.resolve({
        reqId,
        ok: false,
        code: notStarted ? 'CORE_UNAVAILABLE' : 'TIMEOUT_UNCONFIRMED',
        error: notStarted ? '未能启动本机连接程序，本机未保存' : '连接在收到回执前中断，保存状态待核对',
      });
    }
  }

  function ensurePort(): NativeMessagingPortLike {
    if (activePort) return activePort;
    const port = options.connectNative();
    activePort = port;
    options.onPortActivityChange?.(true);

    let received = false;
    port.onMessage((raw: unknown) => {
      if (activePort !== port) return;
      received = true;
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, unknown>;
      if (msg.event === true && msg.type === 'core.authorityChanged') {
        options.onAuthorityChangedBroadcast?.({
          partitionId: String(msg.partitionId),
          mode: msg.mode === 'EXT_IDB' ? 'EXT_IDB' : 'SHARED_SQLITE',
          authorityEpoch: Number(msg.authorityEpoch),
        });
        return;
      }
      const reqId = typeof msg.reqId === 'string' ? msg.reqId : null;
      if (!reqId) return;
      const entry = inFlight.get(reqId);
      if (!entry) return;
      inFlight.delete(reqId);
      clearTimeout(entry.timer);
      entry.resolve(msg);
      scheduleIdleDisconnectIfDrained();
    });

    port.onDisconnect(reason => {
      if (activePort === port) {
        handlePortDisconnected(!received &&
          /native messaging host not found|failed to start native messaging host|access to the specified native messaging host is forbidden/i.test(reason ?? ''));
      }
    });

    return port;
  }

  async function invokeRaw(
    op: string,
    payload: unknown,
    auth?: AuthRequestToken,
  ): Promise<Record<string, unknown>> {
    if (new TextEncoder().encode(JSON.stringify({ reqId: 'rpc_0000000000000000', op, auth, payload })).length + 4 > 1024 * 1024) {
      return { ok: false, code: 'INVALID_INPUT', error: '请求超过帧大小限制' };
    }
    clearIdleTimer();
    let port: NativeMessagingPortLike;
    try {
      port = ensurePort();
    } catch {
      return {
        ok: false,
        code: 'CORE_UNAVAILABLE',
        error: '无法启动本机 Native Host',
      };
    }

    reqCounter += 1;
    const reqId = `rpc_${reqCounter}`;

    return new Promise<Record<string, unknown>>(resolve => {
      const timer = setTimeout(() => {
        if (!inFlight.has(reqId)) return;
        inFlight.delete(reqId);
        scheduleIdleDisconnectIfDrained();
        resolve({
          reqId,
          ok: false,
          code: 'TIMEOUT_UNCONFIRMED',
          error: '本机服务响应超时，状态待核对',
        });
      }, op === 'core.pairProfile' ? 120000 : op.startsWith('core.') && op !== 'core.ping' ? 30000 : rpcTimeoutMs);

      inFlight.set(reqId, { resolve, timer });
      try {
        port.postMessage({ reqId, op, auth, payload });
      } catch {
        inFlight.delete(reqId);
        clearTimeout(timer);
        scheduleIdleDisconnectIfDrained();
        resolve({
          reqId,
          ok: false,
          code: 'CORE_UNAVAILABLE',
          error: '本机连接不可写，确认未发出',
        });
      }
    });
  }

  function mapFailure<T>(res: Record<string, unknown>, isBookmarkWrite = false): StorageResult<T> {
    const rawCode = String(res.code ?? 'CORE_UNAVAILABLE');
    const code: StorageErrorCode = (
      [
        'PARTITION_REQUIRED',
        'INVALID_PARTITION',
        'INVALID_INPUT',
        'FORBIDDEN',
        'UNPAIRED',
        'EPOCH_MISMATCH',
        'MIGRATION_FROZEN',
        'FROZEN_SEALED_BACKUP',
        'TOMBSTONE_SUPPRESSED',
        'STALE_CONTEXT',
        'CORE_UNAVAILABLE',
        'TIMEOUT_UNCONFIRMED',
        'LOCK_CONFLICT',
      ] as const
    ).includes(rawCode as StorageErrorCode)
      ? (rawCode as StorageErrorCode)
      : 'CORE_UNAVAILABLE';

    let userMessage: string | undefined;
    if (isBookmarkWrite && code === 'CORE_UNAVAILABLE') {
      userMessage = '已存到 X，本机未保存。启动 X-Helper 后可重试';
    } else if (isBookmarkWrite && code === 'TIMEOUT_UNCONFIRMED') {
      userMessage = '已存到 X，本机保存状态待核对';
    }

    const dataObj = (res.data && typeof res.data === 'object' ? res.data : {}) as {
      actualAuthorityEpoch?: number;
    };

    return {
      ok: false,
      code,
      error: String(res.error ?? '跨端调用失败'),
      userMessage,
      actualAuthorityEpoch: dataObj.actualAuthorityEpoch,
    };
  }

  return {
    isPortActive(): boolean {
      return activePort !== null;
    },

    disconnectNow() {
      clearIdleTimer();
      if (activePort) {
        const p = activePort;
        activePort = null;
        p.disconnect();
        options.onPortActivityChange?.(false);
      }
    },

    invokeRaw,

    async getAuthorityState(partitionId: string, auth?: AuthRequestToken): Promise<AuthorityLedgerRecord | null> {
      const res = await invokeRaw('core.getAuthorityState', { partitionId }, auth);
      if (!res.ok) return null;
      const data = res.data as { ledger?: AuthorityLedgerRecord | null } | undefined;
      return data?.ledger ?? null;
    },

    async reconcileMutation(auth: AuthRequestToken, mutationId: string) {
      const res = await invokeRaw('store.reconcileMutation', { partitionId: auth.partitionId, mutationId }, auth);
      if (!res.ok) return mapFailure<{ applied: { saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number } | null }>(res);
      const data = res.data as { applied: { saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number } | null };
      return { ok: true as const, applied: data.applied };
    },

    async bookmarkUpsert(auth: AuthRequestToken, input: BookmarkUpsertInput) {
      const res = await invokeRaw('store.bookmarkUpsert', input, auth);
      if (!res.ok) {
        return mapFailure<{ saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number }>(
          res,
          true,
        );
      }
      return res.data as StorageResult<{ saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number }>;
    },

    async bookmarkUpdateState(auth: AuthRequestToken, input: BookmarkUpdateStateInput) {
      const res = await invokeRaw('store.bookmarkUpdateState', input, auth);
      if (!res.ok) {
        return mapFailure<{ saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number; cancelledReminders: number }>(
          res,
          true,
        );
      }
      return res.data as StorageResult<{
        saveId: string;
        superseded?: boolean;
        postId: string;
        status: StoredBookmarkRecord['status'];
        updatedRev: number;
        cancelledReminders: number;
      }>;
    },

    async bookmarkDelete(auth: AuthRequestToken, input: BookmarkDeleteInput) {
      const res = await invokeRaw('store.bookmarkDelete', input, auth);
      if (!res.ok) return mapFailure<{ deletedSaveId: string; superseded?: boolean; postId: string; deletedAtMs: number }>(res);
      return res.data as StorageResult<{ deletedSaveId: string; superseded?: boolean; postId: string; deletedAtMs: number }>;
    },

    async getBookmark(auth: AuthRequestToken, postId: string) {
      const res = await invokeRaw('store.getBookmark', { partitionId: auth.partitionId, postId }, auth);
      if (!res.ok) return mapFailure<{ bookmark: StoredBookmarkRecord | null }>(res);
      const data = res.data as { bookmark: StoredBookmarkRecord | null };
      return { ok: true as const, bookmark: data.bookmark };
    },

    async footprintRecord(auth: AuthRequestToken, input: FootprintRecordInput) {
      const res = await invokeRaw('store.footprintRecord', input, auth);
      if (!res.ok) return mapFailure<{ countAfterWrite: number }>(res);
      return res.data as StorageResult<{ countAfterWrite: number }>;
    },

    async footprintControl(auth: AuthRequestToken, input: FootprintControlInput) {
      const res = await invokeRaw('store.footprintControl', input, auth);
      if (!res.ok) {
        return mapFailure<{
          footprintState: AuthorityLedgerRecord['footprintState'];
          clearEpoch: number;
          footprintMutationRev: number;
        }>(res);
      }
      return res.data as StorageResult<{
        footprintState: AuthorityLedgerRecord['footprintState'];
        clearEpoch: number;
        footprintMutationRev: number;
      }>;
    },

    async timelineImportBatch(auth: AuthRequestToken, input: TimelineImportBatchInput) {
      const res = await invokeRaw('store.timelineImportBatch', input, auth);
      if (!res.ok) return mapFailure<{ added: number; updated: number; skipped: number }>(res);
      return res.data as StorageResult<{ added: number; updated: number; skipped: number }>;
    },

    async searchPartition(auth: AuthRequestToken, input: SearchPartitionInput) {
      const res = await invokeRaw('store.searchPartition', input, auth);
      if (!res.ok) return mapFailure<SearchPartitionResult>(res);
      return res.data as StorageResult<SearchPartitionResult>;
    },
  };
}
