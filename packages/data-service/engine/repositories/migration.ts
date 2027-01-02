import {
  hasRecallState,
  migrationSettings,
  validMigrationSettings,
} from '@xh/contracts';
import type { ExternalLink } from '@xh/contracts';
import { mergeBookmarkRecordsDeterministic } from '@xh/domain';
import {
  migrationRequiresRecallGrant,
  resolveMigratedRecallState,
} from '@xh/domain/migration';
import {
  invalidateRecallHost,
  mergeRecallRecord,
} from '@xh/domain/timeline';
import type {
  PartitionMigrationBundle,
  RecallState,
  StoredFootprintRecord,
  StoredTimelineRecord,
  StoredTombstoneRecord,
} from '@xh/contracts';

import type { SqliteCoreEngine } from '../database';
import { computeBundleSha256, isoDateFromMs } from '../models';
import {
  defaultHostTimeZone,
  hasBookmarkMutationId,
  inspectRecallHostRow,
  prepareTimelineUpsertStmt,
  resolveHostCivilDate,
  rowToTimelineRecord,
  runTimelineUpsertStmt,
  syncRecallMutations,
  validateMigrationStableIdentity,
  writeRecallHost,
} from './recall';

/**
 * Forward Migration Step 1: Stage & verify SHA-256 of extension bundle into SQLite `migration_staging`.
 */
export function stageForwardMigration(this: SqliteCoreEngine, input: {
  displayHandle: string;
  stableAccountId?: string | null;
  bundle: PartitionMigrationBundle;
  expectedSha256: string;
  canManageRecall?: boolean;
  nowMs?: number;
}) {
  const nowMs = input.nowMs ?? Date.now();
  if (!validMigrationSettings(input.bundle.settings)) {
    return { ok: false as const, code: 'INVALID_INPUT' as const, error: '分区设置缺失，需升级两端后重新冻结' };
  }
  const actualSha = computeBundleSha256(input.bundle);
  if (actualSha !== input.expectedSha256) {
    return {
      ok: false as const,
      code: 'INVALID_INPUT' as const,
      error: `迁移批次 SHA-256 校验不匹配（期望 ${input.expectedSha256}，实际 ${actualSha}）`,
    };
  }

  return this.inTransaction(() => {
    let ledger = this.getAuthorityState(input.bundle.partitionId);
    const idCheck = validateMigrationStableIdentity(this, {
      partitionId: input.bundle.partitionId,
      ledger,
      callerStableAccountId: input.stableAccountId,
      bundle: input.bundle,
    });
    if (!idCheck.ok) {
      return idCheck;
    }
    const replacing = !ledger || ledger.mode === 'EXT_IDB';
    if (
      input.canManageRecall === false &&
      migrationRequiresRecallGrant({
        sourceRecall: input.bundle.settings.recall,
        targetRecall: ledger?.recall,
        replacingSealedTarget: replacing,
      })
    ) {
      return {
        ok: false as const,
        code: 'FORBIDDEN' as const,
        error: '缺少那年今日回顾管理权限，无法迁入或覆盖非默认回顾设置',
      };
    }
    if (!ledger) {
      ledger = this.ensurePartition({
        partitionId: input.bundle.partitionId,
        displayHandle: input.displayHandle,
        stableAccountId: idCheck.resolvedAccountId ?? input.stableAccountId ?? null,
        mode: 'EXT_IDB',
        authorityEpoch: input.bundle.fromEpoch,
        footprintState: input.bundle.settings.footprintState,
        nowMs,
      });
    }

    if (ledger.activeMigrationId && ledger.activeMigrationId !== input.bundle.migrationId) {
      return { ok: false as const, code: 'MIGRATION_FROZEN' as const, error: '已有另一场迁移' };
    }
    // Idempotent reconciliation: ONLY skip staging if THIS exact migrationId was already committed!
    const alreadyDone = this.db
      .prepare('SELECT 1 FROM committed_migrations WHERE partition_id = ? AND migration_id = ?')
      .get(input.bundle.partitionId, input.bundle.migrationId);
    if (alreadyDone && ledger.mode === 'SHARED_SQLITE') {
      return { ok: true as const, alreadyCommitted: true, ledger };
    }

    this.db
      .prepare(
        `UPDATE authority_ledger
         SET active_migration_id = ?, migration_phase = 'FWD_COPY_VERIFY', updated_at_ms = ?
         WHERE partition_id = ?`,
      )
      .run(input.bundle.migrationId, nowMs, input.bundle.partitionId);

    const hostCheck = inspectRecallHostRow(this);
    const host = hostCheck.status === 'valid' ? hostCheck.host : undefined;
    if (host && host.planPartitionId === input.bundle.partitionId) {
      const nextHost = invalidateRecallHost(host, input.bundle.partitionId, false);
      if (nextHost) writeRecallHost(this, nextHost, nowMs);
    }

    this.db
      .prepare('INSERT OR REPLACE INTO migration_staging VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        input.bundle.partitionId,
        input.bundle.migrationId,
        input.bundle.fromEpoch,
        JSON.stringify(input.bundle),
        actualSha,
        nowMs,
      );

    return {
      ok: true as const,
      alreadyCommitted: false,
      ledger: this.getAuthorityState(input.bundle.partitionId)!,
    };
  });
}

