import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { CHUNK_BYTES, hasRecallState, validBatch, type Batch } from '@xh/contracts';
import { hasRecallManagementGrant } from '@xh/domain/migration';
import type { SqliteCoreEngine } from '../database';
import { validExt } from './assets';

const invalid = { ok: false as const, code: 'INVALID_INPUT' as const, error: '媒体未通过校验，请保留原始副本' };
const hash = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

export function mediaBatch(this: SqliteCoreEngine, pairingId: string,
  p: Batch & { postId: string; saveId: string; ext: string }) {
  const { partitionId: id, migrationId: mid, postId, saveId, sha256, index } = p;
  const session = this.migrationStatus(id, mid, pairingId);
  const ledger = this.getAuthorityState(id);
  // Direction comes from the committed session, never the caller's payload.
  const grant = this.listPairings().find(g => g.pairingId === pairingId && g.partitionId === id);
  if (!session || !grant || grant.revokedAtMs !== null || !grant.capabilities.includes('import_delete') ||
      (session.direction === 'reverse' && (!grant.capabilities.includes('read_search') ||
        (hasRecallState(ledger?.recall) && !hasRecallManagementGrant(grant))))) {
    return { ok: false as const, code: 'FORBIDDEN' as const, error: '迁移会话归属不匹配或媒体访问权限不足' };
  }
  if (!session.epoch || ledger?.authorityEpoch !== session.epoch || ledger.migrationPhase !== 'IDLE' ||
      !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(index) || index < 0) return invalid;
  const bm = this.getBookmark(id, postId);
  if (!bm || bm.saveId !== saveId || !bm.mediaSha256s.includes(sha256)) {
    return { ok: false as const, code: 'STALE_CONTEXT' as const, error: '收藏已变化' };
  }
  if (session.direction === 'reverse' && ledger.mode === 'EXT_IDB') {
    const asset = this.db.prepare(`SELECT ext, byte_size FROM bm_media_links JOIN media_assets USING(sha256)
      WHERE partition_id=? AND post_id=? AND save_id=? AND sha256=?`).get(id, postId, saveId, sha256);
    if (!asset || !validExt(asset.ext)) return invalid;
    const size = Number(asset.byte_size);
    const total = Math.ceil(size / CHUNK_BYTES);
    if (index >= total) return invalid;
    const bytes = Buffer.alloc(Math.min(CHUNK_BYTES, size - index * CHUNK_BYTES));
    let fd: number | undefined;
    try {
      fd = openSync(join(this.mediaDir, sha256.slice(0, 2), sha256 + '.' + asset.ext), 'r');
      if (readSync(fd, bytes, 0, bytes.length, index * CHUNK_BYTES) !== bytes.length) return invalid;
    } catch {
      return invalid;
    } finally { if (fd !== undefined) closeSync(fd); }
    return { ok: true as const, data: bytes.toString('base64'), digest: hash(bytes), total };
  }
  if (session.direction !== 'forward' || ledger.mode !== 'SHARED_SQLITE' || !validBatch(p) || !validExt(p.ext)) return invalid;
  const bytes = Buffer.from(p.data, 'base64');
  if (!bytes.length || bytes.length > CHUNK_BYTES || hash(bytes) !== p.digest) return invalid;
  const keys = [id, mid, saveId, sha256];
  this.db.prepare('INSERT OR REPLACE INTO media_parts VALUES (?, ?, ?, ?, ?, ?, ?)').run(...keys, index, p.total, bytes);
  if (index + 1 < p.total) return { ok: true as const, ready: false };
  const where = ' WHERE partition_id=? AND migration_id=? AND save_id=? AND sha=?';
  const parts = this.db.prepare('SELECT * FROM media_parts' + where + ' ORDER BY part').all(...keys);
  if (parts.length !== p.total || parts.some((row, i) => row.part !== i || row.total !== p.total)) return invalid;
  const buf = Buffer.concat(parts.map(part => Buffer.from(part.content as Uint8Array)));
  if (hash(buf) !== sha256) return invalid;
  const out = this.storeMediaAsset({ partitionId: id, authorityEpoch: ledger.authorityEpoch, saveId, postId,
    ext: p.ext, tier: 'full', expectedSha256: sha256, bytesBase64: buf.toString('base64') });
  if (!out.ok) return out;
  this.db.prepare('DELETE FROM media_parts' + where).run(...keys);
  return { ok: true as const, ready: true };
}
