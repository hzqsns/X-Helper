import type {
  RecallPartition,
  RecallPort,
  RecallReply,
  RecallRequest,
} from '@xh/contracts';
import {
  INSIGHTS_IDB_BROADCAST_CHANNEL,
  RECALL_WATCH_PORT_NAME,
  type RecallGrantReply,
  type RecallPartitionsReply,
  type RecallPermissionStateReply,
} from '../../messaging/registry';

function currentCivilClockKey(nowMs: number = Date.now()): string {
  let timeZone: string;
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    timeZone = 'UTC';
  }
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(nowMs));
    const y = parts.find(p => p.type === 'year')?.value ?? '';
    const m = parts.find(p => p.type === 'month')?.value ?? '';
    const d = parts.find(p => p.type === 'day')?.value ?? '';
    return `${timeZone}|${y}-${m}-${d}`;
  } catch {
    const dt = new Date(nowMs);
    return `${timeZone}|${dt.getFullYear()}-${dt.getMonth() + 1}-${dt.getDate()}`;
  }
}

function msUntilNextLocalMidnight(nowMs: number = Date.now()): number {
  const dt = new Date(nowMs);
  const nextMidnight = new Date(
    dt.getFullYear(),
    dt.getMonth(),
    dt.getDate() + 1,
    0,
    0,
    0,
    50,
  ).getTime();
  const diff = nextMidnight - nowMs;
  return Number.isFinite(diff) && diff > 250 ? Math.min(diff, 6 * 60 * 60 * 1000) : 30_000;
}

function notifyBackgroundWakeBestEffort(): void {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
    return;
  }
  try {
    void chrome.runtime.sendMessage({ type: 'recall.wake' }).catch(() => {});
  } catch {
    /* ignore transient SW wake errors */
  }
}

