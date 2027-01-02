import { describe, expect, it, vi } from 'vitest';
import type { AuthorityLedgerRecord } from '@xh/contracts';
import { computeFixed30DayBookmarkRates } from '@xh/domain';
import { queryDesktopBookmarkInsights } from '../../../business/insights';

function makeLedger(overrides: Partial<AuthorityLedgerRecord> = {}): AuthorityLedgerRecord {
  return {
    partitionId: 'part_01mori',
    displayHandle: 'mori',
    displayName: 'Mori',
    stableAccountId: null,
    mode: 'SHARED_SQLITE',
    authorityEpoch: 2,
    migrationPhase: 'IDLE',
    activeMigrationId: null,
    footprintState: 'off',
    clearEpoch: 1,
    footprintMutationRev: 0,
    dailyDigestEnabled: true,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSampleSummary(nowMs: number, timeZone: string) {
  const res = computeFixed30DayBookmarkRates({
    bookmarks: [
      { savedAtMs: nowMs - 10_000, status: 'read' },
      { savedAtMs: nowMs - 20_000, status: 'archived' },
      { savedAtMs: nowMs - 30_000, status: 'unread' },
    ],
    nowMs,
    timeZone,
  });
  if (!res.ok) throw new Error(res.reason);
  return res.summary;
}

describe('queryDesktopBookmarkInsights (desktop main business orchestration)', () => {
  const nowMs = Date.parse('2027-01-30T06:00:00.000Z');

  it('injects Main nowMs and timeZone and returns bounded summary for the active SHARED_SQLITE partition', async () => {
    const ledger = makeLedger();
    let capturedReq: {
      partitionId: string;
      nowMs: number;
      timeZone: string;
      expectedAuthorityEpoch: number;
    } | null = null;

    const out = await queryDesktopBookmarkInsights(
      { partitionId: 'part_01mori', querySeq: 7 },
      {
        isCoreAvailable: () => true,
        getSelectedPartitionId: () => 'part_01mori',
        getPartitionRevision: () => 4,
        getDesktopRevision: () => 2,
        getNowMs: () => nowMs,
        getTimeZone: () => 'Asia/Shanghai',
        getAuthorityState: async () => ledger,
        queryCoreInsights: async req => {
          capturedReq = req;
          return {
            ok: true,
            partitionId: req.partitionId,
            authorityEpoch: req.expectedAuthorityEpoch,
            partitionRevision: 4,
            summary: makeSampleSummary(req.nowMs, req.timeZone),
          };
        },
      },
    );

    expect(capturedReq).toEqual({
      partitionId: 'part_01mori',
      nowMs,
      timeZone: 'Asia/Shanghai',
      expectedAuthorityEpoch: 2,
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.querySeq).toBe(7);
    expect(out.authorityEpoch).toBe(2);
    expect(out.partitionRevision).toBe(4);
    expect(out.summary.totalActiveCount).toBe(3);
  });

  it('rejects unselected partition, cross-partition requests, invalid host timezone, and core unavailability', async () => {
    const baseDeps = {
      isCoreAvailable: () => true,
      getSelectedPartitionId: () => 'part_01mori' as string | null,
      getPartitionRevision: () => 1,
      getDesktopRevision: () => 1,
      getNowMs: () => nowMs,
      getTimeZone: () => 'Asia/Shanghai',
      getAuthorityState: async () => makeLedger(),
      queryCoreInsights: async () => ({
        ok: true as const,
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        partitionRevision: 1,
        summary: makeSampleSummary(nowMs, 'Asia/Shanghai'),
      }),
    };

    await expect(
      queryDesktopBookmarkInsights(
        { partitionId: 'part_01mori', querySeq: 1 },
        { ...baseDeps, getSelectedPartitionId: () => null },
      ),
    ).resolves.toMatchObject({ ok: false, code: 'PARTITION_REQUIRED', querySeq: 1 });

    await expect(
      queryDesktopBookmarkInsights(
        { partitionId: 'part_02alice', querySeq: 2 },
        baseDeps,
      ),
    ).resolves.toMatchObject({ ok: false, code: 'STALE_CONTEXT', querySeq: 2 });

    await expect(
      queryDesktopBookmarkInsights(
        { partitionId: 'part_01mori', querySeq: 3 },
        { ...baseDeps, getTimeZone: () => '+08:00' },
      ),
    ).resolves.toMatchObject({ ok: false, code: 'INVALID_TIME_ZONE', querySeq: 3 });

    await expect(
      queryDesktopBookmarkInsights(
        { partitionId: 'part_01mori', querySeq: 4 },
        { ...baseDeps, isCoreAvailable: () => false },
      ),
    ).resolves.toMatchObject({ ok: false, code: 'CORE_UNAVAILABLE', querySeq: 4 });
  });

  it('rejects mid-flight partition switch, reverse-migration revocation, freeze, or authorityEpoch drift', async () => {
    let selected: string | null = 'part_01mori';
    const switchedMidFlight = await queryDesktopBookmarkInsights(
      { partitionId: 'part_01mori', querySeq: 10 },
      {
        isCoreAvailable: () => true,
        getSelectedPartitionId: () => selected,
        getPartitionRevision: () => 1,
        getNowMs: () => nowMs,
        getTimeZone: () => 'Asia/Shanghai',
        getAuthorityState: async () => makeLedger(),
        queryCoreInsights: async req => {
          selected = 'part_02alice';
          return {
            ok: true,
            partitionId: req.partitionId,
            authorityEpoch: 2,
            partitionRevision: 1,
            summary: makeSampleSummary(nowMs, 'Asia/Shanghai'),
          };
        },
      },
    );
    expect(switchedMidFlight).toMatchObject({
      ok: false,
      code: 'STALE_CONTEXT',
      querySeq: 10,
    });

    // Mid-flight reverse migration commit back to EXT_IDB
    let ledgerCalls = 0;
    const revokedMidFlight = await queryDesktopBookmarkInsights(
      { partitionId: 'part_01mori', querySeq: 11 },
      {
        isCoreAvailable: () => true,
        getSelectedPartitionId: () => 'part_01mori',
        getPartitionRevision: () => 1,
        getNowMs: () => nowMs,
        getTimeZone: () => 'Asia/Shanghai',
        getAuthorityState: async () => {
          ledgerCalls += 1;
          return ledgerCalls === 1
            ? makeLedger({ mode: 'SHARED_SQLITE', authorityEpoch: 2 })
            : makeLedger({ mode: 'EXT_IDB', authorityEpoch: 3 });
        },
        queryCoreInsights: async req => ({
          ok: true,
          partitionId: req.partitionId,
          authorityEpoch: 2,
          partitionRevision: 1,
          summary: makeSampleSummary(req.nowMs, req.timeZone),
        }),
      },
    );
    expect(revokedMidFlight).toMatchObject({
      ok: false,
      code: 'UNMIGRATED_PARTITION',
      querySeq: 11,
    });

    // Mid-flight authorityEpoch drift while remaining SHARED_SQLITE
    let epochCheck = 0;
    const driftedEpoch = await queryDesktopBookmarkInsights(
      { partitionId: 'part_01mori', querySeq: 12 },
      {
        isCoreAvailable: () => true,
        getSelectedPartitionId: () => 'part_01mori',
        getPartitionRevision: () => 1,
        getNowMs: () => nowMs,
        getTimeZone: () => 'Asia/Shanghai',
        getAuthorityState: async () => {
          epochCheck += 1;
          return makeLedger({ authorityEpoch: epochCheck === 1 ? 2 : 4 });
        },
        queryCoreInsights: async req => ({
          ok: true,
          partitionId: req.partitionId,
          authorityEpoch: 2,
          partitionRevision: 1,
          summary: makeSampleSummary(req.nowMs, req.timeZone),
        }),
      },
    );
    expect(driftedEpoch).toMatchObject({
      ok: false,
      code: 'EPOCH_MISMATCH',
      querySeq: 12,
    });
  });

  it('re-verifies invalidation versions (partitionRevision & desktopRevision) before and after Worker query', async () => {
    // 1. Invalidation occurs while getAuthorityState (pre-query) is awaiting -> Worker query not invoked
    let partRev = 3;
    const workerSpy = vi.fn();
    const invalidatedBeforeWorker = await queryDesktopBookmarkInsights(
      { partitionId: 'part_01mori', querySeq: 20 },
      {
        isCoreAvailable: () => true,
        getSelectedPartitionId: () => 'part_01mori',
        getPartitionRevision: () => partRev,
        getDesktopRevision: () => 1,
        getNowMs: () => nowMs,
        getTimeZone: () => 'Asia/Shanghai',
        getAuthorityState: async () => {
          partRev = 4;
          return makeLedger();
        },
        queryCoreInsights: workerSpy,
      },
    );
    expect(invalidatedBeforeWorker).toMatchObject({
      ok: false,
      code: 'STALE_CONTEXT',
      querySeq: 20,
    });
    expect(workerSpy).not.toHaveBeenCalled();

    // 2. Partition revision bumps after Worker snapshot was read -> rejected as STALE_CONTEXT
    let postPartRev = 5;
    const invalidatedAfterWorker = await queryDesktopBookmarkInsights(
      { partitionId: 'part_01mori', querySeq: 21 },
      {
        isCoreAvailable: () => true,
        getSelectedPartitionId: () => 'part_01mori',
        getPartitionRevision: () => postPartRev,
        getDesktopRevision: () => 1,
        getNowMs: () => nowMs,
        getTimeZone: () => 'Asia/Shanghai',
        getAuthorityState: async () => makeLedger(),
        queryCoreInsights: async req => {
          const snapRev = postPartRev;
          postPartRev = 6;
          return {
            ok: true,
            partitionId: req.partitionId,
            authorityEpoch: req.expectedAuthorityEpoch,
            partitionRevision: snapRev,
            summary: makeSampleSummary(req.nowMs, req.timeZone),
          };
        },
      },
    );
    expect(invalidatedAfterWorker).toMatchObject({
      ok: false,
      code: 'STALE_CONTEXT',
      querySeq: 21,
    });

    // 3. Desktop global revision bumps mid-flight -> rejected as STALE_CONTEXT
    let deskRev = 2;
    const deskRevInvalidated = await queryDesktopBookmarkInsights(
      { partitionId: 'part_01mori', querySeq: 22 },
      {
        isCoreAvailable: () => true,
        getSelectedPartitionId: () => 'part_01mori',
        getPartitionRevision: () => 5,
        getDesktopRevision: () => deskRev,
        getNowMs: () => nowMs,
        getTimeZone: () => 'Asia/Shanghai',
        getAuthorityState: async () => makeLedger(),
        queryCoreInsights: async req => {
          deskRev = 3;
          return {
            ok: true,
            partitionId: req.partitionId,
            authorityEpoch: req.expectedAuthorityEpoch,
            partitionRevision: 5,
            summary: makeSampleSummary(req.nowMs, req.timeZone),
          };
        },
      },
    );
    expect(deskRevInvalidated).toMatchObject({
      ok: false,
      code: 'STALE_CONTEXT',
      querySeq: 22,
    });
  });
});