export function abortForwardMigration(this: SqliteCoreEngine, partitionId: string, migrationId: string, nowMs = Date.now()) {
  return this.inTransaction(() => {
    this.db.prepare('DELETE FROM transfer_parts WHERE partition_id=? AND migration_id=?').run(partitionId, migrationId);
    this.db
      .prepare('DELETE FROM migration_staging WHERE partition_id = ? AND migration_id = ?')
      .run(partitionId, migrationId);
    this.db
      .prepare(
        `UPDATE authority_ledger
         SET active_migration_id = NULL, migration_phase = 'IDLE', updated_at_ms = ?
         WHERE partition_id = ? AND active_migration_id = ?`,
      )
      .run(nowMs, partitionId, migrationId);
    return { ok: true as const, ledger: this.getAuthorityState(partitionId) };
  });
}

/**
 * Forward Migration Step 2: Deterministic conflict merge & atomic authority switch to `SHARED_SQLITE`!
 * Supports idempotent re-query when commit receipt was lost (`ARCHITECTURE.md §4.2 #③`).
 */
export function commitForwardMigration(this: SqliteCoreEngine, input: {
  partitionId: string;
  migrationId: string;
  canManageRecall?: boolean;
  callerStableAccountId?: string | null;
  timeZone?: string;
  nowMs?: number;
}) {
  const nowMs = input.nowMs ?? Date.now();
  return this.inTransaction(() => {
    const ledger = this.getAuthorityState(input.partitionId);
    if (!ledger) {
      return { ok: false as const, code: 'INVALID_PARTITION' as const, error: '分区不存在' };
    }

    const alreadyCommitted = this.db
      .prepare('SELECT 1 FROM committed_migrations WHERE partition_id = ? AND migration_id = ?')
      .get(input.partitionId, input.migrationId);

    // If THIS exact migrationId was already committed (e.g. lost receipt retry), verify identity & state integrity before returning confirmation!
    if (alreadyCommitted && ledger.mode === 'SHARED_SQLITE') {
      const retryIdCheck = validateMigrationStableIdentity(this, {
        partitionId: input.partitionId,
        ledger,
        callerStableAccountId: input.callerStableAccountId,
      });
      if (!retryIdCheck.ok) {
        return retryIdCheck;
      }
      if (input.canManageRecall === false && hasRecallState(ledger.recall)) {
        return {
          ok: false as const,
          code: 'FORBIDDEN' as const,
          error: '缺少那年今日回顾管理权限，无法对账含非默认回顾状态的迁移',
        };
      }
      const bmCount = (
        this.db
          .prepare('SELECT COUNT(*) AS c FROM bm_items WHERE partition_id = ?')
          .get(input.partitionId) as { c: number }
      ).c;
      const fpCount = (
        this.db
          .prepare('SELECT COUNT(*) AS c FROM fh_entries WHERE partition_id = ? AND expires_at_ms > ?')
          .get(input.partitionId, nowMs) as { c: number }
      ).c;
      const activeRemCount = (
        this.db
          .prepare("SELECT COUNT(*) AS c FROM reminders WHERE partition_id = ? AND state = 'due'")
          .get(input.partitionId) as { c: number }
      ).c;
      return {
        ok: true as const,
        ledger,
        mergedStats: {
          bookmarks: Number(bmCount),
          validFootprints: Number(fpCount),
          activeReminders: Number(activeRemCount),
        },
      };
    }

    const stagedRow = this.db
      .prepare('SELECT * FROM migration_staging WHERE partition_id = ?')
      .get(input.partitionId) as Record<string, unknown> | undefined;

    if (!stagedRow || String(stagedRow.migration_id) !== input.migrationId) {
      return { ok: false as const, code: 'INVALID_INPUT' as const, error: '未找到匹配的暂存迁移批次' };
    }

    const bundle = JSON.parse(String(stagedRow.bundle_json)) as PartitionMigrationBundle;

    if (!validMigrationSettings(bundle.settings) || ledger.activeMigrationId !== input.migrationId ||
        ledger.migrationPhase !== 'FWD_COPY_VERIFY' || !Number.isSafeInteger(bundle.fromEpoch + 1) ||
        (ledger.mode === 'EXT_IDB' && bundle.fromEpoch < ledger.authorityEpoch)) {
      return { ok: false as const, code: 'INVALID_INPUT' as const, error: '分区设置、来源纪元或会话无效' };
    }
    const idCheck = validateMigrationStableIdentity(this, {
      partitionId: input.partitionId,
      ledger,
      callerStableAccountId: input.callerStableAccountId,
      bundle,
    });
    if (!idCheck.ok) {
      return idCheck;
    }
    const replacing = ledger.mode === 'EXT_IDB';
    if (
      input.canManageRecall === false &&
      migrationRequiresRecallGrant({
        sourceRecall: bundle.settings.recall,
        targetRecall: ledger.recall,
        replacingSealedTarget: replacing,
      })
    ) {
      return {
        ok: false as const,
        code: 'FORBIDDEN' as const,
        error: '缺少那年今日回顾管理权限，无法提交含非默认回顾状态的迁移',
      };
    }
    const incomingBmMutationIds = new Set((bundle.receipts ?? []).map(r => r.mutationId));
    for (const tb of bundle.tombstones) incomingBmMutationIds.add(tb.mutationId);
    for (const bm of bundle.bookmarks) incomingBmMutationIds.add(bm.lastMutationId);
    for (const r of bundle.settings.recall?.receipts ?? []) {
      if (
        incomingBmMutationIds.has(r.mutationId) ||
        (!replacing && hasBookmarkMutationId(this, input.partitionId, r.mutationId))
      ) {
        return {
          ok: false as const,
          code: 'INVALID_INPUT' as const,
          error: '迁移包中存在跨操作复用的 mutationId',
        };
      }
    }
    const settings = migrationSettings(replacing ? bundle.settings : ledger);
    if (!replacing && bundle.settings.footprintState === 'off') settings.footprintState = 'off';
    const localDate =
      resolveHostCivilDate(nowMs, input.timeZone ?? defaultHostTimeZone()) ?? isoDateFromMs(nowMs);
    let nextRecall: RecallState | undefined = resolveMigratedRecallState({
      replacingSealedTarget: replacing,
      target: ledger.recall,
      source: bundle.settings.recall,
      localDate,
      targetStableAccountId: ledger.stableAccountId,
      sourceStableAccountId: idCheck.resolvedAccountId,
    });
    // A sealed Core contains a backup, never an independent source for a subsequent merge.
    // Keep old files until the destination has verified the incoming media.
    if (replacing) {
      for (const table of ['bm_items', 'bm_tombstones', 'bm_media_links', 'posts_fts', 'fh_entries',
        'tm_posts', 'reminders', 'applied_mutations', 'state_mutations', 'deleted_mutations',
        'recall_mutations', 'media_parts']) {
        this.db.prepare('DELETE FROM ' + table + ' WHERE partition_id=?').run(input.partitionId);
      }
    }
    // Idempotency must survive a switch of authority, including historical generations.
    const rememberSave = this.db.prepare('INSERT OR IGNORE INTO applied_mutations VALUES (?, ?, ?, ?, ?, ?, ?)');
    const rememberDelete = this.db.prepare('INSERT OR IGNORE INTO deleted_mutations VALUES (?, ?, ?, ?, ?)');
    for (const receipt of bundle.receipts ?? []) {
      if (receipt.deletedAtMs !== undefined) {
        rememberDelete.run(input.partitionId, receipt.mutationId, receipt.postId, receipt.saveId, receipt.deletedAtMs);
      } else {
        const inserted = rememberSave.run(input.partitionId, receipt.mutationId, receipt.postId, receipt.status ?? 'unread',
          receipt.updatedRev, nowMs, receipt.saveId);
        if (inserted.changes && receipt.operation === 'state') {
          this.db.prepare('INSERT OR IGNORE INTO state_mutations VALUES (?, ?)').run(input.partitionId, receipt.mutationId);
        }
      }
    }
    const removeGeneration = (postId: string, saveId: string) => {
      const id = input.partitionId;
      this.db.prepare('DELETE FROM bm_media_links WHERE partition_id=? AND post_id=? AND save_id=?').run(id, postId, saveId);
      this.db.prepare('DELETE FROM bm_items WHERE partition_id=? AND post_id=? AND save_id=?').run(id, postId, saveId);
      this.db.prepare('DELETE FROM posts_fts WHERE partition_id=? AND post_id=?').run(id, postId);
      this.db.prepare("UPDATE reminders SET state='cancelled' WHERE partition_id=? AND post_id=? AND save_id=?").run(id, postId, saveId);
    };
    // 1. Tombstones union (latest deletedAtMs wins)
    for (const tb of bundle.tombstones) {
      const live = this.getBookmark(input.partitionId, tb.postId);
      if (live && live.saveId !== tb.deletedSaveId) continue;
      if (live) removeGeneration(tb.postId, live.saveId);
      const ex = this.db
        .prepare('SELECT deleted_at_ms FROM bm_tombstones WHERE partition_id = ? AND post_id = ?')
        .get(input.partitionId, tb.postId) as { deleted_at_ms: number } | undefined;
      if (!ex || tb.deletedAtMs > Number(ex.deleted_at_ms)) {
        this.db
          .prepare('INSERT OR REPLACE INTO bm_tombstones VALUES (?, ?, ?, ?, ?)')
          .run(input.partitionId, tb.postId, tb.deletedAtMs, tb.mutationId, tb.deletedSaveId);
      }
    }

    // 2. Bookmarks deterministic merge (`statusUpdatedAtMs` latest wins, tie `archived > read > unread`)
    for (const incomingBm of bundle.bookmarks) {
      let existingBm = this.getBookmark(input.partitionId, incomingBm.postId);
      const tomb = this.db.prepare('SELECT deleted_save_id FROM bm_tombstones WHERE partition_id=? AND post_id=?')
        .get(input.partitionId, incomingBm.postId);
      if (tomb && (tomb.deleted_save_id === incomingBm.saveId || ledger.mode !== 'EXT_IDB')) continue;
      if (tomb) this.db.prepare('DELETE FROM bm_tombstones WHERE partition_id=? AND post_id=?')
        .run(input.partitionId, incomingBm.postId);
      if (existingBm && existingBm.saveId !== incomingBm.saveId && ledger.mode === 'EXT_IDB') {
        removeGeneration(incomingBm.postId, existingBm.saveId);
        existingBm = null;
      }
      const merged = existingBm
        ? mergeBookmarkRecordsDeterministic(existingBm, incomingBm)
        : incomingBm;
      this.writeBookmarkRow(merged);
    }

    this.db.exec('UPDATE media_assets SET ref_count=(SELECT COUNT(*) FROM bm_media_links l WHERE l.sha256=media_assets.sha256)');
    // 3. Valid footprints (5th-point expiry filter against Core's authoritative `nowMs`!)
    for (const fp of bundle.footprints) {
      if (fp.expiresAtMs <= nowMs || fp.clearEpoch !== bundle.settings.clearEpoch) continue;
      this.db
        .prepare('INSERT OR REPLACE INTO fh_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          input.partitionId,
          fp.postId,
          fp.authorHandle,
          fp.authorName,
          fp.publishedDate,
          fp.text,
          fp.isExcerpt ? 1 : 0,
          JSON.stringify(fp.externalLinks),
          fp.seenAtMs,
          fp.expiresAtMs,
          settings.clearEpoch,
        );
    }
    // Purge any pre-existing expired footprints in Core too
    this.db
      .prepare('DELETE FROM fh_entries WHERE partition_id = ? AND expires_at_ms <= ?')
      .run(input.partitionId, nowMs);

    // 4. Timelines (preserve target valid date, timestamp, and non-excerpt text when merging active shared Core)
    if (bundle.timelines.length > 0) {
      const upsertTmStmt = prepareTimelineUpsertStmt(this);
      const selectTmStmt = replacing
        ? null
        : this.db.prepare('SELECT * FROM tm_posts WHERE partition_id = ? AND post_id = ?');
      for (const tm of bundle.timelines) {
        const existingRow = selectTmStmt
          ? (selectTmStmt.get(input.partitionId, tm.postId) as Record<string, unknown> | undefined)
          : undefined;
        const existingRec = existingRow ? rowToTimelineRecord(existingRow) : undefined;
        const mergedTm = mergeRecallRecord(existingRec, { ...tm, partitionId: input.partitionId });
        runTimelineUpsertStmt(upsertTmStmt, mergedTm);
      }
      if (!replacing && nextRecall !== undefined && nextRecall.recallRev <= (ledger.recall?.recallRev ?? 0)) {
        nextRecall = {
          ...nextRecall,
          recallRev: (ledger.recall?.recallRev ?? 0) + 1,
        };
      }
    }

    // 5. Reminders (auto-cancel any reminder whose resolved bookmark is already `read` or `archived`!)
    for (const rem of bundle.reminders) {
      const resolvedBm = this.getBookmark(input.partitionId, rem.postId);
      if (!resolvedBm || rem.saveId !== resolvedBm.saveId) continue;
      const finalState =
        resolvedBm && (resolvedBm.status === 'read' || resolvedBm.status === 'archived')
          ? 'cancelled'
          : rem.state;
      this.db
        .prepare('INSERT OR REPLACE INTO reminders VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          rem.reminderId,
          input.partitionId,
          rem.postId,
          rem.dueAtMs,
          finalState,
          rem.reminderRev,
          nowMs,
          rem.saveId,
        );
    }

    // Also cancel any pre-existing Core reminders whose bookmark resolved to `read` or `archived`!
    this.db
      .prepare(
        `UPDATE reminders
         SET state = 'cancelled', reminder_rev = reminder_rev + 1, updated_at_ms = ?
         WHERE partition_id = ?
           AND state NOT IN ('completed', 'cancelled')
           AND post_id IN (
             SELECT post_id FROM bm_items WHERE partition_id = ? AND status IN ('read', 'archived')
           )`,
      )
      .run(nowMs, input.partitionId, input.partitionId);

    const newEpoch = Math.max(ledger.authorityEpoch, bundle.fromEpoch) + 1;

    this.db
      .prepare(
        `UPDATE authority_ledger
         SET mode = 'SHARED_SQLITE',
             stable_account_id = COALESCE(stable_account_id, ?),
             authority_epoch = ?, active_migration_id = NULL,
             migration_phase = 'IDLE', footprint_state = ?, clear_epoch = ?, footprint_mutation_rev = ?,
             daily_digest_enabled = ?, recall_json = ?, updated_at_ms = ?
         WHERE partition_id = ?`,
      )
      .run(
        idCheck.resolvedAccountId,
        newEpoch,
        settings.footprintState,
        settings.clearEpoch,
        settings.footprintMutationRev,
        Number(settings.dailyDigestEnabled),
        nextRecall !== undefined ? JSON.stringify(nextRecall) : null,
        nowMs,
        input.partitionId,
      );
    syncRecallMutations(this, input.partitionId, nextRecall);

    // Host notification plan transition (never exported, updated atomically with partition switch/merge):
    // - Replacing a sealed Core backup from EXT_IDB MUST NOT auto-resume stale Desktop plans (`disable = true`).
    // - Merging into an already active SHARED_SQLITE partition keeps an active Desktop plan bound to `newEpoch`
    //   and invalidates old callbacks/tokens, unless merged recall/timeline is now disabled (`disable = true`).
    const hostCheck = inspectRecallHostRow(this);
    const host = hostCheck.status === 'valid' ? hostCheck.host : undefined;
    if (host && host.planPartitionId === input.partitionId) {
      if (replacing) {
        const disabledHost = invalidateRecallHost(host, input.partitionId, true);
        if (disabledHost) writeRecallHost(this, disabledHost, nowMs);
      } else {
        const recallStaysEnabled =
          (nextRecall?.enabled ?? true) && (nextRecall?.timelineEnabled ?? true);
        if (!recallStaysEnabled || !host.enabled || host.planEpoch !== ledger.authorityEpoch) {
          const disabledHost = invalidateRecallHost(host, input.partitionId, true);
          if (disabledHost) writeRecallHost(this, disabledHost, nowMs);
        } else {
          const tokenCleared = invalidateRecallHost(host, input.partitionId, false) ?? host;
          const nextPlanVersion = Math.max(
            tokenCleared.planVersion ?? 0,
            (host.planVersion ?? 0) + 1,
          );
          writeRecallHost(
            this,
            {
              ...tokenCleared,
              planEpoch: newEpoch,
              planVersion: nextPlanVersion,
            },
            nowMs,
          );
        }
      }
    }

    this.db
      .prepare('INSERT OR REPLACE INTO committed_migrations VALUES (?, ?, ?, ?)')
      .run(input.partitionId, input.migrationId, newEpoch, nowMs);
    this.db.prepare('UPDATE migration_sessions SET epoch=? WHERE partition_id=? AND migration_id=?')
      .run(newEpoch, input.partitionId, input.migrationId);
    this.db.prepare('DELETE FROM transfer_parts WHERE partition_id=? AND migration_id=?').run(input.partitionId, input.migrationId);
    this.db.prepare('DELETE FROM migration_staging WHERE partition_id = ?').run(input.partitionId);

    const bmCount = (
      this.db
        .prepare('SELECT COUNT(*) AS c FROM bm_items WHERE partition_id = ?')
        .get(input.partitionId) as { c: number }
    ).c;
    const fpCount = (
      this.db
        .prepare('SELECT COUNT(*) AS c FROM fh_entries WHERE partition_id = ? AND expires_at_ms > ?')
        .get(input.partitionId, nowMs) as { c: number }
    ).c;
    const activeRemCount = (
      this.db
        .prepare("SELECT COUNT(*) AS c FROM reminders WHERE partition_id = ? AND state = 'due'")
        .get(input.partitionId) as { c: number }
    ).c;

    return {
      ok: true as const,
      ledger: this.getAuthorityState(input.partitionId)!,
      mergedStats: {
        bookmarks: Number(bmCount),
        validFootprints: Number(fpCount),
        activeReminders: Number(activeRemCount),
      },
    };
  });
}

