import { Notification } from 'electron';
import {
  defaultVerifyMacCodeSignature,
  extractMacLaunchNotificationToken,
  resolveMacAppBundlePath,
} from './macos-preflight';

export {
  defaultVerifyMacCodeSignature,
  extractMacLaunchNotificationToken,
  resolveMacAppBundlePath,
};

export const RECALL_NOTIFICATION_TITLE = '那年今日';
export const RECALL_NOTIFICATION_BODY = '往年的今天，你留下过记录。点开看看吧。';

const OPAQUE_NOTIFICATION_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function isValidOpaqueNotificationToken(token: unknown): token is string {
  if (typeof token !== 'string' || !OPAQUE_NOTIFICATION_TOKEN_RE.test(token)) {
    return false;
  }
  // Never allow partition IDs or handle-like identifiers to be used as notification tokens.
  if (token.startsWith('part_')) {
    return false;
  }
  return true;
}

export type DesktopNotificationSupportStatus = 'granted' | 'denied' | 'unsupported';

export type SystemNotificationPermissionStatus =
  | 'granted'
  | 'denied'
  | 'undetermined'
  | 'unsupported'
  | 'unknown';

export function normalizeSystemPermissionStatus(
  raw: unknown,
): SystemNotificationPermissionStatus {
  if (raw === 'granted') return 'granted';
  if (raw === 'denied' || raw === 'undetermined') return raw;
  if (raw === 'unsupported') return 'unsupported';
  // Any unrecognized or provisional/ephemeral/missing status fails closed as 'unknown'.
  return 'unknown';
}

export interface SystemNotificationPermissionVerifier {
  /**
   * Reliably queries actual OS-level notification authorization for this application
   * without sending any notification.
   */
  queryPermission(): Promise<SystemNotificationPermissionStatus>;
  /**
   * Reliably requests actual OS-level notification authorization without sending any notification.
   */
  requestPermission(): Promise<SystemNotificationPermissionStatus>;
}

export interface DesktopNotificationDeliverResult {
  readonly accepted: boolean;
  readonly error?: string;
}

export interface DesktopRecallNotificationPort {
  getSupportStatus(): Promise<DesktopNotificationSupportStatus>;
  isPermissionGranted(): Promise<boolean>;
  requestPermission(): Promise<boolean>;
  deliver(token: string): Promise<DesktopNotificationDeliverResult>;
  withdraw(token: string): Promise<void>;
  syncSavedPlanState?(hasEnabledHostPlan: boolean): Promise<void>;
  attachDeliveredHistory?(): Promise<void>;
  dispose(): void;
}

export interface NativeNotificationInstancePort {
  readonly id?: string;
  readonly title?: string;
  on(event: 'show' | 'click' | 'close', listener: () => void): this;
  on(event: 'failed', listener: (_event: unknown, error: string) => void): this;
  once(event: 'show' | 'click' | 'close', listener: () => void): this;
  once(event: 'failed', listener: (_event: unknown, error: string) => void): this;
  removeListener?(event: 'show' | 'click' | 'close', listener: () => void): this;
  removeListener?(event: 'failed', listener: (_event: unknown, error: string) => void): this;
  off?(event: 'show' | 'click' | 'close', listener: () => void): this;
  off?(event: 'failed', listener: (_event: unknown, error: string) => void): this;
  show(): void;
  close(): void;
}

export interface NativeNotificationConstructOptions {
  readonly id?: string;
  readonly title: string;
  readonly body: string;
  readonly hasReply?: boolean;
  readonly actions?: never[];
}

export interface NativeNotificationClassPort {
  new (options: NativeNotificationConstructOptions): NativeNotificationInstancePort;
  isSupported(): boolean;
  remove?: (id: string | string[]) => void;
  getHistory?: () => Promise<readonly NativeNotificationInstancePort[]>;
}

