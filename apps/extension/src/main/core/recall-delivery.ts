import type {
  AuthorityLedgerRecord,
  RecallContext,
  RecallHostState,
  RecallReply,
  RecallRequest,
} from '@xh/contracts';
import { resolveRecallLocalDate } from '@xh/domain/timeline';
import type { MigrationSettlementOutcome } from './ports';

export const RECALL_ALARM_NAME = 'xh.recall.delivery.v1' as const;
export const RECALL_NOTIFICATION_ID_PREFIX = 'rcn_' as const;
export const RECALL_NOTIFICATION_TITLE = '那年今日' as const;
export const RECALL_NOTIFICATION_MESSAGE = '往年的今天，你留下过记录。点开看看吧。' as const;

export function isRecallNotificationId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith(RECALL_NOTIFICATION_ID_PREFIX) &&
    /^[0-9a-f]{32}$/.test(value.slice(RECALL_NOTIFICATION_ID_PREFIX.length))
  );
}

/**
 * Per `QUALITY-AND-RELEASE.md §5.2` ("阻断与回退"):
 * Keep production extension OS reminder delivery disabled until target-platform real-device
 * notification, lock-screen desensitization, and sleep/wake sign-off is completed.
 * Full adapter and deterministic scheduler remain intact and injectable for verification tests.
 */
export const EXTENSION_RECALL_DELIVERY_RELEASE_ENABLED = false as const;

/**
 * Actual 64x64 RGBA X-Helper application brand mark PNG (`#116c5b` rounded badge with
 * three centered `#ffffff` reading/filter bars matching `<BrandLogo />` in Popup & Workbench).
 */
export const XHELPER_BRAND_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAtUlEQVR42u3buw2AMAwFQFZgPlZg/xYKFuDvl+SeRIvkk2I39jSJiNzMvC5bwjdk0SUY6cV/htBK4Z9AtFr8KwitF/8YYWiAXoq/hdBb8ZcRAIwM0GvxpxEAAABw+adViQCoTilASgB4ApqgMQgAAIAsgISGVwaQ1PUBAACgCRqDAAAAiAD4u+FFAVR1/QiA6tEHwBPQBI1BAAAA2BKxIwTAoqRVWQDW5R1MOJlxNOVsTkTkyA7TrIFJUQrZ3AAAAABJRU5ErkJggg==' as const;

export async function queryChromeNotificationPermissionLevel(): Promise<'granted' | 'denied'> {
  if (
    typeof chrome === 'undefined' ||
    typeof chrome.notifications?.getPermissionLevel !== 'function'
  ) {
    return 'denied';
  }
  return new Promise<'granted' | 'denied'>(resolve => {
    let settled = false;
    const finish = (level: unknown) => {
      if (settled) return;
      settled = true;
      resolve(level === 'granted' ? 'granted' : 'denied');
    };
    try {
      const maybePromise: unknown = chrome.notifications.getPermissionLevel((level: string) => {
        if (chrome.runtime?.lastError) {
          finish('denied');
          return;
        }
        finish(level);
      });
      if (
        maybePromise &&
        typeof (maybePromise as { then?: unknown }).then === 'function'
      ) {
        void (maybePromise as Promise<unknown>).then(finish, () => finish('denied'));
      }
    } catch {
      finish('denied');
    }
  });
}

export type RecallClickNotice = 'expired' | 'reselect';

export interface RecallNotificationPayload {
  readonly title: typeof RECALL_NOTIFICATION_TITLE;
  readonly message: typeof RECALL_NOTIFICATION_MESSAGE;
}

export interface RecallHostPlatform {
  readonly permissions: {
    hasNotificationPermission(): Promise<boolean>;
  };
  readonly alarms: {
    scheduleAt(whenMs: number): Promise<void>;
    clear(): Promise<void>;
  };
  readonly notifications: {
    show(token: string, payload: RecallNotificationPayload): Promise<{ accepted: boolean }>;
    withdraw(token: string): Promise<void>;
  };
  readonly navigation: {
    openWorkbenchRecall(notice?: RecallClickNotice): Promise<void>;
  };
}

