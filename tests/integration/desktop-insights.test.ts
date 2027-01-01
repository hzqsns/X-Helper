import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_PAIRING_CAPABILITIES } from '@xh/contracts';
import { LocalCoreService } from '@xh/data-service';
import { queryDesktopBookmarkInsights } from '../../apps/desktop/src/main/business/insights';
import { startNativeHostBridge, writeNativeFrame } from '../../apps/desktop/src/native-host/bridge';

const WORKER_SCRIPT_PATH = resolve('apps/desktop/dist/core-sqlite-worker.cjs');
const VALID_EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/';

const tempDirs: string[] = [];

async function makeTempUserDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'xh-desk-insights-'));
  tempDirs.push(dir);
  return dir;
}

function createNativeSocketHarness(userDataDir: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const waiters = new Map<string, (msg: Record<string, unknown>) => void>();
  let outBuf = Buffer.alloc(0);

  const session = startNativeHostBridge({
    stdin,
    stdout,
    originArg: VALID_EXT_ORIGIN,
    allowedExtensionIds: ['a'.repeat(32)],
    userDataDir,
    onExit: () => {},
  });

  stdout.on('data', (chunk: Buffer) => {
    outBuf = Buffer.concat([outBuf, chunk]);
    while (outBuf.byteLength >= 4) {
      const len = outBuf.readUInt32LE(0);
      if (outBuf.byteLength < 4 + len) break;
      const body = outBuf.subarray(4, 4 + len).toString('utf8');
      outBuf = outBuf.subarray(4 + len);
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const reqId = typeof parsed.reqId === 'string' ? parsed.reqId : '';
      const fn = waiters.get(reqId);
      if (fn) {
        waiters.delete(reqId);
        fn(parsed);
      }
    }
  });

  return {
    sendRpc(req: { reqId: string; op: string; auth?: unknown; payload?: unknown }) {
      return new Promise<Record<string, unknown>>(resolveMsg => {
        waiters.set(req.reqId, resolveMsg);
        writeNativeFrame(stdin, req);
      });
    },
    close() {
      session.close();
      stdin.end();
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Desktop live bookmark Usage Insights integration (real SQLite Worker + Native Host boundary)', () => {
  it('aggregates full >50 active 30-day bookmarks accurately (never truncating to search top-50), updates on mutations, and leaks zero content', async () => {
    const userDataDir = await makeTempUserDataDir();
    const nowMs = Date.parse('2027-01-30T05:00:00.000Z');
    let dataChangedCount = 0;

    const core = new LocalCoreService({
      userDataDir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      clock: () => nowMs,
      onDataChanged: () => {
        dataChangedCount += 1;
      },
    });

    await core.start();
    try {
      const partitionId = 'part_01mori';
      const ledger = await core.ensurePartition({
        partitionId,
        displayHandle: 'mori',
        mode: 'SHARED_SQLITE',
        nowMs,
      });

      const hourMs = 60 * 60 * 1000;
      const dayMs = 24 * hourMs;
      const saveIds = new Map<number, string>();

      // Insert 69 bookmarks inside the 30-day window + 5 bookmarks outside the 30-day window (35 days ago):
      // - Oldest 15 in window (#1..#15) are marked 'read' so top-50 search truncation would miss ALL 15 of them!
      // - #16..#20 (5 items) are marked 'read' -> total 20 read
      // - #21..#35 (15 items) are marked 'archived' -> total 15 archived
      // - #36..#65 (30 items) stay 'unread' -> total 30 unread (65 active total)
      // - #66..#69 (4 items) are deleted -> tombstoned and excluded
      for (let i = 1; i <= 69; i++) {
        const savedAt = nowMs - (70 - i) * 6 * hourMs; // well within 29 days
        const postId = `19100000000000000${String(i).padStart(2, '0')}`;
        const up = await core.bookmarkUpsert({
          partitionId,
          authorityEpoch: ledger.authorityEpoch,
          mutationId: `int_up_${i}`,
          trigger: 'manual',
          requestCreatedAtMs: savedAt,
          nowMs: savedAt,
          post: {
            postId,
            authorName: 'Mori',
            authorHandle: 'mori_priv',
            publishedDate: '2027-01-10',
            text: `PRIVATE_CANARY_TEXT_${i}`,
            externalLinks: [{ url: `https://example.com/private-${i}`, label: 'example.com' }],
          },
        });
        expect(up.ok).toBe(true);
        if (up.ok) saveIds.set(i, up.saveId);
      }

      // 5 bookmarks older than 30 local calendar days (35 days ago, marked read -> must NOT enter 30-day count)
      for (let k = 1; k <= 5; k++) {
        const oldTs = nowMs - (35 + k) * dayMs;
        const postId = `19200000000000000${String(k).padStart(2, '0')}`;
        const up = await core.bookmarkUpsert({
          partitionId,
          authorityEpoch: ledger.authorityEpoch,
          mutationId: `int_old_${k}`,
          trigger: 'manual',
          requestCreatedAtMs: oldTs,
          nowMs: oldTs,
          post: {
            postId,
            authorName: 'Mori',
            authorHandle: 'mori_priv',
            publishedDate: '2026-12-20',
            text: `OLD_CANARY_${k}`,
            externalLinks: [],
          },
        });
        if (up.ok) {
          await core.bookmarkUpdateState({
            saveId: up.saveId,
            partitionId,
            authorityEpoch: ledger.authorityEpoch,
            mutationId: `int_old_read_${k}`,
            requestCreatedAtMs: oldTs + 1,
            postId,
            status: 'read',
            nowMs: oldTs + 1,
          });
        }
      }

      for (let i = 1; i <= 20; i++) {
        const postId = `19100000000000000${String(i).padStart(2, '0')}`;
        await core.bookmarkUpdateState({
          saveId: saveIds.get(i)!,
          partitionId,
          authorityEpoch: ledger.authorityEpoch,
          mutationId: `int_read_${i}`,
          requestCreatedAtMs: nowMs - 2000,
          postId,
          status: 'read',
          nowMs: nowMs - 2000,
        });
      }
      for (let i = 21; i <= 35; i++) {
        const postId = `19100000000000000${String(i).padStart(2, '0')}`;
        await core.bookmarkUpdateState({
          saveId: saveIds.get(i)!,
          partitionId,
          authorityEpoch: ledger.authorityEpoch,
          mutationId: `int_arch_${i}`,
          requestCreatedAtMs: nowMs - 1500,
          postId,
          status: 'archived',
          nowMs: nowMs - 1500,
        });
      }
      for (let i = 66; i <= 69; i++) {
        const postId = `19100000000000000${String(i).padStart(2, '0')}`;
        const del = await core.bookmarkDelete({
          saveId: saveIds.get(i)!,
          partitionId,
          authorityEpoch: ledger.authorityEpoch,
          mutationId: `int_del_${i}`,
          postId,
          nowMs: nowMs - 1000,
        });
        expect(del.ok).toBe(true);
      }

      // Confirm searchPartition caps empty-query bookmark browse to 50 rows
      const browse = await core.searchPartition({
        partitionId,
        querySeq: 1,
        query: '',
        scope: 'bookmarks',
        nowMs,
      });
      expect(browse.ok).toBe(true);
      if (browse.ok) {
        expect(browse.items).toHaveLength(50);
      }

      // Query through Desktop Main business orchestrator backed by real LocalCoreService + SQLite Worker
      let selectedPartitionId: string | null = partitionId;
      const deps = {
        isCoreAvailable: () => core.isReady(),
        getSelectedPartitionId: () => selectedPartitionId,
        getPartitionRevision: (id: string) => core.getPartitionRevision(id),
        getDesktopRevision: () => dataChangedCount,
        getNowMs: () => core.now(),
        getTimeZone: () => 'Asia/Shanghai',
        getAuthorityState: (id: string) => core.getAuthorityState(id),
        queryCoreInsights: (req: {
          partitionId: string;
          nowMs: number;
          timeZone: string;
          expectedAuthorityEpoch: number;
        }) => core.queryBookmarkLiveInsights(req),
      };

      const first = await queryDesktopBookmarkInsights({ partitionId, querySeq: 1 }, deps);
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      expect(first.summary.totalActiveCount).toBe(65);
      expect(first.summary.readCount).toBe(20);
      expect(first.summary.archivedCount).toBe(15);
      expect(first.summary.unreadCount).toBe(30);
      expect(first.summary.processedCount).toBe(35);
      expect(first.summary.readingCompletionRate.fractionText).toBe('20/65');
      expect(first.summary.readingCompletionRate.percentageText).toBe('30.8%');
      expect(first.summary.processedRate.fractionText).toBe('35/65');
      expect(first.summary.processedRate.percentageText).toBe('53.8%');

      const rawJson = JSON.stringify(first);
      expect(rawJson).not.toContain('PRIVATE_CANARY_TEXT');
      expect(rawJson).not.toContain('mori_priv');
      expect(rawJson).not.toContain('example.com/private');
      expect(rawJson).not.toContain('1910000000000000001');

      // Mutate 5 unread -> read and delete 5 unread -> denominator drops to 60, read rises to 25 (41.7%), processed to 40 (66.7%)
      const prevRevision = first.partitionRevision;
      for (let i = 36; i <= 40; i++) {
        await core.bookmarkUpdateState({
          saveId: saveIds.get(i)!,
          partitionId,
          authorityEpoch: ledger.authorityEpoch,
          mutationId: `int_read_more_${i}`,
          requestCreatedAtMs: nowMs - 500,
          postId: `19100000000000000${String(i).padStart(2, '0')}`,
          status: 'read',
          nowMs: nowMs - 500,
        });
      }
      for (let i = 41; i <= 45; i++) {
        const del = await core.bookmarkDelete({
          saveId: saveIds.get(i)!,
          partitionId,
          authorityEpoch: ledger.authorityEpoch,
          mutationId: `int_del_more_${i}`,
          postId: `19100000000000000${String(i).padStart(2, '0')}`,
          nowMs: nowMs - 400,
        });
        expect(del.ok).toBe(true);
      }

      const second = await queryDesktopBookmarkInsights({ partitionId, querySeq: 2 }, deps);
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.partitionRevision).toBeGreaterThan(prevRevision);
      expect(second.summary.totalActiveCount).toBe(60);
      expect(second.summary.readCount).toBe(25);
      expect(second.summary.readingCompletionRate.percentageText).toBe('41.7%');
      expect(second.summary.processedRate.percentageText).toBe('66.7%');

      // Concurrent invalidation during queryCoreInsights MUST be caught by Main post-query revision check
      const concurrentStale = await queryDesktopBookmarkInsights(
        { partitionId, querySeq: 99 },
        {
          ...deps,
          queryCoreInsights: async req => {
            const snap = await core.queryBookmarkLiveInsights(req);
            await core.bookmarkUpdateState({
              saveId: saveIds.get(46)!,
              partitionId,
              authorityEpoch: ledger.authorityEpoch,
              mutationId: 'int_concurrent_invalidate_46',
              requestCreatedAtMs: nowMs - 300,
              postId: '1910000000000000046',
              status: 'read',
              nowMs: nowMs - 300,
            });
            return snap;
          },
        },
      );
      expect(concurrentStale).toMatchObject({ ok: false, code: 'STALE_CONTEXT', querySeq: 99 });

      const refreshedAfterConcurrent = await queryDesktopBookmarkInsights(
        { partitionId, querySeq: 100 },
        deps,
      );
      expect(refreshedAfterConcurrent.ok).toBe(true);
      if (refreshedAfterConcurrent.ok) {
        expect(refreshedAfterConcurrent.summary.readCount).toBe(26);
        expect(refreshedAfterConcurrent.summary.totalActiveCount).toBe(60);
      }

      // Cross-partition query while part_01mori is active is rejected
      await core.ensurePartition({
        partitionId: 'part_02alice',
        displayHandle: 'alice',
        mode: 'SHARED_SQLITE',
        nowMs,
      });
      const cross = await queryDesktopBookmarkInsights(
        { partitionId: 'part_02alice', querySeq: 3 },
        deps,
      );
      expect(cross).toMatchObject({ ok: false, code: 'STALE_CONTEXT', querySeq: 3 });

      // Paired-but-unmigrated EXT_IDB partition is rejected even if selected
      await core.ensurePartition({
        partitionId: 'part_03unmigrated',
        displayHandle: 'bob',
        mode: 'EXT_IDB',
        nowMs,
      });
      selectedPartitionId = 'part_03unmigrated';
      const unmigrated = await queryDesktopBookmarkInsights(
        { partitionId: 'part_03unmigrated', querySeq: 4 },
        deps,
      );
      expect(unmigrated).toMatchObject({ ok: false, code: 'UNMIGRATED_PARTITION', querySeq: 4 });

      // Reverse-migration freeze & commit back to EXT_IDB reject insights and notify data change
      selectedPartitionId = partitionId;
      const beforeFreezeNotifications = dataChangedCount;
      const frozen = await core.freezeAndExportForReverseMigration({
        partitionId,
        migrationId: 'mig_rev_live_01',
        nowMs,
      });
      expect(frozen.ok).toBe(true);
      expect(dataChangedCount).toBeGreaterThan(beforeFreezeNotifications);

      const duringFreeze = await queryDesktopBookmarkInsights(
        { partitionId, querySeq: 5 },
        deps,
      );
      expect(duringFreeze).toMatchObject({ ok: false, code: 'MIGRATION_FROZEN', querySeq: 5 });

      const committedRev = await core.commitReverseMigration(
        partitionId,
        'mig_rev_live_01',
        nowMs + 10,
      );
      expect(committedRev.ok).toBe(true);

      const afterRevoke = await queryDesktopBookmarkInsights(
        { partitionId, querySeq: 6 },
        deps,
      );
      expect(afterRevoke).toMatchObject({ ok: false, code: 'UNMIGRATED_PARTITION', querySeq: 6 });
    } finally {
      await core.stop();
    }
  });

  it('blocks Native Host / Extension Socket RPC from invoking any insights operation (zero cross-end privilege expansion)', async () => {
    const userDataDir = await makeTempUserDataDir();
    const nowMs = Date.parse('2027-01-30T05:00:00.000Z');
    const core = new LocalCoreService({
      userDataDir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      clock: () => nowMs,
      approvePairing: async () => true,
    });

    await core.start();
    const bridge = createNativeSocketHarness(userDataDir);
    try {
      await core.ensurePartition({
        partitionId: 'part_01mori',
        displayHandle: 'mori',
        mode: 'SHARED_SQLITE',
        nowMs,
      });

      const paired = await bridge.sendRpc({
        reqId: 'req_pair_1',
        op: 'core.pairProfile',
        payload: {
          profileLabel: 'Chrome Default',
          incomingHandle: 'mori',
          requestedPartitionId: 'part_01mori',
          capabilities: [...ALL_PAIRING_CAPABILITIES],
        },
      });
      expect(paired.ok).toBe(true);
      const grant = (paired.data as { grant: { pairingId: string; partitionId: string; sessionEpoch: number; authRev: number } }).grant;
      const auth = {
        pairingId: grant.pairingId,
        partitionId: grant.partitionId,
        sessionEpoch: grant.sessionEpoch,
        authRev: grant.authRev,
      };

      // Verify normal read_search op succeeds on this paired channel
      const authState = await bridge.sendRpc({
        reqId: 'req_ok_1',
        op: 'core.getAuthorityState',
        auth,
        payload: { partitionId: 'part_01mori' },
      });
      expect(authState.ok).toBe(true);

      // Every conceivable insights op name over Native Host / core.sock MUST be rejected as INVALID_OP
      for (const [idx, op] of [
        'queryBookmarkLiveInsights',
        'store.queryBookmarkLiveInsights',
        'core.queryBookmarkLiveInsights',
        'store.getBookmarkLiveInsights',
        'desk.getBookmarkLiveInsights',
      ].entries()) {
        const res = await bridge.sendRpc({
          reqId: `req_forbid_${idx}`,
          op,
          auth,
          payload: { partitionId: 'part_01mori', timeZone: 'Asia/Shanghai' },
        });
        expect(res).toMatchObject({
          reqId: `req_forbid_${idx}`,
          ok: false,
          code: 'INVALID_OP',
        });
      }
    } finally {
      bridge.close();
      await core.stop();
    }
  });
});
