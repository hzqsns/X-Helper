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
});
