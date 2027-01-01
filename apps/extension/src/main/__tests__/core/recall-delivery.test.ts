import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXTENSION_RECALL_DELIVERY_RELEASE_ENABLED,
  RECALL_NOTIFICATION_MESSAGE,
  RECALL_NOTIFICATION_TITLE,
  XHELPER_BRAND_ICON_DATA_URL,
  createChromeRecallHostPlatform,
  createExtensionRecallDeliveryController,
  type RecallClickNotice,
  type RecallHostPlatform,
  type RecallNotificationPayload,
} from '../../core/recall-delivery';
import { createMemoryExtensionDbBackend } from '../../../../../../tests/fixtures/memory';
import { createExtensionIdbProvider } from '../../core/storage/repositories';
import { getIdbRecallHost, runIdbRecall } from '../../core/storage/recall';
import type { StoredTimelineRecord } from '@xh/contracts';

function makePastPost(partitionId: string, postId = '501'): StoredTimelineRecord {
  return {
    partitionId,
    postId,
    authorHandle: 'mori',
    authorName: 'Mori',
    authorAccountId: '88001',
    publishedDate: '2025-12-31',
    publishedMonth: '2025-12',
    publishedAtMs: Date.UTC(2025, 11, 31, 1, 0, 0),
    text: '敏感正文：绝不能出现在系统通知或跳转 URL 中',
    isExcerpt: false,
    externalLinks: [],
    source: 'official_archive',
    updatedAtMs: 1_767_139_200_000,
  };
}

function createMockPlatform(options: {
  permissionGranted?: boolean;
  acceptNotification?: boolean;
  onBeforeShow?: () => Promise<void>;
} = {}) {
  let permissionGranted = options.permissionGranted ?? true;
  let acceptNotification = options.acceptNotification ?? true;
  let scheduledWhenMs: number | null = null;
  let clearAlarmCount = 0;
  const shown: { token: string; payload: RecallNotificationPayload }[] = [];
  const withdrawn: string[] = [];
  const navigations: (RecallClickNotice | 'blank')[] = [];

  const platform: RecallHostPlatform = {
    permissions: {
      async hasNotificationPermission() {
        return permissionGranted;
      },
    },
    alarms: {
      async scheduleAt(whenMs: number) {
        scheduledWhenMs = whenMs;
      },
      async clear() {
        scheduledWhenMs = null;
        clearAlarmCount += 1;
      },
    },
    notifications: {
      async show(token, payload) {
        await options.onBeforeShow?.();
        shown.push({ token, payload });
        return { accepted: acceptNotification };
      },
      async withdraw(token) {
        withdrawn.push(token);
      },
    },
    navigation: {
      async openWorkbenchRecall(notice) {
        navigations.push(notice ?? 'blank');
      },
    },
  };

  return {
    platform,
    setPermission(next: boolean) {
      permissionGranted = next;
    },
    setAcceptNotification(next: boolean) {
      acceptNotification = next;
    },
    getScheduledWhenMs() {
      return scheduledWhenMs;
    },
    getClearAlarmCount() {
      return clearAlarmCount;
    },
    shown,
    withdrawn,
    navigations,
  };
}