function queryLocalNotificationPermissionLevel(): Promise<'granted' | 'denied'> {
  if (
    typeof chrome === 'undefined' ||
    typeof chrome.notifications?.getPermissionLevel !== 'function'
  ) {
    return Promise.resolve('denied');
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
export interface CreateExtensionRecallPortOptions {
  readonly now?: () => number;
  readonly rolloverPollMs?: number;
}

export function createExtensionRecallPort(
  options: CreateExtensionRecallPortOptions = {},
): RecallPort {
  const now = options.now ?? (() => Date.now());
  const rolloverPollMs = options.rolloverPollMs ?? 30_000;

  return {
    async partitions(): Promise<RecallPartition[]> {
      if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
        throw new Error('扩展后台未连接，无法读取本机账号分区');
      }
      const reply = (await chrome.runtime.sendMessage({
        type: 'recall.partitions',
      })) as RecallPartitionsReply | undefined;
      if (!reply || !reply.ok || !Array.isArray(reply.partitions)) {
        throw new Error(reply && !reply.ok ? reply.error : '读取本机账号分区失败');
      }
      return reply.partitions;
    },

    async run(request: RecallRequest): Promise<RecallReply> {
      if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
        return { ok: false, error: 'CORE_UNAVAILABLE' };
      }
      try {
        const reply = (await chrome.runtime.sendMessage({
          type: 'recall.run',
          request,
        })) as RecallReply | undefined;
        if (!reply || typeof reply !== 'object' || typeof reply.ok !== 'boolean') {
          return { ok: false, error: 'CORE_UNAVAILABLE' };
        }
        return reply;
      } catch {
        return { ok: false, error: 'CORE_UNAVAILABLE' };
      }
    },

    async grant(partitionId: string): Promise<boolean> {
      if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
        return false;
      }
      try {
        const reply = (await chrome.runtime.sendMessage({
          type: 'recall.grant',
          partitionId,
        })) as RecallGrantReply | undefined;
        return Boolean(reply?.ok && reply.granted === true);
      } catch {
        return false;
      }
    },

    async requestPermission(): Promise<boolean> {
      if (
        typeof chrome === 'undefined' ||
        typeof chrome.permissions?.request !== 'function' ||
        typeof chrome.runtime?.sendMessage !== 'function'
      ) {
        return false;
      }
      try {
        // 1. Check SW release gate first (`QUALITY-AND-RELEASE.md §5.2`):
        //    never prompt Chrome permission or claim enabled when platform delivery gate is closed.
        const pre = (await chrome.runtime
          .sendMessage({ type: 'recall.permissionState' })
          .catch(() => null)) as Partial<RecallPermissionStateReply> | null;
        if (!pre || pre.ok !== true || pre.deliveryEnabled !== true) {
          return false;
        }
        if (pre.granted === true) {
          return true;
        }

        // 2. Request optional MV3 `notifications` extension permission from user gesture
        const extGranted = await chrome.permissions.request({
          permissions: ['notifications'],
        });
        if (!extGranted) {
          return false;
        }

        // 3. Re-verify effective permission including Chrome/OS `notifications.getPermissionLevel === 'granted'`
        const post = (await chrome.runtime
          .sendMessage({ type: 'recall.permissionState' })
          .catch(() => null)) as Partial<RecallPermissionStateReply> | null;
        if (post && post.ok === true) {
          if (!post.deliveryEnabled || !post.granted) {
            return false;
          }
          notifyBackgroundWakeBestEffort();
          return true;
        }

        const localLevel = await queryLocalNotificationPermissionLevel();
        if (localLevel !== 'granted') {
          return false;
        }
        notifyBackgroundWakeBestEffort();
        return true;
      } catch {
        return false;
      }
    },

    subscribe(listener: () => void): () => void {
      let closed = false;
      let channel: BroadcastChannel | null = null;
      let port: chrome.runtime.Port | null = null;
      let midnightTimer: ReturnType<typeof setTimeout> | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let lastClockKey = currentCivilClockKey(now());

      const emit = () => {
        if (!closed) {
          listener();
        }
      };

      const checkClockRollover = (forceEmit = false) => {
        if (closed) return;
        const nextKey = currentCivilClockKey(now());
        if (nextKey !== lastClockKey) {
          lastClockKey = nextKey;
          notifyBackgroundWakeBestEffort();
          emit();
          return;
        }
        if (forceEmit) {
          notifyBackgroundWakeBestEffort();
          emit();
        }
      };

      const scheduleMidnightCheck = () => {
        if (closed) return;
        if (midnightTimer !== null) {
          clearTimeout(midnightTimer);
        }
        midnightTimer = setTimeout(() => {
          midnightTimer = null;
          checkClockRollover(false);
          scheduleMidnightCheck();
        }, msUntilNextLocalMidnight(now()));
      };

      if (typeof BroadcastChannel !== 'undefined') {
        try {
          channel = new BroadcastChannel(INSIGHTS_IDB_BROADCAST_CHANNEL);
          channel.onmessage = () => emit();
        } catch {
          channel = null;
        }
      }

      if (typeof chrome !== 'undefined' && typeof chrome.runtime?.connect === 'function') {
        try {
          port = chrome.runtime.connect({ name: RECALL_WATCH_PORT_NAME });
          port.onMessage.addListener((raw: unknown) => {
            if (raw && typeof raw === 'object' && 'type' in raw && raw.type === 'recall.changed') {
              emit();
            }
          });
          port.onDisconnect.addListener(() => {
            port = null;
          });
        } catch {
          port = null;
        }
      }

      const onFocus = () => {
        checkClockRollover(true);
      };
      const onVisibility = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          checkClockRollover(true);
        }
      };

      if (typeof window !== 'undefined') {
        window.addEventListener('focus', onFocus);
      }
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibility);
      }

      scheduleMidnightCheck();
      if (rolloverPollMs > 0) {
        pollTimer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            checkClockRollover(false);
          }
        }, rolloverPollMs);
      }

      return () => {
        if (closed) return;
        closed = true;
        if (midnightTimer !== null) {
          clearTimeout(midnightTimer);
          midnightTimer = null;
        }
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', onFocus);
        }
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVisibility);
        }
        if (channel) {
          try {
            channel.close();
          } catch {
            /* ignore */
          }
          channel = null;
        }
        if (port) {
          try {
            port.disconnect();
          } catch {
            /* ignore */
          }
          port = null;
        }
      };
    },
  };
}
