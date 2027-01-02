import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteCoreEngine } from '../../../engine/database';

const tempDirs: string[] = [];

async function createEngine() {
  const mediaDir = await mkdtemp(join(tmpdir(), 'xh-insights-unit-'));
  tempDirs.push(mediaDir);
  return new SqliteCoreEngine({ dbPath: ':memory:', mediaDir });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('SqliteCoreEngine.queryBookmarkLiveInsights (F08 §§3, 4.1 / AC-F08-07/08/11)', () => {
  it('computes 3/8 (37.5%) read and 5/8 (62.5%) processed excluding deleted bookmarks and leaks zero post fields', async () => {
    const engine = await createEngine();
    try {
      const partitionId = 'part_01mori';
      const nowMs = Date.parse('2027-01-30T04:00:00.000Z'); // 2027-01-30 12:00 Asia/Shanghai
      const { authorityEpoch } = engine.ensurePartition({
        partitionId,
        displayHandle: 'mori',
        mode: 'SHARED_SQLITE',
        nowMs,
      });

      const dayMs = 24 * 60 * 60 * 1000;
      const saveIds: string[] = [];
      for (let i = 1; i <= 10; i++) {
        const postId = `19000000000000001${String(i).padStart(2, '0')}`;
        const savedAt = nowMs - i * dayMs;
        const up = engine.bookmarkUpsert({
          partitionId,
          authorityEpoch,
          mutationId: `mut_add_${i}`,
          trigger: 'manual',
          requestCreatedAtMs: savedAt,
          nowMs: savedAt,
          post: {
            postId,
            authorName: 'Mori Secret',
            authorHandle: 'mori_canary',
            publishedDate: '2027-01-15',
            text: `SECRET_BOOKMARK_BODY_${i}`,
            externalLinks: [
              {
                url: `https://example.com/secret-link-${i}`,
                label: 'example.com/secret',
              },
            ],
          },
        });
        if (!up.ok) throw new Error(up.code);
        saveIds.push(up.saveId);
      }

      // Delete 2 bookmarks (#9, #10) -> tombstoned and removed from active denominator
      for (const idx of [9, 10]) {
        const postId = `19000000000000001${String(idx).padStart(2, '0')}`;
        const del = engine.bookmarkDelete({
          saveId: saveIds[idx - 1]!,
          partitionId,
          authorityEpoch,
          mutationId: `mut_del_${idx}`,
          postId,
          nowMs: nowMs - 1000,
        });
        expect(del.ok).toBe(true);
      }

      // Mark 3 as read (#1, #2, #3) and 2 as archived (#4, #5); #6, #7, #8 remain unread
      for (const idx of [1, 2, 3]) {
        const postId = `19000000000000001${String(idx).padStart(2, '0')}`;
        const res = engine.bookmarkUpdateState({
          saveId: saveIds[idx - 1]!,
          partitionId,
          authorityEpoch,
          mutationId: `mut_read_${idx}`,
          requestCreatedAtMs: nowMs - 500,
          postId,
          status: 'read',
          nowMs: nowMs - 500,
        });
        expect(res.ok).toBe(true);
      }
      for (const idx of [4, 5]) {
        const postId = `19000000000000001${String(idx).padStart(2, '0')}`;
        const res = engine.bookmarkUpdateState({
          saveId: saveIds[idx - 1]!,
          partitionId,
          authorityEpoch,
          mutationId: `mut_arch_${idx}`,
          requestCreatedAtMs: nowMs - 400,
          postId,
          status: 'archived',
          nowMs: nowMs - 400,
        });
        expect(res.ok).toBe(true);
      }

      const prepareSpy = vi.spyOn(engine.db, 'prepare');
      const result = engine.queryBookmarkLiveInsights({
        partitionId,
        expectedAuthorityEpoch: authorityEpoch,
        nowMs,
        timeZone: 'Asia/Shanghai',
      });

      const bmQueries = prepareSpy.mock.calls
        .map(call => String(call[0]))
        .filter(sql => sql.includes('bm_items'));
      expect(bmQueries).toHaveLength(1);
      expect(bmQueries[0]).toMatch(/SELECT\s+saved_at_ms,\s*status\s+FROM\s+bm_items/i);
      expect(bmQueries[0]).not.toMatch(/\*|text|author_handle|post_id|external_links/i);

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.partitionId).toBe(partitionId);
      expect(result.authorityEpoch).toBe(authorityEpoch);
      expect(result.summary.range.startDate).toBe('2027-01-01');
      expect(result.summary.range.endDate).toBe('2027-01-30');
      expect(result.summary.totalActiveCount).toBe(8);
      expect(result.summary.readCount).toBe(3);
      expect(result.summary.archivedCount).toBe(2);
      expect(result.summary.unreadCount).toBe(3);
      expect(result.summary.processedCount).toBe(5);
      expect(result.summary.readingCompletionRate).toMatchObject({
        hasSample: true,
        numerator: 3,
        denominator: 8,
        fractionText: '3/8',
        percentage: 37.5,
        percentageText: '37.5%',
      });
      expect(result.summary.processedRate).toMatchObject({
        hasSample: true,
        numerator: 5,
        denominator: 8,
        fractionText: '5/8',
        percentage: 62.5,
        percentageText: '62.5%',
      });

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('SECRET_BOOKMARK_BODY');
      expect(serialized).not.toContain('mori_canary');
      expect(serialized).not.toContain('secret-link');
      expect(serialized).not.toContain('1900000000000000101');
    } finally {
      engine.close();
    }
  });

  it('enforces fixed 30 local calendar days (not rolling 720h), clips future timestamps, and respects IANA timezones', async () => {
    const engine = await createEngine();
    try {
      const partitionId = 'part_01tz';
      // 2027-01-29T17:00:00Z = 2027-01-30 01:00 Asia/Shanghai (today = 2027-01-30, startDate = 2027-01-01)
      //                      = 2027-01-29 12:00 America/New_York (today = 2027-01-29, startDate = 2026-12-31)
      const nowMs = Date.parse('2027-01-29T17:00:00.000Z');
      const { authorityEpoch } = engine.ensurePartition({
        partitionId,
        displayHandle: 'alice',
        mode: 'SHARED_SQLITE',
        nowMs,
      });

      const save = (postId: string, ts: number, status: 'unread' | 'read' | 'archived') => {
        const up = engine.bookmarkUpsert({
          partitionId,
          authorityEpoch,
          mutationId: `m_${postId}`,
          trigger: 'manual',
          requestCreatedAtMs: ts,
          nowMs: ts,
          post: {
            postId,
            authorName: 'Alice',
            authorHandle: 'alice',
            publishedDate: '2026-12-31',
            text: 'tz sample',
            externalLinks: [],
          },
        });
        if (!up.ok) throw new Error(up.code);
        if (status !== 'unread') {
          engine.bookmarkUpdateState({
            saveId: up.saveId,
            partitionId,
            authorityEpoch,
            mutationId: `s_${postId}`,
            requestCreatedAtMs: ts + 1,
            postId,
            status,
            nowMs: ts + 1,
          });
        }
      };

      // 2026-12-31T12:00:00Z:
      // - Only 701 hours (< 720h!) before nowMs, so a rolling 720h bug WOULD include it!
      // - In Asia/Shanghai it is 2026-12-31 20:00 (D - 30) -> MUST be excluded!
      // - In America/New_York it is 2026-12-31 07:00 (D - 29) -> MUST be included!
      save('1001', Date.parse('2026-12-31T12:00:00.000Z'), 'read');

      // 2026-12-31T16:00:00Z = exact 2027-01-01 00:00:00.000 Asia/Shanghai -> included in both!
      save('1002', Date.parse('2026-12-31T16:00:00.000Z'), 'archived');

      // Future clock-skewed bookmark (nowMs + 60s, still on 2027-01-30 Shanghai) -> MUST be excluded!
      save('1003', nowMs + 60_000, 'read');

      const shanghai = engine.queryBookmarkLiveInsights({
        partitionId,
        nowMs,
        timeZone: 'Asia/Shanghai',
      });
      expect(shanghai.ok).toBe(true);
      if (shanghai.ok) {
        expect(shanghai.summary.range.startDate).toBe('2027-01-01');
        expect(shanghai.summary.range.endDate).toBe('2027-01-30');
        expect(shanghai.summary.totalActiveCount).toBe(1);
        expect(shanghai.summary.readCount).toBe(0);
        expect(shanghai.summary.archivedCount).toBe(1);
        expect(shanghai.summary.readingCompletionRate.percentageText).toBe('0.0%');
        expect(shanghai.summary.processedRate.percentageText).toBe('100.0%');
      }

      const newYork = engine.queryBookmarkLiveInsights({
        partitionId,
        nowMs,
        timeZone: 'America/New_York',
      });
      expect(newYork.ok).toBe(true);
      if (newYork.ok) {
        expect(newYork.summary.range.startDate).toBe('2026-12-31');
        expect(newYork.summary.range.endDate).toBe('2027-01-29');
        expect(newYork.summary.totalActiveCount).toBe(2);
        expect(newYork.summary.readCount).toBe(1);
        expect(newYork.summary.archivedCount).toBe(1);
        expect(newYork.summary.readingCompletionRate.percentageText).toBe('50.0%');
        expect(newYork.summary.processedRate.percentageText).toBe('100.0%');
      }
    } finally {
      engine.close();
    }
  });

  it('returns 0/0 without sample (percentageText: null) when denominator is 0 and isolates accounts', async () => {
    const engine = await createEngine();
    try {
      const nowMs = Date.parse('2027-01-30T08:00:00.000Z');
      const mori = engine.ensurePartition({
        partitionId: 'part_01mori',
        displayHandle: 'mori',
        mode: 'SHARED_SQLITE',
        nowMs,
      });
      engine.ensurePartition({
        partitionId: 'part_02alice',
        displayHandle: 'alice',
        mode: 'SHARED_SQLITE',
        nowMs,
      });

      engine.bookmarkUpsert({
        partitionId: 'part_01mori',
        authorityEpoch: mori.authorityEpoch,
        mutationId: 'm1',
        trigger: 'manual',
        requestCreatedAtMs: nowMs - 1000,
        nowMs: nowMs - 1000,
        post: {
          postId: '2001',
          authorName: 'Mori',
          authorHandle: 'mori',
          publishedDate: '2027-01-30',
          text: 'Mori bookmark',
          externalLinks: [],
        },
      });

      const aliceRes = engine.queryBookmarkLiveInsights({
        partitionId: 'part_02alice',
        nowMs,
        timeZone: 'Asia/Shanghai',
      });
      expect(aliceRes.ok).toBe(true);
      if (!aliceRes.ok) return;

      expect(aliceRes.summary.totalActiveCount).toBe(0);
      expect(aliceRes.summary.readingCompletionRate).toEqual({
        hasSample: false,
        numerator: 0,
        denominator: 0,
        fractionText: '0/0',
        percentage: null,
        percentageText: null,
      });
      expect(aliceRes.summary.processedRate).toEqual({
        hasSample: false,
        numerator: 0,
        denominator: 0,
        fractionText: '0/0',
        percentage: null,
        percentageText: null,
      });
    } finally {
      engine.close();
    }
  });

  it('rejects missing/invalid partitionId, EXT_IDB unmigrated partitions, frozen migrations, stale epochs, and offset timezones', async () => {
    const engine = await createEngine();
    try {
      const nowMs = Date.parse('2027-01-30T08:00:00.000Z');
      expect(
        engine.queryBookmarkLiveInsights({
          partitionId: '',
          nowMs,
          timeZone: 'Asia/Shanghai',
        }),
      ).toMatchObject({ ok: false, code: 'PARTITION_REQUIRED' });

      expect(
        engine.queryBookmarkLiveInsights({
          partitionId: 'bad id!',
          nowMs,
          timeZone: 'Asia/Shanghai',
        }),
      ).toMatchObject({ ok: false, code: 'INVALID_PARTITION' });

      expect(
        engine.queryBookmarkLiveInsights({
          partitionId: 'part_missing',
          nowMs,
          timeZone: 'Asia/Shanghai',
        }),
      ).toMatchObject({ ok: false, code: 'INVALID_PARTITION' });

      // Paired-but-unmigrated EXT_IDB partition
      engine.ensurePartition({
        partitionId: 'part_ext_only',
        displayHandle: 'bob',
        mode: 'EXT_IDB',
        nowMs,
      });
      expect(
        engine.queryBookmarkLiveInsights({
          partitionId: 'part_ext_only',
          nowMs,
          timeZone: 'Asia/Shanghai',
        }),
      ).toMatchObject({ ok: false, code: 'UNMIGRATED_PARTITION' });

      // Shared partition verify epoch mismatch, invalid timezone, and reverse-migration freeze
      const shared = engine.ensurePartition({
        partitionId: 'part_shared',
        displayHandle: 'mori',
        mode: 'SHARED_SQLITE',
        authorityEpoch: 4,
        nowMs,
      });

      expect(
        engine.queryBookmarkLiveInsights({
          partitionId: 'part_shared',
          expectedAuthorityEpoch: shared.authorityEpoch - 1,
          nowMs,
          timeZone: 'Asia/Shanghai',
        }),
      ).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });

      expect(
        engine.queryBookmarkLiveInsights({
          partitionId: 'part_shared',
          nowMs,
          timeZone: '+08:00',
        }),
      ).toMatchObject({ ok: false, code: 'INVALID_TIME_ZONE' });

      const freeze = engine.freezeAndExportForReverseMigration({
        partitionId: 'part_shared',
        migrationId: 'mig_rev_01',
        nowMs,
      });
      expect(freeze.ok).toBe(true);

      expect(
        engine.queryBookmarkLiveInsights({
          partitionId: 'part_shared',
          nowMs,
          timeZone: 'Asia/Shanghai',
        }),
      ).toMatchObject({ ok: false, code: 'MIGRATION_FROZEN' });
    } finally {
      engine.close();
    }
  });

  it('keeps txDepth at 0 when BEGIN fails inside inReadSnapshot so subsequent snapshot reads still execute BEGIN and COMMIT', async () => {
    const engine = await createEngine();
    try {
      const nowMs = Date.parse('2027-01-30T08:00:00.000Z');
      engine.ensurePartition({
        partitionId: 'part_01tx',
        displayHandle: 'mori',
        mode: 'SHARED_SQLITE',
        nowMs,
      });

      const realExec = engine.db.exec.bind(engine.db);
      let failNextBegin = true;
      const execCalls: string[] = [];
      const execSpy = vi.spyOn(engine.db, 'exec').mockImplementation((sql: string) => {
        execCalls.push(sql);
        if (failNextBegin && sql === 'BEGIN;') {
          failNextBegin = false;
          throw new Error('SIMULATED_BEGIN_FAILURE');
        }
        return realExec(sql);
      });

      expect(() =>
        engine.queryBookmarkLiveInsights({
          partitionId: 'part_01tx',
          nowMs,
          timeZone: 'Asia/Shanghai',
        }),
      ).toThrow('SIMULATED_BEGIN_FAILURE');

      execCalls.length = 0;
      const recovered = engine.queryBookmarkLiveInsights({
        partitionId: 'part_01tx',
        nowMs,
        timeZone: 'Asia/Shanghai',
      });
      expect(recovered.ok).toBe(true);
      expect(execCalls).toEqual(['BEGIN;', 'COMMIT;']);

      execSpy.mockRestore();
    } finally {
      engine.close();
    }
  });
});
