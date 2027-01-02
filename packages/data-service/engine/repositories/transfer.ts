import { createHash } from 'node:crypto';
import {
  CHUNK_BYTES,
  hasRecallState,
  isValidPostId,
  isValidRecallAccountId,
  validBatch,
  validMigrationSettings,
  type Batch,
  type PartitionMigrationBundle,
} from '@xh/contracts';
import { hasRecallManagementGrant, migrationRequiresRecallGrant } from '@xh/domain/migration';
import type { SqliteCoreEngine } from '../database';
import { validateMigrationStableIdentity } from './recall';

const sha = (input: Uint8Array) => createHash('sha256').update(input).digest('hex');
const invalid = { ok: false as const, code: 'INVALID_INPUT' as const, error: '分片或迁移校验失败' };
const forbiddenSession = {
  ok: false as const,
  code: 'FORBIDDEN' as const,
  error: '迁移会话归属不匹配或配对授权已失效',
};
const forbiddenRecall = {
  ok: false as const,
  code: 'FORBIDDEN' as const,
  error: '缺少那年今日回顾管理权限，无法迁入或导出非默认回顾设置',
};

// Only immutable facts about the frozen bytes. Never cache a caller's access decision.
export interface ReverseSnapshot {
  readonly migrationId: string;
  readonly sha256: string;
  readonly digests: readonly string[];
  readonly requiresRecall: boolean;
}

// A restarted Worker can resume an older freeze without a schema upgrade. Verify
// the entire stored snapshot once before trusting any part or its recall marker.
function recoverSnapshot(engine: SqliteCoreEngine, id: string, mid: string) {
  const rows = engine.db.prepare(
    'SELECT * FROM transfer_parts WHERE partition_id=? AND migration_id=? ORDER BY part',
  ).all(id, mid);
  const sha256 = rows[0]?.sha;
  if (typeof sha256 !== 'string') return;
  const chunks: Uint8Array[] = [];
  const digests: string[] = [];
  for (const row of rows) {
    if (row.part !== chunks.length || row.total !== rows.length || row.sha !== sha256 ||
        !(row.content instanceof Uint8Array) || row.content.length > CHUNK_BYTES) return;
    const digest = sha(row.content);
    if (digest !== row.digest) return;
    chunks.push(row.content);
    digests.push(digest);
  }
  const bytes = Buffer.concat(chunks);
  if (sha(bytes) !== sha256) return;
  try {
    const bundle = JSON.parse(bytes.toString('utf8')) as Partial<PartitionMigrationBundle>;
    if (bundle.partitionId !== id || bundle.migrationId !== mid || !validMigrationSettings(bundle.settings)) return;
    const snapshot = { migrationId: mid, sha256, digests, requiresRecall: hasRecallState(bundle.settings.recall) };
    engine.reverseSnapshots.set(id, snapshot);
    return snapshot;
  } catch {
    return;
  }
}

