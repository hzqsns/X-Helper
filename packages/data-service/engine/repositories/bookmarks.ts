import { cancelReminder, mutationConflict, planDelete, planStatus } from '@xh/domain/bookmarks';
import { sameSave, planSave } from '@xh/domain/bookmarks';
import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { handleOf } from '@xh/domain';
import type { ExternalLink } from '@xh/contracts';
import { isValidPartitionId, isValidPostId } from '@xh/contracts';
import type {
  BookmarkDeleteInput,
  BookmarkUpdateStateInput,
  BookmarkUpsertInput,
  StoredBookmarkRecord,
  StoredReminderRecord,
} from '@xh/contracts';

import type { SqliteCoreEngine } from '../database';
import { hasRecallMutationId } from './recall';

export function rowToBookmark(this: SqliteCoreEngine, r: Record<string, unknown>): StoredBookmarkRecord {
  return {
    saveId: String(r.save_id),
    partitionId: String(r.partition_id),
    postId: String(r.post_id),
    authorHandle: String(r.author_handle),
    authorName: String(r.author_name),
    publishedDate: String(r.published_date),
    text: String(r.text),
    isExcerpt: Number(r.is_excerpt) === 1,
    codeSnippet: r.code_snippet !== null && r.code_snippet !== undefined ? String(r.code_snippet) : undefined,
    externalLinks: JSON.parse(String(r.external_links_json)) as ExternalLink[],
    mediaSha256s: JSON.parse(String(r.media_sha256s_json)) as string[],
    savedDate: String(r.saved_date),
    savedAtMs: Number(r.saved_at_ms),
    status: r.status as 'unread' | 'read' | 'archived',
    statusUpdatedAtMs: Number(r.status_updated_at_ms),
    updatedRev: Number(r.updated_rev),
    lastMutationId: String(r.last_mutation_id),
  };
}

