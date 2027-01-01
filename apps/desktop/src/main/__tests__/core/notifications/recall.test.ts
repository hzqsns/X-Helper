import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('electron', () => ({
  Notification: class {
    static isSupported() {
      return false;
    }
  },
}));

import {
  RECALL_NOTIFICATION_BODY,
  RECALL_NOTIFICATION_TITLE,
  createElectronRecallNotificationAdapter,
  createMockRecallNotificationAdapter,
  isValidOpaqueNotificationToken,
  normalizeSystemPermissionStatus,
  resolveMacAppBundlePath,
  type NativeNotificationClassPort,
  type NativeNotificationConstructOptions,
  type NativeNotificationInstancePort,
  type SystemNotificationPermissionStatus,
  type SystemNotificationPermissionVerifier,
} from '../../../core/notifications/recall';

class FakeNativeNotification extends EventEmitter implements NativeNotificationInstancePort {
  readonly id?: string;
  readonly title: string;
  readonly body: string;
  readonly options: NativeNotificationConstructOptions;
  shown = false;
  closed = false;
  autoEmitShow = true;
  failMessage: string | null = null;

  constructor(options: NativeNotificationConstructOptions) {
    super();
    this.options = options;
    this.id = options.id;
    this.title = options.title;
    this.body = options.body;
  }

  show(): void {
    this.shown = true;
    if (this.failMessage !== null) {
      this.emit('failed', {}, this.failMessage);
      return;
    }
    if (this.autoEmitShow) {
      this.emit('show');
    }
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }
}

function makeFakeNotificationClass(config: {
  supported?: boolean;
  autoEmitShow?: boolean;
  failMessage?: string | null;
  history?: () => readonly NativeNotificationInstancePort[];
}) {
  const created: FakeNativeNotification[] = [];
  const removedIds: Array<string | string[]> = [];
  let getHistoryCalls = 0;

  class FakeClass extends FakeNativeNotification {
    static isSupported(): boolean {
      return config.supported ?? true;
    }
    static remove(id: string | string[]): void {
      removedIds.push(id);
    }
    static async getHistory(): Promise<readonly NativeNotificationInstancePort[]> {
      getHistoryCalls += 1;
      return config.history ? config.history() : [];
    }
    constructor(options: NativeNotificationConstructOptions) {
      super(options);
      this.autoEmitShow = config.autoEmitShow ?? true;
      this.failMessage = config.failMessage ?? null;
      created.push(this);
    }
  }

  const NotificationClass: NativeNotificationClassPort = FakeClass;
  return {
    NotificationClass,
    created,
    removedIds,
    get getHistoryCalls() {
      return getHistoryCalls;
    },
  };
}

function makeControlledSystemPermission(initial: SystemNotificationPermissionStatus = 'granted'): {
  verifier: SystemNotificationPermissionVerifier;
  setStatus: (next: SystemNotificationPermissionStatus) => void;
} {
  let current = initial;
  return {
    setStatus(next) {
      current = next;
    },
    verifier: {
      queryPermission: async () => current,
      requestPermission: async () => current,
    },
  };
}

