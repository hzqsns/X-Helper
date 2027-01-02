// Extension-side Shared Core RPC Provider (`SHARED_SQLITE` mode) + Chrome 105+ 60s Idle Port Manager.
// - Reuses a single active Native Messaging port across consecutive operations within a session
// - Actively calls `port.disconnect()` after 60s of zero in-flight traffic so MV3 Service Worker can sleep
// - Distinguishes `CORE_UNAVAILABLE` (definite not saved -> "已存到 X，本机未保存。启动 X-Helper 后可重试")
//   from `TIMEOUT_UNCONFIRMED` ("已存到 X，本机保存状态待核对", reconciled read-only by `mutationId`)
// - NEVER falls back to writing frozen `ExtensionIdbProvider` (zero split-brain!).
// Zero Node / Electron / DOM / React imports.

import {
  ALL_PAIRING_CAPABILITIES,
  isRecallDeliveryOp,
  isValidPartitionId,
  isValidPostId,
  type AuthRequestToken,
  type AuthorityLedgerRecord,
  type BookmarkDeleteInput,
  type BookmarkUpdateStateInput,
  type BookmarkUpsertInput,
  type FootprintControlInput,
  type FootprintRecordInput,
  type OpenRefCardPayload,
  type OpenRefCardReceipt,
  type PairingCapability,
  type PairingGrant,
  type RecallReply,
  type RecallRequest,
  type SearchPartitionInput,
  type SearchPartitionResult,
  type StorageErrorCode,
  type StorageResult,
  type StoredBookmarkRecord,
  type TimelineImportBatchInput,
} from '@xh/contracts';

export interface RemoteAuthorityGrantSummary {
  readonly capabilities: readonly PairingCapability[];
  readonly recallManagementGranted: boolean;
  readonly authRev: number;
}

export interface RemoteAuthorityInspection {
  readonly ledger: AuthorityLedgerRecord | null;
  readonly recallSupported: boolean;
  readonly rawRecallSupported: boolean | undefined;
  readonly hasRecallState: boolean | undefined;
  readonly grant: RemoteAuthorityGrantSummary | null;
}

export interface RecallReconcileReceipt {
  readonly op?: 'update' | 'import';
  readonly imported?: number;
  readonly mutationId: string;
  readonly recallRev: number;
  readonly superseded?: boolean;
}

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
  onPartitionInvalidatedBroadcast?: (ev: {
    partitionId: string;
    revision: number;
  }) => void;
}

type BookmarkReceipt = {
  saveId: string;
  superseded?: boolean;
  postId: string;
} & ({ operation: 'delete' } | {
  operation?: 'upsert' | 'state';
  status: StoredBookmarkRecord['status'];
  updatedRev: number;
});

