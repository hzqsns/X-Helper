import {
  isRecallHostState,
  isRecallRequest,
  isValidPartitionId,
  isValidRecallState,
  type AuthorityLedgerRecord,
  type RecallContext,
  type RecallHostState,
  type RecallPartition,
  type RecallReply,
  type RecallRequest,
} from '@xh/contracts';

const DESKTOP_HOST_AUTH_REV = 0;
const MAX_TIMER_CHUNK_MS = 6 * 60 * 60 * 1000;
const MIN_MIDNIGHT_CHECK_MS = 1_000;
const MAX_MIDNIGHT_CHECK_MS = 24 * 60 * 60 * 1000 + 2_000;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;

export type DesktopRecallInvalidationReason =
  | 'partition_switched'
  | 'system_wakeup'
  | 'day_or_tz_changed'
  | 'authority_changed'
  | 'recall_mutated'
  | 'notification_clicked';

export type DesktopNotificationClickOutcome =
  | {
      readonly status: 'select_partition';
      readonly clearCachedSelection: boolean;
    }
  | {
      readonly status: 'expired';
      readonly message: '这条提醒已过期' | '资料迁移中，回顾已暂停';
      readonly clearCachedSelection: boolean;
    }
  | {
      readonly status: 'unauthorized';
      readonly message: '请重新选择有权查看的本机账号';
      readonly clearCachedSelection: true;
    };

export interface DesktopRecallCorePort {
  recall(request: RecallRequest, context: RecallContext): Promise<RecallReply>;
  getRecallHost(): Promise<RecallHostState | undefined>;
  listRecallPartitions(): Promise<RecallPartition[]>;
  getAuthorityState(partitionId: string): Promise<AuthorityLedgerRecord | null>;
}

export interface DesktopRecallNotificationAdapter {
  isPermissionGranted(): Promise<boolean>;
  requestPermission(): Promise<boolean>;
  deliver(token: string): Promise<{ readonly accepted: boolean; readonly error?: string }>;
  withdraw(token: string): Promise<void>;
  syncSavedPlanState?(hasEnabledHostPlan: boolean): Promise<void>;
  attachDeliveredHistory?(): Promise<void>;
  dispose(): void;
}

export interface DesktopRecallHostDeps<TTimer = unknown> {
  readonly isCoreAvailable: () => boolean;
  readonly isWorkbenchOpen?: () => boolean;
  readonly nowMs: () => number;
  readonly getTimeZone: () => string;
  readonly createToken: () => string;
  readonly setTimer: (callback: () => void, delayMs: number) => TTimer;
  readonly clearTimer: (handle: TTimer) => void;
  readonly core: DesktopRecallCorePort;
  readonly notifications: DesktopRecallNotificationAdapter;
  readonly onStateInvalidated: (reason: DesktopRecallInvalidationReason) => void;
  readonly onNavigateFromNotificationClick: (
    outcome: DesktopNotificationClickOutcome,
  ) => Promise<void> | void;
}

interface CivilClockSnapshot {
  readonly timeZone: string;
  readonly localDate: string;
  readonly msUntilNextMidnight: number;
}

export function resolveDesktopCivilClock(nowMs: number, rawTimeZone: string): CivilClockSnapshot {
  let timeZone = typeof rawTimeZone === 'string' && rawTimeZone.trim() ? rawTimeZone.trim() : 'UTC';
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    timeZone = 'UTC';
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  }

  const parts = formatter.formatToParts(new Date(nowMs));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find(p => p.type === type)?.value ?? '';
  const year = get('year').padStart(4, '0');
  const month = get('month').padStart(2, '0');
  const day = get('day').padStart(2, '0');
  const hour = Number(get('hour') || '0');
  const minute = Number(get('minute') || '0');
  const second = Number(get('second') || '0');

  const localDate = `${year}-${month}-${day}`;
  const elapsedTodayMs = ((hour * 60 + minute) * 60 + second) * 1000;
  const rawRemainingMs = 24 * 60 * 60 * 1000 - elapsedTodayMs + 250;
  const msUntilNextMidnight = Math.max(
    MIN_MIDNIGHT_CHECK_MS,
    Math.min(MAX_MIDNIGHT_CHECK_MS, rawRemainingMs),
  );

  return {
    timeZone,
    localDate,
    msUntilNextMidnight,
  };
}

