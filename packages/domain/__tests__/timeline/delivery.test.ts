import { describe, expect, it } from 'vitest';
import {
  createDefaultRecallHostState,
  createDefaultRecallState,
  type AuthorityLedgerRecord,
  type RecallCommandInput,
  type RecallContext,
  type RecallHostState,
  type RecallReplySuccess,
  type RecallRequest,
  type RecallState,
  type StoredTimelineRecord,
} from '@xh/contracts';
import {
  addCivilDays,
  civilDateToEpochDay,
  civilDayDiff,
  computeNextRecallAlarmMs,
  epochDayToCivilDate,
  invalidateRecallHost,
  isValidOpaqueRecallToken,
  resolveLocalCivilClock,
  resolveScheduledInstantForDate,
  runRecallDelivery,
} from '../../timeline/delivery';
import { runRecallCommand } from '@xh/domain/timeline';

const PART_A = 'part_a_mori';
const PART_B = 'part_b_alice';
const ACCT_MORI = '100001';
const ACCT_ALICE = '100002';

function makeLedger(overrides: Partial<AuthorityLedgerRecord> = {}): AuthorityLedgerRecord {
  return {
    partitionId: PART_A,
    displayHandle: '@mori',
    displayName: 'Mori',
    stableAccountId: ACCT_MORI,
    mode: 'EXT_IDB',
    authorityEpoch: 1,
    activeMigrationId: null,
    migrationPhase: 'IDLE',
    footprintState: 'active',
    dailyDigestEnabled: true,
    clearEpoch: 1,
    footprintMutationRev: 0,
    updatedAtMs: Date.UTC(2026, 11, 31, 0, 0, 0),
    ...overrides,
  };
}

function makePastMatchingPost(
  partitionId: string = PART_A,
  ownerAccountId: string = ACCT_MORI,
  publishedDate: string = '2025-12-31',
): StoredTimelineRecord {
  return {
    partitionId,
    postId: '187000000000001',
    authorHandle: partitionId === PART_B ? 'alice' : 'mori',
    authorName: partitionId === PART_B ? 'Alice' : 'Mori',
    authorAccountId: ownerAccountId,
    publishedDate,
    publishedMonth: publishedDate.slice(0, 7),
    publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
    text: '往年今日合成测试原文',
    isExcerpt: false,
    externalLinks: [],
    source: 'official_archive',
    updatedAtMs: Date.UTC(2026, 0, 1, 0, 0, 0),
  };
}