/**
 * Reverse Migration (`SHARED_SQLITE -> EXT_IDB`) Step 1:
 * Symmetric source freeze (`REV_FREEZING`) so any concurrent desktop write (e.g., 19th bookmark!)
 * is strictly rejected with `MIGRATION_FROZEN` rather than silently lost!
 */
export function freezeAndExportForReverseMigration(this: SqliteCoreEngine, input: {
  partitionId: string;
  migrationId: string;
  canManageRecall?: boolean;
  callerStableAccountId?: string | null;
  nowMs?: number;
}) {
  const nowMs = input.nowMs ?? Date.now();
  return this.inTransaction(() => {
    const ledger = this.getAuthorityState(input.partitionId);
    if (!ledger) {
      return { ok: false as const, code: 'INVALID_PARTITION' as const, error: '分区不存在' };
    }
    if (ledger.mode !== 'SHARED_SQLITE') {
      return { ok: false as const, code: 'EPOCH_MISMATCH' as const, error: '分区未处于 SHARED_SQLITE 模式' };
    }
    if (ledger.migrationPhase !== 'IDLE' && ledger.activeMigrationId !== input.migrationId) {
      return { ok: false as const, code: 'MIGRATION_FROZEN' as const, error: '已有另一场迁移进行中' };
    }
    const idCheck = validateMigrationStableIdentity(this, {
      partitionId: input.partitionId,
      ledger,
      callerStableAccountId: input.callerStableAccountId,
    });
    if (!idCheck.ok) {
      return idCheck;
    }
    if (input.canManageRecall === false && hasRecallState(ledger.recall)) {
      return {
        ok: false as const,
        code: 'FORBIDDEN' as const,
        error: '缺少那年今日回顾管理权限，无法导出非默认回顾设置',
      };
    }

    this.db
      .prepare(
        `UPDATE authority_ledger
         SET active_migration_id = ?, migration_phase = 'REV_FREEZING', updated_at_ms = ?
         WHERE partition_id = ?`,
      )
      .run(input.migrationId, nowMs, input.partitionId);

    // Invalidate in-flight notify/click tokens while keeping plan recoverable if reverse migration aborts
    const hostCheck = inspectRecallHostRow(this);
    const host = hostCheck.status === 'valid' ? hostCheck.host : undefined;
    if (host && host.planPartitionId === input.partitionId) {
      const nextHost = invalidateRecallHost(host, input.partitionId, false);
      if (nextHost) writeRecallHost(this, nextHost, nowMs);
    }

    const bookmarks = (
      this.db
        .prepare('SELECT * FROM bm_items WHERE partition_id = ?')
        .all(input.partitionId) as Record<string, unknown>[]
    ).map(r => this.rowToBookmark(r));

    const footprints: StoredFootprintRecord[] = (
      this.db
        .prepare('SELECT * FROM fh_entries WHERE partition_id = ? AND expires_at_ms > ?')
        .all(input.partitionId, nowMs).filter(row => row.clear_epoch === ledger.clearEpoch) as Record<string, unknown>[]
    ).map(r => ({
      partitionId: String(r.partition_id),
      postId: String(r.post_id),
      authorHandle: String(r.author_handle),
      authorName: String(r.author_name),
      publishedDate: String(r.published_date),
      text: String(r.text),
      isExcerpt: Number(r.is_excerpt) === 1,
      externalLinks: JSON.parse(String(r.external_links_json)) as ExternalLink[],
      seenAtMs: Number(r.seen_at_ms),
      expiresAtMs: Number(r.expires_at_ms),
      clearEpoch: Number(r.clear_epoch),
    }));

    const timelines: StoredTimelineRecord[] = (
      this.db
        .prepare('SELECT * FROM tm_posts WHERE partition_id = ?')
        .all(input.partitionId) as Record<string, unknown>[]
    ).map(r => rowToTimelineRecord(r));

    const reminders = this.listReminders(input.partitionId);
    const tombstones: StoredTombstoneRecord[] = (
      this.db
        .prepare('SELECT * FROM bm_tombstones WHERE partition_id = ?')
        .all(input.partitionId) as Record<string, unknown>[]
    ).map(r => ({
      partitionId: String(r.partition_id),
      postId: String(r.post_id),
      deletedSaveId: String(r.deleted_save_id),
      deletedAtMs: Number(r.deleted_at_ms),
      mutationId: String(r.mutation_id),
    }));

    const receipts = this.db.prepare(`SELECT mutation_id,post_id,save_id,status,updated_rev,NULL AS deleted_at_ms,
        CASE WHEN EXISTS (SELECT 1 FROM state_mutations sm WHERE sm.partition_id=am.partition_id
          AND sm.mutation_id=am.mutation_id) THEN 'state' ELSE 'upsert' END AS operation
      FROM applied_mutations am WHERE partition_id=? UNION ALL
      SELECT mutation_id,post_id,save_id,NULL,0,deleted_at_ms,'delete' FROM deleted_mutations WHERE partition_id=?`)
      .all(input.partitionId, input.partitionId).map(row => ({
        partitionId: input.partitionId, mutationId: String(row.mutation_id), postId: String(row.post_id),
        operation: row.operation as 'delete' | 'state' | 'upsert', saveId: String(row.save_id), updatedRev: Number(row.updated_rev),
        status: row.status == null ? undefined : row.status as 'unread' | 'read' | 'archived',
        deletedAtMs: row.deleted_at_ms == null ? undefined : Number(row.deleted_at_ms),
      }));
    const bundle: PartitionMigrationBundle = {
      receipts,
      partitionId: input.partitionId,
      migrationId: input.migrationId,
      fromEpoch: ledger.authorityEpoch,
      settings: migrationSettings(ledger),
      bookmarks,
      footprints,
      timelines,
      reminders,
      tombstones,
    };

    return {
      ok: true as const,
      ledger: this.getAuthorityState(input.partitionId)!,
      bundle,
      bundleSha256: computeBundleSha256(bundle),
    };
  });
}

