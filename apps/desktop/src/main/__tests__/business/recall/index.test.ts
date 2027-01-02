import { describe, expect, it, vi } from 'vitest';
import type {
  AuthorityLedgerRecord,
  RecallContext,
  RecallHostState,
  RecallPartition,
  RecallReply,
  RecallRequest,
} from '@xh/contracts';
import { createMockRecallNotificationAdapter } from '../../../core/notifications/recall';
import {
  createDesktopRecallController,
  resolveDesktopCivilClock,
  type DesktopNotificationClickOutcome,
  type DesktopRecallInvalidationReason,
} from '../../../business/recall';

// Only the in-memory adapter is used. Loading Electron here would install its binary in a test worker.
vi.mock('electron', () => ({ Notification: undefined }));

function makeLedger(overrides: Partial<AuthorityLedgerRecord> = {}): AuthorityLedgerRecord {
  return {
    partitionId: 'part_01mori',
    displayHandle: 'mori',
    displayName: 'Mori',
    stableAccountId: 'acct_mori_01',
    mode: 'SHARED_SQLITE',
    authorityEpoch: 3,
    activeMigrationId: null,
    migrationPhase: 'IDLE',
    footprintState: 'active',
    dailyDigestEnabled: true,
    clearEpoch: 1,
    footprintMutationRev: 0,
    updatedAtMs: 1_798_700_000_000,
    ...overrides,
  };
}

function makeSuccessReply(
  request: RecallRequest,
  localDate: string,
  overrides: Partial<Extract<RecallReply, { ok: true }>> = {},
): Extract<RecallReply, { ok: true }> {
  return {
    ok: true,
    partitionId: request.partitionId,
    authorityEpoch: request.authorityEpoch,
    querySeq: request.querySeq,
    recallRev: 1,
    localDate,
    enabled: true,
    timelineEnabled: true,
    passiveEnabled: true,
    ownerAccountId: 'acct_mori_01',
    seen: false,
    dismissed: false,
    muted: false,
    hasHistory: true,
    yearCount: 2,
    totalCount: 3,
    years: [
      { year: 2025, count: 2 },
      { year: 2023, count: 1 },
    ],
    items: [],
    ...overrides,
  };
}