export function createChromeRecallHostPlatform(): RecallHostPlatform {
  return {
    permissions: {
      async hasNotificationPermission(): Promise<boolean> {
        if (
          typeof chrome === 'undefined' ||
          typeof chrome.permissions?.contains !== 'function'
        ) {
          return false;
        }
        try {
          const extGranted = await chrome.permissions.contains({ permissions: ['notifications'] });
          if (!extGranted || typeof chrome.notifications?.create !== 'function') {
            return false;
          }
          const level = await queryChromeNotificationPermissionLevel();
          return level === 'granted';
        } catch {
          return false;
        }
      },
    },
    alarms: {
      async scheduleAt(whenMs: number): Promise<void> {
        if (
          typeof chrome === 'undefined' ||
          typeof chrome.alarms?.create !== 'function' ||
          typeof whenMs !== 'number' ||
          !Number.isFinite(whenMs)
        ) {
          return;
        }
        await chrome.alarms.create(RECALL_ALARM_NAME, { when: Math.trunc(whenMs) });
      },
      async clear(): Promise<void> {
        if (typeof chrome === 'undefined' || typeof chrome.alarms?.clear !== 'function') {
          return;
        }
        try {
          await chrome.alarms.clear(RECALL_ALARM_NAME);
        } catch {
          /* ignore */
        }
      },
    },
    notifications: {
      async show(token: string, payload: RecallNotificationPayload): Promise<{ accepted: boolean }> {
        if (
          !token ||
          typeof token !== 'string' ||
          payload.title !== RECALL_NOTIFICATION_TITLE ||
          payload.message !== RECALL_NOTIFICATION_MESSAGE ||
          typeof chrome === 'undefined' ||
          typeof chrome.notifications?.create !== 'function'
        ) {
          return { accepted: false };
        }
        return new Promise<{ accepted: boolean }>(resolve => {
          let settled = false;
          const finish = (accepted: boolean) => {
            if (settled) return;
            settled = true;
            resolve({ accepted });
          };
          try {
            const maybePromise: unknown = chrome.notifications.create(
              token,
              {
                type: 'basic',
                iconUrl: XHELPER_BRAND_ICON_DATA_URL,
                title: RECALL_NOTIFICATION_TITLE,
                message: RECALL_NOTIFICATION_MESSAGE,
              },
              createdId => {
                const err = chrome.runtime?.lastError;
                finish(!err && (createdId === undefined || createdId === token));
              },
            );
            if (
              maybePromise &&
              typeof (maybePromise as { then?: unknown }).then === 'function'
            ) {
              void (maybePromise as Promise<unknown>).then(
                createdId => finish(createdId === undefined || createdId === token),
                () => finish(false),
              );
            }
          } catch {
            finish(false);
          }
        });
      },
      async withdraw(token: string): Promise<void> {
        if (
          !token ||
          typeof chrome === 'undefined' ||
          typeof chrome.notifications?.clear !== 'function'
        ) {
          return;
        }
        await new Promise<void>(resolve => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          try {
            const maybePromise: unknown = chrome.notifications.clear(token, () => {
              void chrome.runtime?.lastError;
              finish();
            });
            if (
              maybePromise &&
              typeof (maybePromise as { then?: unknown }).then === 'function'
            ) {
              void (maybePromise as Promise<unknown>).then(finish, finish);
            }
          } catch {
            finish();
          }
        });
      },
    },
    navigation: {
      async openWorkbenchRecall(notice?: RecallClickNotice): Promise<void> {
        if (
          typeof chrome === 'undefined' ||
          typeof chrome.runtime?.getURL !== 'function'
        ) {
          return;
        }
        const base = chrome.runtime.getURL('workbench.html');
        const qs = new URLSearchParams();
        qs.set('section', 'recall');
        if (notice === 'expired') {
          qs.set('recallExpired', '1');
          qs.set('recallNotice', 'expired');
        } else if (notice === 'reselect') {
          qs.set('recallNotice', 'reselect');
        }
        const targetUrl = `${base}?${qs.toString()}`;
        if (typeof chrome.tabs?.create === 'function') {
          try {
            const createdTab = await chrome.tabs.create({ url: targetUrl, active: true });
            if (
              createdTab &&
              typeof createdTab.windowId === 'number' &&
              typeof chrome.windows?.update === 'function'
            ) {
              await chrome.windows.update(createdTab.windowId, { focused: true }).catch(() => {});
            }
            return;
          } catch {
            // Fall back to `chrome.windows.create` when macOS Chrome runs in Dock with 0 open windows.
          }
        }
        if (typeof chrome.windows?.create === 'function') {
          try {
            await chrome.windows.create({ url: targetUrl, focused: true });
          } catch {
            /* ignore window creation errors during browser shutdown */
          }
        }
      },
    },
  };
}

