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

export interface CreateExtensionRecallPortOptions {
  readonly now?: () => number;
  readonly rolloverPollMs?: number;
}

export function createExtensionRecallPort(
  options: CreateExtensionRecallPortOptions = {},
): RecallPort {
  const now = options.now ?? (() => Date.now());
  const rolloverPollMs = options.rolloverPollMs ?? 30_000;
  let cachedDeliveryEnabled = false;
  let cachedExtPermissionGranted = false;

  async function syncLocalExtPermission(): Promise<void> {
    if (typeof chrome === 'undefined' || typeof chrome.permissions?.contains !== 'function') {
      return;
    }
    try {
      cachedExtPermissionGranted = Boolean(
        await chrome.permissions.contains({ permissions: ['notifications'] }),
      );
    } catch {
      cachedExtPermissionGranted = false;
    }
  }

  async function querySwPermissionState(): Promise<RecallPermissionStateReply | null> {
    if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
      cachedDeliveryEnabled = false;
      return null;
    }
    try {
      const raw = (await chrome.runtime.sendMessage({
        type: 'recall.permissionState',
      })) as Partial<RecallPermissionStateReply> | null;
      if (!raw || raw.ok !== true) {
        cachedDeliveryEnabled = false;
        return null;
      }
      const deliveryEnabled = raw.deliveryEnabled === true;
      const granted = deliveryEnabled && raw.granted === true;
      cachedDeliveryEnabled = deliveryEnabled;
      if (granted) {
        cachedExtPermissionGranted = true;
      }
      return {
        ok: true,
        deliveryEnabled,
        granted,
      };
    } catch {
      cachedDeliveryEnabled = false;
      return null;
    }
  }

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
      if (reply.partitions.some(p => p.canNotify === true)) {
        cachedDeliveryEnabled = true;
      } else if (reply.partitions.some(p => p.mode === 'EXT_IDB')) {
        cachedDeliveryEnabled = false;
      }
      void syncLocalExtPermission();
      void querySwPermissionState();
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
        // When workbench already confirmed the SW delivery release gate is open and optional
        // extension `notifications` permission is not yet granted, invoke `chrome.permissions.request`
        // SYNCHRONOUSLY before any `await` so Chrome MV3 transient user gesture is never lost across IPC.
        if (cachedDeliveryEnabled && !cachedExtPermissionGranted) {
          const requestPromise = chrome.permissions.request({
            permissions: ['notifications'],
          });
          const extGranted = await requestPromise;
          cachedExtPermissionGranted = Boolean(extGranted);
          if (!extGranted) {
            return false;
          }
          const post = await querySwPermissionState();
          if (!post || !post.deliveryEnabled || !post.granted) {
            return false;
          }
          notifyBackgroundWakeBestEffort();
          return true;
        }

        // Re-verify live SW release gate & effective permission (avoids prompting when production
        // gate is closed or when already granted, and detects silent OS-level revocation without re-prompting).
        const pre = await querySwPermissionState();
        if (!pre || !pre.deliveryEnabled) {
          return false;
        }
        if (pre.granted) {
          return true;
        }
        if (cachedExtPermissionGranted) {
          await syncLocalExtPermission();
          if (cachedExtPermissionGranted) {
            // Extension optional permission is already held, while Chrome/OS notification level is denied.
            return false;
          }
        }

        const extGranted = await chrome.permissions.request({
          permissions: ['notifications'],
        });
        cachedExtPermissionGranted = Boolean(extGranted);
        if (!extGranted) {
          return false;
        }

        const post = await querySwPermissionState();
        if (!post || !post.deliveryEnabled || !post.granted) {
          return false;
        }
        notifyBackgroundWakeBestEffort();
        return true;
      } catch {
        cachedExtPermissionGranted = false;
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

      void syncLocalExtPermission();
      void querySwPermissionState();

      if (typeof chrome !== 'undefined' && typeof chrome.runtime?.connect === 'function') {
        try {
          port = chrome.runtime.connect({ name: RECALL_WATCH_PORT_NAME });
          port.onMessage.addListener((raw: unknown) => {
            if (raw && typeof raw === 'object' && 'type' in raw && raw.type === 'recall.changed') {
              void syncLocalExtPermission();
              void querySwPermissionState();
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