describe('createDesktopRecallController (F05 desktop recall host orchestration)', () => {
  it('resolves local civil date and falls back safely on malformed timezones', () => {
    // 2026-12-31T16:30:00Z -> 2026-12-31 in UTC, 2027-01-01 in Asia/Shanghai
    const ts = Date.parse('2026-12-31T16:30:00Z');
    expect(resolveDesktopCivilClock(ts, 'UTC').localDate).toBe('2026-12-31');
    expect(resolveDesktopCivilClock(ts, 'Asia/Shanghai').localDate).toBe('2027-01-01');
    const fallback = resolveDesktopCivilClock(ts, 'Invalid/Not_A_Timezone');
    expect(fallback.timeZone).toBe('UTC');
    expect(fallback.localDate).toBe('2026-12-31');
  });

  it('injects trusted RecallContext, enforces SHARED_SQLITE/IDLE/epoch/visibility, and discards stale late reads across partition switch or wakeup', async () => {
    let nowMs = Date.parse('2026-12-31T08:00:00Z');
    let tz = 'Asia/Shanghai';
    let coreAvailable = true;
    let wbOpen = true;
    let ledger: AuthorityLedgerRecord | null = makeLedger();
    const invalidations: DesktopRecallInvalidationReason[] = [];
    const seenContexts: Array<{ req: RecallRequest; ctx: RecallContext }> = [];

    let pendingResolve: ((reply: RecallReply) => void) | null = null;
    const notifications = createMockRecallNotificationAdapter({ initialPermission: 'granted' });

    const controller = createDesktopRecallController({
      isCoreAvailable: () => coreAvailable,
      isWorkbenchOpen: () => wbOpen,
      nowMs: () => nowMs,
      getTimeZone: () => tz,
      createToken: () => 'tok_random_11223344',
      setTimer: cb => setTimeout(cb, 100_000),
      clearTimer: h => clearTimeout(h),
      core: {
        recall: (req, ctx) => {
          seenContexts.push({ req, ctx });
          if (req.querySeq === 99) {
            return new Promise<RecallReply>(resolve => {
              pendingResolve = resolve;
            });
          }
          return Promise.resolve(makeSuccessReply(req, '2026-12-31'));
        },
        getRecallHost: async () => undefined,
        listRecallPartitions: async (): Promise<RecallPartition[]> => [
          {
            partitionId: 'part_01mori',
            authorityEpoch: 3,
            displayHandle: 'mori',
            stableAccountId: 'acct_mori_01',
            mode: 'SHARED_SQLITE',
            canManage: true,
            canImport: true,
            canNotify: true,
          },
        ],
        getAuthorityState: async () => ledger,
      },
      notifications,
      onStateInvalidated: reason => invalidations.push(reason),
      onNavigateFromNotificationClick: () => {},
    });

    // Normal workbench summary query injects trusted host clock, timezone, and permissionGranted=false before opt-in
    const summaryReply = await controller.runFromWorkbench({
      partitionId: 'part_01mori',
      authorityEpoch: 3,
      querySeq: 1,
      op: 'summary',
    });
    expect(summaryReply.ok).toBe(true);
    expect(seenContexts[0]?.ctx).toEqual({
      nowMs,
      timeZone: 'Asia/Shanghai',
      canManage: true,
      canImport: true,
      canNotify: true,
      permissionGranted: false,
      actorId: 'desktop:workbench',
      authRev: 0,
    });

    // Rejects host-internal ops even if called programmatically
    const tickAttempt = await controller.runFromWorkbench({
      partitionId: 'part_01mori',
      authorityEpoch: 3,
      querySeq: 2,
      op: 'tick',
    });
    expect(tickAttempt.ok).toBe(false);

    // Rejects closed workbench, EXT_IDB, frozen migration, epoch mismatch, and core unavailable
    wbOpen = false;
    expect(
      (
        await controller.runFromWorkbench({
          partitionId: 'part_01mori',
          authorityEpoch: 3,
          querySeq: 3,
          op: 'summary',
        })
      ).ok,
    ).toBe(false);
    wbOpen = true;

    ledger = makeLedger({ mode: 'EXT_IDB' });
    const extModeRes = await controller.runFromWorkbench({
      partitionId: 'part_01mori',
      authorityEpoch: 3,
      querySeq: 4,
      op: 'summary',
    });
    expect(extModeRes).toEqual({ ok: false, code: 'MODE_MISMATCH', error: 'MODE_MISMATCH' });

    ledger = makeLedger({ migrationPhase: 'FWD_COPY_VERIFY' });
    const frozenRes = await controller.runFromWorkbench({
      partitionId: 'part_01mori',
      authorityEpoch: 3,
      querySeq: 5,
      op: 'summary',
    });
    expect(frozenRes).toEqual({
      ok: false,
      code: 'MIGRATION_FROZEN',
      error: '资料迁移中，回顾已暂停',
    });

    ledger = makeLedger({ authorityEpoch: 4 });
    const epochRes = await controller.runFromWorkbench({
      partitionId: 'part_01mori',
      authorityEpoch: 3,
      querySeq: 6,
      op: 'summary',
    });
    expect(epochRes.ok).toBe(false);

    coreAvailable = false;
    const offlineRes = await controller.runFromWorkbench({
      partitionId: 'part_01mori',
      authorityEpoch: 4,
      querySeq: 7,
      op: 'summary',
    });
    expect(offlineRes).toEqual({
      ok: false,
      code: 'CORE_UNAVAILABLE',
      error: '桌面服务不可用，暂时无法读取回顾',
    });
    await expect(controller.listPartitions()).rejects.toThrow('CORE_UNAVAILABLE');

    // Stale in-flight read query MUST be discarded when partition switches before it resolves
    coreAvailable = true;
    ledger = makeLedger({ authorityEpoch: 4 });
    const slowReadPromise = controller.runFromWorkbench({
      partitionId: 'part_01mori',
      authorityEpoch: 4,
      querySeq: 99,
      op: 'list',
    });
    await vi.waitFor(() => expect(pendingResolve).not.toBeNull());
    controller.notifyPartitionSwitched();
    pendingResolve!(makeSuccessReply({ partitionId: 'part_01mori', authorityEpoch: 4, querySeq: 99, op: 'list' }, '2026-12-31'));
    const slowReadOutcome = await slowReadPromise;
    expect(slowReadOutcome).toEqual({
      ok: false,
      code: 'STALE_CONTEXT',
      error: '请重新选择有权查看的本机账号',
    });
    expect(invalidations).toContain('partition_switched');

    // Window focus without date/tz change does NOT emit false invalidation; date/tz shift DOES invalidate
    const countBeforeFocus = invalidations.length;
    controller.checkClockOnWindowFocus();
    expect(invalidations.length).toBe(countBeforeFocus);

    nowMs = Date.parse('2027-01-01T17:00:00Z');
    tz = 'UTC';
    controller.checkClockOnWindowFocus();
    expect(invalidations).toContain('day_or_tz_changed');

    controller.dispose();
  });

  it('serializes tick -> verify -> deliver -> settle, cancels when invalidated before verify, handles crash/unconfirmed & withdrawal', async () => {
    vi.useFakeTimers();
    try {
      let nowMs = Date.parse('2026-12-31T08:59:00Z');
      const dueAtMs = Date.parse('2026-12-31T09:00:00Z');
      const tomorrowAtMs = Date.parse('2027-01-01T09:00:00Z');
      const ledger = makeLedger({ authorityEpoch: 2 });

      let hostState: RecallHostState = {
        planPartitionId: 'part_01mori',
        planEpoch: 2,
        enabled: true,
        time: '09:00',
        planVersion: 1,
        nextAtMs: dueAtMs,
        occupiedDay: null,
        delivery: null,
        clickToken: null,
        pendingWithdrawToken: null,
      };

      let revokeDuringVerify = false;
      let throwOnSettle = false;
      const opsCalled: Array<{ op: RecallRequest['op']; outcome?: string; token?: string }> = [];
      let tokenCounter = 0;

      const notifications = createMockRecallNotificationAdapter({
        initialPermission: 'granted',
        initiallyAuthorized: true,
      });

      const controller = createDesktopRecallController({
        isCoreAvailable: () => true,
        isWorkbenchOpen: () => true,
        nowMs: () => nowMs,
        getTimeZone: () => 'UTC',
        createToken: () => `tok_opaque_delivery_${++tokenCounter}`,
        setTimer: (cb, ms) => setTimeout(cb, ms),
        clearTimer: h => clearTimeout(h),
        core: {
          getRecallHost: async () => hostState,
          listRecallPartitions: async () => [],
          getAuthorityState: async () => ledger,
          recall: async (req, ctx) => {
            opsCalled.push({ op: req.op, outcome: req.outcome, token: req.token });
            if (req.op === 'tick') {
              if (!ctx.permissionGranted || nowMs < dueAtMs || hostState.occupiedDay === '2026-12-31') {
                return makeSuccessReply(req, '2026-12-31', {
                  plan: {
                    enabled: true,
                    time: '09:00',
                    version: 1,
                    otherPartition: false,
                    clockError: false,
                    nextAtMs: hostState.occupiedDay === '2026-12-31' ? tomorrowAtMs : dueAtMs,
                  },
                });
              }
              const tok = ctx.token!;
              hostState = {
                ...hostState,
                occupiedDay: '2026-12-31',
                nextAtMs: tomorrowAtMs,
                delivery: {
                  token: tok,
                  partitionId: req.partitionId,
                  authorityEpoch: req.authorityEpoch,
                  localDate: '2026-12-31',
                  planVersion: 1,
                  authRev: 0,
                  state: 'delivering',
                  occupiedAtMs: nowMs,
                  settledAtMs: null,
                },
                clickToken: {
                  token: tok,
                  partitionId: req.partitionId,
                  authorityEpoch: req.authorityEpoch,
                  localDate: '2026-12-31',
                  planVersion: 1,
                  authRev: 0,
                },
              };
              if (revokeDuringVerify) {
                notifications.setPermissionState('denied');
              }
              return makeSuccessReply(req, '2026-12-31', {
                notifyToken: tok,
                plan: {
                  enabled: true,
                  time: '09:00',
                  version: 1,
                  otherPartition: false,
                  clockError: false,
                  nextAtMs: tomorrowAtMs,
                },
              });
            }
            if (req.op === 'verify') {
              if (!ctx.permissionGranted) {
                const cancelledTok = req.token!;
                hostState = { ...hostState, delivery: null, clickToken: null };
                return makeSuccessReply(req, '2026-12-31', {
                  withdrawToken: cancelledTok,
                });
              }
              return makeSuccessReply(req, '2026-12-31', {
                notifyToken: req.token,
              });
            }
            if (req.op === 'settle') {
              if (throwOnSettle) {
                throw new Error('TIMEOUT_UNCONFIRMED');
              }
              hostState = {
                ...hostState,
                delivery: hostState.delivery
                  ? {
                      ...hostState.delivery,
                      state: req.outcome === 'accepted' ? 'accepted' : 'failed',
                      settledAtMs: nowMs,
                    }
                  : null,
              };
              return makeSuccessReply(req, '2026-12-31');
            }
            if (req.op === 'update' && req.action === 'seen') {
              const prevTok = hostState.clickToken?.token;
              hostState = { ...hostState, clickToken: null };
              return makeSuccessReply(req, '2026-12-31', {
                seen: true,
                ...(prevTok ? { withdrawToken: prevTok } : {}),
              });
            }
            return makeSuccessReply(req, '2026-12-31');
          },
        },
        notifications,
        onStateInvalidated: () => {},
        onNavigateFromNotificationClick: () => {},
      });

      // 08:59 startup checks schedule without delivering early
      await controller.start();
      expect(notifications.delivered).toHaveLength(0);

      // Advance 60s to 09:00 -> delivers exactly once and settles accepted!
      nowMs = dueAtMs;
      await vi.advanceTimersByTimeAsync(60_000);
      // Duplicate wakeup at 09:00 MUST NOT double-send
      await controller.notifySystemWakeup();

      expect(notifications.delivered).toHaveLength(1);
      const deliveredTok = notifications.delivered[0]!.token;
      expect(hostState.delivery?.state).toBe('accepted');
      expect(opsCalled.filter(o => o.op === 'settle')).toEqual([
        { op: 'settle', outcome: 'accepted', token: deliveredTok },
      ]);

      // Viewing recall in workbench (`update: seen`) returns withdrawToken and immediately withdraws OS notification!
      await controller.runFromWorkbench({
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 10,
        op: 'update',
        action: 'seen',
        expectedRev: 1,
        localDate: '2026-12-31',
        mutationId: 'mut_seen_1',
      });
      expect(notifications.withdrawnTokens).toContain(deliveredTok);
      expect(notifications.activeTokens.has(deliveredTok)).toBe(false);

      // Next day: permission revoked right between tick and verify -> 0 OS notifications sent!
      nowMs = tomorrowAtMs;
      hostState = {
        ...hostState,
        nextAtMs: tomorrowAtMs,
      };
      revokeDuringVerify = true;
      // Reset occupiedDay to previous day so tomorrowAtMs can occupy
      hostState = { ...hostState, occupiedDay: '2026-12-31' };
      // Simulate date is now 2027-01-01 in our fake recall handler by checking revokeDuringVerify:
      // Let's reset occupiedDay to null for clean verification of verify cancellation
      hostState = { ...hostState, occupiedDay: null };
      await controller.notifySystemWakeup();
      expect(notifications.delivered).toHaveLength(1);

      // Simulate crash/timeout on settle -> leaves delivering unconfirmed and never retries on restart
      revokeDuringVerify = false;
      throwOnSettle = true;
      notifications.setPermissionState('granted', { alreadyAuthorized: true });
      hostState = { ...hostState, occupiedDay: null, delivery: null, clickToken: null, nextAtMs: nowMs };
      await controller.notifySystemWakeup();
      expect(notifications.delivered).toHaveLength(2);
      expect(hostState.delivery?.state).toBe('delivering');

      // Wakeup again after unconfirmed settle -> does NOT re-deliver because occupiedDay is already set!
      await controller.notifySystemWakeup();
      expect(notifications.delivered).toHaveLength(2);

      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects missing, mismatched and previous-day clicks before looking up any account', async () => {
    const token = 'tok_routing_probe_998877';
    const nowMs = Date.parse('2026-12-31T10:00:00Z');
    const host = { planPartitionId: 'part_01mori', planEpoch: 2, enabled: true, planVersion: 3 };
    const click = {
      token, partitionId: 'part_01mori', authorityEpoch: 2, localDate: '2026-12-31', planVersion: 3, authRev: 0,
    };
    let state: RecallHostState = host;
    const listRecallPartitions = vi.fn(async () => []);
    const getAuthorityState = vi.fn(async () => null);
    const recall = vi.fn(async (request: RecallRequest) => makeSuccessReply(request, '2026-12-31'));
    const notifications = createMockRecallNotificationAdapter({ initialPermission: 'granted', initiallyAuthorized: true });
    const controller = createDesktopRecallController({
      isCoreAvailable: () => true, nowMs: () => nowMs, getTimeZone: () => 'UTC', createToken: () => token,
      setTimer: (cb, ms) => setTimeout(cb, ms), clearTimer: h => clearTimeout(h),
      core: { getRecallHost: async () => state, listRecallPartitions, getAuthorityState, recall },
      notifications, onStateInvalidated: () => {}, onNavigateFromNotificationClick: () => {},
    });
    for (const clickToken of [null, { ...click, token: 'tok_other_87654321' },
      { ...click, localDate: '2026-12-30' }, { ...click, partitionId: 'part_02alice' },
      { ...click, planVersion: 2 }, { ...click, authorityEpoch: 1 }, { ...click, authRev: 1 }]) {
      state = { ...host, clickToken };
      expect(await controller.handleNotificationClick(token)).toEqual({
        status: 'expired', message: '这条提醒已过期', clearCachedSelection: true,
      });
    }
    expect(listRecallPartitions).not.toHaveBeenCalled();
    expect(getAuthorityState).not.toHaveBeenCalled();
    expect(recall).not.toHaveBeenCalled();
    expect(notifications.withdrawnTokens).toContain(token);
    controller.dispose();
  });

  it('verifies notification click tokens fail-closed, clears multi-partition cached selection, and never leaks target accounts', async () => {
    const outcomes: DesktopNotificationClickOutcome[] = [];
    const notifications = createMockRecallNotificationAdapter({
      initialPermission: 'granted',
      initiallyAuthorized: true,
    });

    let ledgerMode: 'SHARED_SQLITE' | 'EXT_IDB' = 'SHARED_SQLITE';
    let clickAllowed = true;
    const hostState: RecallHostState = {
      planPartitionId: 'part_01mori',
      planEpoch: 2,
      enabled: true,
      planVersion: 1,
      clickToken: {
        token: 'tok_valid_click_998877',
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        localDate: '2026-12-31',
        planVersion: 1,
        authRev: 0,
      },
    };

    const controller = createDesktopRecallController({
      isCoreAvailable: () => true,
      nowMs: () => Date.parse('2026-12-31T10:00:00Z'),
      getTimeZone: () => 'UTC',
      createToken: () => 'tok_unused_12345678',
      setTimer: cb => setTimeout(cb, 100_000),
      clearTimer: h => clearTimeout(h),
      core: {
        getRecallHost: async () => hostState,
        listRecallPartitions: async () => [
          {
            partitionId: 'part_01mori',
            authorityEpoch: 2,
            displayHandle: 'mori',
            stableAccountId: 'acct_01',
            mode: ledgerMode,
            canManage: true,
            canImport: true,
            canNotify: true,
          },
          {
            partitionId: 'part_02alice',
            authorityEpoch: 1,
            displayHandle: 'alice',
            stableAccountId: 'acct_02',
            mode: 'SHARED_SQLITE',
            canManage: true,
            canImport: true,
            canNotify: true,
          },
        ],
        getAuthorityState: async id => makeLedger({ partitionId: id, authorityEpoch: 2, mode: ledgerMode }),
        recall: async req => {
          if (req.op === 'click') {
            if (!clickAllowed || req.token !== 'tok_valid_click_998877') {
              return { ok: false, error: '这条提醒已过期' };
            }
            return makeSuccessReply(req, '2026-12-31');
          }
          return makeSuccessReply(req, '2026-12-31');
        },
      },
      notifications,
      onStateInvalidated: () => {},
      onNavigateFromNotificationClick: outcome => {
        outcomes.push(outcome);
      },
    });

    // 1. Valid click with 2 partitions clears cached selection and opens blank partition selection gate
    const okClick = await controller.handleNotificationClick('tok_valid_click_998877');
    expect(okClick).toEqual({
      status: 'select_partition',
      clearCachedSelection: true,
    });
    expect(controller.getActiveNotice()).toBeNull();

    // 2. Expired or unknown token shows '这条提醒已过期' without revealing target partition
    clickAllowed = false;
    const expiredClick = await controller.handleNotificationClick('tok_stale_00001111');
    expect(expiredClick).toEqual({
      status: 'expired',
      message: '这条提醒已过期',
      clearCachedSelection: true,
    });
    expect(controller.getActiveNotice()).toBe('这条提醒已过期');

    // 3. Reverse-migrated / non-shared partition shows '请重新选择有权查看的本机账号' and withdraws token
    ledgerMode = 'EXT_IDB';
    const unauthClick = await controller.handleNotificationClick('tok_valid_click_998877');
    expect(unauthClick).toEqual({
      status: 'unauthorized',
      message: '请重新选择有权查看的本机账号',
      clearCachedSelection: true,
    });
    expect(controller.getActiveNotice()).toBe('请重新选择有权查看的本机账号');
    expect(notifications.withdrawnTokens).toContain('tok_valid_click_998877');
    expect(outcomes).toHaveLength(3);

    controller.dispose();
  });

  it('fails closed without re-enabling or repeating notifications when ledger.recall or RecallHostState is corrupted', async () => {
    const notifications = createMockRecallNotificationAdapter({
      initialPermission: 'granted',
      initiallyAuthorized: true,
    });
    const recallSpy = vi.fn();

    let corruptLedger = true;
    let corruptHost = false;

    const badRecallPayload = JSON.parse('{"recallRev": "corrupted", "hiddenPostIds": "not_array"}');
    const badHostPayload = JSON.parse('{"planPartitionId": "part_01mori", "planEpoch": 2, "occupiedDay": "corrupt-date"}');

    const controller = createDesktopRecallController({
      isCoreAvailable: () => true,
      isWorkbenchOpen: () => true,
      nowMs: () => Date.parse('2026-12-31T09:05:00Z'),
      getTimeZone: () => 'UTC',
      createToken: () => 'tok_corrupt_check_001',
      setTimer: cb => setTimeout(cb, 100_000),
      clearTimer: h => clearTimeout(h),
      core: {
        recall: recallSpy,
        getRecallHost: async () =>
          corruptHost
            ? badHostPayload
            : {
                planPartitionId: 'part_01mori',
                planEpoch: 2,
                enabled: true,
                time: '09:00',
                nextAtMs: Date.parse('2026-12-31T09:00:00Z'),
              },
        listRecallPartitions: async () => [],
        getAuthorityState: async () =>
          corruptLedger
            ? makeLedger({ authorityEpoch: 2, recall: badRecallPayload })
            : makeLedger({ authorityEpoch: 2 }),
      },
      notifications,
      onStateInvalidated: () => {},
      onNavigateFromNotificationClick: () => {},
    });

    // 1. Corrupted ledger.recall refuses workbench read/write and refuses scheduler tick/delivery
    await controller.start();
    expect(recallSpy).not.toHaveBeenCalled();
    expect(notifications.delivered).toHaveLength(0);

    const readCorrupt = await controller.runFromWorkbench({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      querySeq: 1,
      op: 'list',
    });
    expect(readCorrupt.ok).toBe(false);
    expect(await controller.grantManagement('part_01mori')).toBe(false);

    // 2. Valid ledger, corrupted RecallHostState (corrupted occupiedDay): refuses schedule writes, delivery, and click
    corruptLedger = false;
    corruptHost = true;
    await controller.notifySystemWakeup();
    expect(recallSpy).not.toHaveBeenCalled();
    expect(notifications.delivered).toHaveLength(0);

    const scheduleOnCorruptHost = await controller.runFromWorkbench({
      partitionId: 'part_01mori',
      authorityEpoch: 2,
      querySeq: 2,
      op: 'schedule',
      planVersion: 0,
      enabled: true,
      time: '09:00',
    });
    expect(scheduleOnCorruptHost.ok).toBe(false);

    const clickOnCorruptHost = await controller.handleNotificationClick('tok_corrupt_click_1234');
    expect(clickOnCorruptHost.status).toBe('expired');

    controller.dispose();
  });

  it('retires existing host plans and invalidates old click tokens on startup when formal delivery is disabled by default (QUALITY §5.2)', async () => {
    const withdrawn: string[] = [];
    const defaultDisabledAdapter = {
      isPermissionGranted: async () => false,
      requestPermission: async () => false,
      deliver: vi.fn(async () => ({ accepted: false, error: 'NOTIFICATION_UNSUPPORTED' })),
      withdraw: vi.fn(async (tok: string) => {
        withdrawn.push(tok);
      }),
      syncSavedPlanState: vi.fn(async () => {}),
      dispose: () => {},
    };

    let persistedHost: RecallHostState = {
      planPartitionId: 'part_01mori',
      planEpoch: 1, // Even with an older epoch than ledger.authorityEpoch=3, startup MUST retire it!
      enabled: true,
      time: '09:00',
      planVersion: 4,
      nextAtMs: Date.parse('2026-12-31T09:00:00Z'),
      clickToken: {
        token: 'tok_legacy_old_plan_7788',
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        localDate: '2026-12-31',
        planVersion: 4,
        authRev: 0,
      },
    };

    const tickContexts: RecallContext[] = [];
    const controller = createDesktopRecallController({
      isCoreAvailable: () => true,
      isWorkbenchOpen: () => true,
      nowMs: () => Date.parse('2026-12-31T09:05:00Z'),
      getTimeZone: () => 'UTC',
      createToken: () => 'tok_should_not_occupy',
      setTimer: cb => setTimeout(cb, 100_000),
      clearTimer: h => clearTimeout(h),
      core: {
        getRecallHost: async () => persistedHost,
        listRecallPartitions: async () => [
          {
            partitionId: 'part_01mori',
            authorityEpoch: 3,
            displayHandle: 'mori',
            stableAccountId: 'acct_mori_01',
            mode: 'SHARED_SQLITE',
            canManage: true,
            canImport: true,
            canNotify: true,
          },
        ],
        getAuthorityState: async () => makeLedger({ authorityEpoch: 3 }),
        recall: async (req, ctx) => {
          if (req.op === 'tick') {
            tickContexts.push(ctx);
            if (!ctx.permissionGranted) {
              const oldTok = persistedHost.clickToken?.token;
              persistedHost = {
                ...persistedHost,
                planPartitionId: null,
                planEpoch: 0,
                enabled: false,
                nextAtMs: null,
                planVersion: (persistedHost.planVersion ?? 0) + 1,
                clickToken: null,
              };
              return makeSuccessReply(req, '2026-12-31', {
                ...(oldTok ? { withdrawToken: oldTok } : {}),
                plan: {
                  enabled: false,
                  time: '09:00',
                  version: persistedHost.planVersion ?? 5,
                  otherPartition: false,
                  clockError: false,
                },
              });
            }
          }
          return makeSuccessReply(req, '2026-12-31');
        },
      },
      notifications: defaultDisabledAdapter,
      onStateInvalidated: () => {},
      onNavigateFromNotificationClick: () => {},
    });

    // Startup retires old persisted plan and withdraws old click token with 0 notification deliveries
    await controller.start();
    expect(tickContexts).toHaveLength(1);
    expect(tickContexts[0]?.permissionGranted).toBe(false);
    expect(persistedHost.enabled).toBe(false);
    expect(persistedHost.planPartitionId).toBeNull();
    expect(persistedHost.clickToken).toBeNull();
    expect(withdrawn).toContain('tok_legacy_old_plan_7788');
    expect(defaultDisabledAdapter.deliver).not.toHaveBeenCalled();

    // Clicking a lingering old notification token fails closed as expired and clears cached selection
    const staleClick = await controller.handleNotificationClick('tok_legacy_old_plan_7788');
    expect(staleClick).toEqual({
      status: 'expired',
      message: '这条提醒已过期',
      clearCachedSelection: true,
    });

    // Manual Phase 4 recall list reading still works 100%
    const manualList = await controller.runFromWorkbench({
      partitionId: 'part_01mori',
      authorityEpoch: 3,
      querySeq: 1,
      op: 'list',
    });
    expect(manualList.ok).toBe(true);

    controller.dispose();
  });
});