export function abortReverseMigration(this: SqliteCoreEngine, partitionId: string, migrationId: string, nowMs = Date.now()) {
  return this.inTransaction(() => {
    this.db.prepare('DELETE FROM transfer_parts WHERE partition_id=? AND migration_id=?').run(partitionId, migrationId);
    if (this.reverseSnapshots.get(partitionId)?.migrationId === migrationId) this.reverseSnapshots.delete(partitionId);
    const ledger = this.getAuthorityState(partitionId);
    if (!ledger) {
      return { ok: false as const, code: 'INVALID_PARTITION' as const, error: '分区不存在' };
    }
    if (ledger.mode === 'EXT_IDB') {
      return { ok: false as const, code: 'EPOCH_MISMATCH' as const, error: '回迁已提交，不可回滚' };
    }
    if (ledger.activeMigrationId === migrationId) {
      this.db
        .prepare(
          `UPDATE authority_ledger
           SET active_migration_id = NULL, migration_phase = 'IDLE', updated_at_ms = ?
           WHERE partition_id = ?`,
        )
        .run(nowMs, partitionId);
    }
    return { ok: true as const, ledger: this.getAuthorityState(partitionId)! };
  });
}

export function commitReverseMigration(
  this: SqliteCoreEngine,
  partitionId: string,
  migrationId: string,
  nowMs = Date.now(),
  canManageRecall?: boolean,
  callerStableAccountId?: string | null,
) {
  return this.inTransaction(() => {
    const ledger = this.getAuthorityState(partitionId);
    if (!ledger) {
      return { ok: false as const, code: 'INVALID_PARTITION' as const, error: '分区不存在' };
    }
    if (ledger.activeMigrationId && ledger.activeMigrationId !== migrationId) {
      return { ok: false as const, code: 'MIGRATION_FROZEN' as const, error: '已有另一场迁移' };
    }
    const idCheck = validateMigrationStableIdentity(this, {
      partitionId,
      ledger,
      callerStableAccountId,
    });
    if (!idCheck.ok) {
      return idCheck;
    }
    // Idempotent reconciliation when commit receipt was lost (`ARCHITECTURE.md §4.2 #⑦`)
    if (ledger.mode === 'EXT_IDB' && ledger.migrationPhase === 'IDLE') {
      return { ok: true as const, ledger };
    }
    if (ledger.activeMigrationId !== migrationId) {
      return { ok: false as const, code: 'INVALID_INPUT' as const, error: 'migrationId 不匹配' };
    }
    if (canManageRecall === false && hasRecallState(ledger.recall)) {
      return {
        ok: false as const,
        code: 'FORBIDDEN' as const,
        error: '缺少那年今日回顾管理权限，无法提交含非默认回顾状态的回迁',
      };
    }
    const nextEpoch = ledger.authorityEpoch + 1;
    this.db
      .prepare(
        `UPDATE authority_ledger
         SET mode = 'EXT_IDB', authority_epoch = ?, active_migration_id = NULL,
             migration_phase = 'IDLE', updated_at_ms = ?
         WHERE partition_id = ?`,
      )
      .run(nextEpoch, nowMs, partitionId);
    const hostCheck = inspectRecallHostRow(this);
    const host = hostCheck.status === 'valid' ? hostCheck.host : undefined;
    if (host && host.planPartitionId === partitionId) {
      const disabledHost = invalidateRecallHost(host, partitionId, true);
      if (disabledHost) writeRecallHost(this, disabledHost, nowMs);
    }
    this.db.prepare('DELETE FROM fh_entries WHERE partition_id=?').run(partitionId);
    this.db.prepare('UPDATE migration_sessions SET epoch=? WHERE partition_id=? AND migration_id=?')
      .run(nextEpoch, partitionId, migrationId);
    this.db.prepare('DELETE FROM transfer_parts WHERE partition_id=? AND migration_id=?').run(partitionId, migrationId);
    if (this.reverseSnapshots.get(partitionId)?.migrationId === migrationId) this.reverseSnapshots.delete(partitionId);
    return { ok: true as const, ledger: this.getAuthorityState(partitionId)! };
  });
}