export function transfer(
  this: SqliteCoreEngine,
  op: string,
  p: Batch & {
    nowMs?: number;
    pairingId?: string;
    canManageRecall?: boolean;
    callerStableAccountId?: string | null;
  },
) {
  const { partitionId: id, migrationId: mid } = p;
  const ledger = this.getAuthorityState(id);
  if (!ledger || (ledger.activeMigrationId && ledger.activeMigrationId !== mid)) return invalid;
  const expectedDirection = op.startsWith('core.reverse') ? 'reverse' : 'forward';
  const session = this.db
    .prepare(
      'SELECT pairing_id, direction, epoch FROM migration_sessions WHERE partition_id=? AND migration_id=?',
    )
    .get(id, mid) as { pairing_id?: unknown; direction?: unknown; epoch?: unknown } | undefined;
  if (!session || session.epoch != null) return invalid;
  if (session.direction !== expectedDirection) return forbiddenSession;

  const sessionPairingId = typeof session.pairing_id === 'string' ? session.pairing_id : '';
  if (!sessionPairingId || (p.pairingId !== undefined && p.pairingId !== sessionPairingId)) {
    return forbiddenSession;
  }
  const ownerPairing = this.listPairings().find(g => g.pairingId === sessionPairingId);
  if (
    !ownerPairing ||
    ownerPairing.revokedAtMs !== null ||
    ownerPairing.partitionId !== id ||
    !ownerPairing.capabilities.includes('import_delete') ||
    (expectedDirection === 'reverse' && !ownerPairing.capabilities.includes('read_search'))
  ) {
    return forbiddenSession;
  }
  const effectiveCanManageRecall = (p.canManageRecall ?? true) && hasRecallManagementGrant(ownerPairing);
  const effectiveCallerAccountId =
    p.callerStableAccountId !== undefined ? p.callerStableAccountId : ownerPairing.stableAccountId;

  const insert = this.db.prepare('INSERT INTO transfer_parts VALUES (?, ?, ?, ?, ?, ?, ?)');
  const part = this.db.prepare('SELECT * FROM transfer_parts WHERE partition_id=? AND migration_id=? AND part=?');
  if (op === 'core.migrateBatch') {
    const idCheck = validateMigrationStableIdentity(this, {
      partitionId: id,
      ledger,
      callerStableAccountId: effectiveCallerAccountId,
    });
    if (!idCheck.ok) return idCheck;
    if (!effectiveCanManageRecall && ledger.mode === 'SHARED_SQLITE' && hasRecallState(ledger.recall)) {
      return forbiddenRecall;
    }
    if (!validBatch(p)) return invalid;
    const bytes = Buffer.from(p.data, 'base64');
    if (bytes.length > CHUNK_BYTES || sha(bytes) !== p.digest) return invalid;
    const existing = part.get(id, mid, p.index);
    if (existing) {
      if (existing.sha !== p.sha256 || existing.total !== p.total || existing.digest !== p.digest) return invalid;
    } else {
      if (p.index !== 0) {
        const previous = part.get(id, mid, p.index - 1);
        if (previous?.sha !== p.sha256 || previous.total !== p.total) return invalid;
      }
      insert.run(id, mid, p.index, p.digest, p.total, p.sha256, bytes);
    }
    return { ok: true as const, index: p.index };
  }
  if (op === 'core.migrateStageForward') {
    const rows = this.db.prepare('SELECT * FROM transfer_parts WHERE partition_id=? AND migration_id=? ORDER BY part').all(id, mid);
    if (!rows.length || rows.some((row, i) => row.part !== i || row.total !== rows.length || row.sha !== p.sha256)) return invalid;
    const bytes = Buffer.concat(rows.map(row => Buffer.from(row.content as Uint8Array)));
    if (sha(bytes) !== p.sha256) return invalid;
    const bundle: PartitionMigrationBundle = JSON.parse(bytes.toString('utf8'));
    if (bundle.migrationId !== mid || bundle.partitionId !== id ||
        !validMigrationSettings(bundle.settings) ||
        !Number.isSafeInteger(bundle.fromEpoch) || bundle.fromEpoch < 1 ||
        (ledger.mode === 'EXT_IDB' && ledger.authorityEpoch > bundle.fromEpoch) ||
        ![bundle.bookmarks, bundle.footprints, bundle.reminders, bundle.timelines, bundle.tombstones, bundle.receipts ?? []]
          .every(rows => Array.isArray(rows) && rows.every(row => row?.partitionId === id)) ||
        bundle.timelines.some(tm =>
          !isValidPostId(tm.postId) ||
          typeof tm.text !== 'string' ||
          (tm.source !== 'official_archive' && tm.source !== 'web_passive') ||
          (tm.publishedAtMs !== undefined && tm.publishedAtMs !== null &&
            (typeof tm.publishedAtMs !== 'number' || !Number.isSafeInteger(tm.publishedAtMs) || tm.publishedAtMs < 0)) ||
          (tm.authorAccountId !== undefined && tm.authorAccountId !== null && !isValidRecallAccountId(tm.authorAccountId)),
        ) ||
        bundle.bookmarks.some(bm => !bm.saveId)) return invalid;
    const idCheck = validateMigrationStableIdentity(this, {
      partitionId: id,
      ledger,
      callerStableAccountId: effectiveCallerAccountId,
      bundle,
    });
    if (!idCheck.ok) {
      this.inTransaction(() => {
        this.db.prepare('DELETE FROM transfer_parts WHERE partition_id=? AND migration_id=?').run(id, mid);
        if (ledger.activeMigrationId !== mid) {
          this.db.prepare('DELETE FROM migration_sessions WHERE partition_id=? AND migration_id=? AND epoch IS NULL').run(id, mid);
        }
      });
      return idCheck;
    }
    if (
      !effectiveCanManageRecall &&
      migrationRequiresRecallGrant({
        sourceRecall: bundle.settings.recall,
        targetRecall: ledger.recall,
        replacingSealedTarget: ledger.mode === 'EXT_IDB',
      })
    ) {
      this.inTransaction(() => {
        this.db.prepare('DELETE FROM transfer_parts WHERE partition_id=? AND migration_id=?').run(id, mid);
        if (ledger.activeMigrationId !== mid) {
          this.db.prepare('DELETE FROM migration_sessions WHERE partition_id=? AND migration_id=? AND epoch IS NULL').run(id, mid);
        }
      });
      return forbiddenRecall;
    }
    return this.stageForwardMigration({
      displayHandle: ledger.displayHandle,
      stableAccountId: effectiveCallerAccountId ?? ledger.stableAccountId,
      bundle,
      expectedSha256: p.sha256,
      canManageRecall: effectiveCanManageRecall,
      nowMs: p.nowMs,
    });
  }
  const readFrozenPart = (index: number) => {
    if (ledger.mode !== 'SHARED_SQLITE' || ledger.migrationPhase !== 'REV_FREEZING' ||
        ledger.activeMigrationId !== mid || !Number.isSafeInteger(index) || index < 0) return invalid;
    const row = part.get(id, mid, index);
    if (!row || !(row.content instanceof Uint8Array) || row.content.length > CHUNK_BYTES) return invalid;
    const snapshot = this.reverseSnapshots.get(id) ?? recoverSnapshot(this, id, mid);
    const digest = snapshot?.digests[index];
    if (!snapshot || snapshot.migrationId !== mid || snapshot.sha256 !== row.sha ||
        snapshot.digests.length !== row.total || !digest || digest !== row.digest) return invalid;
    if (!effectiveCanManageRecall && snapshot.requiresRecall) return forbiddenRecall;
    if (sha(row.content) !== digest) return invalid;
    return { ok: true as const, digest, content: row.content, total: snapshot.digests.length, sha256: snapshot.sha256 };
  };

  if (op === 'core.reverseMigrateFreezeAndExport') {
    const idCheck = validateMigrationStableIdentity(this, {
      partitionId: id,
      ledger,
      callerStableAccountId: effectiveCallerAccountId,
    });
    if (!idCheck.ok) {
      if (ledger.activeMigrationId !== mid) {
        this.inTransaction(() => {
          this.db.prepare('DELETE FROM migration_sessions WHERE partition_id=? AND migration_id=? AND epoch IS NULL').run(id, mid);
        });
      }
      return idCheck;
    }
    if (!effectiveCanManageRecall && hasRecallState(ledger.recall)) {
      if (ledger.activeMigrationId !== mid) {
        this.inTransaction(() => {
          this.db.prepare('DELETE FROM migration_sessions WHERE partition_id=? AND migration_id=? AND epoch IS NULL').run(id, mid);
        });
      }
      return forbiddenRecall;
    }
    if (ledger.activeMigrationId === mid) {
      const cached = readFrozenPart(0);
      if (!cached.ok) return cached;
      return { ok: true as const, total: cached.total, sha256: cached.sha256 };
    }
    return this.inTransaction(() => {
      const out = this.freezeAndExportForReverseMigration({
        ...p,
        canManageRecall: effectiveCanManageRecall,
        callerStableAccountId: effectiveCallerAccountId,
      });
      if (!out.ok) return out;
      const bytes = Buffer.from(JSON.stringify(out.bundle));
      const total = Math.ceil(bytes.length / CHUNK_BYTES);
      const digests: string[] = [];
      for (let i = 0; i < total; i++) {
        const slice = bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
        const digest = sha(slice);
        digests.push(digest);
        insert.run(id, mid, i, digest, total, out.bundleSha256, slice);
      }
      this.reverseSnapshots.set(id, {
        migrationId: mid, sha256: out.bundleSha256, digests, requiresRecall: hasRecallState(out.bundle.settings.recall),
      });
      return { ok: true as const, total, sha256: out.bundleSha256 };
    });
  }
  if (op === 'core.reverseMigrateBatch') {
    const idCheck = validateMigrationStableIdentity(this, {
      partitionId: id,
      ledger,
      callerStableAccountId: effectiveCallerAccountId,
    });
    if (!idCheck.ok) return idCheck;
    if (!effectiveCanManageRecall && hasRecallState(ledger.recall)) return forbiddenRecall;
    const row = readFrozenPart(p.index);
    if (!row.ok) return row;
    return { ok: true as const, digest: row.digest, data: Buffer.from(row.content).toString('base64') };
  }
  return invalid;
}
