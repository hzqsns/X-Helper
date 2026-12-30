import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import type { SqliteCoreEngine } from '../database';
import type { MediaStoreInput } from '../models';

/**
 * Stores content-addressed media binary atomically and increments `ref_count` inside the
 * serialized single-thread Worker queue (`DATA-AND-CONTRACTS.md §2.1`).
 */
export function storeMediaAsset(this: SqliteCoreEngine, input: MediaStoreInput) {
  const nowMs = input.nowMs ?? Date.now();
  const buf = Buffer.from(input.bytesBase64, 'base64');
  const sha256 = createHash('sha256').update(buf).digest('hex');
  if (input.expectedSha256 && input.expectedSha256 !== sha256) {
    return { ok: false as const, code: 'INVALID_INPUT' as const, error: '媒体 SHA-256 校验失败' };
  }

  return this.inTransaction(() => {
    const gate = this.checkWritableShared(input.partitionId, input.authorityEpoch);
    if (!gate.ok) return gate;

    const bm = this.getBookmark(input.partitionId, input.postId);
    if (!bm || !input.saveId || bm.saveId !== input.saveId) {
      return {
        ok: false as const,
        code: 'TOMBSTONE_SUPPRESSED' as const,
        error: '关联收藏不存在或已删除，中止媒体挂载防复活',
      };
    }

    if (!['webp', 'jpg', 'png', 'mp4'].includes(input.ext)) {
      return { ok: false as const, code: 'INVALID_INPUT' as const, error: '媒体格式无效' };
    }
    const prefixDir = join(this.mediaDir, sha256.slice(0, 2));
    mkdirSync(prefixDir, { recursive: true, mode: 0o700 });
    const asset = this.db.prepare('SELECT ext FROM media_assets WHERE sha256=?').get(sha256);
    const ext = asset?.ext ?? input.ext;
    if (!validExt(ext)) throw Error('INVALID_MEDIA_EXTENSION');
    const finalPath = join(prefixDir, sha256 + '.' + ext);
    if (!verified(finalPath, sha256)) {
      const tmp = join(this.mediaDir, '.tmp', randomUUID() + '.' + ext);
      writeFileSync(tmp, buf, { mode: 0o600, flag: 'wx', flush: true });
      if (!verified(tmp, sha256)) throw Error('MEDIA_VERIFICATION_FAILED');
      renameSync(tmp, finalPath);
    }
    this.db.prepare('INSERT OR REPLACE INTO bm_media_links VALUES (?, ?, ?, ?)')
      .run(input.partitionId, input.postId, sha256, input.saveId);
    this.db.prepare(`INSERT INTO media_assets VALUES (?, ?, ?, ?, (SELECT COUNT(*) FROM bm_media_links WHERE sha256=?), ?)
      ON CONFLICT(sha256) DO UPDATE SET ref_count=excluded.ref_count`)
      .run(sha256, ext, input.tier, buf.length, sha256, nowMs);
    if (!bm.mediaSha256s.includes(sha256)) {
      this.writeBookmarkRow({ ...bm, mediaSha256s: [...bm.mediaSha256s, sha256], updatedRev: bm.updatedRev + 1 });
    }

    const row = this.db
      .prepare('SELECT ref_count FROM media_assets WHERE sha256 = ?')
      .get(sha256) as { ref_count: number };
    return { ok: true as const, sha256, refCount: Number(row.ref_count), filePath: finalPath };
  });
}


export function validExt(value: unknown): value is MediaStoreInput['ext'] {
  return typeof value === 'string' && ['jpg', 'png', 'webp', 'mp4'].includes(value);
}

function verified(path: string, sha: string) {
  try { return createHash('sha256').update(readFileSync(path)).digest('hex') === sha; }
  catch { return false; }
}

// Recover a process exit on either side of rename/COMMIT. Keep bookmark hashes for retry.
export function recoverMedia(engine: SqliteCoreEngine, nowMs: number) {
  const { db, mediaDir } = engine;
  const live = new Set<string>();
  engine.inTransaction(() => {
    db.exec(`DELETE FROM bm_media_links AS link WHERE NOT EXISTS (
      SELECT 1 FROM bm_items b WHERE b.partition_id=link.partition_id AND b.post_id=link.post_id AND b.save_id=link.save_id);
      DELETE FROM media_parts AS part WHERE NOT EXISTS (
        SELECT 1 FROM migration_sessions s JOIN authority_ledger a USING(partition_id)
        WHERE s.partition_id=part.partition_id AND part.migration_id=s.migration_id AND s.epoch=a.authority_epoch);
      UPDATE media_assets SET ref_count=(SELECT COUNT(*) FROM bm_media_links l WHERE l.sha256=media_assets.sha256);
      DELETE FROM media_assets WHERE ref_count=0;`);
    for (const { sha256, ext } of db.prepare('SELECT sha256,ext FROM media_assets').all()) {
      if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) || !validExt(ext)) continue;
      const path = join(mediaDir, sha256.slice(0, 2), sha256 + '.' + ext);
      if (verified(path, sha256)) live.add(path);
      else {
        db.prepare('DELETE FROM bm_media_links WHERE sha256=?').run(sha256);
        db.prepare('DELETE FROM media_assets WHERE sha256=?').run(sha256);
      }
    }
    db.exec('DELETE FROM bm_media_links WHERE sha256 NOT IN (SELECT sha256 FROM media_assets)');
  });
  for (const dir of readdirSync(mediaDir, { withFileTypes: true })) {
    if (!dir.isDirectory() || !/^(?:[a-f0-9]{2}|[.]tmp|[.]trash)$/.test(dir.name)) continue;
    const folder = join(mediaDir, dir.name);
    for (const file of readdirSync(folder, { withFileTypes: true })) {
      if (!file.isFile() || !/^(?:[a-f0-9]{64}|[a-f0-9-]{36})[.](?:png|jpg|mp4|webp|[a-f0-9-]{36})$/.test(file.name)) continue;
      const path = join(folder, file.name);
      try { if (!live.has(path) && nowMs - statSync(path).mtimeMs > 3600000) unlinkSync(path); }
      catch { /* Retry at the next startup. */ }
    }
  }
}