function unconfirmedBookmark() {
  return { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '收藏操作回执不完整，状态待核对' } as const;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validBookmarkReceipt(value: Record<string, unknown>): boolean {
  if (!isValidPostId(value.postId) || typeof value.saveId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(value.saveId) ||
      (value.superseded !== undefined && typeof value.superseded !== 'boolean')) return false;
  // Earlier Core versions did not tag the operation on applied_mutations rows.
  return value.operation === 'delete' ||
    ((value.operation === undefined || value.operation === 'upsert' || value.operation === 'state') &&
      (value.status === 'unread' || value.status === 'read' || value.status === 'archived') &&
      isCount(value.updatedRev) && value.updatedRev > 0);
}

function matchesBookmarkWrite(
  data: unknown,
  input: BookmarkUpsertInput | BookmarkUpdateStateInput | BookmarkDeleteInput,
): boolean {
  // Direct writes are correlated by transport reqId. Replays may also carry the business IDs.
  if (!isRecord(data) || data.ok !== true ||
      (data.partitionId !== undefined && data.partitionId !== input.partitionId) ||
      (data.mutationId !== undefined && data.mutationId !== input.mutationId)) return false;
  if ('post' in input) {
    return validBookmarkReceipt(data) && (data.operation === undefined || data.operation === 'upsert') &&
      data.postId === input.post.postId && data.saveId !== input.deletedSaveId;
  }
  if (data.postId !== input.postId) return false;
  if ('status' in input) {
    return validBookmarkReceipt(data) && (data.operation === undefined || data.operation === 'state') &&
      data.saveId === input.saveId && data.status === input.status && isCount(data.cancelledReminders);
  }
  return (data.operation === undefined || data.operation === 'delete') &&
    data.deletedSaveId === input.saveId && isCount(data.deletedAtMs) &&
    (data.superseded === undefined || typeof data.superseded === 'boolean');
}

interface PendingRpc {
  resolve: (msg: Record<string, unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function parseAuthorityInspectionResponse(
  res: Record<string, unknown>,
): StorageResult<RemoteAuthorityInspection> {
  if (!res.ok) {
    const rawCode = String(res.code ?? 'CORE_UNAVAILABLE');
    const allowed: readonly StorageErrorCode[] = [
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
    ];
    const code: StorageErrorCode = allowed.includes(rawCode as StorageErrorCode)
      ? (rawCode as StorageErrorCode)
      : 'CORE_UNAVAILABLE';
    return {
      ok: false,
      code,
      error: String(res.error ?? '跨端调用失败'),
    };
  }
  const rawData =
    res.data && typeof res.data === 'object' && !Array.isArray(res.data)
      ? (res.data as Record<string, unknown>)
      : {};
  const ledger =
    rawData.ledger && typeof rawData.ledger === 'object' && !Array.isArray(rawData.ledger)
      ? (rawData.ledger as AuthorityLedgerRecord)
      : null;
  const rawRecallSupported =
    typeof rawData.recallSupported === 'boolean' ? rawData.recallSupported : undefined;
  const topLevelHasRecallState =
    typeof rawData.hasRecallState === 'boolean' ? rawData.hasRecallState : undefined;

  let grant: RemoteAuthorityGrantSummary | null = null;
  if (rawData.grant && typeof rawData.grant === 'object' && !Array.isArray(rawData.grant)) {
    const g = rawData.grant as Record<string, unknown>;
    if (
      Array.isArray(g.capabilities) &&
      g.capabilities.every(
        cap => typeof cap === 'string' && (ALL_PAIRING_CAPABILITIES as readonly string[]).includes(cap),
      ) &&
      typeof g.authRev === 'number' &&
      Number.isSafeInteger(g.authRev) &&
      g.authRev >= 0
    ) {
      grant = {
        capabilities: g.capabilities as PairingCapability[],
        recallManagementGranted: g.recallManagementGranted === true,
        authRev: g.authRev,
      };
    }
  }

  return {
    ok: true,
    ledger,
    recallSupported: rawRecallSupported === true,
    rawRecallSupported,
    hasRecallState: topLevelHasRecallState,
    grant,
  };
}

export function parseRecallGrantResponse(
  auth: AuthRequestToken,
  res: Record<string, unknown>,
):
  | { ok: true; grant: PairingGrant; token: AuthRequestToken }
  | { ok: false; code: string; error: string } {
  if (!res.ok) {
    return {
      ok: false,
      code: String(res.code ?? 'FORBIDDEN'),
      error: String(res.error ?? '桌面端未授予那年今日回顾管理权限'),
    };
  }
  if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
    return {
      ok: false,
      code: 'INVALID_RECEIPT',
      error: '回顾管理授权回执无效',
    };
  }
  const raw = res.data as Record<string, unknown>;
  const grant =
    raw.grant && typeof raw.grant === 'object' && !Array.isArray(raw.grant)
      ? (raw.grant as PairingGrant)
      : null;
  if (
    !grant ||
    grant.pairingId !== auth.pairingId ||
    grant.partitionId !== auth.partitionId ||
    grant.sessionEpoch !== auth.sessionEpoch ||
    grant.recallManagementGranted !== true ||
    !Array.isArray(grant.capabilities) ||
    typeof grant.authRev !== 'number' ||
    !Number.isSafeInteger(grant.authRev) ||
    grant.authRev <= 0
  ) {
    return {
      ok: false,
      code: 'INVALID_RECEIPT',
      error: '回顾管理授权凭据校验失败',
    };
  }
  const rawToken =
    raw.token && typeof raw.token === 'object' && !Array.isArray(raw.token)
      ? (raw.token as Partial<AuthRequestToken>)
      : null;
  const token: AuthRequestToken =
    rawToken &&
    rawToken.pairingId === grant.pairingId &&
    rawToken.partitionId === grant.partitionId &&
    rawToken.sessionEpoch === grant.sessionEpoch &&
    rawToken.authRev === grant.authRev
      ? {
          pairingId: rawToken.pairingId,
          partitionId: rawToken.partitionId,
          sessionEpoch: rawToken.sessionEpoch,
          authRev: rawToken.authRev,
        }
      : {
          pairingId: grant.pairingId,
          partitionId: grant.partitionId,
          sessionEpoch: grant.sessionEpoch,
          authRev: grant.authRev,
        };
  return { ok: true, grant, token };
}

export function createSharedCoreRpcClient(options: SharedCorePortManagerOptions) {
  const idleDisconnectMs = options.idleDisconnectMs ?? DEFAULT_NATIVE_PORT_IDLE_MS;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;

  let activePort: NativeMessagingPortLike | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let reqCounter = 0;
  const inFlight = new Map<string, PendingRpc>();
  const watchedPartitions = new Map<string, { auth: AuthRequestToken; count: number }>();
  const invalidationListeners = new Set<(ev: { partitionId: string; revision: number }) => void>();
  let needsRewatchOnReconnect = false;

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleDisconnectIfDrained() {
    clearIdleTimer();
    if (!activePort || inFlight.size > 0 || watchedPartitions.size > 0 || idleDisconnectMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activePort && inFlight.size === 0 && watchedPartitions.size === 0) {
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
    if (watchedPartitions.size > 0) {
      needsRewatchOnReconnect = true;
    }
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
      if (
        msg.event === true &&
        msg.type === 'core.partitionInvalidated' &&
        typeof msg.partitionId === 'string' &&
        msg.partitionId.length > 0
      ) {
        const ev = {
          partitionId: msg.partitionId,
          revision: typeof msg.revision === 'number' && Number.isSafeInteger(msg.revision) ? msg.revision : 0,
        };
        options.onPartitionInvalidatedBroadcast?.(ev);
        for (const listener of invalidationListeners) {
          listener(ev);
        }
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

    if (needsRewatchOnReconnect && watchedPartitions.size > 0) {
      needsRewatchOnReconnect = false;
      queueMicrotask(() => {
        if (activePort !== port) return;
        for (const { auth } of watchedPartitions.values()) {
          void invokeRaw('store.watchPartition', { partitionId: auth.partitionId }, auth);
        }
      });
    }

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
      },
      op === 'core.pairProfile' || op === 'pairing.grantRecall' || op === 'core.requestRecallGrant'
        ? 120000
        : op.startsWith('core.') && op !== 'core.ping'
          ? 30000
          : rpcTimeoutMs);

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
      deletedSaveId?: unknown;
    };

    return {
      ok: false,
      code,
      error: String(res.error ?? '跨端调用失败'),
      userMessage,
      actualAuthorityEpoch: dataObj.actualAuthorityEpoch,
      ...(code === 'TOMBSTONE_SUPPRESSED' && typeof dataObj.deletedSaveId === 'string' &&
        dataObj.deletedSaveId.length > 0 && dataObj.deletedSaveId.length <= 128
        ? { deletedSaveId: dataObj.deletedSaveId } : {}),
    };
  }

  return {
    isPortActive(): boolean {
      return activePort !== null;
    },

    disconnectNow() {
      clearIdleTimer();
      needsRewatchOnReconnect = false;
      watchedPartitions.clear();
      if (activePort) {
        const p = activePort;
        activePort = null;
        p.disconnect();
        options.onPortActivityChange?.(false);
      }
    },

    onPartitionInvalidated(listener: (ev: { partitionId: string; revision: number }) => void): () => void {
      invalidationListeners.add(listener);
      return () => {
        invalidationListeners.delete(listener);
      };
    },

    async acquirePartitionWatch(
      auth: AuthRequestToken,
    ): Promise<{ ok: true; revision: number } | { ok: false; code: string; error: string }> {
      clearIdleTimer();
      const existing = watchedPartitions.get(auth.partitionId);
      if (existing) {
        existing.count += 1;
        existing.auth = auth;
      } else {
        watchedPartitions.set(auth.partitionId, { auth, count: 1 });
      }

      const res = await invokeRaw('store.watchPartition', { partitionId: auth.partitionId }, auth);
      if (!res.ok) {
        const cur = watchedPartitions.get(auth.partitionId);
        if (cur) {
          cur.count -= 1;
          if (cur.count <= 0) {
            watchedPartitions.delete(auth.partitionId);
          }
        }
        scheduleIdleDisconnectIfDrained();
        return {
          ok: false,
          code: String(res.code ?? 'CORE_UNAVAILABLE'),
          error: String(res.error ?? '无法订阅共享分区变更通知'),
        };
      }
      const rawData = res.data && typeof res.data === 'object' ? (res.data as Record<string, unknown>) : {};
      const revision =
        typeof rawData.revision === 'number' && Number.isSafeInteger(rawData.revision) ? rawData.revision : 0;
      return { ok: true, revision };
    },

    async releasePartitionWatch(partitionId: string): Promise<void> {
      const cur = watchedPartitions.get(partitionId);
      if (!cur) return;
      cur.count -= 1;
      if (cur.count > 0) return;
      watchedPartitions.delete(partitionId);
      if (activePort !== null) {
        await invokeRaw('store.unwatchPartition', { partitionId }, cur.auth).catch(() => {});
      }
      scheduleIdleDisconnectIfDrained();
    },

    invokeRaw,

    async getAuthorityState(partitionId: string, auth?: AuthRequestToken): Promise<AuthorityLedgerRecord | null> {
      const res = await invokeRaw('core.getAuthorityState', { partitionId }, auth);
      if (!res.ok) return null;
      const data = res.data as { ledger?: AuthorityLedgerRecord | null } | undefined;
      return data?.ledger ?? null;
    },

    async inspectAuthorityState(
      partitionId: string,
      auth?: AuthRequestToken,
    ): Promise<StorageResult<RemoteAuthorityInspection>> {
      const res = await invokeRaw('core.getAuthorityState', { partitionId }, auth);
      return parseAuthorityInspectionResponse(res);
    },

    async reconcileMutation(auth: AuthRequestToken, mutationId: string) {
      const res = await invokeRaw('store.reconcileMutation', { partitionId: auth.partitionId, mutationId }, auth);
      if (res.ok === false) {
        return mapFailure<{ applied: BookmarkReceipt | null; recall?: RecallReconcileReceipt | null }>(res);
      }
      const data = res.data;
      // Only an explicit null confirms absence. Keep the pending mutation on an incomplete frame.
      if (res.ok !== true || !isRecord(data) || (data.applied !== null &&
          (!isRecord(data.applied) || data.applied.partitionId !== auth.partitionId ||
           data.applied.mutationId !== mutationId || !validBookmarkReceipt(data.applied)))) {
        return unconfirmedBookmark();
      }
      let recall: RecallReconcileReceipt | null | undefined = data.recall === null ? null : undefined;
      if (data.recall && typeof data.recall === 'object' && !Array.isArray(data.recall)) {
        const r = data.recall as Record<string, unknown>;
        if (
          r.mutationId === mutationId &&
          (r.op === undefined || r.op === 'update' || r.op === 'import') &&
          (r.imported === undefined || (typeof r.imported === 'number' && Number.isSafeInteger(r.imported) && r.imported >= 0)) &&
          typeof r.recallRev === 'number' &&
          Number.isSafeInteger(r.recallRev) &&
          r.recallRev >= 0
        ) {
          recall = {
            mutationId,
            ...(r.op !== undefined ? { op: r.op } : {}),
            ...(r.imported !== undefined ? { imported: r.imported } : {}),
            recallRev: r.recallRev,
            ...(typeof r.superseded === 'boolean' ? { superseded: r.superseded } : {}),
          };
        }
      }
      return { ok: true as const, applied: data.applied as BookmarkReceipt | null, recall };
    },

    async recall(auth: AuthRequestToken, request: RecallRequest): Promise<RecallReply> {
      if (isRecallDeliveryOp(request.op)) {
        return { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
      }
      if (!isValidPartitionId(request.partitionId) || request.partitionId !== auth.partitionId) {
        return { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
      }
      const res = await invokeRaw('store.recall', request, auth);
      if (res.ok) {
        const reply = res.data as Partial<RecallReply> | undefined;
        if (reply?.ok === true && reply.partitionId === request.partitionId &&
            reply.authorityEpoch === request.authorityEpoch && reply.querySeq === request.querySeq &&
            typeof reply.recallRev === 'number' && Number.isSafeInteger(reply.recallRev) && reply.recallRev >= 0 &&
            (request.op !== 'import' || (typeof reply.imported === 'number' && Number.isSafeInteger(reply.imported) &&
              reply.imported >= 0 && reply.imported <= (request.posts?.length ?? 0)))) {
          return reply as RecallReply;
        }
        // A malformed success frame is not a negative acknowledgement. Keep the write checkpoint.
        const code = request.op === 'update' || request.op === 'import' ? 'TIMEOUT_UNCONFIRMED' : 'INVALID_RESPONSE';
        return { ok: false, error: code, code };
      }
      if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
        const d = res.data as { ok?: unknown; error?: unknown };
        if (d.ok === false && typeof d.error === 'string') {
          return {
            ok: false,
            error: d.error,
            ...(typeof res.code === 'string' ? { code: res.code } : {}),
          };
        }
      }
      const code = typeof res.code === 'string' && res.code.length > 0 ? res.code : 'CORE_UNAVAILABLE';
      const errText =
        typeof res.error === 'string' && res.error.length > 0 && code !== 'CORE_UNAVAILABLE' && code !== 'TIMEOUT_UNCONFIRMED'
          ? res.error
          : code;
      return { ok: false, error: errText, code };
    },

    async requestRecallGrant(
      auth: AuthRequestToken,
    ): Promise<
      | { ok: true; grant: PairingGrant; token: AuthRequestToken }
      | { ok: false; code: string; error: string }
    > {
      const res = await invokeRaw('pairing.grantRecall', { partitionId: auth.partitionId }, auth);
      return parseRecallGrantResponse(auth, res);
    },

    async bookmarkUpsert(auth: AuthRequestToken, input: BookmarkUpsertInput) {
      const res = await invokeRaw('store.bookmarkUpsert', input, auth);
      if (res.ok === false) {
        return mapFailure<{ saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number }>(
          res,
          true,
        );
      }
      if (res.ok !== true || !matchesBookmarkWrite(res.data, input)) return unconfirmedBookmark();
      return res.data as StorageResult<{ saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number }>;
    },

    async bookmarkUpdateState(auth: AuthRequestToken, input: BookmarkUpdateStateInput) {
      const res = await invokeRaw('store.bookmarkUpdateState', input, auth);
      if (res.ok === false) {
        return mapFailure<{ saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number; cancelledReminders: number }>(
          res,
          true,
        );
      }
      if (res.ok !== true || !matchesBookmarkWrite(res.data, input)) return unconfirmedBookmark();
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
      if (res.ok === false) return mapFailure<{ deletedSaveId: string; superseded?: boolean; postId: string; deletedAtMs: number }>(res);
      if (res.ok !== true || !matchesBookmarkWrite(res.data, input)) return unconfirmedBookmark();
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

    async openRefCard(
      auth: AuthRequestToken,
      input: OpenRefCardPayload,
    ): Promise<
      | ({ ok: true } & OpenRefCardReceipt)
      | {
          ok: false;
          code:
            | 'DESKTOP_GUI_OFFLINE'
            | 'SUPERSEDED'
            | 'CORE_UNAVAILABLE'
            | 'TIMEOUT_UNCONFIRMED'
            | 'UNPAIRED'
            | 'FORBIDDEN'
            | 'INVALID_PARTITION'
            | 'INVALID_INPUT'
            | 'INVALID_RECEIPT'
            | 'FRAME_TOO_LARGE';
          error: string;
        }
    > {
      const res = await invokeRaw('desk.openRefCard', input, auth);
      if (!res.ok) {
        const raw = String(res.code ?? 'CORE_UNAVAILABLE');
        const allowedCodes = [
          'DESKTOP_GUI_OFFLINE',
          'SUPERSEDED',
          'CORE_UNAVAILABLE',
          'TIMEOUT_UNCONFIRMED',
          'UNPAIRED',
          'FORBIDDEN',
          'INVALID_PARTITION',
          'INVALID_INPUT',
          'INVALID_RECEIPT',
          'FRAME_TOO_LARGE',
        ] as const;
        const code = (allowedCodes as readonly string[]).includes(raw)
          ? (raw as (typeof allowedCodes)[number])
          : 'CORE_UNAVAILABLE';
        return {
          ok: false,
          code,
          error: String(res.error ?? '未能发送到桌面参考窗'),
        };
      }
      if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
        return {
          ok: false,
          code: 'INVALID_RECEIPT',
          error: '桌面参考窗回执缺失，未确认送达',
        };
      }
      const rawData = res.data as Record<string, unknown>;
      if ('guiReady' in rawData && rawData.guiReady === false && rawData.uiReady !== true) {
        return {
          ok: false,
          code: 'DESKTOP_GUI_OFFLINE',
          error: '桌面参考窗未运行，未发送',
        };
      }
      const cardId = typeof rawData.cardId === 'string' ? rawData.cardId.trim() : '';
      if (
        rawData.uiReady !== true ||
        rawData.reqId !== input.reqId ||
        cardId.length === 0 ||
        cardId.length > 256 ||
        typeof rawData.deduplicated !== 'boolean'
      ) {
        return {
          ok: false,
          code: 'INVALID_RECEIPT',
          error: '桌面参考窗回执无效，未确认送达',
        };
      }
      return {
        ok: true,
        reqId: input.reqId,
        cardId,
        uiReady: true,
        deduplicated: rawData.deduplicated,
      };
    },
  };
}
