import type { ExternalLink } from '@xh/contracts';
import { evaluateUnifiedPartitionSearch, normalizeRepoKey, parseMonthQuery } from '@xh/domain';
import type { SearchPartitionInput, StoredFootprintRecord, StoredTimelineRecord } from '@xh/contracts';

import type { SqliteCoreEngine } from '../database';

export function searchPartition(this: SqliteCoreEngine, input: SearchPartitionInput) {
  const nowMs = input.nowMs ?? Date.now();
  if (!input.partitionId) {
    return {
      ok: false as const,
      code: 'PARTITION_REQUIRED' as const,
      error: '必须明确指定单个 partitionId（禁止偷查上一活跃账号）',
    };
  }
  const ledger = this.getAuthorityState(input.partitionId);
  if (!ledger) {
    return { ok: false as const, code: 'INVALID_PARTITION' as const, error: '分区不存在' };
  }

  if (ledger.mode !== 'SHARED_SQLITE' || ledger.migrationPhase !== 'IDLE') {
    return { ok: false as const, code: 'MIGRATION_FROZEN' as const, error: '共享分区尚未就绪' };
  }
  const ids = candidates(this, input, nowMs, ledger.footprintState !== 'off', ledger.clearEpoch, ledger.dailyDigestEnabled);
  const select = (table: string) => this.db.prepare('SELECT * FROM ' + table +
    ' WHERE partition_id=? AND post_id IN (SELECT value FROM json_each(?))').all(input.partitionId, ids);
  const bmRows = select('bm_items');
  const fpRows = select('fh_entries');
  const tmRows = select('tm_posts');
  const media = new Map<string, string[]>();
  for (const row of select('bm_media_links')) {
    const key = row.post_id + ':' + String(row.save_id);
    const list = media.get(key) ?? [];
    list.push(String(row.sha256));
    media.set(key, list);
  }
  const bookmarks = bmRows.map(row => ({ ...this.rowToBookmark(row),
    verifiedMedia: media.get(row.post_id + ':' + String(row.save_id)) ?? [],
  }));
  const footprints: StoredFootprintRecord[] = fpRows.map(r => ({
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
  const timelines: StoredTimelineRecord[] = tmRows.map(r => ({
    partitionId: String(r.partition_id),
    postId: String(r.post_id),
    authorHandle: String(r.author_handle),
    authorName: String(r.author_name),
    publishedDate: String(r.published_date),
    publishedMonth: String(r.published_month),
    text: String(r.text),
    isExcerpt: Number(r.is_excerpt) === 1,
    codeSnippet: r.code_snippet ? String(r.code_snippet) : undefined,
    externalLinks: JSON.parse(String(r.external_links_json)) as ExternalLink[],
    source: r.source as 'official_archive' | 'web_passive',
    updatedAtMs: Number(r.updated_at_ms),
  }));

  const out = evaluateUnifiedPartitionSearch({
    ledger,
    bookmarks,
    footprints,
    timelines,
    querySeq: input.querySeq,
    query: input.query,
    scope: input.scope,
    bookmarkFilter: input.bookmarkFilter,
    nowMs,
    currentYear: input.currentYear,
  });
  return { ok: true as const, ...out };
}


// Preselect IDs only. Hydrate all sources for each ID so a match keeps composite badges and links.
// An empty page's top 50 by max(source time) must occur in at least one source's top 50.
function candidates({ db }: SqliteCoreEngine, input: SearchPartitionInput, now: number,
  showFootprints: boolean, epoch: number, digest: boolean) {
  const id = input.partitionId!;
  const scope = input.scope ?? 'all';
  const bookmarkFilter = input.bookmarkFilter ?? 'all';
  const ids = new Set<string>();
  function include(sql: string, ...args: (string | number)[]) {
    for (const row of db.prepare(sql).all(id, ...args)) ids.add(String(row.post_id));
  }
  const allSources: [string, string, string, number[]][] = [
    ['bm_items', 'saved_at_ms', '', []],
    ['tm_posts', 'updated_at_ms', '', []],
  ];
  if (showFootprints) {
    allSources.push(['fh_entries', 'seen_at_ms', ' AND clear_epoch=? AND expires_at_ms>?', [epoch, now]]);
  }

  // Always include top-3 unread bookmarks across sources when dailyDigest is enabled
  if (digest) {
    for (const [table, time, condition, params] of allSources) {
      const sql = 'SELECT post_id FROM ' + table + ' WHERE partition_id=?' + condition;
      const order = ' ORDER BY ' + time + ' DESC, post_id DESC LIMIT 3';
      const unread = table === 'bm_items' ? "status='unread'" :
        "post_id IN (SELECT post_id FROM bm_items WHERE partition_id=? AND status='unread')";
      include(sql + ' AND ' + unread + order, ...params, ...table === 'bm_items' ? [] : [id]);
    }
  }

  if (scope === 'footprints' && !showFootprints) {
    return JSON.stringify([...ids]);
  }

  const query = input.query.trim();
  const term = normalizeRepoKey(query) ?? query.replace(/^@/, '');
  const month = parseMonthQuery(query, input.currentYear ?? new Date(now).getUTCFullYear());
  const pattern = '%' + term + '%';

  if (!query) {
    if (scope === 'bookmarks') {
      if (bookmarkFilter === 'unread') {
        include(
          "SELECT post_id FROM bm_items WHERE partition_id=? AND status='unread' ORDER BY saved_at_ms DESC, post_id DESC LIMIT 50",
        );
      } else if (bookmarkFilter === 'links') {
        // Preselect bookmarks carrying external links directly or via same-post timeline/active footprint
        include(
          "SELECT post_id FROM bm_items WHERE partition_id=? AND external_links_json != '[]' ORDER BY saved_at_ms DESC, post_id DESC LIMIT 250",
        );
        include(
          "SELECT b.post_id AS post_id FROM bm_items b JOIN tm_posts t ON t.partition_id=b.partition_id AND t.post_id=b.post_id WHERE b.partition_id=? AND t.external_links_json != '[]' ORDER BY b.saved_at_ms DESC, b.post_id DESC LIMIT 250",
        );
        if (showFootprints) {
          include(
            "SELECT b.post_id AS post_id FROM bm_items b JOIN fh_entries f ON f.partition_id=b.partition_id AND f.post_id=b.post_id WHERE b.partition_id=? AND f.clear_epoch=? AND f.expires_at_ms>? AND f.external_links_json != '[]' ORDER BY b.saved_at_ms DESC, b.post_id DESC LIMIT 250",
            epoch,
            now,
          );
        }
      } else {
        include('SELECT post_id FROM bm_items WHERE partition_id=? ORDER BY saved_at_ms DESC, post_id DESC LIMIT 50');
      }
      return JSON.stringify([...ids]);
    }
    if (scope === 'timeline') {
      include('SELECT post_id FROM tm_posts WHERE partition_id=? ORDER BY updated_at_ms DESC, post_id DESC LIMIT 50');
      return JSON.stringify([...ids]);
    }
    if (scope === 'footprints') {
      include(
        'SELECT post_id FROM fh_entries WHERE partition_id=? AND clear_epoch=? AND expires_at_ms>? ORDER BY seen_at_ms DESC, post_id DESC LIMIT 50',
        epoch,
        now,
      );
      return JSON.stringify([...ids]);
    }
  }

  // Non-empty query or scope === 'all' empty query:
  // When scoped to bookmarks/timeline/footprints, restrict auxiliary-table hits to posts present in the primary scope table!
  function scopeMembershipClause(table: string): { clause: string; extraParams: (string | number)[] } {
    if (scope === 'bookmarks') {
      const bmExtra = bookmarkFilter === 'unread' ? " AND b.status='unread'" : '';
      if (table === 'bm_items') {
        return { clause: bookmarkFilter === 'unread' ? " AND status='unread'" : '', extraParams: [] };
      }
      return {
        clause: ` AND EXISTS (SELECT 1 FROM bm_items b WHERE b.partition_id=${table}.partition_id AND b.post_id=${table}.post_id${bmExtra})`,
        extraParams: [],
      };
    }
    if (scope === 'timeline') {
      if (table === 'tm_posts') return { clause: '', extraParams: [] };
      return {
        clause: ` AND EXISTS (SELECT 1 FROM tm_posts t WHERE t.partition_id=${table}.partition_id AND t.post_id=${table}.post_id)`,
        extraParams: [],
      };
    }
    if (scope === 'footprints') {
      if (table === 'fh_entries') return { clause: '', extraParams: [] };
      return {
        clause: ` AND EXISTS (SELECT 1 FROM fh_entries f WHERE f.partition_id=${table}.partition_id AND f.post_id=${table}.post_id AND f.clear_epoch=? AND f.expires_at_ms>?)`,
        extraParams: [epoch, now],
      };
    }
    return { clause: '', extraParams: [] };
  }

  if (month) {
    const { clause, extraParams } = scopeMembershipClause('tm_posts');
    include('SELECT post_id FROM tm_posts WHERE partition_id=? AND published_month=?' + clause, month, ...extraParams);
  }
  for (const [table, time, condition, params] of allSources) {
    const { clause, extraParams } = scopeMembershipClause(table);
    const sql = 'SELECT post_id FROM ' + table + ' WHERE partition_id=?' + condition + clause;
    const order = ' ORDER BY ' + time + ' DESC, post_id DESC LIMIT ';
    if (!query) {
      include(sql + order + '50', ...params, ...extraParams);
      continue;
    }
    // SQLite LIKE folds ASCII only. Defer other cased alphabets to the domain matcher.
    if (/[^\x20-\x7e\u3400-\u9fff]/u.test(term)) {
      include(sql, ...params, ...extraParams);
      continue;
    }
    let fts = false;
    if (table === 'bm_items' && /^[a-z0-9 ]{3,80}$/i.test(term)) {
      try {
        const ftsClause =
          scope === 'bookmarks' && bookmarkFilter === 'unread'
            ? " AND post_id IN (SELECT post_id FROM bm_items WHERE partition_id=? AND status='unread')"
            : scope === 'timeline'
              ? ' AND post_id IN (SELECT post_id FROM tm_posts WHERE partition_id=?)'
              : scope === 'footprints'
                ? ' AND post_id IN (SELECT post_id FROM fh_entries WHERE partition_id=? AND clear_epoch=? AND expires_at_ms>?)'
                : '';
        const ftsExtra =
          scope === 'bookmarks' && bookmarkFilter === 'unread'
            ? [id]
            : scope === 'timeline'
              ? [id]
              : scope === 'footprints'
                ? [id, epoch, now]
                : [];
        include('SELECT post_id FROM posts_fts WHERE partition_id=? AND posts_fts MATCH ?' + ftsClause, '"' + term + '"', ...ftsExtra);
        fts = true;
      } catch { /* Missing or unavailable FTS index. Use LIKE below. */ }
    }
    const fields = ['author_handle', 'author_name', 'published_date', 'external_links_json'];
    if (!fts) fields.push('text');
    include(sql + ' AND (' + fields.map(field => field + ' LIKE ?').join(' OR ') + ')',
      ...params, ...extraParams, ...fields.map(() => pattern));
  }
  return JSON.stringify([...ids]);
}
