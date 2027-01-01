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
  failMessage?: string | null;
  history?: readonly NativeNotificationInstancePort[];
}) {
  const created: FakeNativeNotification[] = [];
  const removedIds: Array<string | string[]> = [];

  class FakeClass extends FakeNativeNotification {
    static isSupported(): boolean {
      return config.supported ?? true;
    }
    static remove(id: string | string[]): void {
      removedIds.push(id);
    }
    static async getHistory(): Promise<readonly NativeNotificationInstancePort[]> {
      return config.history ?? [];
    }
    constructor(options: NativeNotificationConstructOptions) {
      super(options);
      this.failMessage = config.failMessage ?? null;
      created.push(this);
    }
  }

  const NotificationClass: NativeNotificationClassPort = FakeClass;
  return { NotificationClass, created, removedIds };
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
  it('validates opaque tokens and rejects partition IDs or unsafe identifiers', () => {
    expect(isValidOpaqueNotificationToken('9f8c7b6a5d4e3c2b1a009988')).toBe(true);
    expect(isValidOpaqueNotificationToken('part_01mori_secret')).toBe(false);
    expect(isValidOpaqueNotificationToken('@mori_123456')).toBe(false);
    expect(isValidOpaqueNotificationToken('short')).toBe(false);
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

  it('never equates runtime Notification.isSupported() or macOS code signature with OS permission when OS permission cannot be reliably queried', async () => {
    const { NotificationClass, created } = makeFakeNotificationClass({ supported: true });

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

    // 2. systemPermission returns 'unknown' / 'unsupported' / throws -> unsupported & closed
    for (const status of ['unknown', 'unsupported'] as const) {
      const unknownOs = makeControlledSystemPermission(status);
      const adapter = createElectronRecallNotificationAdapter({
        platform: 'win32',
        isPackaged: true,
        isTestMode: false,
        formalDeliveryEnabled: true,
        NotificationClass,
        systemPermission: unknownOs.verifier,
        onClick: () => {},
      });
      expect(await adapter.getSupportStatus()).toBe('unsupported');
      expect(await adapter.requestPermission()).toBe(false);
      await adapter.syncSavedPlanState?.(true);
      expect(await adapter.isPermissionGranted()).toBe(false);
    }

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

    // 4. Unpackaged macOS, ad-hoc unsigned macOS, unsupported OS, or headless Linux remain unsupported even if verifier says granted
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

  it('preserves real NotificationClass call wiring under controlled permission verifier without invoking real OS notifications, and revokes on OS denial or native failure', async () => {
    const clicked: string[] = [];
    let revokedCount = 0;
    const osPerm = makeControlledSystemPermission('granted');

    const historyNote = new FakeNativeNotification({
      id: 'restored_token_20270101',
      title: RECALL_NOTIFICATION_TITLE,
      body: RECALL_NOTIFICATION_BODY,
    });
    const fake = makeFakeNotificationClass({
      supported: true,
      history: [historyNote],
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

    // Closing notification releases handle without triggering click
    sent.close();
    expect(clicked).toHaveLength(0);

    // Re-attach history forwards click and supports withdraw removal
    await adapter.attachDeliveredHistory?.();
    historyNote.emit('click');
    expect(clicked).toEqual(['restored_token_20270101']);
    await adapter.withdraw('restored_token_20270101');
    expect(historyNote.closed).toBe(true);
    expect(fake.removedIds).toContain('restored_token_20270101');

    // OS-level permission revocation in System Settings immediately revokes local permission
    osPerm.setStatus('denied');
    expect(await adapter.isPermissionGranted()).toBe(false);
    expect(revokedCount).toBe(1);
    expect((await adapter.deliver('tok_after_os_revoke_1')).accepted).toBe(false);
    expect(fake.created).toHaveLength(1);

    // Native 'failed' event during show() also permanently revokes runtime permission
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