export interface CreateElectronRecallNotificationOptions {
  readonly platform?: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly isTestMode: boolean;
  /**
   * Release gate per `QUALITY-AND-RELEASE.md §5.2`:
   * Remains `false` by default until signed target-platform real-device verification is passed
   * and an explicit `systemPermission` verifier is wired. When `false`, formal delivery is disabled
   * (`getSupportStatus() === 'unsupported'`, `isPermissionGranted() === false`) so legacy/existing
   * host plans and click tokens are retired fail-closed while manual Phase 4 recall stays available.
   */
  readonly formalDeliveryEnabled?: boolean;
  /**
   * Explicit OS-level notification permission verifier. Runtime capability (`Notification.isSupported()`
   * or bundle code signature) NEVER implies OS permission; if omitted or returning `'unknown' | 'unsupported'`,
   * notifications stay disabled and report `'unsupported'`.
   */
  readonly systemPermission?: SystemNotificationPermissionVerifier;
  readonly execPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly settleShowTimeoutMs?: number;
  readonly permissionQueryTimeoutMs?: number;
  readonly NotificationClass?: NativeNotificationClassPort;
  readonly verifyMacCodeSignature?: (bundlePath: string) => Promise<boolean>;
  readonly onClick: (token: string) => void;
  readonly onPermissionRevoked?: () => void;
}

function withBoundedTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  return new Promise<T>(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    timer.unref?.();

    let pending: Promise<T>;
    try {
      pending = work();
    } catch {
      clearTimeout(timer);
      resolve(fallback);
      return;
    }

    pending.then(
      value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

interface BoundNotificationEntry {
  readonly instance: NativeNotificationInstancePort;
  detach(): void;
}

/**
 * Production Electron Main notification adapter (`DESIGN-SYSTEM.md §2.3`, `QUALITY-AND-RELEASE.md §5.2`, `AC-F05-13/17/18`):
 * - Formal delivery defaults to disabled (`formalDeliveryEnabled = false`) until signed target-platform acceptance.
 * - Never equates `Notification.isSupported()` or code-signing with OS authorization: without a reliable
 *   `systemPermission` verifier returning `'granted'`, `explicitlyAuthorized` is NEVER set to `true` and
 *   `getSupportStatus()` reports `'unsupported'` (or `'denied'` when OS explicitly denies).
 * - Evaluates live code signature and live OS authorization state on every eligibility check; unknown or
 *   unverifiable states strictly refuse delivery.
 * - Deduplicates Notification Center history re-attachment so same-host repeated clicks fire 1:1 per user click
 *   without duplicate listener accumulation, while `withdraw()` immediately detaches listeners and removes OS items.
 * - Strictly fixed desensitized title & body with opaque random `id`; zero account, year, count, or post fields.
 * - Closing a notification never marks recall items as seen.
 */
export function createElectronRecallNotificationAdapter(
  options: CreateElectronRecallNotificationOptions,
): DesktopRecallNotificationPort {
  if (options.isTestMode) {
    return createMockRecallNotificationAdapter({
      initialPermission: 'unsupported',
      onClick: options.onClick,
      onPermissionRevoked: options.onPermissionRevoked,
    });
  }

  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const formalDeliveryEnabled = options.formalDeliveryEnabled === true;
  const systemPermission = options.systemPermission;
  const settleShowTimeoutMs = Math.max(20, options.settleShowTimeoutMs ?? 250);
  const permissionQueryTimeoutMs = Math.max(20, options.permissionQueryTimeoutMs ?? 2500);
  const NotificationClass: NativeNotificationClassPort = options.NotificationClass ?? Notification;
  const verifySignature = options.verifyMacCodeSignature ?? defaultVerifyMacCodeSignature;

  let explicitlyAuthorized = false;
  let runtimeRevoked = false;
  let disposed = false;
  let inFlightMacSignatureCheck: Promise<boolean> | null = null;
  const activeByToken = new Map<string, BoundNotificationEntry>();
  const pendingSettleCancels = new Set<() => void>();

  async function checkCurrentMacSignedBundle(): Promise<boolean> {
    if (!options.isPackaged) return false;
    const bundlePath = resolveMacAppBundlePath(execPath);
    if (!bundlePath) return false;
    if (!inFlightMacSignatureCheck) {
      const tracked = withBoundedTimeout(
        () => verifySignature(bundlePath),
        permissionQueryTimeoutMs,
        false,
      )
        .then(ok => ok === true)
        .finally(() => {
          if (inFlightMacSignatureCheck === tracked) {
            inFlightMacSignatureCheck = null;
          }
        });
      inFlightMacSignatureCheck = tracked;
    }
    return await inFlightMacSignatureCheck;
  }

  async function hasEligibleRuntimeEnvironment(): Promise<boolean> {
    if (disposed || runtimeRevoked || !formalDeliveryEnabled || !systemPermission) {
      return false;
    }
    let supported: boolean;
    try {
      supported = NotificationClass.isSupported() === true;
    } catch {
      return false;
    }
    if (!supported) return false;

    if (platform === 'darwin') {
      return await checkCurrentMacSignedBundle();
    }

    if (platform === 'linux') {
      return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
    }

    return platform === 'win32';
  }

  async function queryReliableOsPermission(): Promise<SystemNotificationPermissionStatus> {
    if (!(await hasEligibleRuntimeEnvironment()) || !systemPermission) {
      return 'unsupported';
    }
    const raw = await withBoundedTimeout<unknown>(
      () => systemPermission.queryPermission(),
      permissionQueryTimeoutMs,
      'unknown',
    );
    return normalizeSystemPermissionStatus(raw);
  }

  function revokeLocalAuthorization(notifyHost: boolean): void {
    const wasAuthorized = explicitlyAuthorized;
    explicitlyAuthorized = false;
    if (notifyHost && wasAuthorized && !disposed) {
      options.onPermissionRevoked?.();
    }
  }

  function detachTokenEntry(token: string): BoundNotificationEntry | undefined {
    const existing = activeByToken.get(token);
    if (existing) {
      activeByToken.delete(token);
      existing.detach();
    }
    return existing;
  }

  function bindClickAndClose(token: string, instance: NativeNotificationInstancePort): void {
    const existing = activeByToken.get(token);
    if (existing) {
      if (existing.instance === instance) {
        return;
      }
      existing.detach();
      activeByToken.delete(token);
    }

    let detached = false;
    const onClick = () => {
      if (detached || disposed) return;
      options.onClick(token);
    };
    const onClose = () => {
      if (detached) return;
      // Closing an OS notification MUST NOT mark recall as seen; only release in-memory handle.
      const cur = activeByToken.get(token);
      if (cur && cur.instance === instance) {
        activeByToken.delete(token);
        cur.detach();
      }
    };

    const detach = () => {
      if (detached) return;
      detached = true;
      try {
        if (typeof instance.removeListener === 'function') {
          instance.removeListener('click', onClick);
          instance.removeListener('close', onClose);
        } else if (typeof instance.off === 'function') {
          instance.off('click', onClick);
          instance.off('close', onClose);
        }
      } catch {
        /* ignore native listener detachment errors */
      }
    };

    instance.on('click', onClick);
    instance.on('close', onClose);
    activeByToken.set(token, { instance, detach });
  }

  return {
    async getSupportStatus(): Promise<DesktopNotificationSupportStatus> {
      if (disposed) return 'unsupported';
      if (runtimeRevoked) {
        revokeLocalAuthorization(true);
        return 'denied';
      }
      const osStatus = await queryReliableOsPermission();
      if (osStatus !== 'granted') {
        revokeLocalAuthorization(true);
      }
      if (osStatus === 'granted') {
        return explicitlyAuthorized ? 'granted' : 'denied';
      }
      if (osStatus === 'denied' || osStatus === 'undetermined') {
        return 'denied';
      }
      return 'unsupported';
    },

    async isPermissionGranted(): Promise<boolean> {
      if (!explicitlyAuthorized || runtimeRevoked || disposed) return false;
      const osStatus = await queryReliableOsPermission();
      if (osStatus !== 'granted') {
        revokeLocalAuthorization(true);
        return false;
      }
      return true;
    },

    async requestPermission(): Promise<boolean> {
      if (disposed || runtimeRevoked) {
        explicitlyAuthorized = false;
        return false;
      }
      if (!(await hasEligibleRuntimeEnvironment()) || !systemPermission) {
        explicitlyAuthorized = false;
        return false;
      }
      const rawRequested = await withBoundedTimeout<unknown>(
        () => systemPermission.requestPermission(),
        permissionQueryTimeoutMs,
        'unknown',
      );
      const requestedStatus = normalizeSystemPermissionStatus(rawRequested);
      if (requestedStatus !== 'granted') {
        explicitlyAuthorized = false;
        return false;
      }
      const verifiedStatus = await queryReliableOsPermission();
      if (verifiedStatus !== 'granted' || disposed || runtimeRevoked) {
        explicitlyAuthorized = false;
        return false;
      }
      explicitlyAuthorized = true;
      return true;
    },

    async syncSavedPlanState(hasEnabledHostPlan: boolean): Promise<void> {
      if (disposed || runtimeRevoked || !hasEnabledHostPlan) {
        explicitlyAuthorized = false;
        return;
      }
      const osStatus = await queryReliableOsPermission();
      if (osStatus !== 'granted') {
        revokeLocalAuthorization(true);
        return;
      }
      explicitlyAuthorized = !disposed && !runtimeRevoked;
    },

    async attachDeliveredHistory(): Promise<void> {
      if (disposed || platform !== 'darwin' || typeof NotificationClass.getHistory !== 'function') {
        return;
      }
      if (!(await this.isPermissionGranted())) return;
      try {
        const delivered = await withBoundedTimeout(
          () => NotificationClass.getHistory!(),
          permissionQueryTimeoutMs,
          [] as readonly NativeNotificationInstancePort[],
        );
        if (disposed) return;
        for (const item of delivered) {
          if (
            item &&
            item.title === RECALL_NOTIFICATION_TITLE &&
            isValidOpaqueNotificationToken(item.id)
          ) {
            bindClickAndClose(item.id, item);
          }
        }
      } catch {
        // Ignore safely if Notification Center history cannot be read.
      }
    },

    async deliver(token: string): Promise<DesktopNotificationDeliverResult> {
      if (disposed) {
        return { accepted: false, error: 'ADAPTER_DISPOSED' };
      }
      if (!isValidOpaqueNotificationToken(token)) {
        return { accepted: false, error: 'INVALID_OPAQUE_TOKEN' };
      }
      if (!(await this.isPermissionGranted())) {
        const status = await this.getSupportStatus();
        return {
          accepted: false,
          error: status === 'unsupported' ? 'NOTIFICATION_UNSUPPORTED' : 'PERMISSION_DENIED',
        };
      }

      let instance: NativeNotificationInstancePort;
      try {
        instance = new NotificationClass({
          id: token,
          title: RECALL_NOTIFICATION_TITLE,
          body: RECALL_NOTIFICATION_BODY,
          hasReply: false,
          actions: [],
        });
      } catch (err) {
        return {
          accepted: false,
          error: err instanceof Error ? err.message : 'NOTIFICATION_INIT_FAILED',
        };
      }

      bindClickAndClose(token, instance);

      return await new Promise<DesktopNotificationDeliverResult>(resolve => {
        let settled = false;
        const finish = (result: DesktopNotificationDeliverResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          pendingSettleCancels.delete(cancelOnDispose);
          resolve(result);
        };
        const cancelOnDispose = () => {
          finish({ accepted: false, error: 'ADAPTER_DISPOSED' });
        };
        pendingSettleCancels.add(cancelOnDispose);

        const timer = setTimeout(() => {
          finish({ accepted: true });
        }, settleShowTimeoutMs);
        timer.unref?.();

        instance.once('show', () => {
          finish({ accepted: true });
        });

        instance.on('failed', (_event: unknown, errorMessage: string) => {
          if (activeByToken.get(token)?.instance === instance) {
            detachTokenEntry(token);
          }
          runtimeRevoked = true;
          revokeLocalAuthorization(true);
          finish({ accepted: false, error: errorMessage || 'NOTIFICATION_FAILED' });
        });

        try {
          instance.show();
        } catch (err) {
          if (activeByToken.get(token)?.instance === instance) {
            detachTokenEntry(token);
          }
          runtimeRevoked = true;
          revokeLocalAuthorization(true);
          finish({
            accepted: false,
            error: err instanceof Error ? err.message : 'NOTIFICATION_SHOW_FAILED',
          });
        }
      });
    },

    async withdraw(token: string): Promise<void> {
      if (!isValidOpaqueNotificationToken(token)) return;
      const liveEntry = detachTokenEntry(token);
      if (liveEntry) {
        try {
          liveEntry.instance.close();
        } catch {
          /* ignore already closed notification */
        }
      }
      if (
        !disposed &&
        platform === 'darwin' &&
        typeof NotificationClass.remove === 'function' &&
        (await checkCurrentMacSignedBundle())
      ) {
        try {
          NotificationClass.remove(token);
        } catch {
          /* ignore best-effort Notification Center removal failure */
        }
      }
    },

    dispose(): void {
      disposed = true;
      explicitlyAuthorized = false;
      for (const cancel of [...pendingSettleCancels]) {
        cancel();
      }
      pendingSettleCancels.clear();
      for (const entry of activeByToken.values()) {
        entry.detach();
      }
      activeByToken.clear();
    },
  };
}

export type MockNotificationPermissionState = 'granted' | 'denied' | 'unsupported';

export interface DeliveredMockNotification {
  readonly token: string;
  readonly title: string;
  readonly body: string;
}

export interface MockRecallNotificationController extends DesktopRecallNotificationPort {
  readonly delivered: readonly DeliveredMockNotification[];
  readonly activeTokens: ReadonlySet<string>;
  readonly withdrawnTokens: readonly string[];
  readonly permissionRequestCount: number;
  setPermissionState(next: MockNotificationPermissionState, options?: { alreadyAuthorized?: boolean }): void;
  setNextDeliverOutcome(outcome: 'accepted' | 'failed'): void;
  simulateClick(token: string): void;
  simulateClose(token: string): void;
}

export function createMockRecallNotificationAdapter(options: {
  readonly initialPermission?: MockNotificationPermissionState;
  readonly initiallyAuthorized?: boolean;
  readonly onClick?: (token: string) => void;
  readonly onPermissionRevoked?: () => void;
} = {}): MockRecallNotificationController {
  let permissionState: MockNotificationPermissionState = options.initialPermission ?? 'unsupported';
  let authorized = Boolean(options.initiallyAuthorized && permissionState === 'granted');
  let nextOutcome: 'accepted' | 'failed' = 'accepted';
  let permissionRequests = 0;
  let disposed = false;

  const deliveredList: DeliveredMockNotification[] = [];
  const activeTokens = new Set<string>();
  const withdrawnList: string[] = [];

  return {
    get delivered() {
      return deliveredList;
    },
    get activeTokens() {
      return activeTokens;
    },
    get withdrawnTokens() {
      return withdrawnList;
    },
    get permissionRequestCount() {
      return permissionRequests;
    },

    setPermissionState(next, opts) {
      const wasGranted = permissionState === 'granted' && authorized;
      permissionState = next;
      if (next !== 'granted') {
        authorized = false;
        if (wasGranted) {
          options.onPermissionRevoked?.();
        }
      } else if (opts?.alreadyAuthorized !== undefined) {
        authorized = opts.alreadyAuthorized;
      }
    },

    setNextDeliverOutcome(outcome) {
      nextOutcome = outcome;
    },

    simulateClick(token: string) {
      if (disposed) return;
      options.onClick?.(token);
    },

    simulateClose(token: string) {
      activeTokens.delete(token);
    },

    async getSupportStatus(): Promise<DesktopNotificationSupportStatus> {
      if (disposed || permissionState === 'unsupported') return 'unsupported';
      if (permissionState === 'granted' && authorized) return 'granted';
      return 'denied';
    },

    async isPermissionGranted(): Promise<boolean> {
      return !disposed && permissionState === 'granted' && authorized;
    },

    async requestPermission(): Promise<boolean> {
      permissionRequests += 1;
      if (disposed || permissionState !== 'granted') {
        authorized = false;
        return false;
      }
      authorized = true;
      return true;
    },

    async syncSavedPlanState(hasEnabledHostPlan: boolean): Promise<void> {
      if (disposed || !hasEnabledHostPlan || permissionState !== 'granted') {
        authorized = false;
        return;
      }
      authorized = true;
    },

    async deliver(token: string): Promise<DesktopNotificationDeliverResult> {
      if (disposed) return { accepted: false, error: 'ADAPTER_DISPOSED' };
      if (!isValidOpaqueNotificationToken(token)) {
        return { accepted: false, error: 'INVALID_OPAQUE_TOKEN' };
      }
      if (permissionState !== 'granted' || !authorized) {
        return {
          accepted: false,
          error: permissionState === 'unsupported' ? 'NOTIFICATION_UNSUPPORTED' : 'PERMISSION_DENIED',
        };
      }
      if (nextOutcome === 'failed') {
        nextOutcome = 'accepted';
        return { accepted: false, error: 'MOCK_DELIVERY_FAILED' };
      }
      deliveredList.push({
        token,
        title: RECALL_NOTIFICATION_TITLE,
        body: RECALL_NOTIFICATION_BODY,
      });
      activeTokens.add(token);
      return { accepted: true };
    },

    async withdraw(token: string): Promise<void> {
      if (!isValidOpaqueNotificationToken(token)) return;
      withdrawnList.push(token);
      activeTokens.delete(token);
    },

    dispose(): void {
      disposed = true;
      authorized = false;
      activeTokens.clear();
    },
  };
}