export interface ExtensionRecallDeliveryDeps {
  readonly getLedger: (partitionId: string) => Promise<AuthorityLedgerRecord | null>;
  readonly runLocalRecall: (request: RecallRequest, context: RecallContext) => Promise<RecallReply>;
  readonly getLocalRecallHost: () => Promise<RecallHostState | undefined>;
  readonly now: () => number;
  readonly timeZone: () => string;
  readonly createToken?: () => string;
  readonly platform?: RecallHostPlatform;
  /**
   * Release gate for formal OS notification delivery (`QUALITY-AND-RELEASE.md §5.2`).
   * Defaults to `EXTENSION_RECALL_DELIVERY_RELEASE_ENABLED` (`false`) until platform real-device sign-off.
   */
  readonly deliveryReleaseEnabled?: boolean;
  readonly onInvalidate?: () => void;
}

export type RecallWakeTrigger =
  | 'startup'
  | 'installed'
  | 'alarm'
  | 'wakeup'
  | 'permission_revoked';

export interface ExtensionRecallDeliveryController {
  readonly isReleaseEnabled: () => boolean;
  readonly hasEffectiveNotificationPermission: () => Promise<boolean>;
  readonly applyLocalReplySideEffects: (reply: RecallReply) => Promise<void>;
  readonly checkDueAndSync: (trigger: RecallWakeTrigger) => Promise<void>;
  readonly syncForPlanQuery: (partitionId: string) => Promise<void>;
  readonly handleNotificationClick: (
    rawToken: string,
  ) => Promise<{ ok: true } | { ok: false; notice: RecallClickNotice }>;
  readonly pauseForMigration: (partitionId: string) => Promise<void>;
  readonly settleMigration: (
    partitionId: string,
    outcome: MigrationSettlementOutcome,
  ) => Promise<void>;
}

