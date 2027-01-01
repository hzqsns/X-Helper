// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExtensionRecallPort } from '../../runtime/recall';
import { INSIGHTS_IDB_BROADCAST_CHANNEL } from '../../../messaging/registry';

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'chrome');
  vi.restoreAllMocks();
});

describe('createExtensionRecallPort (renderer runtime adapter)', () => {
  it('respects production delivery gate without prompting Chrome, checks OS/browser permissionLevel after extension grant, and emits invalidations', async () => {
    const sentMessages: unknown[] = [];
    const portMessageListeners: ((msg: unknown) => void)[] = [];
    let permissionRequestCount = 0;
    let disconnectCount = 0;
    let swDeliveryEnabled = false;
    let swEffectiveGranted = false;

    Reflect.set(globalThis, 'chrome', {
      runtime: {
        sendMessage: vi.fn(async (msg: { type: string }) => {
          sentMessages.push(msg);
          if (msg.type === 'recall.permissionState') {
            return {
              ok: true,
              deliveryEnabled: swDeliveryEnabled,
              granted: swDeliveryEnabled && swEffectiveGranted,
            };
          }
          if (msg.type === 'recall.partitions') {
            return {
              ok: true,
              partitions: [
                {
                  partitionId: 'part_01mori',
                  authorityEpoch: 1,
                  displayHandle: 'mori',
                  stableAccountId: '88001',
                  mode: 'EXT_IDB',
                  canManage: true,
                  canImport: true,
                  canNotify: swDeliveryEnabled,
                },
              ],
            };
          }
          if (msg.type === 'recall.grant') {
            return { ok: true, granted: true };
          }
          if (msg.type === 'recall.run') {
            return { ok: false, error: 'MIGRATION_FROZEN' };
          }
          return { ok: true };
        }),
        connect: vi.fn(() => ({
          onMessage: {
            addListener(fn: (msg: unknown) => void) {
              portMessageListeners.push(fn);
            },
          },
          onDisconnect: {
            addListener() {},
          },
          disconnect() {
            disconnectCount += 1;
          },
        })),
      },
      permissions: {
        request: vi.fn(async (req: { permissions?: string[] }) => {
          permissionRequestCount += 1;
          return req.permissions?.includes('notifications') ?? false;
        }),
      },
    });

    let fakeNow = Date.UTC(2026, 11, 31, 10, 0, 0);
    const port = createExtensionRecallPort({
      now: () => fakeNow,
      rolloverPollMs: 0,
    });

    // 1. Reading partitions and running recall queries never touches chrome.permissions.request
    const parts = await port.partitions();
    expect(parts).toHaveLength(1);
    expect(parts[0]?.partitionId).toBe('part_01mori');
    expect(parts[0]?.canNotify).toBe(false);
    expect(permissionRequestCount).toBe(0);

    const runReply = await port.run({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      querySeq: 1,
      op: 'summary',
    });
    expect(runReply).toEqual({ ok: false, error: 'MIGRATION_FROZEN' });

    // 2. When production delivery release gate is closed (`swDeliveryEnabled === false`),
    //    `requestPermission()` returns false WITHOUT calling `chrome.permissions.request`!
    expect(await port.requestPermission()).toBe(false);
    expect(permissionRequestCount).toBe(0);

    // 3. When delivery gate is enabled, extension permission is granted, BUT Chrome/OS `notifications.getPermissionLevel` is 'denied':
    //    `requestPermission()` returns false (never misreports notifications as enabled!)
    swDeliveryEnabled = true;
    swEffectiveGranted = false;
    expect(await port.requestPermission()).toBe(false);
    expect(permissionRequestCount).toBe(1);

    // 4. Both extension permission AND Chrome/OS `notifications.getPermissionLevel` are 'granted' -> returns true
    swEffectiveGranted = true;
    permissionRequestCount = 0;
    // Already effectively granted -> returns true directly without redundant permission popup!
    expect(await port.requestPermission()).toBe(true);
    expect(permissionRequestCount).toBe(0);

    expect(await port.grant('part_01mori')).toBe(true);

    // 5. Subscribe listens to SW port invalidations, local IDB BroadcastChannel, and focus/date rollover
    let invalidated = 0;
    const unsub = port.subscribe!(() => {
      invalidated += 1;
    });

    portMessageListeners[0]?.({ type: 'recall.changed' });
    expect(invalidated).toBe(1);

    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(INSIGHTS_IDB_BROADCAST_CHANNEL);
      bc.postMessage({ type: 'idb.changed' });
      await new Promise(r => setTimeout(r, 15));
      bc.close();
      expect(invalidated).toBe(2);
    }

    const prevCount = invalidated;
    fakeNow = Date.UTC(2027, 0, 2, 10, 0, 0);
    window.dispatchEvent(new Event('focus'));
    expect(invalidated).toBe(prevCount + 1);
    expect(sentMessages.some(m => (m as { type?: string }).type === 'recall.wake')).toBe(true);

    unsub();
    expect(disconnectCount).toBe(1);
  });

  it('invokes chrome.permissions.request synchronously during active user gesture before any IPC sendMessage, handles denial, and fails closed on SW error', async () => {
    let userGestureActive = false;
    let extPermissionGranted = false;
    let osPermissionGranted = true;
    let failPermissionStateReply = false;
    const gestureObservedOnRequest: boolean[] = [];

    Reflect.set(globalThis, 'chrome', {
      runtime: {
        sendMessage: vi.fn(async (msg: { type: string }) => {
          // Simulate real Chrome MV3: crossing an async IPC round-trip leaves the synchronous user gesture stack
          userGestureActive = false;
          if (msg.type === 'recall.partitions') {
            return {
              ok: true,
              partitions: [
                {
                  partitionId: 'part_01mori',
                  authorityEpoch: 1,
                  displayHandle: 'mori',
                  stableAccountId: '88001',
                  mode: 'EXT_IDB',
                  canManage: true,
                  canImport: true,
                  canNotify: true,
                },
              ],
            };
          }
          if (msg.type === 'recall.permissionState') {
            if (failPermissionStateReply) {
              return { ok: false, deliveryEnabled: false, granted: false };
            }
            return {
              ok: true,
              deliveryEnabled: true,
              granted: extPermissionGranted && osPermissionGranted,
            };
          }
          return { ok: true };
        }),
        connect: vi.fn(() => ({
          onMessage: { addListener() {} },
          onDisconnect: { addListener() {} },
          disconnect() {},
        })),
      },
      notifications: {
        // Even if local notifications.getPermissionLevel says 'granted', SW failure MUST fail closed!
        getPermissionLevel: vi.fn((cb: (level: 'granted' | 'denied') => void) => cb('granted')),
      },
      permissions: {
        contains: vi.fn(async () => extPermissionGranted),
        request: vi.fn(async () => {
          gestureObservedOnRequest.push(userGestureActive);
          if (!userGestureActive) {
            throw new Error('This function must be called during a user gesture.');
          }
          return extPermissionGranted;
        }),
      },
    });

    const port = createExtensionRecallPort({ rolloverPollMs: 0 });
    const parts = await port.partitions();
    expect(parts[0]?.canNotify).toBe(true);
    await new Promise(r => setTimeout(r, 10));

    // 1. User clicks notification toggle and DENIES Chrome extension prompt -> gesture was active, returns false
    extPermissionGranted = false;
    userGestureActive = true;
    expect(await port.requestPermission()).toBe(false);
    expect(gestureObservedOnRequest).toEqual([true]);

    // 2. User clicks again and ALLOWS prompt, but SW permissionState fails -> fails closed (never falls back open!)
    extPermissionGranted = true;
    failPermissionStateReply = true;
    userGestureActive = true;
    expect(await port.requestPermission()).toBe(false);
    expect(gestureObservedOnRequest).toEqual([true, true]);

    // 3. Extension permission revoked via Chrome settings, user clicks again and ALLOWS with healthy SW -> succeeds synchronously on gesture!
    extPermissionGranted = false;
    failPermissionStateReply = false;
    await port.partitions();
    await new Promise(r => setTimeout(r, 10));

    extPermissionGranted = true;
    osPermissionGranted = true;
    userGestureActive = true;
    expect(await port.requestPermission()).toBe(true);
    expect(gestureObservedOnRequest).toEqual([true, true, true]);
  });
});
