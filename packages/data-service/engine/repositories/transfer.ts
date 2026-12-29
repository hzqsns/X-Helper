import { createHash } from 'node:crypto';
import { CHUNK_BYTES, validBatch, type Batch, type PartitionMigrationBundle } from '@xh/contracts';
import type { SqliteCoreEngine } from '../database';

const sha = (input: Buffer) => createHash('sha256').update(input).digest('hex');
const invalid = { ok: false as const, code: 'INVALID_INPUT' as const, error: '分片或迁移校验失败' };

export function transfer(this: SqliteCoreEngine, op: string, p: Batch & { nowMs?: number }) {
  const { partitionId: id, migrationId: mid } = p;
  const ledger = this.getAuthorityState(id);
  if (!ledger || ledger.activeMigrationId && ledger.activeMigrationId !== mid) return invalid;
  const session = this.db.prepare('SELECT epoch FROM migration_sessions WHERE partition_id=? AND migration_id=?').get(id, mid);
  if (!session || session.epoch != null) return invalid;
  const insert = this.db.prepare('INSERT INTO transfer_parts VALUES (?, ?, ?, ?, ?, ?, ?)');
  const part = this.db.prepare('SELECT * FROM transfer_parts WHERE partition_id=? AND migration_id=? AND part=?');
  if (op === 'core.migrateBatch') {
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
        !Number.isSafeInteger(bundle.fromEpoch) || bundle.fromEpoch < 1 ||
        (ledger.mode === 'EXT_IDB' && ledger.authorityEpoch > bundle.fromEpoch) ||
        ![bundle.bookmarks, bundle.footprints, bundle.reminders, bundle.timelines, bundle.tombstones, bundle.receipts ?? []]
          .every(rows => Array.isArray(rows) && rows.every(row => row?.partitionId === id)) ||
        bundle.bookmarks.some(bm => !bm.saveId)) return invalid;
    return this.stageForwardMigration({ displayHandle: ledger.displayHandle, bundle,
      expectedSha256: p.sha256, nowMs: p.nowMs });
  }
  if (op === 'core.reverseMigrateFreezeAndExport') {
    const cached = part.get(id, mid, 0);
    if (cached && ledger.activeMigrationId === mid) return { ok: true as const, total: cached.total, sha256: cached.sha };
    return this.inTransaction(() => {
      const out = this.freezeAndExportForReverseMigration(p);
      if (!out.ok) return out;
      const bytes = Buffer.from(JSON.stringify(out.bundle));
      const total = Math.ceil(bytes.length / CHUNK_BYTES);
      for (let i = 0; i < total; i++) {
        const slice = bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
        insert.run(id, mid, i, sha(slice), total, out.bundleSha256, slice);
      }
      return { ok: true as const, total, sha256: out.bundleSha256 };
    });
  }
  if (op === 'core.reverseMigrateBatch' && ledger.activeMigrationId === mid && Number.isSafeInteger(p.index)) {
    const row = part.get(id, mid, p.index);
    if (row) return { ok: true as const, digest: row.digest, data: Buffer.from(row.content as Uint8Array).toString('base64') };
  }
  return invalid;
}