export function createExtensionRecallDeliveryController(
  deps: ExtensionRecallDeliveryDeps,
): ExtensionRecallDeliveryController {
  const platform = deps.platform ?? createChromeRecallHostPlatform();
  const releaseEnabled = deps.deliveryReleaseEnabled ?? EXTENSION_RECALL_DELIVERY_RELEASE_ENABLED;
  const createToken =
    deps.createToken ??
    (() => RECALL_NOTIFICATION_ID_PREFIX + crypto.randomUUID().replaceAll('-', ''));
  const pausedPartitions = new Set<string>();
  // Revocations and migration pauses must be visible to the current queue
  // item before their own persistent cleanup can run behind it.
  let pendingRevocations = 0;
  let serialQueue: Promise<void> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = serialQueue.then(task, task);
    serialQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function cancelAndInvalidateDisabledHostPlan(): Promise<void> {
    await platform.alarms.clear();
    const host = await deps.getLocalRecallHost().catch(() => undefined);
    if (!host) return;
    if (host.pendingWithdrawToken) {
      await platform.notifications.withdraw(host.pendingWithdrawToken);
    }
    if (host.clickToken?.token) {
      await platform.notifications.withdraw(host.clickToken.token);
    }
    if (host.delivery?.token) {
      await platform.notifications.withdraw(host.delivery.token);
    }
    if (
      host.planPartitionId &&
      (host.enabled === true || host.clickToken != null || host.delivery?.state === 'delivering')
    ) {
      const ledger = await deps.getLedger(host.planPartitionId).catch(() => null);
      if (ledger && ledger.mode === 'EXT_IDB' && ledger.migrationPhase === 'IDLE') {
        const tz = deps.timeZone() || 'UTC';
        const disabledReply = await deps
          .runLocalRecall(
            {
              partitionId: ledger.partitionId,
              authorityEpoch: ledger.authorityEpoch,
              querySeq: 1,
              op: 'schedule',
              enabled: false,
              planVersion: host.planVersion ?? 0,
            },
            {
              nowMs: deps.now(),
              timeZone: tz,
              canManage: true,
              canImport: true,
              canNotify: true,
              permissionGranted: false,
              actorId: 'ext-release-gate',
              authRev: ledger.authorityEpoch,
            },
          )
          .catch(() => null);
        if (disabledReply?.ok && disabledReply.withdrawToken) {
          await platform.notifications.withdraw(disabledReply.withdrawToken);
        }
      }
      deps.onInvalidate?.();
    }
  }

  async function applyReplyEffectsInternal(reply: RecallReply): Promise<void> {
    if (reply.ok && reply.withdrawToken) {
      await platform.notifications.withdraw(reply.withdrawToken);
    }
    const host = await deps.getLocalRecallHost().catch(() => undefined);
    if (host?.pendingWithdrawToken) {
      await platform.notifications.withdraw(host.pendingWithdrawToken);
    }
    if (!releaseEnabled) {
      await platform.alarms.clear();
      return;
    }
    // A workbench reply describes the partition being viewed. Its disabled
    // plan can coexist with a different account's active host alarm, and a
    // delayed reply may refer to a version that has already been revoked.
    if (!host?.enabled || !host.planPartitionId || pendingRevocations > 0 ||
        pausedPartitions.has(host.planPartitionId) ||
        typeof host.nextAtMs !== 'number' || !Number.isFinite(host.nextAtMs)) {
      await platform.alarms.clear();
      return;
    }
    if (reply.ok && reply.plan) {
      const ledger = await deps.getLedger(host.planPartitionId);
      if (ledger?.mode !== 'EXT_IDB' || ledger.migrationPhase !== 'IDLE' ||
          ledger.authorityEpoch !== host.planEpoch || pausedPartitions.has(host.planPartitionId) ||
          pendingRevocations > 0) {
        await platform.alarms.clear();
        return;
      }
      await platform.alarms.scheduleAt(Math.max(deps.now() + 500, host.nextAtMs));
    }
  }

  function applyLocalReplySideEffects(reply: RecallReply): Promise<void> {
    return enqueue(() => applyReplyEffectsInternal(reply));
  }

  async function runCheckDueAndSyncInternal(trigger: RecallWakeTrigger): Promise<void> {
    if (!releaseEnabled) {
      await cancelAndInvalidateDisabledHostPlan();
      if (trigger === 'permission_revoked') {
        deps.onInvalidate?.();
      }
      return;
    }
    const host = await deps.getLocalRecallHost().catch(() => undefined);
    const hadActiveHostState = Boolean(
      host?.enabled === true ||
        host?.clickToken != null ||
        host?.delivery?.state === 'delivering',
    );
    if (host?.pendingWithdrawToken) {
      await platform.notifications.withdraw(host.pendingWithdrawToken);
    }
    const planPartitionId = host?.planPartitionId ?? null;
    if (!planPartitionId) {
      await platform.alarms.clear();
      if (trigger === 'permission_revoked') {
        deps.onInvalidate?.();
      }
      return;
    }
    if (pausedPartitions.has(planPartitionId)) {
      await platform.alarms.clear();
      return;
    }

    const ledger = await deps.getLedger(planPartitionId);
    if (!ledger || ledger.mode !== 'EXT_IDB' || ledger.migrationPhase !== 'IDLE') {
      await platform.alarms.clear();
      if (host?.clickToken?.token) {
        await platform.notifications.withdraw(host.clickToken.token);
      }
      if (host?.delivery?.token) {
        await platform.notifications.withdraw(host.delivery.token);
      }
      if (trigger === 'permission_revoked') {
        deps.onInvalidate?.();
      }
      return;
    }

    const tz = deps.timeZone();
    if (!tz) {
      await platform.alarms.clear();
      return;
    }

    const permissionGranted =
      trigger === 'permission_revoked'
        ? false
        : await platform.permissions.hasNotificationPermission();
    const candidateToken = createToken();

    const prevClickToken = host?.clickToken?.token ?? null;
    const prevDeliveringToken =
      host?.delivery?.state === 'delivering' ? host.delivery.token : null;

    const tickReply = await deps.runLocalRecall(
      {
        partitionId: ledger.partitionId,
        authorityEpoch: ledger.authorityEpoch,
        querySeq: 1,
        op: 'tick',
      },
      {
        nowMs: deps.now(),
        timeZone: tz,
        canManage: true,
        canImport: true,
        canNotify: true,
        permissionGranted,
        actorId: 'ext-scheduler',
        authRev: ledger.authorityEpoch,
        token: candidateToken,
      },
    );
    await applyReplyEffectsInternal(tickReply);

    // Best-effort OS withdrawal if `cleanCrossDayHostArtifacts` silently purged an expired token across day/timezone shift.
    const hostAfterTick = await deps.getLocalRecallHost().catch(() => undefined);
    const explicitWithdraw = tickReply.ok ? tickReply.withdrawToken : undefined;
    const nextNotify = tickReply.ok ? tickReply.notifyToken : undefined;
    if (
      prevClickToken &&
      hostAfterTick?.clickToken?.token !== prevClickToken &&
      explicitWithdraw !== prevClickToken &&
      nextNotify !== prevClickToken
    ) {
      await platform.notifications.withdraw(prevClickToken);
    }
    if (
      prevDeliveringToken &&
      prevDeliveringToken !== prevClickToken &&
      hostAfterTick?.delivery?.token !== prevDeliveringToken &&
      explicitWithdraw !== prevDeliveringToken &&
      nextNotify !== prevDeliveringToken
    ) {
      await platform.notifications.withdraw(prevDeliveringToken);
    }

    if (!tickReply.ok || !tickReply.notifyToken) {
      const retiredActiveState = Boolean(
        tickReply.ok &&
          (tickReply.withdrawToken || (hadActiveHostState && !tickReply.plan?.enabled)),
      );
      if (trigger === 'permission_revoked' || retiredActiveState) {
        deps.onInvalidate?.();
      }
      return;
    }

    // Pre-OS re-verification immediately before system notification call (`DATA-AND-CONTRACTS.md §4.2.2 #4`)
    if (pausedPartitions.has(ledger.partitionId)) {
      return;
    }
    const liveLedger = await deps.getLedger(ledger.partitionId);
    if (
      !liveLedger ||
      liveLedger.mode !== 'EXT_IDB' ||
      liveLedger.migrationPhase !== 'IDLE' ||
      liveLedger.authorityEpoch !== ledger.authorityEpoch
    ) {
      await platform.alarms.clear();
      return;
    }
    const liveTz = deps.timeZone();
    if (!liveTz) {
      return;
    }
    const livePerm = await platform.permissions.hasNotificationPermission();
    const activeToken = tickReply.notifyToken;

    const verifyReply = await deps.runLocalRecall(
      {
        partitionId: liveLedger.partitionId,
        authorityEpoch: liveLedger.authorityEpoch,
        querySeq: 2,
        op: 'verify',
        token: activeToken,
      },
      {
        nowMs: deps.now(),
        timeZone: liveTz,
        canManage: true,
        canImport: true,
        canNotify: true,
        permissionGranted: livePerm,
        actorId: 'ext-scheduler',
        authRev: liveLedger.authorityEpoch,
        token: activeToken,
      },
    );
    if (!verifyReply.ok || verifyReply.notifyToken !== activeToken) {
      await applyReplyEffectsInternal(verifyReply);
      if (verifyReply.ok && (verifyReply.withdrawToken || !verifyReply.plan?.enabled)) {
        deps.onInvalidate?.();
      }
      return;
    }

    // The tick already installed tomorrow's alarm. Do not insert another
    // asynchronous alarm/storage round trip between successful verification
    // and submission. An observed revocation wins even if re-granted quickly.
    if (pendingRevocations > 0 || pausedPartitions.has(liveLedger.partitionId) ||
        deps.timeZone() !== liveTz || resolveRecallLocalDate(deps.now(), liveTz) !== verifyReply.localDate) {
      return;
    }
    const showRes = await platform.notifications.show(activeToken, {
      title: RECALL_NOTIFICATION_TITLE,
      message: RECALL_NOTIFICATION_MESSAGE,
    });

    const settleTz = deps.timeZone() || liveTz;
    const settlePerm = await platform.permissions.hasNotificationPermission();
    const settleReply = await deps.runLocalRecall(
      {
        partitionId: liveLedger.partitionId,
        authorityEpoch: liveLedger.authorityEpoch,
        querySeq: 3,
        op: 'settle',
        token: activeToken,
        outcome: showRes.accepted ? 'accepted' : 'failed',
      },
      {
        nowMs: deps.now(),
        timeZone: settleTz,
        canManage: true,
        canImport: true,
        canNotify: true,
        permissionGranted: settlePerm,
        actorId: 'ext-scheduler',
        authRev: liveLedger.authorityEpoch,
        token: activeToken,
      },
    );
    await applyReplyEffectsInternal(settleReply);
    deps.onInvalidate?.();
  }

  function checkDueAndSync(trigger: RecallWakeTrigger): Promise<void> {
    if (trigger !== 'permission_revoked') return enqueue(() => runCheckDueAndSyncInternal(trigger));
    pendingRevocations++;
    return enqueue(async () => {
      try {
        await runCheckDueAndSyncInternal(trigger);
      } finally {
        pendingRevocations--;
      }
    });
  }

  function syncForPlanQuery(partitionId: string): Promise<void> {
    return enqueue(async () => {
      await runCheckDueAndSyncInternal('wakeup');
      if (!releaseEnabled || pausedPartitions.has(partitionId)) {
        return;
      }
      const host = await deps.getLocalRecallHost().catch(() => undefined);
      if (!host || host.planPartitionId === partitionId) {
        return;
      }
      const ledger = await deps.getLedger(partitionId).catch(() => null);
      if (!ledger || ledger.mode !== 'EXT_IDB' || ledger.migrationPhase !== 'IDLE') {
        return;
      }
      const tz = deps.timeZone();
      if (!tz) {
        return;
      }
      const perm = await platform.permissions.hasNotificationPermission();
      const cleanReply = await deps.runLocalRecall(
        {
          partitionId: ledger.partitionId,
          authorityEpoch: ledger.authorityEpoch,
          querySeq: 1,
          op: 'tick',
        },
        {
          nowMs: deps.now(),
          timeZone: tz,
          canManage: true,
          canImport: true,
          canNotify: true,
          permissionGranted: perm,
          actorId: 'ext-plan-sync',
          authRev: ledger.authorityEpoch,
        },
      );
      await applyReplyEffectsInternal(cleanReply);
    });
  }

  async function retireRevokedPlanOnLedger(
    ledger: AuthorityLedgerRecord,
    tz: string,
  ): Promise<void> {
    if (ledger.mode !== 'EXT_IDB' || ledger.migrationPhase !== 'IDLE') {
      return;
    }
    const retireReply = await deps
      .runLocalRecall(
        {
          partitionId: ledger.partitionId,
          authorityEpoch: ledger.authorityEpoch,
          querySeq: 1,
          op: 'tick',
        },
        {
          nowMs: deps.now(),
          timeZone: tz,
          canManage: true,
          canImport: true,
          canNotify: true,
          permissionGranted: false,
          actorId: 'ext-click-revoke',
          authRev: ledger.authorityEpoch,
        },
      )
      .catch(() => null);
    if (retireReply) {
      await applyReplyEffectsInternal(retireReply);
      deps.onInvalidate?.();
    }
  }

  function handleNotificationClick(
    rawToken: string,
  ): Promise<{ ok: true } | { ok: false; notice: RecallClickNotice }> {
    return enqueue(async () => {
      if (typeof rawToken === 'string' && rawToken.length > 0 && rawToken.length <= 256) {
        await platform.notifications.withdraw(rawToken);
      }
      if (!releaseEnabled) {
        await cancelAndInvalidateDisabledHostPlan();
        await platform.navigation.openWorkbenchRecall('expired');
        return { ok: false, notice: 'expired' };
      }
      if (typeof rawToken !== 'string' || rawToken.length === 0 || rawToken.length > 256) {
        await platform.navigation.openWorkbenchRecall('expired');
        return { ok: false, notice: 'expired' };
      }

      const host = await deps.getLocalRecallHost().catch(() => undefined);
      const clickMapping = host?.clickToken?.token === rawToken ? host.clickToken : null;
      if (!clickMapping) {
        await platform.navigation.openWorkbenchRecall('expired');
        return { ok: false, notice: 'expired' };
      }

      const targetPartitionId = clickMapping.partitionId;
      if (!targetPartitionId || pausedPartitions.has(targetPartitionId)) {
        await platform.navigation.openWorkbenchRecall('expired');
        return { ok: false, notice: 'expired' };
      }

      const tz = deps.timeZone();
      if (!tz) {
        await platform.navigation.openWorkbenchRecall('expired');
        return { ok: false, notice: 'expired' };
      }
      const todayIso = resolveRecallLocalDate(deps.now(), tz);
      if (!todayIso) {
        await platform.navigation.openWorkbenchRecall('expired');
        return { ok: false, notice: 'expired' };
      }

      const ledger = await deps.getLedger(targetPartitionId);
      const perm = await platform.permissions.hasNotificationPermission();

      // Check date expiry before partition/permission status so yesterday's notification always shows 'expired'.
      if (clickMapping.localDate !== todayIso) {
        if (!perm && ledger) {
          await retireRevokedPlanOnLedger(ledger, tz);
        }
        await platform.navigation.openWorkbenchRecall('expired');
        return { ok: false, notice: 'expired' };
      }

      if (!ledger) {
        await platform.navigation.openWorkbenchRecall('reselect');
        return { ok: false, notice: 'reselect' };
      }
      if (ledger.mode !== 'EXT_IDB' || ledger.migrationPhase !== 'IDLE') {
        await platform.navigation.openWorkbenchRecall('expired');
        return { ok: false, notice: 'expired' };
      }

      const clickReply = await deps.runLocalRecall(
        {
          partitionId: ledger.partitionId,
          authorityEpoch: clickMapping.authorityEpoch,
          querySeq: 1,
          op: 'click',
          token: rawToken,
        },
        {
          nowMs: deps.now(),
          timeZone: tz,
          canManage: true,
          canImport: true,
          canNotify: true,
          permissionGranted: perm,
          actorId: 'ext-click',
          authRev: ledger.authorityEpoch,
          token: rawToken,
        },
      );

      if (!clickReply.ok) {
        if (!perm) {
          await retireRevokedPlanOnLedger(ledger, tz);
        }
        const notice: RecallClickNotice =
          clickReply.error.includes('账号') ||
          clickReply.error.includes('权限') ||
          clickReply.error === 'FORBIDDEN' ||
          clickReply.error === 'EPOCH_MISMATCH'
            ? 'reselect'
            : 'expired';
        await platform.navigation.openWorkbenchRecall(notice);
        return { ok: false, notice };
      }

      // Always land on privacy blank partition selection (`DESIGN-SYSTEM.md §2.3` & `DATA-AND-CONTRACTS.md §4.2.2 #5`):
      // zero `partitionId`, zero post content in URL, zero automatic `seen` mutation.
      await platform.navigation.openWorkbenchRecall();
      return { ok: true };
    });
  }

  async function pauseForMigration(partitionId: string): Promise<void> {
    pausedPartitions.add(partitionId);
    await enqueue(async () => {
      const host = await deps.getLocalRecallHost().catch(() => undefined);
      if (host?.pendingWithdrawToken) {
        await platform.notifications.withdraw(host.pendingWithdrawToken);
      }
      if (host?.clickToken?.partitionId === partitionId && host.clickToken.token) {
        await platform.notifications.withdraw(host.clickToken.token);
      }
      if (host?.delivery?.partitionId === partitionId && host.delivery.token) {
        await platform.notifications.withdraw(host.delivery.token);
      }
      if (!host?.planPartitionId || host.planPartitionId === partitionId) {
        await platform.alarms.clear();
      }
    });
  }

  function settleMigration(
    partitionId: string,
    outcome: MigrationSettlementOutcome,
  ): Promise<void> {
    return enqueue(async () => {
      const host = await deps.getLocalRecallHost().catch(() => undefined);
      if (host?.pendingWithdrawToken) {
        await platform.notifications.withdraw(host.pendingWithdrawToken);
      }
      if (outcome === 'aborted_ext') {
        pausedPartitions.delete(partitionId);
        if (!releaseEnabled) {
          await cancelAndInvalidateDisabledHostPlan();
          return;
        }
        if (host?.planPartitionId === partitionId) {
          await runCheckDueAndSyncInternal('wakeup');
        } else if (!host?.planPartitionId || !host.enabled) {
          await platform.alarms.clear();
        }
        return;
      }

      if (outcome === 'committed_shared' || outcome === 'committed_ext') {
        pausedPartitions.delete(partitionId);
        if (!host?.planPartitionId || host.planPartitionId === partitionId || !host.enabled) {
          await platform.alarms.clear();
        }
        if (host?.clickToken?.partitionId === partitionId && host.clickToken.token) {
          await platform.notifications.withdraw(host.clickToken.token);
        }
        if (host?.delivery?.partitionId === partitionId && host.delivery.token) {
          await platform.notifications.withdraw(host.delivery.token);
        }
        deps.onInvalidate?.();
        return;
      }

      // `frozen_unknown`: keep partition paused & alarm cleared across SW restarts until migration reconciles
      pausedPartitions.add(partitionId);
      if (host?.clickToken?.partitionId === partitionId && host.clickToken.token) {
        await platform.notifications.withdraw(host.clickToken.token);
      }
      if (host?.delivery?.partitionId === partitionId && host.delivery.token) {
        await platform.notifications.withdraw(host.delivery.token);
      }
      if (!host?.planPartitionId || host.planPartitionId === partitionId) {
        await platform.alarms.clear();
      }
    });
  }

  return {
    isReleaseEnabled: () => releaseEnabled,
    hasEffectiveNotificationPermission: async () =>
      releaseEnabled ? platform.permissions.hasNotificationPermission() : false,
    applyLocalReplySideEffects,
    checkDueAndSync,
    syncForPlanQuery,
    handleNotificationClick,
    pauseForMigration,
    settleMigration,
  };
}