describe('ExtensionRecallDeliveryController (F05 Phase 5 mocked local reminder delivery & privacy click routing)', () => {
  it('delivers at most once per day with fixed sanitized copy, withdraws on seen/revoke, and routes clicks to blank partition picker', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partA = 'part_01mori';
    const partB = 'part_02alice';
    await extIdb.ensurePartition({ partitionId: partA, displayHandle: 'mori', stableAccountId: '88001', nowMs: 100 });
    await extIdb.ensurePartition({ partitionId: partB, displayHandle: 'alice', stableAccountId: '88002', nowMs: 100 });

    // 2026-12-31 08:30:00 Asia/Shanghai (+08:00) === 2026-12-31T00:30:00Z
    let nowMs = Date.UTC(2026, 11, 31, 0, 30, 0);
    const tz = 'Asia/Shanghai';
    let tokenSeq = 0;
    const mock = createMockPlatform({ permissionGranted: true });

    const controller = createExtensionRecallDeliveryController({
      getLedger: id => extIdb.getAuthorityState(id),
      runLocalRecall: (req, ctx) => runIdbRecall(backend, req, ctx),
      getLocalRecallHost: () => getIdbRecallHost(backend),
      now: () => nowMs,
      timeZone: () => tz,
      createToken: () => `tok_opaque_${++tokenSeq}`,
      platform: mock.platform,
      deliveryReleaseEnabled: true,
    });

    // Seed past posts in both partitions
    await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: '88001',
        confirmOwner: true,
        posts: [makePastPost(partA, '501')],
      },
      {
        nowMs,
        timeZone: tz,
        canManage: true,
        canImport: true,
        canNotify: true,
        actorId: 'test',
        authRev: 1,
      },
    );
    await runIdbRecall(
      backend,
      {
        partitionId: partB,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: '88002',
        confirmOwner: true,
        posts: [{ ...makePastPost(partB, '601'), authorHandle: 'alice', authorAccountId: '88002' }],
      },
      {
        nowMs,
        timeZone: tz,
        canManage: true,
        canImport: true,
        canNotify: true,
        actorId: 'test',
        authRev: 1,
      },
    );

    // Enable schedule at 09:00 on partA
    const sched = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 2,
        op: 'schedule',
        enabled: true,
        time: '09:00',
        planVersion: 0,
      },
      {
        nowMs,
        timeZone: tz,
        canManage: true,
        canImport: true,
        canNotify: true,
        permissionGranted: true,
        actorId: 'test',
        authRev: 1,
      },
    );
    expect(sched.ok).toBe(true);
    await controller.applyLocalReplySideEffects(sched);
    // Single-shot alarm scheduled for 2026-12-31 09:00:00+08:00 (01:00:00Z)
    expect(mock.getScheduledWhenMs()).toBe(Date.UTC(2026, 11, 31, 1, 0, 0));

    // Before 09:00 -> 0 notifications
    await controller.checkDueAndSync('startup');
    expect(mock.shown).toHaveLength(0);

    // At 09:00 -> delivers exactly 1 mock notification with fixed sanitized copy (zero handle/date/count/post text)
    nowMs = Date.UTC(2026, 11, 31, 1, 0, 5);
    await controller.checkDueAndSync('alarm');
    expect(mock.shown).toHaveLength(1);
    expect(mock.shown[0]).toEqual({
      token: 'tok_opaque_2',
      payload: {
        title: RECALL_NOTIFICATION_TITLE,
        message: RECALL_NOTIFICATION_MESSAGE,
      },
    });
    expect(JSON.stringify(mock.shown[0])).not.toContain('mori');
    expect(JSON.stringify(mock.shown[0])).not.toContain('敏感正文');
    expect(JSON.stringify(mock.shown[0])).not.toContain('2025');

    // Duplicate alarm / SW restart / switching reminder partition on the SAME host day -> 0 extra notifications!
    await controller.checkDueAndSync('startup');
    await controller.checkDueAndSync('alarm');
    expect(mock.shown).toHaveLength(1);

    const hostBeforeSwitch = await getIdbRecallHost(backend);
    const switchPart = await runIdbRecall(
      backend,
      {
        partitionId: partB,
        authorityEpoch: 1,
        querySeq: 3,
        op: 'schedule',
        enabled: true,
        time: '10:00',
        confirmSwitch: true,
        planVersion: hostBeforeSwitch?.planVersion ?? 1,
      },
      {
        nowMs,
        timeZone: tz,
        canManage: true,
        canImport: true,
        canNotify: true,
        permissionGranted: true,
        actorId: 'test',
        authRev: 1,
      },
    );
    expect(switchPart.ok).toBe(true);
    await controller.applyLocalReplySideEffects(switchPart);
    // Old token for partA withdrawn on partition switch, and 10:00 same-day check does NOT double-fire on same host!
    expect(mock.withdrawn).toContain('tok_opaque_2');
    nowMs = Date.UTC(2026, 11, 31, 2, 5, 0);
    await controller.checkDueAndSync('alarm');
    expect(mock.shown).toHaveLength(1);

    // Clicking the invalidated old token routes safely to expired notice without exposing any account/post
    const staleClick = await controller.handleNotificationClick('tok_opaque_2');
    expect(staleClick).toEqual({ ok: false, notice: 'expired' });
    expect(mock.navigations).toEqual(['expired']);
  });

  it('supports valid click routing across SW restarts without auto-marking seen, and pauses/clears schedule across migration', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partA = 'part_01mori';
    await extIdb.ensurePartition({ partitionId: partA, displayHandle: 'mori', stableAccountId: '88001', nowMs: 100 });

    let nowMs = Date.UTC(2026, 11, 31, 0, 30, 0);
    const tz = 'Asia/Shanghai';
    const mock = createMockPlatform({ permissionGranted: true });

    const makeController = () =>
      createExtensionRecallDeliveryController({
        getLedger: id => extIdb.getAuthorityState(id),
        runLocalRecall: (req, ctx) => runIdbRecall(backend, req, ctx),
        getLocalRecallHost: () => getIdbRecallHost(backend),
        now: () => nowMs,
        timeZone: () => tz,
        createToken: () => 'tok_valid_day1',
        platform: mock.platform,
        deliveryReleaseEnabled: true,
      });

    const firstSw = makeController();
    await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: '88001',
        confirmOwner: true,
        posts: [makePastPost(partA)],
      },
      { nowMs, timeZone: tz, canManage: true, canImport: true, canNotify: true, actorId: 'test', authRev: 1 },
    );
    const sched = await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 2,
        op: 'schedule',
        enabled: true,
        time: '09:00',
        planVersion: 0,
      },
      {
        nowMs,
        timeZone: tz,
        canManage: true,
        canImport: true,
        canNotify: true,
        permissionGranted: true,
        actorId: 'test',
        authRev: 1,
      },
    );
    await firstSw.applyLocalReplySideEffects(sched);

    nowMs = Date.UTC(2026, 11, 31, 1, 0, 0);
    await firstSw.checkDueAndSync('alarm');
    expect(mock.shown).toHaveLength(1);

    // Simulate MV3 Service Worker termination & fresh controller instance on notification click
    const restartedSw = makeController();
    const clickRes = await restartedSw.handleNotificationClick('tok_valid_day1');
    expect(clickRes).toEqual({ ok: true });
    expect(mock.navigations).toEqual(['blank']);

    // Clicking notification must NOT auto-mark `seen` until user actually views the list in workbench
    const sumAfterClick = await runIdbRecall(
      backend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 3, op: 'summary' },
      { nowMs, timeZone: tz, canManage: true, canImport: true, canNotify: true, actorId: 'test', authRev: 1 },
    );
    expect(sumAfterClick.ok && sumAfterClick.seen).toBe(false);

    // Pausing for migration clears alarm; aborting restores alarm; committing to SHARED_SQLITE clears alarm & withdraws token
    await restartedSw.pauseForMigration(partA);
    expect(mock.getScheduledWhenMs()).toBeNull();

    await restartedSw.settleMigration(partA, 'aborted_ext');
    expect(mock.getScheduledWhenMs()).not.toBeNull();

    await extIdb.freezeForForwardMigration({ partitionId: partA, migrationId: 'mig_1', nowMs });
    await extIdb.confirmForwardMigrationCommitted({
      partitionId: partA,
      migrationId: 'mig_1',
      newAuthorityEpoch: 2,
      nowMs: nowMs + 1,
    });
    await restartedSw.settleMigration(partA, 'committed_shared');
    expect(mock.getScheduledWhenMs()).toBeNull();

    // Clicking old token after migration to SHARED_SQLITE fails closed to expired notice
    const postMigrateClick = await restartedSw.handleNotificationClick('tok_valid_day1');
    expect(postMigrateClick).toEqual({ ok: false, notice: 'expired' });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'chrome');
    vi.restoreAllMocks();
  });

  it('checks BOTH chrome.permissions.contains AND notifications.getPermissionLevel, and uses real 64x64 X-Helper brand mark PNG icon', async () => {
    let extContains = true;
    let notifLevel: 'granted' | 'denied' = 'denied';
    const createdNotifications: { id: string; options: Record<string, unknown> }[] = [];

    Reflect.set(globalThis, 'chrome', {
      runtime: {},
      permissions: {
        contains: vi.fn(async () => extContains),
      },
      notifications: {
        getPermissionLevel: vi.fn((cb: (level: 'granted' | 'denied') => void) => {
          cb(notifLevel);
        }),
        create: vi.fn(
          (id: string, options: Record<string, unknown>, cb: () => void) => {
            createdNotifications.push({ id, options });
            cb();
          },
        ),
        clear: vi.fn((_id: string, cb: () => void) => cb()),
      },
    });

    const hostPlatform = createChromeRecallHostPlatform();

    // Extension optional permission granted, BUT Chrome/OS notification level is 'denied' -> MUST return false!
    expect(await hostPlatform.permissions.hasNotificationPermission()).toBe(false);

    // Both extension permission and Chrome/OS notification level are 'granted' -> true
    notifLevel = 'granted';
    expect(await hostPlatform.permissions.hasNotificationPermission()).toBe(true);

    // Extension optional permission revoked while OS level is 'granted' -> false
    extContains = false;
    expect(await hostPlatform.permissions.hasNotificationPermission()).toBe(false);

    // Verify notification icon is a real 64x64 RGBA brand PNG (not a 1x1 transparent pixel!)
    const res = await hostPlatform.notifications.show('tok_brand_1', {
      title: RECALL_NOTIFICATION_TITLE,
      message: RECALL_NOTIFICATION_MESSAGE,
    });
    expect(res).toEqual({ accepted: true });
    expect(createdNotifications).toHaveLength(1);
    const iconUrl = String(createdNotifications[0]?.options.iconUrl ?? '');
    expect(iconUrl).toBe(XHELPER_BRAND_ICON_DATA_URL);
    expect(iconUrl.startsWith('data:image/png;base64,')).toBe(true);
    const pngBytes = Buffer.from(iconUrl.slice('data:image/png;base64,'.length), 'base64');
    expect(pngBytes.length).toBeGreaterThan(200);
    // PNG signature + IHDR width=64, height=64, bitDepth=8, colorType=6 (RGBA)
    expect([...pngBytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(pngBytes.readUInt32BE(16)).toBe(64);
    expect(pngBytes.readUInt32BE(20)).toBe(64);
    expect(pngBytes[24]).toBe(8);
    expect(pngBytes[25]).toBe(6);
  });

  it('keeps production formal delivery disabled by default per QUALITY-AND-RELEASE F05, cancelling active plans & invalidating old click tokens while preserving Phase 4 manual entry', async () => {
    expect(EXTENSION_RECALL_DELIVERY_RELEASE_ENABLED).toBe(false);

    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partA = 'part_01mori';
    await extIdb.ensurePartition({ partitionId: partA, displayHandle: 'mori', stableAccountId: '88001', nowMs: 100 });

    let nowMs = Date.UTC(2026, 11, 31, 0, 30, 0);
    const tz = 'Asia/Shanghai';
    const mock = createMockPlatform({ permissionGranted: true });

    // Seed an active plan & delivered click token via an injected test controller first
    const injectedEnabled = createExtensionRecallDeliveryController({
      getLedger: id => extIdb.getAuthorityState(id),
      runLocalRecall: (req, ctx) => runIdbRecall(backend, req, ctx),
      getLocalRecallHost: () => getIdbRecallHost(backend),
      now: () => nowMs,
      timeZone: () => tz,
      createToken: () => 'tok_pre_rollout',
      platform: mock.platform,
      deliveryReleaseEnabled: true,
    });
    await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: '88001',
        confirmOwner: true,
        posts: [makePastPost(partA)],
      },
      { nowMs, timeZone: tz, canManage: true, canImport: true, canNotify: true, actorId: 'test', authRev: 1 },
    );
    await runIdbRecall(
      backend,
      {
        partitionId: partA,
        authorityEpoch: 1,
        querySeq: 2,
        op: 'schedule',
        enabled: true,
        time: '09:00',
        planVersion: 0,
      },
      {
        nowMs,
        timeZone: tz,
        canManage: true,
        canImport: true,
        canNotify: true,
        permissionGranted: true,
        actorId: 'test',
        authRev: 1,
      },
    );
    nowMs = Date.UTC(2026, 11, 31, 1, 0, 0);
    await injectedEnabled.checkDueAndSync('alarm');
    expect(mock.shown).toHaveLength(1);
    expect((await getIdbRecallHost(backend))?.enabled).toBe(true);

    // Boot default production controller (`deliveryReleaseEnabled` omitted -> false)
    const prodController = createExtensionRecallDeliveryController({
      getLedger: id => extIdb.getAuthorityState(id),
      runLocalRecall: (req, ctx) => runIdbRecall(backend, req, ctx),
      getLocalRecallHost: () => getIdbRecallHost(backend),
      now: () => nowMs,
      timeZone: () => tz,
      platform: mock.platform,
    });
    expect(prodController.isReleaseEnabled()).toBe(false);
    expect(await prodController.hasEffectiveNotificationPermission()).toBe(false);

    // Startup sync cancels persisted plan, clears alarms, withdraws old notification token, and fires 0 new notifications
    await prodController.checkDueAndSync('startup');
    expect(mock.getScheduledWhenMs()).toBeNull();
    expect(mock.withdrawn).toContain('tok_pre_rollout');
    expect((await getIdbRecallHost(backend))?.enabled).toBe(false);
    expect(mock.shown).toHaveLength(1);

    // Old click token is invalidated -> routes to expired notice
    const clickRes = await prodController.handleNotificationClick('tok_pre_rollout');
    expect(clickRes).toEqual({ ok: false, notice: 'expired' });

    // Phase 4 manual recall list reading remains 100% intact
    const manualList = await runIdbRecall(
      backend,
      { partitionId: partA, authorityEpoch: 1, querySeq: 3, op: 'list' },
      { nowMs, timeZone: tz, canManage: true, canImport: true, canNotify: false, actorId: 'wb', authRev: 1 },
    );
    expect(manualList.ok && manualList.items).toHaveLength(1);
  });
});