function hasCorruptLedgerRecall(ledger: AuthorityLedgerRecord): boolean {
  return ledger.recall !== undefined && !isValidRecallState(ledger.recall);
}

function hasActiveHostArtifacts(hostState: RecallHostState | undefined): boolean {
  if (!hostState) return false;
  return Boolean(
    hostState.enabled === true ||
      hostState.planPartitionId !== null ||
      (hostState.nextAtMs !== undefined && hostState.nextAtMs !== null) ||
      (hostState.clickToken !== undefined && hostState.clickToken !== null) ||
      hostState.delivery?.state === 'delivering',
  );
}

function isReadOnlyWorkbenchOp(op: RecallRequest['op']): boolean {
  return (
    op === 'summary' ||
    op === 'list' ||
    op === 'hidden' ||
    op === 'detail' ||
    op === 'month' ||
    op === 'plan'
  );
}

function isHostInternalOp(op: RecallRequest['op']): boolean {
  return op === 'tick' || op === 'verify' || op === 'settle' || op === 'click';
}

export function createDesktopRecallController<TTimer = unknown>(deps: DesktopRecallHostDeps<TTimer>) {
  let disposed = false;
  let invalidationSeq = 0;
  let contextGuardEpoch = 0;
  let internalQuerySeq = 0;
  let activeNotice: string | null = null;

  let alarmTimer: TTimer | null = null;
  let midnightTimer: TTimer | null = null;
  let lastObservedLocalDate: string | null = null;
  let lastObservedTimeZone: string | null = null;
  let lastDeliveredToken: string | null = null;
  let lastWithdrawnPendingToken: string | null = null;
  let startupSynced = false;

  let serialQueue: Promise<void> = Promise.resolve();

  function enqueueSerial<T>(task: () => Promise<T>): Promise<T> {
    const next = serialQueue.then(task, task);
    serialQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function clearAlarmTimer(): void {
    if (alarmTimer !== null) {
      deps.clearTimer(alarmTimer);
      alarmTimer = null;
    }
  }

  function clearMidnightTimer(): void {
    if (midnightTimer !== null) {
      deps.clearTimer(midnightTimer);
      midnightTimer = null;
    }
  }

  function bumpInvalidation(
    reason: DesktopRecallInvalidationReason,
    options?: { invalidateInFlightReads?: boolean; clearNotice?: boolean; silent?: boolean },
  ): void {
    invalidationSeq += 1;
    if (options?.invalidateInFlightReads ?? true) {
      contextGuardEpoch += 1;
    }
    if (options?.clearNotice) {
      activeNotice = null;
    }
    if (!disposed && !options?.silent) {
      deps.onStateInvalidated(reason);
    }
  }

  function observeClockAndDetectShift(): CivilClockSnapshot {
    const snap = resolveDesktopCivilClock(deps.nowMs(), deps.getTimeZone());
    const changed =
      lastObservedLocalDate !== null &&
      (snap.localDate !== lastObservedLocalDate || snap.timeZone !== lastObservedTimeZone);
    lastObservedLocalDate = snap.localDate;
    lastObservedTimeZone = snap.timeZone;
    if (changed) {
      bumpInvalidation('day_or_tz_changed', {
        invalidateInFlightReads: true,
        clearNotice: true,
      });
    }
    return snap;
  }

  function scheduleMidnightCheck(clockSnap: CivilClockSnapshot, hasActivePlan: boolean): void {
    clearMidnightTimer();
    if (disposed) return;
    const wbOpen = deps.isWorkbenchOpen ? deps.isWorkbenchOpen() : true;
    if (!wbOpen && !hasActivePlan) return;
    midnightTimer = deps.setTimer(() => {
      midnightTimer = null;
      if (disposed) return;
      void syncSchedule('day_check');
    }, clockSnap.msUntilNextMidnight);
  }

  function buildHostContext(params: {
    nowMs: number;
    timeZone: string;
    permissionGranted: boolean;
    actorId: string;
    token?: string;
  }): RecallContext {
    return {
      nowMs: params.nowMs,
      timeZone: params.timeZone,
      canManage: true,
      canImport: true,
      canNotify: true,
      permissionGranted: params.permissionGranted,
      actorId: params.actorId,
      authRev: DESKTOP_HOST_AUTH_REV,
      ...(params.token !== undefined ? { token: params.token } : {}),
    };
  }

  async function withdrawTokenSafely(token: string | null | undefined): Promise<void> {
    if (!token) return;
    if (lastDeliveredToken === token) {
      lastDeliveredToken = null;
    }
    await deps.notifications.withdraw(token);
  }

  async function reconcileOutOfBandWithdrawals(hostState: RecallHostState | undefined): Promise<void> {
    const pending = hostState?.pendingWithdrawToken ?? null;
    if (pending && pending !== lastWithdrawnPendingToken) {
      lastWithdrawnPendingToken = pending;
      await withdrawTokenSafely(pending);
    } else if (!pending) {
      lastWithdrawnPendingToken = null;
    }

    if (lastDeliveredToken && hostState?.clickToken?.token !== lastDeliveredToken) {
      const stale = lastDeliveredToken;
      lastDeliveredToken = null;
      await deps.notifications.withdraw(stale);
    }
  }

  async function resolveEligibleSharedLedger(
    preferredIds: readonly (string | null | undefined)[],
  ): Promise<AuthorityLedgerRecord | null> {
    const checked = new Set<string>();
    for (const candidateId of preferredIds) {
      if (!candidateId || !isValidPartitionId(candidateId) || checked.has(candidateId)) continue;
      checked.add(candidateId);
      const ledger = await deps.core.getAuthorityState(candidateId).catch(() => null);
      if (
        ledger &&
        !hasCorruptLedgerRecall(ledger) &&
        ledger.mode === 'SHARED_SQLITE' &&
        ledger.migrationPhase === 'IDLE'
      ) {
        return ledger;
      }
    }
    const partitions = await deps.core.listRecallPartitions().catch(() => []);
    for (const part of partitions) {
      if (part.mode !== 'SHARED_SQLITE' || checked.has(part.partitionId)) continue;
      checked.add(part.partitionId);
      const ledger = await deps.core.getAuthorityState(part.partitionId).catch(() => null);
      if (
        ledger &&
        !hasCorruptLedgerRecall(ledger) &&
        ledger.mode === 'SHARED_SQLITE' &&
        ledger.migrationPhase === 'IDLE'
      ) {
        return ledger;
      }
    }
    return null;
  }

  async function retireHostPlanWhenDisabled(hostState: RecallHostState | undefined): Promise<void> {
    if (!hostState) return;
    if (hostState.clickToken?.token) {
      await withdrawTokenSafely(hostState.clickToken.token);
    }
    if (hostState.delivery?.token && hostState.delivery.token !== hostState.clickToken?.token) {
      await withdrawTokenSafely(hostState.delivery.token);
    }
    if (!hasActiveHostArtifacts(hostState) || !deps.isCoreAvailable() || disposed) {
      return;
    }
    const retireLedger = await resolveEligibleSharedLedger([
      hostState.planPartitionId,
      hostState.clickToken?.partitionId,
      hostState.delivery?.partitionId,
    ]);
    if (!retireLedger || disposed || !deps.isCoreAvailable()) {
      return;
    }
    const nowMs = deps.nowMs();
    const clockSnap = resolveDesktopCivilClock(nowMs, deps.getTimeZone());
    try {
      const retireReply = await deps.core.recall(
        {
          partitionId: retireLedger.partitionId,
          authorityEpoch: retireLedger.authorityEpoch,
          querySeq: ++internalQuerySeq,
          op: 'tick',
        },
        buildHostContext({
          nowMs,
          timeZone: clockSnap.timeZone,
          permissionGranted: false,
          actorId: 'desktop:scheduler',
        }),
      );
      if (retireReply.ok && retireReply.withdrawToken) {
        await withdrawTokenSafely(retireReply.withdrawToken);
      }
      bumpInvalidation('authority_changed', { invalidateInFlightReads: false });
    } catch {
      // Keep fail-closed without scheduling or delivering notifications.
    }
  }

  type ScheduleSyncTrigger =
    | 'startup'
    | 'wakeup'
    | 'day_check'
    | 'timer'
    | 'heartbeat'
    | 'recall_mutated'
    | 'authority_changed'
    | 'permission_changed';

  async function syncScheduleInternal(trigger: ScheduleSyncTrigger): Promise<void> {
    if (disposed) return;
    clearAlarmTimer();

    const clockBefore = observeClockAndDetectShift();

    if (!deps.isCoreAvailable()) {
      scheduleMidnightCheck(clockBefore, false);
      return;
    }

    let hostState: RecallHostState | undefined;
    try {
      hostState = await deps.core.getRecallHost();
    } catch {
      scheduleMidnightCheck(clockBefore, false);
      return;
    }
    if (disposed) return;

    // Fail-closed on corrupted host occupancy/schedule state: never default-enable or repeat notifications.
    if (hostState !== undefined && !isRecallHostState(hostState)) {
      scheduleMidnightCheck(clockBefore, false);
      return;
    }

    await reconcileOutOfBandWithdrawals(hostState);

    const hasEnabledPlan = Boolean(hostState?.planPartitionId && hostState.enabled === true);
    if (!startupSynced || trigger === 'startup') {
      startupSynced = true;
      await deps.notifications.syncSavedPlanState?.(hasEnabledPlan);
    }

    const permissionGranted = await deps.notifications.isPermissionGranted();
    if (!permissionGranted) {
      scheduleMidnightCheck(clockBefore, false);
      await retireHostPlanWhenDisabled(hostState);
      return;
    }

    if (trigger === 'startup' && hasEnabledPlan) {
      await deps.notifications.attachDeliveredHistory?.();
    }

    scheduleMidnightCheck(clockBefore, hasEnabledPlan);

    if (!hostState || !hostState.planPartitionId || hostState.enabled !== true) {
      return;
    }

    const planPartitionId = hostState.planPartitionId;
    let ledger: AuthorityLedgerRecord | null;
    try {
      ledger = await deps.core.getAuthorityState(planPartitionId);
    } catch {
      return;
    }
    if (disposed || !deps.isCoreAvailable()) return;

    if (
      !ledger ||
      hasCorruptLedgerRecall(ledger) ||
      ledger.mode !== 'SHARED_SQLITE' ||
      ledger.migrationPhase !== 'IDLE'
    ) {
      if (hostState.clickToken?.token) {
        await withdrawTokenSafely(hostState.clickToken.token);
      }
      return;
    }

    const currentNowMs = deps.nowMs();
    const currentClock = resolveDesktopCivilClock(currentNowMs, deps.getTimeZone());

    const shouldRunTick =
      ledger.authorityEpoch !== hostState.planEpoch ||
      trigger === 'startup' ||
      trigger === 'wakeup' ||
      trigger === 'day_check' ||
      trigger === 'timer' ||
      trigger === 'authority_changed' ||
      trigger === 'permission_changed' ||
      hostState.nextAtMs == null ||
      currentNowMs >= hostState.nextAtMs ||
      (hostState.lastTimeZone != null && hostState.lastTimeZone !== currentClock.timeZone);

    let nextAtMs: number | null | undefined = hostState.nextAtMs;

    if (shouldRunTick) {
      const candidateToken = deps.createToken();
      let tickReply: RecallReply;
      try {
        tickReply = await deps.core.recall(
          {
            partitionId: planPartitionId,
            authorityEpoch: ledger.authorityEpoch,
            querySeq: ++internalQuerySeq,
            op: 'tick',
            token: candidateToken,
          },
          buildHostContext({
            nowMs: currentNowMs,
            timeZone: currentClock.timeZone,
            permissionGranted,
            actorId: 'desktop:scheduler',
            token: candidateToken,
          }),
        );
      } catch {
        return;
      }
      if (disposed) return;

      if (tickReply.ok) {
        if (tickReply.withdrawToken) {
          await withdrawTokenSafely(tickReply.withdrawToken);
        }
        nextAtMs = tickReply.plan?.nextAtMs;

        if (tickReply.notifyToken) {
          await deliverOccupiedToken({
            partitionId: planPartitionId,
            authorityEpoch: ledger.authorityEpoch,
            notifyToken: tickReply.notifyToken,
          });
        }
      }

      if (nextAtMs === undefined) {
        try {
          nextAtMs = (await deps.core.getRecallHost())?.nextAtMs;
        } catch {
          nextAtMs = null;
        }
      }
    }

    if (disposed || !deps.isCoreAvailable()) return;
    if (
      typeof nextAtMs === 'number' &&
      Number.isFinite(nextAtMs) &&
      (await deps.notifications.isPermissionGranted())
    ) {
      const targetAtMs = nextAtMs;
      const remainingMs = Math.max(0, targetAtMs - deps.nowMs());
      const delayMs = Math.min(remainingMs, MAX_TIMER_CHUNK_MS);
      alarmTimer = deps.setTimer(() => {
        alarmTimer = null;
        if (disposed) return;
        const reached = deps.nowMs() >= targetAtMs;
        void syncSchedule(reached ? 'timer' : 'heartbeat');
      }, delayMs);
    }
  }

  async function deliverOccupiedToken(params: {
    partitionId: string;
    authorityEpoch: number;
    notifyToken: string;
  }): Promise<void> {
    if (disposed || !deps.isCoreAvailable()) return;

    const ledgerNow = await deps.core.getAuthorityState(params.partitionId).catch(() => null);
    if (
      disposed ||
      !deps.isCoreAvailable() ||
      !ledgerNow ||
      hasCorruptLedgerRecall(ledgerNow) ||
      ledgerNow.mode !== 'SHARED_SQLITE' ||
      ledgerNow.migrationPhase !== 'IDLE' ||
      ledgerNow.authorityEpoch !== params.authorityEpoch
    ) {
      return;
    }

    const permBeforeVerify = await deps.notifications.isPermissionGranted();
    const verifyNowMs = deps.nowMs();
    const verifyClock = resolveDesktopCivilClock(verifyNowMs, deps.getTimeZone());

    let verifyReply: RecallReply;
    try {
      verifyReply = await deps.core.recall(
        {
          partitionId: params.partitionId,
          authorityEpoch: params.authorityEpoch,
          querySeq: ++internalQuerySeq,
          op: 'verify',
          token: params.notifyToken,
        },
        buildHostContext({
          nowMs: verifyNowMs,
          timeZone: verifyClock.timeZone,
          permissionGranted: permBeforeVerify,
          actorId: 'desktop:scheduler',
        }),
      );
    } catch {
      return;
    }

    if (disposed) return;
    if (!verifyReply.ok) {
      return;
    }
    if (verifyReply.withdrawToken) {
      await withdrawTokenSafely(verifyReply.withdrawToken);
    }
    if (!verifyReply.notifyToken || !permBeforeVerify) {
      return;
    }

    const confirmedToken = verifyReply.notifyToken;
    lastDeliveredToken = confirmedToken;
    const deliveryOutcome = await deps.notifications.deliver(confirmedToken);
    if (!deliveryOutcome.accepted && lastDeliveredToken === confirmedToken) {
      lastDeliveredToken = null;
    }
    if (disposed || !deps.isCoreAvailable()) return;

    const settleNowMs = deps.nowMs();
    const settleClock = resolveDesktopCivilClock(settleNowMs, deps.getTimeZone());
    const permAtSettle = deliveryOutcome.accepted
      ? permBeforeVerify
      : await deps.notifications.isPermissionGranted();

    try {
      const settleReply = await deps.core.recall(
        {
          partitionId: params.partitionId,
          authorityEpoch: params.authorityEpoch,
          querySeq: ++internalQuerySeq,
          op: 'settle',
          token: confirmedToken,
          outcome: deliveryOutcome.accepted ? 'accepted' : 'failed',
        },
        buildHostContext({
          nowMs: settleNowMs,
          timeZone: settleClock.timeZone,
          permissionGranted: permAtSettle,
          actorId: 'desktop:scheduler',
        }),
      );
      if (settleReply.ok && settleReply.withdrawToken) {
        await withdrawTokenSafely(settleReply.withdrawToken);
      }
    } catch {
      // Leave `delivering` unconfirmed on Worker crash/timeout; occupiedDay prevents duplicate re-send.
      return;
    }

    bumpInvalidation('recall_mutated', { invalidateInFlightReads: false });
  }

  function syncSchedule(trigger: ScheduleSyncTrigger): Promise<void> {
    return enqueueSerial(() => syncScheduleInternal(trigger));
  }

  return {
    getInvalidationSeq(): number {
      return invalidationSeq;
    },

    getActiveNotice(): string | null {
      return activeNotice;
    },

    clearNotice(): void {
      activeNotice = null;
    },

    start(): Promise<void> {
      return syncSchedule('startup');
    },

    notifyPartitionSwitched(options?: { silent?: boolean }): void {
      bumpInvalidation('partition_switched', {
        invalidateInFlightReads: true,
        clearNotice: true,
        silent: options?.silent,
      });
    },

    notifySystemWakeup(): Promise<void> {
      bumpInvalidation('system_wakeup', {
        invalidateInFlightReads: true,
        clearNotice: false,
      });
      return syncSchedule('wakeup');
    },

    checkClockOnWindowFocus(): void {
      const prevDate = lastObservedLocalDate;
      const prevTz = lastObservedTimeZone;
      const current = observeClockAndDetectShift();
      if (prevDate !== null && (current.localDate !== prevDate || current.timeZone !== prevTz)) {
        void syncSchedule('day_check');
      }
    },

    notifyAuthorityChanged(): Promise<void> {
      bumpInvalidation('authority_changed', {
        invalidateInFlightReads: true,
        clearNotice: false,
      });
      return syncSchedule('authority_changed');
    },

    notifyPermissionRevoked(): Promise<void> {
      bumpInvalidation('authority_changed', {
        invalidateInFlightReads: false,
        clearNotice: false,
      });
      return syncSchedule('permission_changed');
    },

    async listPartitions(): Promise<RecallPartition[]> {
      observeClockAndDetectShift();
      if (disposed || !deps.isCoreAvailable()) {
        throw new Error('CORE_UNAVAILABLE');
      }
      const guardBefore = contextGuardEpoch;
      const list = await deps.core.listRecallPartitions();
      if (disposed || !deps.isCoreAvailable()) {
        throw new Error('CORE_UNAVAILABLE');
      }
      if (contextGuardEpoch !== guardBefore) {
        // Re-read once so caller receives post-switch/post-wakeup partition list.
        return await deps.core.listRecallPartitions();
      }
      return list;
    },

    async grantManagement(partitionId: string): Promise<boolean> {
      if (disposed || !isValidPartitionId(partitionId) || !deps.isCoreAvailable()) {
        return false;
      }
      try {
        const ledger = await deps.core.getAuthorityState(partitionId);
        return Boolean(
          ledger &&
            !hasCorruptLedgerRecall(ledger) &&
            ledger.mode === 'SHARED_SQLITE' &&
            ledger.migrationPhase === 'IDLE',
        );
      } catch {
        return false;
      }
    },

    async requestNotificationPermission(): Promise<boolean> {
      if (disposed) return false;
      const granted = await deps.notifications.requestPermission();
      if (!granted) {
        void syncSchedule('permission_changed');
      }
      return granted;
    },

    async runFromWorkbench(request: RecallRequest): Promise<RecallReply> {
      if (disposed) {
        return { ok: false, code: 'CORE_UNAVAILABLE', error: '桌面服务不可用，暂时无法读取回顾' };
      }
      if (
        !isRecallRequest(request) ||
        isHostInternalOp(request.op) ||
        request.token !== undefined ||
        request.outcome !== undefined
      ) {
        return { ok: false, code: 'INVALID_INPUT', error: '回顾请求参数无效' };
      }
      if (deps.isWorkbenchOpen && !deps.isWorkbenchOpen()) {
        return { ok: false, code: 'FORBIDDEN', error: '请重新选择有权查看的本机账号' };
      }
      if (!deps.isCoreAvailable()) {
        return { ok: false, code: 'CORE_UNAVAILABLE', error: '桌面服务不可用，暂时无法读取回顾' };
      }

      observeClockAndDetectShift();
      const guardBefore = contextGuardEpoch;

      let ledger: AuthorityLedgerRecord | null;
      try {
        ledger = await deps.core.getAuthorityState(request.partitionId);
      } catch {
        return { ok: false, code: 'CORE_UNAVAILABLE', error: '桌面服务不可用，暂时无法读取回顾' };
      }

      if (disposed || !deps.isCoreAvailable()) {
        return { ok: false, code: 'CORE_UNAVAILABLE', error: '桌面服务不可用，暂时无法读取回顾' };
      }
      if (!ledger) {
        return { ok: false, code: 'INVALID_PARTITION', error: '请重新选择有权查看的本机账号' };
      }
      if (hasCorruptLedgerRecall(ledger)) {
        return {
          ok: false,
          code: 'CORRUPT_RECALL_STATE',
          error: '本地回顾状态损坏，已停止读取与提醒',
        };
      }
      if (request.op === 'plan' || request.op === 'schedule') {
        let hostCheck: RecallHostState | undefined;
        try {
          hostCheck = await deps.core.getRecallHost();
        } catch {
          return {
            ok: false,
            code: 'CORRUPT_HOST_STATE',
            error: '本机提醒记录损坏，已停止提醒调度',
          };
        }
        if (hostCheck !== undefined && !isRecallHostState(hostCheck)) {
          return {
            ok: false,
            code: 'CORRUPT_HOST_STATE',
            error: '本机提醒记录损坏，已停止提醒调度',
          };
        }
      }
      if (ledger.mode !== 'SHARED_SQLITE') {
        return { ok: false, code: 'MODE_MISMATCH', error: 'MODE_MISMATCH' };
      }
      if (ledger.migrationPhase !== 'IDLE') {
        return { ok: false, code: 'MIGRATION_FROZEN', error: '资料迁移中，回顾已暂停' };
      }
      if (ledger.authorityEpoch !== request.authorityEpoch) {
        return { ok: false, code: 'EPOCH_MISMATCH', error: '请重新选择有权查看的本机账号' };
      }

      const permissionGranted = await deps.notifications.isPermissionGranted();
      const nowMs = deps.nowMs();
      const clockAtCall = resolveDesktopCivilClock(nowMs, deps.getTimeZone());

      let reply: RecallReply;
      try {
        reply = await deps.core.recall(
          request,
          buildHostContext({
            nowMs,
            timeZone: clockAtCall.timeZone,
            permissionGranted,
            actorId: 'desktop:workbench',
          }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : '';
        if (message === 'TIMEOUT_UNCONFIRMED') {
          return { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '状态待核对' };
        }
        return { ok: false, code: 'CORE_UNAVAILABLE', error: '桌面服务不可用，暂时无法读取回顾' };
      }

      if (reply.ok && reply.withdrawToken) {
        await withdrawTokenSafely(reply.withdrawToken);
      }

      if (request.op === 'schedule' || request.op === 'update' || request.op === 'import') {
        void syncSchedule('recall_mutated');
        if (reply.ok) {
          bumpInvalidation('recall_mutated', { invalidateInFlightReads: false });
        }
      }

      if (isReadOnlyWorkbenchOp(request.op) && contextGuardEpoch !== guardBefore) {
        return { ok: false, code: 'STALE_CONTEXT', error: '请重新选择有权查看的本机账号' };
      }

      return reply;
    },

    handleNotificationClick(rawToken: string): Promise<DesktopNotificationClickOutcome> {
      return enqueueSerial(async () => {
        const finish = async (
          outcome: DesktopNotificationClickOutcome,
        ): Promise<DesktopNotificationClickOutcome> => {
          activeNotice = outcome.status === 'select_partition' ? null : outcome.message;
          bumpInvalidation('notification_clicked', {
            invalidateInFlightReads: true,
            clearNotice: false,
          });
          await deps.onNavigateFromNotificationClick(outcome);
          return outcome;
        };

        if (disposed || typeof rawToken !== 'string' || !OPAQUE_TOKEN_RE.test(rawToken) || rawToken.startsWith('part_')) {
          return await finish({
            status: 'expired',
            message: '这条提醒已过期',
            clearCachedSelection: true,
          });
        }

        if (!deps.isCoreAvailable()) {
          return await finish({
            status: 'expired',
            message: '这条提醒已过期',
            clearCachedSelection: true,
          });
        }

        observeClockAndDetectShift();

        let hostState: RecallHostState | undefined;
        try {
          hostState = await deps.core.getRecallHost();
        } catch {
          return await finish({
            status: 'expired',
            message: '这条提醒已过期',
            clearCachedSelection: true,
          });
        }

        if (hostState !== undefined && !isRecallHostState(hostState)) {
          await withdrawTokenSafely(rawToken);
          return await finish({
            status: 'expired',
            message: '这条提醒已过期',
            clearCachedSelection: true,
          });
        }

        await reconcileOutOfBandWithdrawals(hostState);

        const permissionGranted = await deps.notifications.isPermissionGranted();
        if (!permissionGranted) {
          await withdrawTokenSafely(rawToken);
          await retireHostPlanWhenDisabled(hostState);
          return await finish({
            status: 'expired',
            message: '这条提醒已过期',
            clearCachedSelection: true,
          });
        }

        // A stale OS banner must never resolve against the *current* plan.
        // Reject before listing accounts or reading a partition. The Worker
        // independently verifies the mapping and live visibility at click time.
        const mapping = hostState?.clickToken;
        const today = resolveDesktopCivilClock(deps.nowMs(), deps.getTimeZone()).localDate;
        if (!mapping || mapping.token !== rawToken || mapping.localDate !== today ||
            !hostState?.enabled || hostState.planPartitionId !== mapping.partitionId ||
            hostState.planEpoch !== mapping.authorityEpoch || hostState.planVersion !== mapping.planVersion ||
            mapping.authRev !== DESKTOP_HOST_AUTH_REV || !isValidPartitionId(mapping.partitionId)) {
          await withdrawTokenSafely(rawToken);
          return await finish({
            status: 'expired',
            message: '这条提醒已过期',
            clearCachedSelection: true,
          });
        }
        const targetPartitionId = mapping.partitionId;
        const partitions = await deps.core.listRecallPartitions().catch(() => null);
        if (!partitions) {
          await withdrawTokenSafely(rawToken);
          return await finish({
            status: 'expired',
            message: '这条提醒已过期',
            clearCachedSelection: true,
          });
        }
        const multiPartition = partitions.length !== 1 ||
          partitions[0]?.mode !== 'SHARED_SQLITE' || partitions[0].partitionId !== targetPartitionId;
        const ledger = await deps.core.getAuthorityState(targetPartitionId).catch(() => null);
        if (!ledger || ledger.mode !== 'SHARED_SQLITE' || ledger.authorityEpoch !== mapping.authorityEpoch) {
          await withdrawTokenSafely(rawToken);
          return await finish({
            status: 'unauthorized',
            message: '请重新选择有权查看的本机账号',
            clearCachedSelection: true,
          });
        }
        if (hasCorruptLedgerRecall(ledger)) {
          await withdrawTokenSafely(rawToken);
          return await finish({
            status: 'expired',
            message: '这条提醒已过期',
            clearCachedSelection: true,
          });
        }
        if (ledger.migrationPhase !== 'IDLE') {
          return await finish({
            status: 'expired',
            message: '资料迁移中，回顾已暂停',
            clearCachedSelection: true,
          });
        }

        const nowMs = deps.nowMs();
        const clockSnap = resolveDesktopCivilClock(nowMs, deps.getTimeZone());

        let clickReply: RecallReply;
        try {
          clickReply = await deps.core.recall(
            {
              partitionId: targetPartitionId,
              authorityEpoch: ledger.authorityEpoch,
              querySeq: ++internalQuerySeq,
              op: 'click',
              token: rawToken,
            },
            buildHostContext({
              nowMs,
              timeZone: clockSnap.timeZone,
              permissionGranted,
              actorId: 'desktop:notification',
            }),
          );
        } catch {
          return await finish({
            status: 'expired',
            message: '这条提醒已过期',
            clearCachedSelection: true,
          });
        }

        if (clickReply.ok && clickReply.withdrawToken) {
          await withdrawTokenSafely(clickReply.withdrawToken);
        }

        if (!clickReply.ok) {
          await withdrawTokenSafely(rawToken);
          const errText = clickReply.error || '';
          const errCode = clickReply.code || '';
          if (
            errText.includes('请重新选择有权查看的本机账号') ||
            /FORBIDDEN|UNPAIRED|EPOCH_MISMATCH|INVALID_PARTITION|AUTH_REV|MODE_MISMATCH/.test(
              `${errCode} ${errText}`.toUpperCase(),
            )
          ) {
            return await finish({
              status: 'unauthorized',
              message: '请重新选择有权查看的本机账号',
              clearCachedSelection: true,
            });
          }
          return await finish({
            status: 'expired',
            message: '这条提醒已过期',
            clearCachedSelection: multiPartition,
          });
        }

        return await finish({
          status: 'select_partition',
          clearCachedSelection: multiPartition,
        });
      });
    },

    dispose(): void {
      disposed = true;
      clearAlarmTimer();
      clearMidnightTimer();
      deps.notifications.dispose();
    },
  };
}