function makeContext(overrides: Partial<RecallContext> = {}): RecallContext {
  return {
    // 2026-12-31 08:00:00 in Asia/Shanghai (UTC+8) = 2026-12-31T00:00:00.000Z
    nowMs: Date.UTC(2026, 11, 31, 0, 0, 0),
    timeZone: 'Asia/Shanghai',
    canManage: true,
    canImport: true,
    canNotify: true,
    permissionGranted: true,
    actorId: 'local_host',
    authRev: 1,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<RecallRequest> = {}): RecallRequest {
  return {
    partitionId: PART_A,
    authorityEpoch: 1,
    querySeq: 1,
    op: 'plan',
    ...overrides,
  };
}

function expectSuccess(reply: RecallCommandInput['request'] extends unknown ? ReturnType<typeof runRecallDelivery>['reply'] : never): RecallReplySuccess {
  expect(reply.ok).toBe(true);
  if (!reply.ok) {
    throw new Error(`Expected RecallReplySuccess, got error: ${reply.error}`);
  }
  return reply;
}

describe('F05 本机提醒时钟计算与投递防重状态机 (delivery)', () => {
  describe('civil calendar & DST clock calculation', () => {
    it('round-trips Gregorian civil dates including leap days and century boundaries', () => {
      for (const iso of ['1970-01-01', '2000-02-29', '2024-02-29', '2026-12-31', '2027-01-01', '2028-02-29']) {
        const epochDay = civilDateToEpochDay(iso);
        expect(epochDay).not.toBeNull();
        expect(epochDayToCivilDate(epochDay!)).toBe(iso);
      }
      expect(civilDateToEpochDay('1970-01-01')).toBe(0);
      expect(civilDateToEpochDay('2027-02-29')).toBeNull();
      expect(civilDayDiff('2028-03-01', '2028-02-28')).toBe(2);
      expect(civilDayDiff('2027-03-01', '2027-02-28')).toBe(1);
      expect(addCivilDays('2026-12-31', 1)).toBe('2027-01-01');
    });

    it('handles DST spring-forward gap by choosing the earliest valid minute on that same day (AC-F05-14)', () => {
      // America/New_York springs forward on 2027-03-14: 01:59 EST (-05:00) -> 03:00 EDT (-04:00) at 07:00Z.
      const skippedTargetMs = resolveScheduledInstantForDate('2027-03-14', '02:30', 'America/New_York');
      expect(skippedTargetMs).toBe(Date.UTC(2027, 2, 14, 7, 0, 0));
      const resolved = resolveLocalCivilClock(skippedTargetMs!, 'America/New_York');
      expect(resolved?.localDate).toBe('2027-03-14');
      expect(resolved?.hour).toBe(3);
      expect(resolved?.minute).toBe(0);

      // Australia/Lord_Howe 30-minute spring-forward on 2027-10-03: 02:00 (+10:30) -> 02:30 (+11:00).
      const lordHoweMs = resolveScheduledInstantForDate('2027-10-03', '02:15', 'Australia/Lord_Howe');
      expect(lordHoweMs).not.toBeNull();
      const lhClock = resolveLocalCivilClock(lordHoweMs!, 'Australia/Lord_Howe');
      expect(lhClock?.localDate).toBe('2027-10-03');
      expect(lhClock?.hour).toBe(2);
      expect(lhClock?.minute).toBe(30);

      // Verify non-24h arithmetic across DST spring-forward day: 2027-03-13 09:00 EST -> 2027-03-14 09:00 EDT is 23 hours!
      const mar13At0900 = resolveScheduledInstantForDate('2027-03-13', '09:00', 'America/New_York')!;
      const mar14At0900 = computeNextRecallAlarmMs({
        nowMs: mar13At0900,
        timeZone: 'America/New_York',
        time: '09:00',
        startTomorrow: true,
      })!;
      expect(mar14At0900 - mar13At0900).toBe(23 * 60 * 60 * 1000);
    });

    it('handles DST fall-back overlap by selecting strictly the first occurrence (AC-F05-14)', () => {
      // America/New_York falls back on 2027-11-07:
      // 1st 01:30 = 01:30 EDT (-04:00) = 05:30Z; 2nd 01:30 = 01:30 EST (-05:00) = 06:30Z.
      const first0130 = resolveScheduledInstantForDate('2027-11-07', '01:30', 'America/New_York');
      expect(first0130).toBe(Date.UTC(2027, 10, 7, 5, 30, 0));

      // Also test 01:55 right before the 02:00->01:00 fallback boundary (05:55Z vs 06:55Z).
      const first0155 = resolveScheduledInstantForDate('2027-11-07', '01:55', 'America/New_York');
      expect(first0155).toBe(Date.UTC(2027, 10, 7, 5, 55, 0));

      // Verify non-24h arithmetic across DST fall-back day: 2027-11-06 09:00 EDT -> 2027-11-07 09:00 EST is 25 hours!
      const nov06At0900 = resolveScheduledInstantForDate('2027-11-06', '09:00', 'America/New_York')!;
      const nov07At0900 = computeNextRecallAlarmMs({
        nowMs: nov06At0900,
        timeZone: 'America/New_York',
        time: '09:00',
        startTomorrow: true,
      })!;
      expect(nov07At0900 - nov06At0900).toBe(25 * 60 * 60 * 1000);

      // Fixed UTC offset & Z syntax parity with service.ts resolveRecallLocalDate
      expect(resolveScheduledInstantForDate('2026-12-31', '09:00', 'UTC+8')).toBe(
        Date.UTC(2026, 11, 31, 1, 0, 0),
      );
      expect(resolveScheduledInstantForDate('2026-12-31', '09:00', 'UTC-5')).toBe(
        Date.UTC(2026, 11, 31, 14, 0, 0),
      );
      expect(resolveScheduledInstantForDate('2026-12-31', '09:00', 'Z')).toBe(
        Date.UTC(2026, 11, 31, 9, 0, 0),
      );
    });
  });

  describe('fail-closed gates: before first plan, missing/revoked permissions, freeze, epoch', () => {
    it('fails closed before the first plan exists without writing ghost host state (AC-F05-13)', () => {
      const ledger = makeLedger();
      const state = createDefaultRecallState(ACCT_MORI);
      const posts = [makePastMatchingPost()];
      const context = makeContext({ nowMs: Date.UTC(2026, 11, 31, 2, 0, 0), token: 'tok_unused' });

      const planRes = runRecallDelivery(
        { request: makeRequest({ op: 'plan' }), ledger, posts, context },
        state,
        '2026-12-31',
        true,
      );
      const planReply = expectSuccess(planRes.reply);
      expect(planReply.plan).toEqual({
        enabled: false,
        time: '09:00',
        version: 0,
        otherPartition: false,
        clockError: false,
      });
      expect(planRes.host).toBeUndefined();

      const tickRes = runRecallDelivery(
        { request: makeRequest({ op: 'tick' }), ledger, posts, context },
        state,
        '2026-12-31',
        true,
      );
      const tickReply = expectSuccess(tickRes.reply);
      expect(tickReply.notifyToken).toBeUndefined();
      expect(tickRes.state).toBeUndefined();
      expect(tickRes.host).toBeUndefined();

      const verifyRes = runRecallDelivery(
        { request: makeRequest({ op: 'verify', token: 'tok_unused' }), ledger, posts, context },
        state,
        '2026-12-31',
        true,
      );
      expect(verifyRes.reply.ok).toBe(false);

      const settleRes = runRecallDelivery(
        {
          request: makeRequest({ op: 'settle', token: 'tok_unused', outcome: 'accepted' }),
          ledger,
          posts,
          context,
        },
        state,
        '2026-12-31',
        true,
      );
      expect(settleRes.reply.ok).toBe(false);

      const clickRes = runRecallDelivery(
        { request: makeRequest({ op: 'click', token: 'tok_unused' }), ledger, posts, context },
        state,
        '2026-12-31',
        true,
      );
      expect(clickRes.reply).toEqual({
        ok: false,
        code: 'STALE_CONTEXT',
        error: '这条提醒已过期',
      });
    });

    it('fails closed when canNotify is false, permissionGranted is denied/revoked, or partition is frozen/old-epoch (AC-F05-13, AC-F05-15)', () => {
      const ledger = makeLedger();
      const state = createDefaultRecallState(ACCT_MORI);
      const posts = [makePastMatchingPost()];

      // Non-delivery caller (canNotify = false)
      const forbiddenRes = runRecallDelivery(
        {
          request: makeRequest({ op: 'plan' }),
          ledger,
          posts,
          context: makeContext({ canNotify: false }),
        },
        state,
        '2026-12-31',
        true,
      );
      expect(forbiddenRes.reply.ok).toBe(false);

      // Enabling without OS permission fails closed
      const deniedSchedule = runRecallDelivery(
        {
          request: makeRequest({ op: 'schedule', planVersion: 0, enabled: true, time: '09:00' }),
          ledger,
          posts,
          context: makeContext({ permissionGranted: false }),
        },
        state,
        '2026-12-31',
        true,
      );
      expect(deniedSchedule.reply).toEqual({
        ok: false,
        code: 'PERMISSION_DENIED',
        error: '通知未开启，仍可在工作台查看',
      });

      // Enable with valid permission at 08:00, occupy at 09:00, then revoke OS permission
      const enabledRes = runRecallDelivery(
        {
          request: makeRequest({ op: 'schedule', planVersion: 0, enabled: true, time: '09:00' }),
          ledger,
          posts,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 0, 0), permissionGranted: true }),
        },
        state,
        '2026-12-31',
        true,
      );
      const hostAfterEnable = enabledRes.host!;
      expect(hostAfterEnable.enabled).toBe(true);

      const tickRes = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts,
          host: hostAfterEnable,
          context: makeContext({
            nowMs: Date.UTC(2026, 11, 31, 1, 0, 0),
            permissionGranted: true,
            token: 'tok_revoke_01',
          }),
        },
        state,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(tickRes.reply).notifyToken).toBe('tok_revoke_01');

      // OS permission revoked right before verify -> cancels delivering, retires plan, returns withdrawToken
      const revokedVerify = runRecallDelivery(
        {
          request: makeRequest({ op: 'verify', token: 'tok_revoke_01' }),
          ledger,
          posts,
          host: tickRes.host,
          context: makeContext({
            nowMs: Date.UTC(2026, 11, 31, 1, 0, 1),
            permissionGranted: false,
          }),
        },
        tickRes.state!,
        '2026-12-31',
        true,
      );
      const verifyReply = expectSuccess(revokedVerify.reply);
      expect(verifyReply.notifyToken).toBeUndefined();
      expect(verifyReply.withdrawToken).toBe('tok_revoke_01');
      expect(verifyReply.plan?.enabled).toBe(false);
      expect(revokedVerify.host?.enabled).toBe(false);
      expect(revokedVerify.host?.occupiedDay).toBe('2026-12-31');

      // Migration freeze blocks delivery
      const frozenRes = runRecallDelivery(
        {
          request: makeRequest({ op: 'plan' }),
          ledger: makeLedger({ migrationPhase: 'FWD_COPY_VERIFY' }),
          posts,
          host: hostAfterEnable,
          context: makeContext(),
        },
        state,
        '2026-12-31',
        true,
      );
      expect(frozenRes.reply).toEqual({
        ok: false,
        code: 'MIGRATION_FROZEN',
        error: '资料迁移中，回顾已暂停',
      });

      // Old host plan bound to old epoch (e.g. epoch 1 -> migrated away -> reverse-migrated to epoch 3) never auto-resumes
      const oldEpochPlanCheck = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick', authorityEpoch: 3 }),
          ledger: makeLedger({ authorityEpoch: 3 }),
          posts,
          host: hostAfterEnable, // bound to planEpoch: 1
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 0), token: 'tok_epoch3' }),
        },
        state,
        '2026-12-31',
        true,
      );
      const oldEpochReply = expectSuccess(oldEpochPlanCheck.reply);
      expect(oldEpochReply.notifyToken).toBeUndefined();
      expect(oldEpochReply.plan?.enabled).toBe(false);
      expect(oldEpochPlanCheck.host?.enabled).toBe(false);
    });
  });

  describe('QUALITY-AND-RELEASE.md §5.1 5-case delivery timing, sleep catch-up, and empty-day memoization', () => {
    function armMorningPlan(state: RecallState): RecallHostState {
      const res = runRecallDelivery(
        {
          request: makeRequest({ op: 'schedule', planVersion: 0, enabled: true, time: '09:00' }),
          ledger: makeLedger(),
          posts: [makePastMatchingPost()],
          context: makeContext({ nowMs: Date.UTC(2026, 11, 30, 12, 0, 0) }), // 2026-12-30 20:00 CST
        },
        state,
        '2026-12-30',
        true,
      );
      expectSuccess(res.reply);
      return res.host!;
    }

    it('matches expected 0, 1, 1, 1, 0 system calls across 08:59 seen, summary-only, 09:00 duplicate wakeups, 11:00 same-day resume, and next-day 08:00 resume (AC-F05-11, AC-F05-14)', () => {
      const ledger = makeLedger();
      const posts = [makePastMatchingPost()];

      // 1) 08:59 already opened & viewed (eligible = false at 09:00) -> 0 calls
      {
        const seenState = { ...createDefaultRecallState(ACCT_MORI), lastSeenDate: '2026-12-31' };
        const host = armMorningPlan(seenState);
        const at0900 = runRecallDelivery(
          {
            request: makeRequest({ op: 'tick' }),
            ledger,
            posts,
            host,
            context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 0), token: 'tok_c1' }),
          },
          seenState,
          '2026-12-31',
          false,
        );
        expect(expectSuccess(at0900.reply).notifyToken).toBeUndefined();
        expect(at0900.host?.occupiedDay).toBeNull();
        expect(at0900.host?.lastCheckedDay).toBe('2026-12-31');
      }

      // 2) 08:59 only summary fetched (still unseen -> eligible = true at 09:00) -> 0 at 08:59, 1 at 09:00
      {
        const state = createDefaultRecallState(ACCT_MORI);
        const host = armMorningPlan(state);
        const at0859 = runRecallDelivery(
          {
            request: makeRequest({ op: 'tick' }),
            ledger,
            posts,
            host,
            context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 59, 0), token: 'tok_early' }),
          },
          state,
          '2026-12-31',
          true,
        );
        expect(expectSuccess(at0859.reply).notifyToken).toBeUndefined();

        const at0900 = runRecallDelivery(
          {
            request: makeRequest({ op: 'tick' }),
            ledger,
            posts,
            host: at0859.host ?? host,
            context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 0), token: 'tok_c2' }),
          },
          state,
          '2026-12-31',
          true,
        );
        expect(expectSuccess(at0900.reply).notifyToken).toBe('tok_c2');
      }

      // 3) 09:00 duplicate wakeups -> total 1 call
      {
        const state = createDefaultRecallState(ACCT_MORI);
        const host = armMorningPlan(state);
        const first = runRecallDelivery(
          {
            request: makeRequest({ op: 'tick' }),
            ledger,
            posts,
            host,
            context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 0), token: 'tok_dup_1' }),
          },
          state,
          '2026-12-31',
          true,
        );
        expect(expectSuccess(first.reply).notifyToken).toBe('tok_dup_1');

        const second = runRecallDelivery(
          {
            request: makeRequest({ op: 'tick' }),
            ledger,
            posts,
            host: first.host,
            context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 5), token: 'tok_dup_2' }),
          },
          first.state!,
          '2026-12-31',
          true,
        );
        expect(expectSuccess(second.reply).notifyToken).toBeUndefined();
      }

      // 4) 11:00 same-day resume after sleep across 09:00 -> 1 catch-up call
      {
        const state = createDefaultRecallState(ACCT_MORI);
        const host = armMorningPlan(state);
        const wake1100 = runRecallDelivery(
          {
            request: makeRequest({ op: 'tick' }),
            ledger,
            posts,
            host,
            context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 3, 0, 0), token: 'tok_wake_11' }),
          },
          state,
          '2026-12-31',
          true,
        );
        expect(expectSuccess(wake1100.reply).notifyToken).toBe('tok_wake_11');
        expect(wake1100.state?.occupiedDay).toBe('2026-12-31');
      }

      // 5) Next day 08:00 resume after sleeping through all of 2026-12-31 -> 0 calls (no yesterday backfill)
      {
        const state = createDefaultRecallState(ACCT_MORI);
        const host = armMorningPlan(state);
        const nextDay0800 = runRecallDelivery(
          {
            request: makeRequest({ op: 'tick' }),
            ledger,
            posts: [],
            host,
            context: makeContext({ nowMs: Date.UTC(2027, 0, 1, 0, 0, 0), token: 'tok_next_08' }),
          },
          state,
          '2027-01-01',
          false,
        );
        const reply = expectSuccess(nextDay0800.reply);
        expect(reply.notifyToken).toBeUndefined();
        expect(reply.plan?.nextAtMs).toBe(Date.UTC(2027, 0, 1, 1, 0, 0));
      }
    });

    it('does not fire today when enabled after today target time has already passed, nor after an empty check at target time followed by late import/time change (AC-F05-14)', () => {
      const ledger = makeLedger();
      const state = createDefaultRecallState(ACCT_MORI);
      const posts = [makePastMatchingPost()];

      // Enabled "09:00" at 10:00 today -> starts tomorrow; restart at 11:00 today makes 0 calls!
      const enabledLate = runRecallDelivery(
        {
          request: makeRequest({ op: 'schedule', planVersion: 0, enabled: true, time: '09:00' }),
          ledger,
          posts,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 2, 0, 0) }), // 10:00 CST
        },
        state,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(enabledLate.reply).plan?.nextAtMs).toBe(Date.UTC(2027, 0, 1, 1, 0, 0));

      const restart1100 = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts,
          host: enabledLate.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 3, 0, 0), token: 'tok_should_not_fire' }),
        },
        state,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(restart1100.reply).notifyToken).toBeUndefined();

      // Empty match at 09:00 -> sets lastCheckedDay = '2026-12-31'; late import + edit time to 10:30 still makes 0 calls today
      const host = armMorningPlan(state);
      const emptyAt0900 = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts: [],
          host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 0), token: 'tok_empty' }),
        },
        state,
        '2026-12-31',
        false,
      );
      expect(emptyAt0900.host?.lastCheckedDay).toBe('2026-12-31');

      const reschedule1030 = runRecallDelivery(
        {
          request: makeRequest({
            op: 'schedule',
            planVersion: emptyAt0900.host!.planVersion!,
            enabled: true,
            time: '10:30',
          }),
          ledger,
          posts,
          host: emptyAt0900.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 30, 0) }), // 09:30 CST
        },
        state,
        '2026-12-31',
        true,
      );
      // Next alarm is tomorrow 10:30 CST, and ticking at 10:30 CST today does not push
      expect(expectSuccess(reschedule1030.reply).plan?.nextAtMs).toBe(Date.UTC(2027, 0, 1, 2, 30, 0));

      const tickAt1030AfterLateImport = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts,
          host: reschedule1030.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 2, 30, 0), token: 'tok_late_import' }),
        },
        state,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(tickAt1030AfterLateImport.reply).notifyToken).toBeUndefined();
    });
  });

  describe('version invalidation, single-host partition switching, and cross-migration quota', () => {
    it('enforces planVersion, requires confirmSwitch when another partition is active, and preserves host daily quota across partition switch and failures (AC-F05-14, AC-F05-15)', () => {
      const ledgerA = makeLedger({ partitionId: PART_A, displayHandle: '@mori', stableAccountId: ACCT_MORI });
      const ledgerB = makeLedger({ partitionId: PART_B, displayHandle: '@alice', stableAccountId: ACCT_ALICE });
      const stateA = createDefaultRecallState(ACCT_MORI);
      const stateB = createDefaultRecallState(ACCT_ALICE);
      const postsA = [makePastMatchingPost(PART_A, ACCT_MORI)];
      const postsB = [makePastMatchingPost(PART_B, ACCT_ALICE)];

      // Enable Partition A at 09:00 (version 0 -> 1)
      const enableA = runRecallDelivery(
        {
          request: makeRequest({ partitionId: PART_A, op: 'schedule', planVersion: 0, enabled: true, time: '09:00' }),
          ledger: ledgerA,
          posts: postsA,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 0, 0) }),
        },
        stateA,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(enableA.reply).plan?.version).toBe(1);

      // Stale panel with planVersion: 0 is rejected
      const staleEdit = runRecallDelivery(
        {
          request: makeRequest({ partitionId: PART_A, op: 'schedule', planVersion: 0, enabled: true, time: '10:00' }),
          ledger: ledgerA,
          posts: postsA,
          host: enableA.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 5, 0) }),
        },
        stateA,
        '2026-12-31',
        true,
      );
      expect(staleEdit.reply).toEqual({
        ok: false,
        code: 'PLAN_VERSION_CONFLICT',
        error: '提醒计划已更新，请确认最新设置后重试',
      });

      // Partition A ticks at 09:00 and settles as failed -> quota for 2026-12-31 is still consumed!
      const tickA = runRecallDelivery(
        {
          request: makeRequest({ partitionId: PART_A, op: 'tick' }),
          ledger: ledgerA,
          posts: postsA,
          host: enableA.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 0), token: 'tok_a_1' }),
        },
        stateA,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(tickA.reply).notifyToken).toBe('tok_a_1');

      const failSettleA = runRecallDelivery(
        {
          request: makeRequest({ partitionId: PART_A, op: 'settle', token: 'tok_a_1', outcome: 'failed' }),
          ledger: ledgerA,
          posts: postsA,
          host: tickA.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 2) }),
        },
        tickA.state!,
        '2026-12-31',
        true,
      );
      expect(failSettleA.host?.delivery?.state).toBe('failed');
      expect(failSettleA.host?.clickToken).toBeNull();

      // Partition B inspects plan -> sees otherPartition: true, enabled: false
      const planB = runRecallDelivery(
        {
          request: makeRequest({ partitionId: PART_B, op: 'plan' }),
          ledger: ledgerB,
          posts: postsB,
          host: failSettleA.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 30, 0) }),
        },
        stateB,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(planB.reply).plan).toEqual({
        enabled: false,
        time: '09:00',
        version: 1,
        otherPartition: true,
        clockError: false,
      });

      // Partition B tries to enable without confirmSwitch -> rejected
      const switchNoConfirm = runRecallDelivery(
        {
          request: makeRequest({
            partitionId: PART_B,
            op: 'schedule',
            planVersion: 1,
            enabled: true,
            time: '10:30',
          }),
          ledger: ledgerB,
          posts: postsB,
          host: failSettleA.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 30, 0) }),
        },
        stateB,
        '2026-12-31',
        true,
      );
      expect(switchNoConfirm.reply).toEqual({
        ok: false,
        code: 'CONFIRM_SWITCH_REQUIRED',
        error: '改为提醒当前账号？原账号仍可手动回顾。',
      });

      // Partition B confirms switch at 09:30 for 10:30 -> succeeds, but host.occupiedDay is already 2026-12-31 so 10:30 today will NOT double-fire!
      const switchConfirmed = runRecallDelivery(
        {
          request: makeRequest({
            partitionId: PART_B,
            op: 'schedule',
            planVersion: 1,
            enabled: true,
            time: '10:30',
            confirmSwitch: true,
          }),
          ledger: ledgerB,
          posts: postsB,
          host: failSettleA.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 30, 0) }),
        },
        stateB,
        '2026-12-31',
        true,
      );
      const switchReply = expectSuccess(switchConfirmed.reply);
      expect(switchReply.plan?.enabled).toBe(true);
      expect(switchReply.plan?.otherPartition).toBe(false);
      expect(switchReply.plan?.version).toBe(2);
      expect(switchReply.plan?.nextAtMs).toBe(Date.UTC(2027, 0, 1, 2, 30, 0));

      const tickBAt1030 = runRecallDelivery(
        {
          request: makeRequest({ partitionId: PART_B, op: 'tick' }),
          ledger: ledgerB,
          posts: postsB,
          host: switchConfirmed.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 2, 30, 0), token: 'tok_b_blocked' }),
        },
        stateB,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(tickBAt1030.reply).notifyToken).toBeUndefined();

      // Cross-migration: Partition A (with stateA.occupiedDay = '2026-12-31') migrated to fresh desktop host (host.occupiedDay = null) -> 0 calls on same day!
      const desktopLedgerA = makeLedger({ partitionId: PART_A, mode: 'SHARED_SQLITE', authorityEpoch: 2 });
      const enableDesktopA = runRecallDelivery(
        {
          request: makeRequest({
            partitionId: PART_A,
            authorityEpoch: 2,
            op: 'schedule',
            planVersion: 0,
            enabled: true,
            time: '11:00',
          }),
          ledger: desktopLedgerA,
          posts: postsA,
          host: createDefaultRecallHostState(),
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 2, 0, 0) }),
        },
        tickA.state!, // carries occupiedDay: '2026-12-31'
        '2026-12-31',
        true,
      );
      const tickDesktopA = runRecallDelivery(
        {
          request: makeRequest({ partitionId: PART_A, authorityEpoch: 2, op: 'tick' }),
          ledger: desktopLedgerA,
          posts: postsA,
          host: enableDesktopA.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 3, 0, 0), token: 'tok_desk_dup' }),
        },
        tickA.state!,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(tickDesktopA.reply).notifyToken).toBeUndefined();
    });
  });

  describe('clock anomaly pause (>= 3 days) and explicit clock correction vs 1-2 day rollback', () => {
    it('blocks 1-2 day rollback without raising clockError and rejects abusing correctClock on normal rollback (AC-F05-14)', () => {
      const ledger = makeLedger();
      const state: RecallState = {
        ...createDefaultRecallState(ACCT_MORI),
        occupiedDay: '2027-01-03', // 2 days ahead of 2027-01-01 (< 3 threshold)
      };
      const host: RecallHostState = {
        ...createDefaultRecallHostState(),
        planPartitionId: PART_A,
        planEpoch: 1,
        enabled: true,
        time: '09:00',
        planVersion: 1,
        occupiedDay: '2027-01-03',
      };
      const posts = [makePastMatchingPost(PART_A, ACCT_MORI, '2025-01-01')];

      const planRes = runRecallDelivery(
        {
          request: makeRequest({ op: 'plan' }),
          ledger,
          posts,
          host,
          context: makeContext({ nowMs: Date.UTC(2027, 0, 1, 0, 0, 0) }),
        },
        state,
        '2027-01-01',
        true,
      );
      expect(expectSuccess(planRes.reply).plan?.clockError).toBe(false);

      const tickRes = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts,
          host,
          context: makeContext({ nowMs: Date.UTC(2027, 0, 1, 1, 0, 0), token: 'tok_rb2' }),
        },
        state,
        '2027-01-01',
        true,
      );
      expect(expectSuccess(tickRes.reply).notifyToken).toBeUndefined();

      const abuseCorrect = runRecallDelivery(
        {
          request: makeRequest({ op: 'schedule', planVersion: 1, correctClock: true }),
          ledger,
          posts,
          host,
          context: makeContext({ nowMs: Date.UTC(2027, 0, 1, 1, 0, 0) }),
        },
        state,
        '2027-01-01',
        true,
      );
      expect(abuseCorrect.reply).toEqual({
        ok: false,
        code: 'CLOCK_CORRECTION_NOT_NEEDED',
        error: '当前提醒日期无需校正',
      });
    });

    it('pauses delivery on >= 3 days future markers, corrects only abnormal future markers on confirm, sends 0 today, and resumes tomorrow (AC-F05-14)', () => {
      const ledger = makeLedger();
      const state: RecallState = {
        ...createDefaultRecallState(ACCT_MORI),
        recallRev: 5,
        occupiedDay: '2027-07-01', // +181 days future anomaly
      };
      const host: RecallHostState = {
        ...createDefaultRecallHostState(),
        planPartitionId: PART_A,
        planEpoch: 1,
        enabled: true,
        time: '09:00',
        planVersion: 2,
        occupiedDay: '2027-07-01',
        lastCheckedDay: '2026-12-20', // past marker must NOT be rewritten to today
        clickToken: {
          token: 'tok_future_stale',
          partitionId: PART_A,
          authorityEpoch: 1,
          localDate: '2027-07-01',
          planVersion: 2,
          authRev: 1,
        },
      };
      const posts = [
        makePastMatchingPost(PART_A, ACCT_MORI, '2025-01-01'),
        makePastMatchingPost(PART_A, ACCT_MORI, '2025-01-02'),
      ];

      // Clock rolled back to 2027-01-01 08:00 CST -> clockError: true, paused (nextAtMs undefined), 0 calls at 09:00
      const pausedPlan = runRecallDelivery(
        {
          request: makeRequest({ op: 'plan' }),
          ledger,
          posts,
          host,
          context: makeContext({ nowMs: Date.UTC(2027, 0, 1, 0, 0, 0) }),
        },
        state,
        '2027-01-01',
        true,
      );
      const pausedReply = expectSuccess(pausedPlan.reply);
      expect(pausedReply.plan?.clockError).toBe(true);
      expect(pausedReply.plan?.nextAtMs).toBeUndefined();

      const pausedTick = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts,
          host,
          context: makeContext({ nowMs: Date.UTC(2027, 0, 1, 1, 0, 0), token: 'tok_paused' }),
        },
        state,
        '2027-01-01',
        true,
      );
      expect(expectSuccess(pausedTick.reply).notifyToken).toBeUndefined();

      // User confirms clock correction at 08:30 CST (BEFORE 09:00!)
      const corrected = runRecallDelivery(
        {
          request: makeRequest({ op: 'schedule', planVersion: 2, correctClock: true }),
          ledger,
          posts,
          host,
          context: makeContext({ nowMs: Date.UTC(2027, 0, 1, 0, 30, 0) }),
        },
        state,
        '2027-01-01',
        true,
      );
      const correctedReply = expectSuccess(corrected.reply);
      expect(correctedReply.plan?.clockError).toBe(false);
      expect(correctedReply.plan?.version).toBe(3);
      // Earliest recovery is tomorrow (2027-01-02 09:00 CST = 2027-01-02T01:00:00Z)
      expect(correctedReply.plan?.nextAtMs).toBe(Date.UTC(2027, 0, 2, 1, 0, 0));
      expect(corrected.host?.occupiedDay).toBe('2027-01-01');
      expect(corrected.host?.lastCheckedDay).toBe('2026-12-20'); // past marker preserved!
      expect(corrected.state?.occupiedDay).toBe('2027-01-01');
      expect(corrected.state?.recallRev).toBe(6);

      // Today at 09:00 CST -> 0 calls
      const today0900 = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts,
          host: corrected.host,
          context: makeContext({ nowMs: Date.UTC(2027, 0, 1, 1, 0, 0), token: 'tok_today_zero' }),
        },
        corrected.state!,
        '2027-01-01',
        true,
      );
      expect(expectSuccess(today0900.reply).notifyToken).toBeUndefined();

      // Tomorrow (2027-01-02 09:00 CST) -> resumes and sends 1 notification!
      const tomorrow0900 = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts,
          host: corrected.host,
          context: makeContext({ nowMs: Date.UTC(2027, 0, 2, 1, 0, 0), token: 'tok_tomorrow_ok' }),
        },
        corrected.state!,
        '2027-01-02',
        true,
      );
      expect(expectSuccess(tomorrow0900.reply).notifyToken).toBe('tok_tomorrow_ok');
    });
  });

  describe('delivering -> verify -> settle crash recovery, out-of-band invalidation, and click privacy', () => {
    it('supports full tick -> verify -> settle -> repeatable same-day click -> seen invalidation & cross-day cleanup (AC-F05-16, AC-F05-17)', () => {
      expect(isValidOpaqueRecallToken('tok_random_987')).toBe(true);
      expect(isValidOpaqueRecallToken('bad token')).toBe(false);

      const ledger = makeLedger();
      const state = createDefaultRecallState(ACCT_MORI);
      const posts = [makePastMatchingPost()];

      const enabled = runRecallDelivery(
        {
          request: makeRequest({ op: 'schedule', planVersion: 0, enabled: true, time: '09:00' }),
          ledger,
          posts,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 0, 0) }),
        },
        state,
        '2026-12-31',
        true,
      );

      // 1) tick occupies and transitions to delivering
      const ticked = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts,
          host: enabled.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 0), token: 'tok_live_01' }),
        },
        state,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(ticked.reply).notifyToken).toBe('tok_live_01');
      expect(ticked.host?.delivery?.state).toBe('delivering');

      // Simulate crash right after tick (in delivering, before settle): restart runs tick again -> 0 repeat popups, stays delivering!
      const crashRestartTick = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts,
          host: ticked.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 2, 0), token: 'tok_after_crash' }),
        },
        ticked.state!,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(crashRestartTick.reply).notifyToken).toBeUndefined();
      expect((crashRestartTick.host ?? ticked.host)?.delivery?.state).toBe('delivering');

      // 2) verify right before OS notification API call
      const verified = runRecallDelivery(
        {
          request: makeRequest({ op: 'verify', token: 'tok_live_01' }),
          ledger,
          posts,
          host: ticked.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 1) }),
        },
        ticked.state!,
        '2026-12-31',
        true,
      );
      expect(expectSuccess(verified.reply).notifyToken).toBe('tok_live_01');

      // 3) settle(accepted) after OS notification API succeeds
      const settled = runRecallDelivery(
        {
          request: makeRequest({ op: 'settle', token: 'tok_live_01', outcome: 'accepted' }),
          ledger,
          posts,
          host: ticked.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 2) }),
        },
        ticked.state!,
        '2026-12-31',
        true,
      );
      expect(settled.host?.delivery?.state).toBe('accepted');
      expect(settled.host?.clickToken?.token).toBe('tok_live_01');

      // 4) Valid click succeeds, does NOT mark seen, and remains valid if SW restarts and user clicks again before viewing
      const click1 = runRecallDelivery(
        {
          request: makeRequest({ op: 'click', token: 'tok_live_01' }),
          ledger,
          posts,
          host: settled.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 5, 0) }),
        },
        ticked.state!,
        '2026-12-31',
        true,
      );
      const click1Reply = expectSuccess(click1.reply);
      expect(click1Reply.seen).toBe(false);
      expect(click1.state).toBeUndefined();

      const click2AfterSwRestart = runRecallDelivery(
        {
          request: makeRequest({ op: 'click', token: 'tok_live_01' }),
          ledger,
          posts,
          host: JSON.parse(JSON.stringify(settled.host)) as RecallHostState,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 10, 0) }),
        },
        ticked.state!,
        '2026-12-31',
        true,
      );
      expectSuccess(click2AfterSwRestart.reply);

      // Wrong partition / wrong authRev click rejects with account selection message and zero counts/posts
      const wrongAccountClick = runRecallDelivery(
        {
          request: makeRequest({ partitionId: PART_B, op: 'click', token: 'tok_live_01' }),
          ledger: makeLedger({ partitionId: PART_B }),
          posts,
          host: settled.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 11, 0) }),
        },
        ticked.state!,
        '2026-12-31',
        true,
      );
      expect(wrongAccountClick.reply).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        error: '请重新选择有权查看的本机账号',
      });

      const wrongAuthRevClick = runRecallDelivery(
        {
          request: makeRequest({ op: 'click', token: 'tok_live_01' }),
          ledger,
          posts,
          host: settled.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 11, 0), authRev: 2 }),
        },
        ticked.state!,
        '2026-12-31',
        true,
      );
      expect(wrongAuthRevClick.reply).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        error: '请重新选择有权查看的本机账号',
      });

      // All items hidden / already seen (eligible = false) -> rejects with expired message without revealing hidden counts
      const allHiddenClick = runRecallDelivery(
        {
          request: makeRequest({ op: 'click', token: 'tok_live_01' }),
          ledger,
          posts,
          host: settled.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 12, 0) }),
        },
        ticked.state!,
        '2026-12-31',
        false,
      );
      expect(allHiddenClick.reply).toEqual({
        ok: false,
        code: 'STALE_CONTEXT',
        error: '这条提醒已过期',
      });

      // Cross-day click on 2027-01-01 -> expired, and cross-day plan/tick cleans clickToken & delivery while keeping occupiedDay
      const nextDayClick = runRecallDelivery(
        {
          request: makeRequest({ op: 'click', token: 'tok_live_01' }),
          ledger,
          posts,
          host: settled.host,
          context: makeContext({ nowMs: Date.UTC(2027, 0, 1, 0, 1, 0) }),
        },
        ticked.state!,
        '2027-01-01',
        true,
      );
      expect(nextDayClick.reply).toEqual({
        ok: false,
        code: 'STALE_CONTEXT',
        error: '这条提醒已过期',
      });

      const nextDayPlan = runRecallDelivery(
        {
          request: makeRequest({ op: 'plan' }),
          ledger,
          posts,
          host: settled.host,
          context: makeContext({ nowMs: Date.UTC(2027, 0, 1, 0, 1, 0) }),
        },
        ticked.state!,
        '2027-01-01',
        true,
      );
      expect(nextDayPlan.host?.clickToken).toBeNull();
      expect(nextDayPlan.host?.delivery).toBeNull();
      expect(nextDayPlan.host?.occupiedDay).toBe('2026-12-31');
    });

    it('cancels in-flight verify when eligible becomes false and supports invalidateRecallHost(disable=false / disable=true)', () => {
      const ledger = makeLedger();
      const state = createDefaultRecallState(ACCT_MORI);
      const posts = [makePastMatchingPost()];

      const enabled = runRecallDelivery(
        {
          request: makeRequest({ op: 'schedule', planVersion: 0, enabled: true, time: '09:00' }),
          ledger,
          posts,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 0, 0) }),
        },
        state,
        '2026-12-31',
        true,
      );
      const ticked = runRecallDelivery(
        {
          request: makeRequest({ op: 'tick' }),
          ledger,
          posts,
          host: enabled.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 0), token: 'tok_cancel_01' }),
        },
        state,
        '2026-12-31',
        true,
      );

      // User hid last post right before verify (eligible = false) -> verify cancels delivery without notifyToken and emits withdrawToken
      const cancelledVerify = runRecallDelivery(
        {
          request: makeRequest({ op: 'verify', token: 'tok_cancel_01' }),
          ledger,
          posts,
          host: ticked.host,
          context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 1) }),
        },
        ticked.state!,
        '2026-12-31',
        false,
      );
      const cancelReply = expectSuccess(cancelledVerify.reply);
      expect(cancelReply.notifyToken).toBeUndefined();
      expect(cancelReply.withdrawToken).toBe('tok_cancel_01');
      expect(cancelledVerify.host?.delivery).toBeNull();
      expect(cancelledVerify.host?.clickToken).toBeNull();
      expect(cancelledVerify.host?.enabled).toBe(true); // plan still active for tomorrow
      expect(cancelledVerify.host?.occupiedDay).toBe('2026-12-31'); // quota NOT refunded

      // invalidateRecallHost on unrelated partition leaves host untouched
      expect(invalidateRecallHost(ticked.host, PART_B, true)).toBe(ticked.host);

      // invalidateRecallHost(disable=false) keeps plan enabled & planVersion unchanged, clears clickToken/delivering, sets pendingWithdrawToken
      const tokenOnlyInvalidated = invalidateRecallHost(ticked.host, PART_A, false)!;
      expect(tokenOnlyInvalidated.enabled).toBe(true);
      expect(tokenOnlyInvalidated.planPartitionId).toBe(PART_A);
      expect(tokenOnlyInvalidated.planVersion).toBe(ticked.host!.planVersion);
      expect(tokenOnlyInvalidated.clickToken).toBeNull();
      expect(tokenOnlyInvalidated.delivery).toBeNull();
      expect(tokenOnlyInvalidated.pendingWithdrawToken).toBe('tok_cancel_01');

      // invalidateRecallHost(disable=true) stops plan, bumps planVersion, preserves occupiedDay
      const planDisabled = invalidateRecallHost(ticked.host, PART_A, true)!;
      expect(planDisabled.enabled).toBe(false);
      expect(planDisabled.planPartitionId).toBeNull();
      expect(planDisabled.planVersion).toBe(ticked.host!.planVersion! + 1);
      expect(planDisabled.occupiedDay).toBe('2026-12-31');
      expect(planDisabled.pendingWithdrawToken).toBe('tok_cancel_01');
    });

    it('integrates end-to-end with runRecallCommand across schedule -> tick -> settle -> click -> update(seen) -> update(disable)', () => {
      let state = createDefaultRecallState(ACCT_MORI);
      let host: RecallHostState | undefined;
      const posts = [makePastMatchingPost(PART_A, ACCT_MORI, '2024-12-31')];
      const ledgerFor = (s: RecallState): AuthorityLedgerRecord => ({
        ...makeLedger({ partitionId: PART_A }),
        recall: s,
      });

      const sched = runRecallCommand({
        request: makeRequest({ op: 'schedule', planVersion: 0, enabled: true, time: '09:00' }),
        ledger: ledgerFor(state),
        posts,
        host,
        context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 0, 0, 0) }),
      });
      expectSuccess(sched.reply);
      host = sched.host;

      const tick = runRecallCommand({
        request: makeRequest({ op: 'tick' }),
        ledger: ledgerFor(state),
        posts,
        host,
        context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 0), token: 'tok_cmd_01' }),
      });
      expect(expectSuccess(tick.reply).notifyToken).toBe('tok_cmd_01');
      state = tick.state!;
      host = tick.host;

      const settle = runRecallCommand({
        request: makeRequest({ op: 'settle', token: 'tok_cmd_01', outcome: 'accepted' }),
        ledger: ledgerFor(state),
        posts,
        host,
        context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 0, 1) }),
      });
      expectSuccess(settle.reply);
      host = settle.host;

      const clickOk = runRecallCommand({
        request: makeRequest({ op: 'click', token: 'tok_cmd_01' }),
        ledger: ledgerFor(state),
        posts,
        host,
        context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 5, 0) }),
      });
      expect(expectSuccess(clickOk.reply).yearCount).toBe(1);

      // Foreground viewing marks seen -> withdraws active token while keeping tomorrow's schedule enabled
      const markSeen = runRecallCommand({
        request: makeRequest({
          op: 'update',
          action: 'seen',
          localDate: '2026-12-31',
          expectedRev: state.recallRev,
          mutationId: 'mut_seen_20261231',
        }),
        ledger: ledgerFor(state),
        posts,
        host,
        context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 6, 0) }),
      });
      const seenReply = expectSuccess(markSeen.reply);
      expect(seenReply.seen).toBe(true);
      expect(seenReply.withdrawToken).toBe('tok_cmd_01');
      state = markSeen.state!;
      host = markSeen.host;
      expect(host?.enabled).toBe(true);
      expect(host?.clickToken).toBeNull();

      // Clicking the already-seen notification now fails closed as expired
      const clickAfterSeen = runRecallCommand({
        request: makeRequest({ op: 'click', token: 'tok_cmd_01' }),
        ledger: ledgerFor(state),
        posts,
        host,
        context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 7, 0) }),
      });
      expect(clickAfterSeen.reply.ok).toBe(false);

      // Disabling recall stops the host reminder plan
      const disableRecall = runRecallCommand({
        request: makeRequest({
          op: 'update',
          action: 'disable',
          expectedRev: state.recallRev,
          mutationId: 'mut_disable_recall',
        }),
        ledger: ledgerFor(state),
        posts,
        host,
        context: makeContext({ nowMs: Date.UTC(2026, 11, 31, 1, 8, 0) }),
      });
      expectSuccess(disableRecall.reply);
      expect(disableRecall.host?.enabled).toBe(false);
    });
  });
});