describe('desktop recall system notification adapter (QUALITY-AND-RELEASE §5.2 & AC-F05-13/17/18)', () => {
  it('validates opaque tokens and normalizes unknown or provisional OS permission values fail-closed', () => {
    expect(isValidOpaqueNotificationToken('9f8c7b6a5d4e3c2b1a009988')).toBe(true);
    expect(isValidOpaqueNotificationToken('part_01mori_secret')).toBe(false);
    expect(isValidOpaqueNotificationToken('@mori_123456')).toBe(false);
    expect(isValidOpaqueNotificationToken('short')).toBe(false);

    expect(normalizeSystemPermissionStatus('granted')).toBe('granted');
    expect(normalizeSystemPermissionStatus('denied')).toBe('denied');
    expect(normalizeSystemPermissionStatus('undetermined')).toBe('undetermined');
    expect(normalizeSystemPermissionStatus('unsupported')).toBe('unsupported');
    expect(normalizeSystemPermissionStatus('provisional')).toBe('unknown');
    expect(normalizeSystemPermissionStatus('ephemeral')).toBe('unknown');
    expect(normalizeSystemPermissionStatus(undefined)).toBe('unknown');
  });

  it('resolves macOS .app bundle path only for packaged app executables', () => {
    expect(resolveMacAppBundlePath('/Applications/X-Helper.app/Contents/MacOS/X-Helper')).toBe(
      '/Applications/X-Helper.app',
    );
    expect(resolveMacAppBundlePath('/usr/local/bin/electron')).toBeNull();
  });

  it('disables formal delivery by default across signed macOS, Windows, and Linux until target signed platform acceptance', async () => {
    const { NotificationClass, created } = makeFakeNotificationClass({ supported: true });
    const grantedOs = makeControlledSystemPermission('granted');

    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const defaultClosed = createElectronRecallNotificationAdapter({
        platform,
        isPackaged: true,
        isTestMode: false,
        execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
        env: { DISPLAY: ':0' },
        NotificationClass,
        verifyMacCodeSignature: async () => true,
        systemPermission: grantedOs.verifier,
        onClick: () => {},
      });

      expect(await defaultClosed.getSupportStatus()).toBe('unsupported');
      expect(await defaultClosed.isPermissionGranted()).toBe(false);
      expect(await defaultClosed.requestPermission()).toBe(false);
      await defaultClosed.syncSavedPlanState?.(true);
      expect(await defaultClosed.isPermissionGranted()).toBe(false);
      const deliverRes = await defaultClosed.deliver('tok_default_closed_12345');
      expect(deliverRes).toEqual({ accepted: false, error: 'NOTIFICATION_UNSUPPORTED' });
    }

    expect(created).toHaveLength(0);
  });

  it('never equates runtime Notification.isSupported() or macOS code signature with OS permission, and rejects unknown or hanging permission states', async () => {
    const { NotificationClass, created, removedIds } = makeFakeNotificationClass({ supported: true });

    // 1. Missing systemPermission verifier -> unsupported & closed even when formalDeliveryEnabled=true and signed
    const missingVerifier = createElectronRecallNotificationAdapter({
      platform: 'darwin',
      isPackaged: true,
      isTestMode: false,
      formalDeliveryEnabled: true,
      execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
      NotificationClass,
      verifyMacCodeSignature: async () => true,
      onClick: () => {},
    });
    expect(await missingVerifier.getSupportStatus()).toBe('unsupported');
    expect(await missingVerifier.requestPermission()).toBe(false);
    await missingVerifier.syncSavedPlanState?.(true);
    expect(await missingVerifier.isPermissionGranted()).toBe(false);

    // 2. systemPermission returns 'unknown' / 'unsupported' / throws / hangs past timeout -> unsupported & refuses delivery
    for (const status of ['unknown', 'unsupported'] as const) {
      const unknownOs = makeControlledSystemPermission(status);
      const adapter = createElectronRecallNotificationAdapter({
        platform: 'darwin',
        isPackaged: true,
        isTestMode: false,
        formalDeliveryEnabled: true,
        execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
        NotificationClass,
        verifyMacCodeSignature: async () => true,
        systemPermission: unknownOs.verifier,
        onClick: () => {},
      });
      expect(await adapter.getSupportStatus()).toBe('unsupported');
      expect(await adapter.requestPermission()).toBe(false);
      await adapter.syncSavedPlanState?.(true);
      expect(await adapter.isPermissionGranted()).toBe(false);
      expect(await adapter.deliver('tok_unknown_refused_01')).toEqual({
        accepted: false,
        error: 'NOTIFICATION_UNSUPPORTED',
      });
    }

    const hangingVerifier: SystemNotificationPermissionVerifier = {
      queryPermission: () => new Promise<SystemNotificationPermissionStatus>(() => {}),
      requestPermission: () => new Promise<SystemNotificationPermissionStatus>(() => {}),
    };
    const hangingAdapter = createElectronRecallNotificationAdapter({
      platform: 'darwin',
      isPackaged: true,
      isTestMode: false,
      formalDeliveryEnabled: true,
      permissionQueryTimeoutMs: 25,
      execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
      NotificationClass,
      verifyMacCodeSignature: async () => true,
      systemPermission: hangingVerifier,
      onClick: () => {},
    });
    expect(await hangingAdapter.getSupportStatus()).toBe('unsupported');
    expect(await hangingAdapter.requestPermission()).toBe(false);
    expect((await hangingAdapter.deliver('tok_hanging_refused_01')).accepted).toBe(false);

    // 3. systemPermission returns 'denied' or 'undetermined' -> denied & closed
    for (const status of ['denied', 'undetermined'] as const) {
      const deniedOs = makeControlledSystemPermission(status);
      const adapter = createElectronRecallNotificationAdapter({
        platform: 'darwin',
        isPackaged: true,
        isTestMode: false,
        formalDeliveryEnabled: true,
        execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
        NotificationClass,
        verifyMacCodeSignature: async () => true,
        systemPermission: deniedOs.verifier,
        onClick: () => {},
      });
      expect(await adapter.getSupportStatus()).toBe('denied');
      expect(await adapter.requestPermission()).toBe(false);
      await adapter.syncSavedPlanState?.(true);
      expect(await adapter.isPermissionGranted()).toBe(false);
    }

    // 4. Ad-hoc / unsigned macOS never calls Notification.remove or Notification.getHistory even if withdraw() is invoked
    const grantedOs = makeControlledSystemPermission('granted');
    const adhocMac = createElectronRecallNotificationAdapter({
      platform: 'darwin',
      isPackaged: true,
      isTestMode: false,
      formalDeliveryEnabled: true,
      execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
      NotificationClass,
      verifyMacCodeSignature: async () => false,
      systemPermission: grantedOs.verifier,
      onClick: () => {},
    });
    expect(await adhocMac.getSupportStatus()).toBe('unsupported');
    expect(await adhocMac.requestPermission()).toBe(false);
    await adhocMac.withdraw('tok_adhoc_never_calls_uncenter');
    expect(removedIds).toHaveLength(0);

    const headlessLinux = createElectronRecallNotificationAdapter({
      platform: 'linux',
      isPackaged: true,
      isTestMode: false,
      formalDeliveryEnabled: true,
      env: {},
      NotificationClass,
      systemPermission: grantedOs.verifier,
      onClick: () => {},
    });
    expect(await headlessLinux.getSupportStatus()).toBe('unsupported');
    expect(await headlessLinux.requestPermission()).toBe(false);

    expect(created).toHaveLength(0);
  });

  it('evaluates live signature & live OS authorization, handles revocation via getSupportStatus/isPermissionGranted/syncSavedPlanState, and cancels in-flight deliver on dispose', async () => {
    let signatureValid = true;
    let revokedCount = 0;
    const osPerm = makeControlledSystemPermission('granted');
    const fake = makeFakeNotificationClass({ supported: true });

    const adapter = createElectronRecallNotificationAdapter({
      platform: 'darwin',
      isPackaged: true,
      isTestMode: false,
      formalDeliveryEnabled: true,
      execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
      NotificationClass: fake.NotificationClass,
      verifyMacCodeSignature: async () => signatureValid,
      systemPermission: osPerm.verifier,
      onClick: () => {},
      onPermissionRevoked: () => {
        revokedCount += 1;
      },
    });

    expect(await adapter.requestPermission()).toBe(true);
    expect(await adapter.isPermissionGranted()).toBe(true);

    // Transitioning OS permission to 'unknown' immediately revokes local authorization even via getSupportStatus()
    osPerm.setStatus('unknown');
    expect(await adapter.getSupportStatus()).toBe('unsupported');
    expect(revokedCount).toBe(1);
    expect(await adapter.isPermissionGranted()).toBe(false);
    expect((await adapter.deliver('tok_after_unknown_01')).accepted).toBe(false);
    expect(fake.created).toHaveLength(0);

    // Re-granting in System Settings does NOT auto-enable without explicit requestPermission() or saved plan sync
    osPerm.setStatus('granted');
    expect(await adapter.isPermissionGranted()).toBe(false);
    expect(await adapter.requestPermission()).toBe(true);
    expect(await adapter.isPermissionGranted()).toBe(true);

    // Live signature invalidation immediately revokes without stale signature cache
    signatureValid = false;
    expect(await adapter.isPermissionGranted()).toBe(false);
    expect(revokedCount).toBe(2);
    expect((await adapter.deliver('tok_invalid_sig_01')).accepted).toBe(false);

    // Restore signature + saved plan on restart, then revoke while sleeping -> syncSavedPlanState(true) revokes cleanly
    signatureValid = true;
    await adapter.syncSavedPlanState?.(true);
    expect(await adapter.isPermissionGranted()).toBe(true);
    osPerm.setStatus('denied');
    await adapter.syncSavedPlanState?.(true);
    expect(await adapter.isPermissionGranted()).toBe(false);
    expect(revokedCount).toBe(3);

    // Disposing while deliver() is waiting for 'show' settles immediately as ADAPTER_DISPOSED
    osPerm.setStatus('granted');
    const slowFake = makeFakeNotificationClass({ supported: true, autoEmitShow: false });
    const slowAdapter = createElectronRecallNotificationAdapter({
      platform: 'darwin',
      isPackaged: true,
      isTestMode: false,
      formalDeliveryEnabled: true,
      settleShowTimeoutMs: 5000,
      execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
      NotificationClass: slowFake.NotificationClass,
      verifyMacCodeSignature: async () => true,
      systemPermission: osPerm.verifier,
      onClick: () => {},
    });
    expect(await slowAdapter.requestPermission()).toBe(true);
    const inFlightDeliver = slowAdapter.deliver('tok_dispose_inflight_01');
    await vi.waitFor(() => expect(slowFake.created).toHaveLength(1));
    slowAdapter.dispose();
    expect(await inFlightDeliver).toEqual({ accepted: false, error: 'ADAPTER_DISPOSED' });
  });

  it('supports same-host repeated clicks 1:1 without duplicate history listener accumulation, detaches on withdraw, and revokes on native failure', async () => {
    const clicked: string[] = [];
    let revokedCount = 0;
    const osPerm = makeControlledSystemPermission('granted');

    let currentHistoryItems: NativeNotificationInstancePort[] = [];
    const fake = makeFakeNotificationClass({
      supported: true,
      history: () => currentHistoryItems,
    });

    const adapter = createElectronRecallNotificationAdapter({
      platform: 'darwin',
      isPackaged: true,
      isTestMode: false,
      formalDeliveryEnabled: true,
      execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
      NotificationClass: fake.NotificationClass,
      verifyMacCodeSignature: async () => true,
      systemPermission: osPerm.verifier,
      onClick: token => clicked.push(token),
      onPermissionRevoked: () => {
        revokedCount += 1;
      },
    });

    // Silent before user opt-in even when OS permission is already granted
    expect(await adapter.isPermissionGranted()).toBe(false);
    expect((await adapter.deliver('tok_before_optin_1234')).accepted).toBe(false);
    expect(fake.created).toHaveLength(0);

    // Explicit opt-in succeeds when both formalDeliveryEnabled and systemPermission confirm 'granted'
    expect(await adapter.requestPermission()).toBe(true);
    expect(await adapter.getSupportStatus()).toBe('granted');
    expect(await adapter.isPermissionGranted()).toBe(true);

    // Rejects business-leaking token shape
    expect((await adapter.deliver('part_01mori_leak')).accepted).toBe(false);
    expect(fake.created).toHaveLength(0);

    // Delivers desensitized fixed copy ONLY via injected NotificationClass
    const token = 'tok_opaque_8899aabbccdd';
    const okRes = await adapter.deliver(token);
    expect(okRes.accepted).toBe(true);
    expect(fake.created).toHaveLength(1);
    const sent = fake.created[0]!;
    expect(sent.options).toEqual({
      id: token,
      title: '那年今日',
      body: '往年的今天，你留下过记录。点开看看吧。',
      hasReply: false,
      actions: [],
    });
    expect(JSON.stringify(sent.options)).not.toMatch(/mori|alice|202|条|@/);

    // Same-host repeated clicks on an active delivered notification fire 1:1 per user click
    sent.emit('click');
    sent.emit('click');
    expect(clicked).toEqual([token, token]);

    // Re-attaching Notification Center history across multiple sleep/wakeups replaces old wrapper cleanly without double-firing
    currentHistoryItems = [sent];
    await adapter.attachDeliveredHistory?.();
    sent.emit('click');
    expect(clicked).toEqual([token, token, token]);

    const refreshedHistoryWrapper = new FakeNativeNotification({
      id: token,
      title: RECALL_NOTIFICATION_TITLE,
      body: RECALL_NOTIFICATION_BODY,
    });
    const ignoredUnrelatedNote = new FakeNativeNotification({
      id: 'part_01mori_unsafe',
      title: RECALL_NOTIFICATION_TITLE,
      body: 'ignored',
    });
    currentHistoryItems = [refreshedHistoryWrapper, ignoredUnrelatedNote];
    await adapter.attachDeliveredHistory?.();
    await adapter.attachDeliveredHistory?.();

    // Old wrapper is detached; new wrapper fires click once per click
    sent.emit('click');
    expect(clicked).toEqual([token, token, token]);
    refreshedHistoryWrapper.emit('click');
    expect(clicked).toEqual([token, token, token, token]);

    // Withdrawing immediately detaches click listeners and removes from Notification Center
    await adapter.withdraw(token);
    expect(refreshedHistoryWrapper.closed).toBe(true);
    expect(fake.removedIds).toContain(token);
    refreshedHistoryWrapper.emit('click');
    expect(clicked).toEqual([token, token, token, token]);

    // OS-level permission revocation in System Settings immediately revokes local permission
    osPerm.setStatus('denied');
    expect(await adapter.isPermissionGranted()).toBe(false);
    expect(revokedCount).toBe(1);
    expect((await adapter.deliver('tok_after_os_revoke_1')).accepted).toBe(false);
    expect(fake.created).toHaveLength(1);

    // Native 'failed' event during show() permanently revokes runtime permission once without duplicate callback spam
    const osPerm2 = makeControlledSystemPermission('granted');
    const failingFake = makeFakeNotificationClass({
      supported: true,
      failMessage: 'UNErrorDomain Code=1 Notifications not allowed',
    });
    const revokingAdapter = createElectronRecallNotificationAdapter({
      platform: 'darwin',
      isPackaged: true,
      isTestMode: false,
      formalDeliveryEnabled: true,
      execPath: '/Applications/X-Helper.app/Contents/MacOS/X-Helper',
      NotificationClass: failingFake.NotificationClass,
      verifyMacCodeSignature: async () => true,
      systemPermission: osPerm2.verifier,
      onClick: () => {},
      onPermissionRevoked: () => {
        revokedCount += 1;
      },
    });
    expect(await revokingAdapter.requestPermission()).toBe(true);
    const failedOutcome = await revokingAdapter.deliver('tok_native_denied_001');
    expect(failedOutcome.accepted).toBe(false);
    failingFake.created[0]?.emit('failed', {}, 'duplicate native failure');
    expect(revokedCount).toBe(2);
    expect(await revokingAdapter.isPermissionGranted()).toBe(false);
  });

  it('provides controllable mock adapter for isolated automated delivery testing without OS calls', async () => {
    const clicks: string[] = [];
    const mock = createMockRecallNotificationAdapter({
      initialPermission: 'granted',
      onClick: tok => clicks.push(tok),
    });
    expect(await mock.isPermissionGranted()).toBe(false);
    expect(await mock.requestPermission()).toBe(true);
    expect(await mock.getSupportStatus()).toBe('granted');
    expect(mock.permissionRequestCount).toBe(1);

    const res = await mock.deliver('tok_mock_20270101');
    expect(res.accepted).toBe(true);
    expect(mock.delivered).toHaveLength(1);
    expect(mock.activeTokens.has('tok_mock_20270101')).toBe(true);

    mock.simulateClick('tok_mock_20270101');
    expect(clicks).toEqual(['tok_mock_20270101']);

    await mock.withdraw('tok_mock_20270101');
    expect(mock.activeTokens.has('tok_mock_20270101')).toBe(false);
    expect(mock.withdrawnTokens).toEqual(['tok_mock_20270101']);
  });
});
