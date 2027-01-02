import { transfer, type ReverseSnapshot } from './repositories/transfer';
// Dedicated single-writer SQLite worker (`worker_threads` + built-in `node:sqlite` DatabaseSync).
// Runs identically inside Electron 45.7.0 Main's embedded Node 24.23.0 (SQLite 3.54.1, zero RunAsNode dependency)
// and CLI Node 22.22+ for Vitest integration tests.

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { initSchema } from './schema';
import type { WorkerInitConfig } from './models';
import {
  rowToLedger,
  getAuthorityState,
  listPartitions,
  ensurePartition,
  listPairings,
  pairProfile,
  revokePairing,
  grantRecallManagement,
  revokeRecallManagement,
  verifyAuth,
  checkWritableShared,
} from './repositories/authority';
import {
  rowToBookmark,
  writeBookmarkRow,
  getBookmark,
  getAppliedMutation,
  reconcileBookmarkMutation,
  bookmarkUpsert,
  bookmarkUpdateState,
  bookmarkDelete,
  listReminders,
  addReminder,
} from './repositories/bookmarks';
import { mediaBatch } from './media/transfer';
import { recoverMedia, storeMediaAsset } from './media/assets';
import { footprintRecord, footprintControl, timelineImportBatch } from './repositories/activity';
import {
  getAppliedRecallMutation,
  getRecallHost,
  inspectPartitionRecallPreflight,
  listRecallPartitions,
  recall,
} from './repositories/recall';
import { queryBookmarkLiveInsights } from './queries/insights';
import { searchPartition } from './queries/search';
import {
  stageForwardMigration,
  abortForwardMigration,
  commitForwardMigration,
  freezeAndExportForReverseMigration,
  abortReverseMigration,
  commitReverseMigration,
} from './repositories/migration';

export class SqliteCoreEngine {
  readonly db: DatabaseSync;
  readonly mediaDir: string;
  readonly sqliteVersion: string;
  readonly reverseSnapshots = new Map<string, ReverseSnapshot>();

  constructor(config: WorkerInitConfig) {
    mkdirSync(dirname(config.dbPath), { recursive: true, mode: 0o700 });
    mkdirSync(join(config.mediaDir, '.tmp'), { recursive: true, mode: 0o700 });
    mkdirSync(join(config.mediaDir, '.trash'), { recursive: true, mode: 0o700 });
    this.mediaDir = config.mediaDir;

    this.db = new DatabaseSync(config.dbPath);
    try {
      // Zero busy_timeout during initial exclusive lock acquisition so a second writer fails IMMEDIATELY!
      this.db.exec('PRAGMA busy_timeout = 0;');
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA locking_mode = EXCLUSIVE;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      // Force immediate OS exclusive write lock acquisition!
      this.db.exec('BEGIN IMMEDIATE; COMMIT;');
    } catch (err) {
      try {
        this.db.close();
      } catch {
        /* ignore close error */
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`CORE_LOCK_CONFLICT: ${msg}`, { cause: err });
    }

    const verRow = this.db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
    this.sqliteVersion = verRow.v;
    initSchema(this.db);
    recoverMedia(this, Date.now());
  }

  private txDepth = 0;

  inTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `xh_sp_${this.txDepth}`;
      this.txDepth += 1;
      this.db.exec(`SAVEPOINT ${sp};`);
      try {
        const out = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        return out;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
          this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        } catch {
          /* ignore rollback error */
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    this.txDepth = 1;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const out = fn();
      this.db.exec('COMMIT;');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        /* ignore rollback error */
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  inReadSnapshot<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.db.exec('BEGIN;');
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT;');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        /* ignore rollback error */
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  getRuntimeInfo() {
    return {
      nodeVersion: process.versions.node,
      electronVersion: process.versions.electron ?? null,
      sqliteVersion: this.sqliteVersion,
    };
  }

  close() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      /* ignore checkpoint error on close */
    }
    this.db.close();
  }

  readonly rowToLedger = rowToLedger;
  readonly getAuthorityState = getAuthorityState;
  readonly listPartitions = listPartitions;
  readonly ensurePartition = ensurePartition;
  readonly listPairings = listPairings;
  readonly pairProfile = pairProfile;
  readonly revokePairing = revokePairing;
  readonly grantRecallManagement = grantRecallManagement;
  readonly revokeRecallManagement = revokeRecallManagement;
  readonly verifyAuth = verifyAuth;
  readonly checkWritableShared = checkWritableShared;
  readonly rowToBookmark = rowToBookmark;
  readonly writeBookmarkRow = writeBookmarkRow;
  readonly getBookmark = getBookmark;
  readonly getAppliedMutation = getAppliedMutation;
  readonly reconcileBookmarkMutation = reconcileBookmarkMutation;
  readonly bookmarkUpsert = bookmarkUpsert;
  readonly bookmarkUpdateState = bookmarkUpdateState;
  readonly bookmarkDelete = bookmarkDelete;
  readonly listReminders = listReminders;
  readonly addReminder = addReminder;
  readonly storeMediaAsset = storeMediaAsset;
  readonly footprintRecord = footprintRecord;
  readonly footprintControl = footprintControl;
  readonly timelineImportBatch = timelineImportBatch;
  readonly recall = recall;
  readonly getRecallHost = getRecallHost;
  readonly inspectPartitionRecallPreflight = inspectPartitionRecallPreflight;
  readonly listRecallPartitions = listRecallPartitions;
  readonly getAppliedRecallMutation = getAppliedRecallMutation;
  readonly queryBookmarkLiveInsights = queryBookmarkLiveInsights;
  readonly searchPartition = searchPartition;
  claimMigration(partitionId: string, migrationId: string, pairingId: string, direction: string, create: boolean) {
    if (!this.db.prepare('SELECT 1 FROM pairings WHERE pairing_id=? AND partition_id=? AND revoked_at_ms IS NULL')
      .get(pairingId, partitionId)) return false;
    if (create) {
      this.db.prepare('INSERT OR IGNORE INTO migration_sessions VALUES (?, ?, ?, ?, NULL)')
        .run(partitionId, migrationId, pairingId, direction);
    }
    return !!this.db.prepare('SELECT 1 FROM migration_sessions WHERE partition_id=? AND migration_id=? AND pairing_id=? AND direction=?')
      .get(partitionId, migrationId, pairingId, direction);
  }

  migrationStatus(partitionId: string, migrationId: string, pairingId: string) {
    return this.db.prepare(`SELECT direction, epoch,
        (SELECT COUNT(*) FROM transfer_parts t WHERE t.partition_id=s.partition_id AND t.migration_id=s.migration_id) AS received,
        (SELECT sha FROM transfer_parts t WHERE t.partition_id=s.partition_id AND t.migration_id=s.migration_id AND part=0) AS sha
      FROM migration_sessions s WHERE partition_id=? AND migration_id=? AND pairing_id=?`)
      .get(partitionId, migrationId, pairingId) ?? null;
  }

  cancelUncommitted(partitionId: string, migrationId: string) {
    return this.inTransaction(() => {
      const session = this.db.prepare('SELECT direction FROM migration_sessions WHERE partition_id=? AND migration_id=? AND epoch IS NULL')
        .get(partitionId, migrationId);
      if (!session) return false;
      if (this.reverseSnapshots.get(partitionId)?.migrationId === migrationId) this.reverseSnapshots.delete(partitionId);
      this.db.prepare('DELETE FROM transfer_parts WHERE partition_id=? AND migration_id=?').run(partitionId, migrationId);
      this.db.prepare('DELETE FROM migration_staging WHERE partition_id=? AND migration_id=?').run(partitionId, migrationId);
      this.db.prepare(`UPDATE authority_ledger SET active_migration_id=NULL,migration_phase='IDLE'
        WHERE partition_id=? AND active_migration_id=? AND migration_phase IN ('FWD_COPY_VERIFY','REV_FREEZING')`)
        .run(partitionId, migrationId);
      this.db.prepare('DELETE FROM migration_sessions WHERE partition_id=? AND migration_id=? AND epoch IS NULL')
        .run(partitionId, migrationId);
      return true;
    });
  }

  readonly mediaBatch = mediaBatch;
  readonly transfer = transfer;
  readonly stageForwardMigration = stageForwardMigration;
  readonly abortForwardMigration = abortForwardMigration;
  readonly commitForwardMigration = commitForwardMigration;
  readonly freezeAndExportForReverseMigration = freezeAndExportForReverseMigration;
  readonly abortReverseMigration = abortReverseMigration;
  readonly commitReverseMigration = commitReverseMigration;
}