export function writeBookmarkRow(this: SqliteCoreEngine, bm: StoredBookmarkRecord) {
  this.db
    .prepare(
      `INSERT OR REPLACE INTO bm_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      bm.partitionId,
      bm.postId,
      bm.authorHandle,
      bm.authorName,
      bm.publishedDate,
      bm.text,
      bm.isExcerpt ? 1 : 0,
      bm.codeSnippet ?? null,
      JSON.stringify(bm.externalLinks),
      JSON.stringify(bm.mediaSha256s),
      bm.savedDate,
      bm.savedAtMs,
      bm.status,
      bm.statusUpdatedAtMs,
      bm.updatedRev,
      bm.lastMutationId,
      bm.saveId,
    );
  this.db
    .prepare('DELETE FROM posts_fts WHERE partition_id = ? AND post_id = ?')
    .run(bm.partitionId, bm.postId);
  this.db
    .prepare('INSERT INTO posts_fts(partition_id, post_id, text) VALUES (?, ?, ?)')
    .run(bm.partitionId, bm.postId, bm.text);
}

export function getBookmark(this: SqliteCoreEngine, partitionId: string, postId: string): StoredBookmarkRecord | null {
  const r = this.db
    .prepare('SELECT * FROM bm_items WHERE partition_id = ? AND post_id = ?')
    .get(partitionId, postId) as Record<string, unknown> | undefined;
  return r ? this.rowToBookmark(r) : null;
}

export function getAppliedMutation(this: SqliteCoreEngine, partitionId: string, mutationId: string) {
  const r = this.db
    .prepare('SELECT * FROM applied_mutations WHERE partition_id = ? AND mutation_id = ?')
    .get(partitionId, mutationId) as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    saveId: String(r.save_id),
    partitionId: String(r.partition_id),
    superseded: !sameSave(this.getBookmark(partitionId, String(r.post_id)), String(r.save_id)),
    mutationId: String(r.mutation_id),
    postId: String(r.post_id),
    status: String(r.status) as StoredBookmarkRecord['status'],
    updatedRev: Number(r.updated_rev),
  };
}

// Reconciliation also covers deletion receipts. Keep the write-side idempotency
// lookup above separate so an old deletion is never interpreted as a saved post.
export function reconcileBookmarkMutation(this: SqliteCoreEngine, partitionId: string, mutationId: string) {
  const applied = this.getAppliedMutation(partitionId, mutationId);
  if (applied) {
    const state = usedBy(this, 'state_mutations', { partitionId, mutationId });
    return { ...applied, operation: state ? 'state' as const : 'upsert' as const,
      superseded: applied.superseded || (state && this.getBookmark(partitionId, applied.postId)?.status !== applied.status) };
  }
  const deleted = this.db.prepare(
    'SELECT d.post_id, d.save_id, t.deleted_save_id FROM deleted_mutations d ' +
    'LEFT JOIN bm_tombstones t ON t.partition_id=d.partition_id AND t.post_id=d.post_id ' +
    'WHERE d.partition_id=? AND d.mutation_id=?',
  ).get(partitionId, mutationId);
  return deleted ? { operation: 'delete' as const, partitionId, mutationId,
    postId: String(deleted.post_id), saveId: String(deleted.save_id),
    superseded: deleted.deleted_save_id !== deleted.save_id } : null;
}

function usedBy(engine: SqliteCoreEngine, table: 'state_mutations' | 'deleted_mutations',
  input: { partitionId: string; mutationId: string }) {
  return !!engine.db.prepare('SELECT 1 FROM ' + table + ' WHERE partition_id=? AND mutation_id=?')
    .get(input.partitionId, input.mutationId);
}

function cancelRelated(engine: SqliteCoreEngine, input: BookmarkDeleteInput | BookmarkUpdateStateInput, nowMs: number) {
  const update = engine.db.prepare('UPDATE reminders SET state=?, reminder_rev=?, updated_at_ms=? WHERE partition_id=? AND reminder_id=?');
  let count = 0;
  for (const reminder of engine.listReminders(input.partitionId, input.postId)) {
    const changed = cancelReminder(reminder, input, nowMs);
    if (!changed) continue;
    update.run(changed.state, changed.reminderRev, nowMs, input.partitionId, changed.reminderId);
    count++;
  }
  return count;
}

export function bookmarkUpsert(this: SqliteCoreEngine, input: BookmarkUpsertInput) {
  const nowMs = input.nowMs ?? Date.now();
  const author = handleOf(input.post.authorHandle);
  if (!isValidPartitionId(input.partitionId) || !isValidPostId(input.post.postId) || !author) {
    return { ok: false as const, code: 'INVALID_INPUT' as const, error: '收藏参数无效' };
  }

  return this.inTransaction(() => {
    const gate = this.checkWritableShared(input.partitionId, input.authorityEpoch);
    if (!gate.ok) return gate;

    const prevMut = this.getAppliedMutation(input.partitionId, input.mutationId);
    if (hasRecallMutationId(this, input.partitionId, input.mutationId) ||
        usedBy(this, 'deleted_mutations', input) || prevMut &&
        (prevMut.postId !== input.post.postId || usedBy(this, 'state_mutations', input))) return mutationConflict;
    if (prevMut) {
      return {
        ok: true as const,
        saveId: prevMut.saveId, superseded: prevMut.superseded,
        postId: prevMut.postId,
        status: prevMut.status,
        updatedRev: prevMut.updatedRev,
      };
    }

    const tomb = this.db
      .prepare('SELECT * FROM bm_tombstones WHERE partition_id = ? AND post_id = ?')
      .get(input.partitionId, input.post.postId) as Record<string, unknown> | undefined;

    const existing = this.getBookmark(input.partitionId, input.post.postId);
    const decision = planSave(input, existing, tomb && {
      deletedAtMs: Number(tomb.deleted_at_ms), deletedSaveId: String(tomb.deleted_save_id),
    }, author, nowMs, randomUUID());
    if (!decision.ok) return decision;
    if (tomb) this.db.prepare('DELETE FROM bm_tombstones WHERE partition_id=? AND post_id=?')
      .run(input.partitionId, input.post.postId);
    const finalBm = decision.bookmark;
    this.writeBookmarkRow(finalBm);
    this.db
      .prepare('INSERT OR REPLACE INTO applied_mutations VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        input.partitionId,
        input.mutationId,
        finalBm.postId,
        finalBm.status,
        finalBm.updatedRev,
        nowMs,
        finalBm.saveId,
      );

    return {
      ok: true as const,
      saveId: finalBm.saveId,
      postId: finalBm.postId,
      status: finalBm.status,
      updatedRev: finalBm.updatedRev,
    };
  });
}

export function bookmarkUpdateState(this: SqliteCoreEngine, input: BookmarkUpdateStateInput) {
  const nowMs = input.nowMs ?? Date.now();
  return this.inTransaction(() => {
    const gate = this.checkWritableShared(input.partitionId, input.authorityEpoch);
    if (!gate.ok) return gate;

    const prior = this.getAppliedMutation(input.partitionId, input.mutationId);
    if (hasRecallMutationId(this, input.partitionId, input.mutationId) ||
        usedBy(this, 'deleted_mutations', input) || prior && (!usedBy(this, 'state_mutations', input) ||
        prior.postId !== input.postId || prior.saveId !== input.saveId)) return mutationConflict;
    if (prior) return { ok: true as const, ...prior, cancelledReminders: 0 };
    const tomb = this.db
      .prepare('SELECT deleted_at_ms FROM bm_tombstones WHERE partition_id = ? AND post_id = ?')
      .get(input.partitionId, input.postId) as { deleted_at_ms: number } | undefined;
    const plan = planStatus(input, this.getBookmark(input.partitionId, input.postId), tomb?.deleted_at_ms, nowMs);
    if (!plan.ok) return plan;
    const { updated } = plan;
    this.writeBookmarkRow(updated);
    const cancelledReminders = plan.cancelReminders ? cancelRelated(this, input, nowMs) : 0;
    this.db.prepare('INSERT INTO state_mutations VALUES (?, ?)').run(input.partitionId, input.mutationId);

    this.db
      .prepare('INSERT OR REPLACE INTO applied_mutations VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        input.partitionId,
        input.mutationId,
        updated.postId,
        updated.status,
        updated.updatedRev,
        nowMs,
        updated.saveId,
      );

    return {
      ok: true as const,
      saveId: updated.saveId,
      postId: updated.postId,
      status: updated.status,
      updatedRev: updated.updatedRev,
      cancelledReminders,
    };
  });
}

export function bookmarkDelete(this: SqliteCoreEngine, input: BookmarkDeleteInput) {
  const nowMs = input.nowMs ?? Date.now();
  const unlinkedToTrash: Array<{ sha256: string; ext: string }> = [];

  const txRes = this.inTransaction(() => {
    const gate = this.checkWritableShared(input.partitionId, input.authorityEpoch);
    if (!gate.ok) return gate;
    const prior = this.db.prepare('SELECT * FROM deleted_mutations WHERE partition_id=? AND mutation_id=?')
      .get(input.partitionId, input.mutationId);
    if (hasRecallMutationId(this, input.partitionId, input.mutationId) ||
        this.getAppliedMutation(input.partitionId, input.mutationId) ||
        prior && (prior.post_id !== input.postId || prior.save_id !== input.saveId)) return mutationConflict;
    if (prior) return { ok: true as const, postId: String(prior.post_id), deletedSaveId: String(prior.save_id),
      deletedAtMs: Number(prior.deleted_at_ms), superseded:
        this.db.prepare('SELECT deleted_save_id FROM bm_tombstones WHERE partition_id=? AND post_id=?')
          .get(input.partitionId, prior.post_id!)?.deleted_save_id !== prior.save_id };
    const plan = planDelete(input, this.getBookmark(input.partitionId, input.postId), nowMs);
    if (!plan.ok) return plan;
    const tomb = plan.tombstone;
    this.db.prepare('INSERT INTO deleted_mutations VALUES (?, ?, ?, ?, ?)')
      .run(input.partitionId, input.mutationId, input.postId, input.saveId, nowMs);


    const links = this.db
      .prepare('SELECT sha256 FROM bm_media_links WHERE partition_id = ? AND post_id = ?')
      .all(input.partitionId, input.postId) as Array<{ sha256: string }>;

    this.db
      .prepare('DELETE FROM bm_media_links WHERE partition_id = ? AND post_id = ?')
      .run(input.partitionId, input.postId);

    for (const { sha256 } of links) {
      this.db
        .prepare('UPDATE media_assets SET ref_count = (SELECT COUNT(*) FROM bm_media_links l WHERE l.sha256=media_assets.sha256) WHERE sha256 = ?')
        .run(sha256);
      const asset = this.db
        .prepare('SELECT ref_count, ext FROM media_assets WHERE sha256 = ?')
        .get(sha256) as { ref_count: number; ext: string } | undefined;
      if (asset && Number(asset.ref_count) === 0) {
        this.db.prepare('DELETE FROM media_assets WHERE sha256 = ?').run(sha256);
        unlinkedToTrash.push({ sha256, ext: String(asset.ext) });
      }
    }

    this.db
      .prepare('DELETE FROM bm_items WHERE partition_id = ? AND post_id = ?')
      .run(input.partitionId, input.postId);
    this.db
      .prepare('DELETE FROM posts_fts WHERE partition_id = ? AND post_id = ?')
      .run(input.partitionId, input.postId);
    this.db
      .prepare('INSERT OR REPLACE INTO bm_tombstones VALUES (?, ?, ?, ?, ?)')
      .run(tomb.partitionId, tomb.postId, tomb.deletedAtMs, tomb.mutationId, tomb.deletedSaveId);
    cancelRelated(this, input, nowMs);
    return { ok: true as const, postId: input.postId, deletedSaveId: input.saveId, deletedAtMs: nowMs };
  });

  // Serialized in the exact same Worker step before the next message can start!
  for (const item of unlinkedToTrash) {
    const livePath = join(this.mediaDir, item.sha256.slice(0, 2), `${item.sha256}.${item.ext}`);
    const trashPath = join(this.mediaDir, '.trash', `${item.sha256}.${randomUUID()}`);
    try {
      renameSync(livePath, trashPath);
      unlinkSync(trashPath);
    } catch {
      rmSync(livePath, { force: true });
    }
  }

  return txRes;
}

export function listReminders(this: SqliteCoreEngine, partitionId: string, postId?: string): StoredReminderRecord[] {
  const rows = this.db
    .prepare('SELECT * FROM reminders WHERE partition_id = ?' + (postId ? ' AND post_id=?' : '') + ' ORDER BY due_at_ms ASC')
    .all(...(postId ? [partitionId, postId] : [partitionId])) as Record<string, unknown>[];
  return rows.map(r => ({
    reminderId: String(r.reminder_id),
    saveId: String(r.save_id),
    partitionId: String(r.partition_id),
    postId: String(r.post_id),
    dueAtMs: Number(r.due_at_ms),
    state: r.state as StoredReminderRecord['state'],
    reminderRev: Number(r.reminder_rev),
    updatedAtMs: Number(r.updated_at_ms),
  }));
}

export function addReminder(this: SqliteCoreEngine, record: StoredReminderRecord & { authorityEpoch: number }) {
  return this.inTransaction(() => {
    const gate = this.checkWritableShared(
      record.partitionId,
      record.authorityEpoch,
    );
    if (!gate.ok) return gate;
    if (!sameSave(this.getBookmark(record.partitionId, record.postId), record.saveId)) {
      return { ok: false as const, code: 'STALE_CONTEXT' as const, error: '提醒所属收藏已删除' };
    }
    this.db
      .prepare('INSERT OR REPLACE INTO reminders VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        record.reminderId,
        record.partitionId,
        record.postId,
        record.dueAtMs,
        record.state,
        record.reminderRev,
        record.updatedAtMs,
        record.saveId,
      );
    return { ok: true as const, reminderId: record.reminderId };
  });
}

