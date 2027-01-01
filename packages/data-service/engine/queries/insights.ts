import { isValidPartitionId } from '@xh/contracts';
import type { StoredBookmarkRecord } from '@xh/contracts';
import { computeFixed30DayBookmarkRates, resolveFixed30DayLiveRange } from '@xh/domain';

import type { SqliteCoreEngine } from '../database';
import type { BookmarkLiveInsightsWorkerResult, QueryBookmarkLiveInsightsInput } from '../models';

/**
 * Computes fixed 30-local-calendar-day live bookmark reading rates from a single read-only
 * authoritative SQLite snapshot (`F08-INSIGHTS.md §§3, 4.1`, `AC-F08-07/08/11`).
 *
 * Security & privacy invariants:
 * - Requires an explicit `partitionId`; rejects missing, invalid, unpaired/unmigrated (`EXT_IDB`),
 *   migration-frozen (`migrationPhase !== 'IDLE'`), or stale-epoch partitions.
 * - Reads ONLY `(saved_at_ms, status)` from `bm_items` (currently non-deleted bookmarks;
 *   tombstoned deletions reside in `bm_tombstones` and are already excluded from `bm_items`).
 * - Never reads or returns post text, author handles, URLs, or post IDs.
 */
export function queryBookmarkLiveInsights(
  this: SqliteCoreEngine,
  input: QueryBookmarkLiveInsightsInput,
): BookmarkLiveInsightsWorkerResult {
  if (!input || typeof input !== 'object' || !input.partitionId) {
    return {
      ok: false,
      code: 'PARTITION_REQUIRED',
      error: '必须明确指定单个资料库分区（禁止自动回退至上一活跃账号）',
    };
  }
  if (!isValidPartitionId(input.partitionId)) {
    return {
      ok: false,
      code: 'INVALID_PARTITION',
      error: '资料库分区标识无效',
    };
  }

  const rangeRes = resolveFixed30DayLiveRange({
    nowMs: input.nowMs,
    timeZone: input.timeZone,
  });
  if (!rangeRes.ok) {
    return {
      ok: false,
      code: rangeRes.code,
      error: rangeRes.reason,
    };
  }

  return this.inReadSnapshot(() => {
    const ledger = this.getAuthorityState(input.partitionId);
    if (!ledger) {
      return {
        ok: false,
        code: 'INVALID_PARTITION',
        error: '资料库分区不存在',
      };
    }
    if (ledger.mode !== 'SHARED_SQLITE') {
      return {
        ok: false,
        code: 'UNMIGRATED_PARTITION',
        error: '当前账号尚未同步至桌面资料库',
      };
    }
    if (ledger.migrationPhase !== 'IDLE') {
      return {
        ok: false,
        code: 'MIGRATION_FROZEN',
        error: '资料库正在同步迁移中，暂时无法读取统计',
      };
    }
    if (
      input.expectedAuthorityEpoch !== undefined &&
      ledger.authorityEpoch !== input.expectedAuthorityEpoch
    ) {
      return {
        ok: false,
        code: 'EPOCH_MISMATCH',
        error: '资料库状态已更新，请刷新后重试',
      };
    }

    const rows = this.db
      .prepare(
        `SELECT saved_at_ms, status
           FROM bm_items
          WHERE partition_id = ?
            AND saved_at_ms >= ?
            AND saved_at_ms <= ?`,
      )
      .all(input.partitionId, rangeRes.range.startMs, rangeRes.range.maxSavedAtMs) as Array<{
      saved_at_ms: unknown;
      status: unknown;
    }>;

    const bookmarks: Pick<StoredBookmarkRecord, 'savedAtMs' | 'status'>[] = rows.map(row => ({
      savedAtMs: Number(row.saved_at_ms),
      status: String(row.status) as StoredBookmarkRecord['status'],
    }));

    const computed = computeFixed30DayBookmarkRates({
      bookmarks,
      nowMs: input.nowMs,
      timeZone: input.timeZone,
    });
    if (!computed.ok) {
      return {
        ok: false,
        code: computed.code,
        error: computed.reason,
      };
    }

    return {
      ok: true,
      partitionId: ledger.partitionId,
      authorityEpoch: ledger.authorityEpoch,
      summary: computed.summary,
    };
  });
}
