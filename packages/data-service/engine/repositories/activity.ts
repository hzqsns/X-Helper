import { checkSampling, planFootprintChange } from '@xh/domain/footprints';
import { mergeTimelineContent, parseGregorianDate } from '@xh/domain/timeline';
import { handleOf } from '@xh/domain';
import type { ExternalLink } from '@xh/contracts';
import { FOOTPRINT_MAX_ITEMS, FOOTPRINT_TTL_MS, isValidPostId } from '@xh/contracts';
import type { FootprintControlInput, FootprintRecordInput, TimelineImportBatchInput } from '@xh/contracts';

import type { SqliteCoreEngine } from '../database';

export function footprintRecord(this: SqliteCoreEngine, input: FootprintRecordInput) {
  const nowMs = input.nowMs ?? Date.now();
  const author = handleOf(input.post.authorHandle);
  if (!author || !isValidPostId(input.post.postId)) {
    return { ok: false as const, code: 'INVALID_INPUT' as const, error: '足迹参数无效' };
  }

  return this.inTransaction(() => {
    const gate = this.checkWritableShared(input.partitionId, input.authorityEpoch);
    if (!gate.ok) return gate;
    const { ledger } = gate;

    const allowed = checkSampling(ledger, input.clearEpoch);
    if (!allowed.ok) return allowed;

    this.db
      .prepare('DELETE FROM fh_entries WHERE partition_id = ? AND expires_at_ms <= ?')
      .run(input.partitionId, nowMs);

    this.db
      .prepare(`INSERT OR REPLACE INTO fh_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.partitionId,
        input.post.postId,
        author,
        input.post.authorName.trim() || `@${author}`,
        input.post.publishedDate,
        input.post.text,
        input.post.isExcerpt ? 1 : 0,
        JSON.stringify(input.post.externalLinks),
        nowMs,
        nowMs + FOOTPRINT_TTL_MS,
        ledger.clearEpoch,
      );

    // Enforce 1,000-item hard cap per partition
    this.db
      .prepare(
        `DELETE FROM fh_entries
         WHERE partition_id = ? AND post_id NOT IN (
           SELECT post_id FROM fh_entries WHERE partition_id = ?
           ORDER BY seen_at_ms DESC, post_id DESC LIMIT ?
         )`,
      )
      .run(input.partitionId, input.partitionId, FOOTPRINT_MAX_ITEMS);

    const cnt = this.db
      .prepare('SELECT COUNT(*) AS c FROM fh_entries WHERE partition_id = ?')
      .get(input.partitionId) as { c: number };
    return { ok: true as const, countAfterWrite: Number(cnt.c) };
  });
}

export function footprintControl(this: SqliteCoreEngine, input: FootprintControlInput) {
  const nowMs = input.nowMs ?? Date.now();
  return this.inTransaction(() => {
    const gate = this.checkWritableShared(input.partitionId, input.authorityEpoch);
    if (!gate.ok) return gate;
    const plan = planFootprintChange(gate.ledger, input);
    if (!plan.ok) return plan;
    const { footprintState, clearEpoch, footprintMutationRev } = plan.settings;
    if (input.action === 'delete_one') {
      this.db.prepare('DELETE FROM fh_entries WHERE partition_id=? AND post_id=?').run(input.partitionId, input.postId!);
    } else if (input.action === 'clear_partition') {
      this.db.prepare('DELETE FROM fh_entries WHERE partition_id=?').run(input.partitionId);
    }

    this.db
      .prepare(
        `UPDATE authority_ledger
         SET footprint_state = ?, clear_epoch = ?, footprint_mutation_rev = ?, updated_at_ms = ?
         WHERE partition_id = ?`,
      )
      .run(footprintState, clearEpoch, footprintMutationRev, nowMs, input.partitionId);

    return { ok: true as const, footprintState, clearEpoch, footprintMutationRev };
  });
}

export function timelineImportBatch(this: SqliteCoreEngine, input: TimelineImportBatchInput) {
  const nowMs = input.nowMs ?? Date.now();
  if (input.posts.length > 200) {
    return { ok: false as const, code: 'INVALID_INPUT' as const, error: '单批上限 200 条' };
  }
  return this.inTransaction(() => {
    const gate = this.checkWritableShared(input.partitionId, input.authorityEpoch);
    if (!gate.ok) return gate;
    const expectedSelf = handleOf(gate.ledger.displayHandle);

    let added = 0;
    let updated = 0;
    let skipped = 0;

    for (const p of input.posts) {
      const author = handleOf(p.authorHandle);
      if (!author || !isValidPostId(p.postId) || (expectedSelf && author !== expectedSelf)) {
        skipped += 1;
        continue;
      }
      const existing = this.db
        .prepare('SELECT * FROM tm_posts WHERE partition_id = ? AND post_id = ?')
        .get(input.partitionId, p.postId) as Record<string, unknown> | undefined;

      const parsedDate = parseGregorianDate(p.publishedDate);
      const publishedMonth = parsedDate ? parsedDate.publishedMonth : p.publishedDate.slice(0, 7);
      if (!existing) {
        // Legacy @handle-only endpoint: NEVER write author_account_id or forge On-This-Day Recall ownership!
        this.db
          .prepare(
            `INSERT INTO tm_posts (
               partition_id, post_id, author_handle, author_name, published_date, published_month,
               text, is_excerpt, code_snippet, external_links_json, source, updated_at_ms,
               published_at_ms, author_account_id, month_day, published_year, meta_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
          )
          .run(
            input.partitionId,
            p.postId,
            author,
            p.authorName.trim() || `@${author}`,
            p.publishedDate,
            publishedMonth,
            p.text,
            p.isExcerpt ? 1 : 0,
            p.codeSnippet ?? null,
            JSON.stringify(p.externalLinks),
            p.source,
            nowMs,
            parsedDate ? parsedDate.monthDay : null,
            parsedDate ? parsedDate.year : null,
          );
        added += 1;
      } else {
        // Never allow legacy @handle-only `timelineImportBatch` to mutate or pollute an already verified `authorAccountId` record!
        if (
          existing.author_account_id !== null &&
          existing.author_account_id !== undefined &&
          String(existing.author_account_id).trim().length > 0
        ) {
          skipped += 1;
          continue;
        }
        const exIsExcerpt = Number(existing.is_excerpt) === 1;
        const exText = String(existing.text);
        const exLinks = JSON.parse(String(existing.external_links_json)) as ExternalLink[];
        const merged = mergeTimelineContent({ text: exText, isExcerpt: exIsExcerpt, externalLinks: exLinks,
          codeSnippet: existing.code_snippet == null ? undefined : String(existing.code_snippet) }, p);
        if (!merged) { skipped += 1; continue; }
        this.db
          .prepare(
            `UPDATE tm_posts
             SET text = ?, is_excerpt = ?, code_snippet = ?, external_links_json = ?, updated_at_ms = ?
             WHERE partition_id = ? AND post_id = ?`,
          )
          .run(
            merged.text,
            merged.isExcerpt ? 1 : 0,
            merged.codeSnippet ?? null,
            JSON.stringify(merged.externalLinks),
            nowMs,
            input.partitionId,
            p.postId,
          );
        updated += 1;
      }
    }

    return { ok: true as const, added, updated, skipped };
  });
}

