import {
  hasRecallState,
  isRecallDeliveryOp,
  isRecallHostState,
  isRecallRequest,
  isValidPartitionId,
  isValidPostId,
  isValidRecallAccountId,
  isValidRecallMonthDay,
  isValidRecallYearMonth,
  isValidRecallState,
  type AuthorityLedgerRecord,
  type ExternalLink,
  type PartitionMigrationBundle,
  type RecallContext,
  type RecallHostState,
  type RecallPartition,
  type RecallReply,
  type RecallRequest,
  type RecallState,
  type RecallUpdateAction,
  type StoredTimelineRecord,
} from '@xh/contracts';
import { verifyMigrationRecallIntegrity } from '@xh/domain/migration';
import {
  parseGregorianDate,
  reconcileRecallMutation,
  resolveRecallLocalDate,
  runRecallCommand,
} from '@xh/domain/timeline';

import type { SqliteCoreEngine } from '../database';
import type { PartitionRecallPreflightSummary } from '../models';

export interface ReconciledRecallMutation {
  readonly partitionId: string;
  readonly mutationId: string;
  readonly op: 'update' | 'import';
  readonly action?: RecallUpdateAction;
  readonly recallRev: number;
  readonly currentRecallRev: number;
  readonly imported?: number;
  readonly superseded: boolean;
}

interface TimelineRowMeta {
  postKind?: 'self_original' | 'self_thread' | 'self_quote';
  isRepost?: boolean;
  isQuote?: boolean;
  isReply?: boolean;
  inReplyToPostId?: string | null;
  inReplyToAccountId?: string | null;
  isConfirmedSelfThread?: boolean;
}

export function defaultHostTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function resolveHostCivilDate(nowMs: number, timeZone: string): string | null {
  return resolveRecallLocalDate(Math.trunc(nowMs), timeZone);
}

function serializeTimelineMeta(rec: StoredTimelineRecord): string | null {
  const meta: TimelineRowMeta = {};
  let hasField = false;
  if (
    rec.postKind === 'self_original' ||
    rec.postKind === 'self_thread' ||
    rec.postKind === 'self_quote'
  ) {
    meta.postKind = rec.postKind;
    hasField = true;
  }
  if (typeof rec.isRepost === 'boolean') {
    meta.isRepost = rec.isRepost;
    hasField = true;
  }
  if (typeof rec.isQuote === 'boolean') {
    meta.isQuote = rec.isQuote;
    hasField = true;
  }
  if (typeof rec.isReply === 'boolean') {
    meta.isReply = rec.isReply;
    hasField = true;
  }
  if (rec.inReplyToPostId !== undefined) {
    if (rec.inReplyToPostId === null || isValidPostId(rec.inReplyToPostId)) {
      meta.inReplyToPostId = rec.inReplyToPostId;
      hasField = true;
    }
  }
  if (rec.inReplyToAccountId !== undefined) {
    if (rec.inReplyToAccountId === null || isValidRecallAccountId(rec.inReplyToAccountId)) {
      meta.inReplyToAccountId = rec.inReplyToAccountId;
      hasField = true;
    }
  }
  if (typeof rec.isConfirmedSelfThread === 'boolean') {
    meta.isConfirmedSelfThread = rec.isConfirmedSelfThread;
    hasField = true;
  }
  return hasField ? JSON.stringify(meta) : null;
}

function parseTimelineMeta(raw: unknown): TimelineRowMeta {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: TimelineRowMeta = {};
    if (
      parsed.postKind === 'self_original' ||
      parsed.postKind === 'self_thread' ||
      parsed.postKind === 'self_quote'
    ) {
      out.postKind = parsed.postKind;
    }
    if (typeof parsed.isRepost === 'boolean') out.isRepost = parsed.isRepost;
    if (typeof parsed.isQuote === 'boolean') out.isQuote = parsed.isQuote;
    if (typeof parsed.isReply === 'boolean') out.isReply = parsed.isReply;
    if (parsed.inReplyToPostId === null || isValidPostId(parsed.inReplyToPostId)) {
      out.inReplyToPostId = parsed.inReplyToPostId;
    }
    if (parsed.inReplyToAccountId === null || isValidRecallAccountId(parsed.inReplyToAccountId)) {
      out.inReplyToAccountId = parsed.inReplyToAccountId;
    }
    if (typeof parsed.isConfirmedSelfThread === 'boolean') {
      out.isConfirmedSelfThread = parsed.isConfirmedSelfThread;
    }
    return out;
  } catch {
    return {};
  }
}

export function rowToTimelineRecord(row: Record<string, unknown>): StoredTimelineRecord {
  const meta = parseTimelineMeta(row.meta_json);
  const publishedAtMs =
    typeof row.published_at_ms === 'number' && Number.isSafeInteger(row.published_at_ms) && row.published_at_ms >= 0
      ? row.published_at_ms
      : null;
  const authorAccountId =
    typeof row.author_account_id === 'string' && isValidRecallAccountId(row.author_account_id)
      ? row.author_account_id
      : null;
  let externalLinks: ExternalLink[] = [];
  if (typeof row.external_links_json === 'string' && row.external_links_json.length > 0) {
    try {
      const parsedLinks: unknown = JSON.parse(row.external_links_json);
      if (Array.isArray(parsedLinks)) {
        externalLinks = parsedLinks as ExternalLink[];
      }
    } catch {
      externalLinks = [];
    }
  }
  return {
    partitionId: String(row.partition_id),
    postId: String(row.post_id),
    authorHandle: String(row.author_handle),
    authorName: String(row.author_name),
    publishedDate: String(row.published_date),
    publishedMonth: String(row.published_month),
    text: String(row.text),
    isExcerpt: Number(row.is_excerpt) === 1,
    ...(row.code_snippet !== null && row.code_snippet !== undefined
      ? { codeSnippet: String(row.code_snippet) }
      : {}),
    externalLinks,
    source: row.source === 'web_passive' ? 'web_passive' : 'official_archive',
    updatedAtMs: Number(row.updated_at_ms),
    publishedAtMs,
    authorAccountId,
    ...meta,
  };
}

export function prepareTimelineUpsertStmt(engine: SqliteCoreEngine) {
  return engine.db.prepare(
    `INSERT OR REPLACE INTO tm_posts (
       partition_id, post_id, author_handle, author_name, published_date, published_month,
       text, is_excerpt, code_snippet, external_links_json, source, updated_at_ms,
       published_at_ms, author_account_id, month_day, published_year, meta_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
}

export function runTimelineUpsertStmt(
  stmt: ReturnType<typeof prepareTimelineUpsertStmt>,
  rec: StoredTimelineRecord,
): void {
  const parsedDate = parseGregorianDate(rec.publishedDate);
  const publishedMonth = parsedDate
    ? parsedDate.publishedMonth
    : rec.publishedMonth || rec.publishedDate.slice(0, 7);
  const publishedAtMs =
    typeof rec.publishedAtMs === 'number' && Number.isSafeInteger(rec.publishedAtMs) && rec.publishedAtMs >= 0
      ? rec.publishedAtMs
      : null;
  const authorAccountId =
    typeof rec.authorAccountId === 'string' && isValidRecallAccountId(rec.authorAccountId)
      ? rec.authorAccountId
      : null;
  stmt.run(
    rec.partitionId,
    rec.postId,
    rec.authorHandle,
    rec.authorName,
    rec.publishedDate,
    publishedMonth,
    rec.text,
    rec.isExcerpt ? 1 : 0,
    rec.codeSnippet ?? null,
    JSON.stringify(rec.externalLinks ?? []),
    rec.source,
    rec.updatedAtMs,
    publishedAtMs,
    authorAccountId,
    parsedDate ? parsedDate.monthDay : null,
    parsedDate ? parsedDate.year : null,
    serializeTimelineMeta(rec),
  );
}

export function writeTimelineRecord(engine: SqliteCoreEngine, rec: StoredTimelineRecord): void {
  runTimelineUpsertStmt(prepareTimelineUpsertStmt(engine), rec);
}

/**
 * Fail-closed sentinel assigned when `authority_ledger.recall_json` is non-NULL in SQLite
 * yet malformed or from an unknown future format:
 * - `recallRev: -1` guarantees `isValidRecallState(...) === false` and `validMigrationSettings(...) === false`;
 * - `enabled: false` guarantees `hasRecallState(...) === true` and prevents defaulting to enabled.
 */
export const CORRUPT_RECALL_STATE_SENTINEL: RecallState = Object.freeze({
  ownerAccountId: null,
  recallRev: -1,
  enabled: false,
  timelineEnabled: false,
  passiveEnabled: false,
  hiddenPostIds: [],
  mutedMonthDays: [],
  lastSeenDate: null,
  dismissal: null,
  occupiedDay: null,
  receipts: [],
});

export function inspectPartitionRecallRow(
  engine: SqliteCoreEngine,
  partitionId: string,
):
  | { readonly status: 'empty' }
  | { readonly status: 'valid'; readonly state: RecallState }
  | { readonly status: 'corrupt' } {
  const row = engine.db
    .prepare('SELECT recall_json FROM authority_ledger WHERE partition_id = ?')
    .get(partitionId) as { recall_json?: unknown } | undefined;
  if (!row || row.recall_json === null || row.recall_json === undefined) {
    return { status: 'empty' };
  }
  if (typeof row.recall_json !== 'string') {
    return { status: 'corrupt' };
  }
  try {
    const parsed: unknown = JSON.parse(row.recall_json);
    return isValidRecallState(parsed)
      ? { status: 'valid', state: parsed }
      : { status: 'corrupt' };
  } catch {
    return { status: 'corrupt' };
  }
}

export function inspectRecallHostRow(
  engine: SqliteCoreEngine,
):
  | { readonly status: 'empty' }
  | { readonly status: 'valid'; readonly host: RecallHostState }
  | { readonly status: 'corrupt' } {
  const row = engine.db
    .prepare('SELECT host_json FROM recall_host_state WHERE singleton_id = 1')
    .get() as { host_json?: unknown } | undefined;
  if (!row || row.host_json === null || row.host_json === undefined) {
    return { status: 'empty' };
  }
  if (typeof row.host_json !== 'string') {
    return { status: 'corrupt' };
  }
  try {
    const parsed: unknown = JSON.parse(row.host_json);
    return isRecallHostState(parsed)
      ? { status: 'valid', host: parsed }
      : { status: 'corrupt' };
  } catch {
    return { status: 'corrupt' };
  }
}

export function hasOtherPartitionWithAccountId(
  engine: SqliteCoreEngine,
  partitionId: string,
  accountId: string,
): boolean {
  const otherLedgers = engine.db
    .prepare(
      'SELECT partition_id, stable_account_id, recall_json FROM authority_ledger WHERE partition_id != ?',
    )
    .all(partitionId) as Array<{
    partition_id: string;
    stable_account_id: string | null;
    recall_json: string | null;
  }>;
  for (const other of otherLedgers) {
    if (other.stable_account_id === accountId) {
      return true;
    }
    if (typeof other.recall_json === 'string') {
      try {
        const parsedOther = JSON.parse(other.recall_json) as { ownerAccountId?: unknown };
        if (parsedOther?.ownerAccountId === accountId) {
          return true;
        }
      } catch {
        /* corrupt other partition handled on its own access */
      }
    }
  }
  return false;
}

export function validateMigrationStableIdentity(
  engine: SqliteCoreEngine,
  params: {
    partitionId: string;
    ledger: AuthorityLedgerRecord | null;
    callerStableAccountId?: string | null;
    bundle?: PartitionMigrationBundle;
  },
):
  | { readonly ok: true; readonly resolvedAccountId: string | null }
  | { readonly ok: false; readonly code: 'INVALID_INPUT' | 'FORBIDDEN'; readonly error: string } {
  const recallRow = inspectPartitionRecallRow(engine, params.partitionId);
  if (recallRow.status === 'corrupt') {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      error: 'CORRUPT_RECALL_STATE',
    };
  }

  const domainCheck = verifyMigrationRecallIntegrity({
    partitionId: params.partitionId,
    targetStableAccountId: params.ledger?.stableAccountId ?? null,
    targetRecall: params.ledger?.recall,
    sourceStableAccountId: params.callerStableAccountId ?? null,
    sourceRecall: params.bundle?.settings?.recall,
    incomingTimelines: params.bundle?.timelines,
  });
  if (!domainCheck.ok) {
    return domainCheck;
  }

  const knownIds = new Set<string>();
  if (domainCheck.resolvedOwnerAccountId !== null) {
    knownIds.add(domainCheck.resolvedOwnerAccountId);
  }

  const existingTmAccountRows = engine.db
    .prepare(
      'SELECT DISTINCT author_account_id FROM tm_posts WHERE partition_id = ? AND author_account_id IS NOT NULL',
    )
    .all(params.partitionId) as Array<{ author_account_id: unknown }>;
  for (const row of existingTmAccountRows) {
    if (typeof row.author_account_id !== 'string' || !isValidRecallAccountId(row.author_account_id)) {
      return { ok: false, code: 'INVALID_INPUT', error: 'INVALID_OWNER_ACCOUNT_ID' };
    }
    knownIds.add(row.author_account_id);
  }

  if (knownIds.size > 1) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      error: 'ACCOUNT_MISMATCH',
    };
  }

  const resolvedAccountId = knownIds.size === 1 ? [...knownIds][0]! : null;
  if (
    resolvedAccountId !== null &&
    hasOtherPartitionWithAccountId(engine, params.partitionId, resolvedAccountId)
  ) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      error: 'ACCOUNT_MISMATCH',
    };
  }

  return { ok: true, resolvedAccountId };
}

export function getRecallHost(this: SqliteCoreEngine): RecallHostState | undefined {
  const check = inspectRecallHostRow(this);
  if (check.status === 'empty') return undefined;
  if (check.status === 'corrupt') {
    throw new Error('CORRUPT_RECALL_HOST');
  }
  return check.host;
}

export function writeRecallHost(
  engine: SqliteCoreEngine,
  host: RecallHostState,
  nowMs: number,
): void {
  engine.db
    .prepare(
      'INSERT OR REPLACE INTO recall_host_state (singleton_id, host_json, updated_at_ms) VALUES (1, ?, ?)',
    )
    .run(JSON.stringify(host), nowMs);
}

export function syncRecallMutations(
  engine: SqliteCoreEngine,
  partitionId: string,
  state: RecallState | undefined,
): void {
  engine.db.prepare('DELETE FROM recall_mutations WHERE partition_id = ?').run(partitionId);
  if (!state || state.receipts.length === 0) return;
  const insert = engine.db.prepare(
    `INSERT OR REPLACE INTO recall_mutations (
       partition_id, mutation_id, actor_id, action, recall_rev, applied_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const r of state.receipts) {
    insert.run(
      partitionId,
      r.mutationId,
      r.actorId,
      r.op === 'import' ? 'import' : (r.action ?? 'update'),
      r.recallRev,
      r.appliedAtMs,
    );
  }
}

export function writePartitionRecallState(
  engine: SqliteCoreEngine,
  partitionId: string,
  state: RecallState | undefined,
  nowMs: number,
): void {
  if (state !== undefined && !isValidRecallState(state)) {
    throw new Error('INVALID_RECALL_STATE');
  }
  engine.db
    .prepare(
      'UPDATE authority_ledger SET recall_json = ?, updated_at_ms = ? WHERE partition_id = ?',
    )
    .run(state !== undefined ? JSON.stringify(state) : null, nowMs, partitionId);
  syncRecallMutations(engine, partitionId, state);
}

export function hasBookmarkMutationId(
  engine: SqliteCoreEngine,
  partitionId: string,
  mutationId: string,
): boolean {
  return Boolean(
    engine.db
      .prepare(
        `SELECT 1 FROM applied_mutations WHERE partition_id = ? AND mutation_id = ?
         UNION ALL
         SELECT 1 FROM state_mutations WHERE partition_id = ? AND mutation_id = ?
         UNION ALL
         SELECT 1 FROM deleted_mutations WHERE partition_id = ? AND mutation_id = ?
         LIMIT 1`,
      )
      .get(partitionId, mutationId, partitionId, mutationId, partitionId, mutationId),
  );
}

export function hasRecallMutationId(
  engine: SqliteCoreEngine,
  partitionId: string,
  mutationId: string,
): boolean {
  if (
    engine.db
      .prepare('SELECT 1 FROM recall_mutations WHERE partition_id = ? AND mutation_id = ? LIMIT 1')
      .get(partitionId, mutationId)
  ) {
    return true;
  }
  const ledger = engine.getAuthorityState(partitionId);
  return Boolean(ledger?.recall?.receipts.some(r => r.mutationId === mutationId));
}

export function inspectPartitionRecallPreflight(
  this: SqliteCoreEngine,
  partitionId: string,
): PartitionRecallPreflightSummary {
  const fullLedger = this.getAuthorityState(partitionId);
  if (!fullLedger) {
    return {
      ledger: null,
      hasRecallState: false,
      recallCorrupted: false,
      effectiveStableAccountId: null,
      identityConflict: false,
    };
  }
  const recallRow = inspectPartitionRecallRow(this, partitionId);
  let recallCorrupted =
    recallRow.status === 'corrupt' ||
    (fullLedger.recall !== undefined && !isValidRecallState(fullLedger.recall));

  const knownIds = new Set<string>();
  if (fullLedger.stableAccountId !== null) {
    if (!isValidRecallAccountId(fullLedger.stableAccountId)) {
      recallCorrupted = true;
    } else {
      knownIds.add(fullLedger.stableAccountId);
    }
  }
  if (!recallCorrupted && fullLedger.recall?.ownerAccountId) {
    knownIds.add(fullLedger.recall.ownerAccountId);
  }
  const tmAccountRows = this.db
    .prepare(
      'SELECT DISTINCT author_account_id FROM tm_posts WHERE partition_id = ? AND author_account_id IS NOT NULL',
    )
    .all(partitionId) as Array<{ author_account_id: unknown }>;
  for (const row of tmAccountRows) {
    if (typeof row.author_account_id !== 'string' || !isValidRecallAccountId(row.author_account_id)) {
      recallCorrupted = true;
    } else {
      knownIds.add(row.author_account_id);
    }
  }

  let identityConflict = knownIds.size > 1;
  const effectiveStableAccountId = knownIds.size === 1 ? [...knownIds][0]! : null;
  if (
    effectiveStableAccountId !== null &&
    hasOtherPartitionWithAccountId(this, partitionId, effectiveStableAccountId)
  ) {
    identityConflict = true;
  }

  const activeHasRecall =
    !recallCorrupted && fullLedger.mode === 'SHARED_SQLITE'
      ? hasRecallState(fullLedger.recall)
      : false;

  const redactedLedger: AuthorityLedgerRecord = { ...fullLedger };
  delete redactedLedger.recall;

  return {
    ledger: redactedLedger,
    hasRecallState: activeHasRecall,
    recallCorrupted,
    effectiveStableAccountId,
    identityConflict,
  };
}

export function listRecallPartitions(this: SqliteCoreEngine): RecallPartition[] {
  return this.listPartitions().map(ledger => {
    const shared = ledger.mode === 'SHARED_SQLITE';
    return {
      partitionId: ledger.partitionId,
      authorityEpoch: ledger.authorityEpoch,
      displayHandle: ledger.displayHandle,
      stableAccountId: ledger.stableAccountId,
      mode: ledger.mode,
      canManage: shared,
      canImport: shared,
      canNotify: shared,
    };
  });
}

function collectIndexedCandidatePosts(
  engine: SqliteCoreEngine,
  partitionId: string,
  ledger: AuthorityLedgerRecord,
  request: RecallRequest,
  localDate: string,
): StoredTimelineRecord[] {
  const byId = new Map<string, StoredTimelineRecord>();
  const addRows = (rows: Record<string, unknown>[]) => {
    for (const row of rows) {
      const rec = rowToTimelineRecord(row);
      if (!byId.has(rec.postId)) {
        byId.set(rec.postId, rec);
      }
    }
  };

  // 1. Indexed same month-day lookup (`tm_recall_md`)
  const todayMonthDay = localDate.slice(5, 10);
  addRows(
    engine.db
      .prepare('SELECT * FROM tm_posts WHERE partition_id = ? AND month_day = ?')
      .all(partitionId, todayMonthDay) as Record<string, unknown>[],
  );

  // 2. Bounded witness probe for `hasHistory` (`no_timeline_history` vs `no_match_today`)
  const ownerAcct =
    ledger.recall?.ownerAccountId ?? ledger.stableAccountId ?? request.ownerAccountId ?? null;
  if (ownerAcct && isValidRecallAccountId(ownerAcct)) {
    addRows(
      engine.db
        .prepare(
          'SELECT * FROM tm_posts WHERE partition_id = ? AND author_account_id = ? AND month_day IS NOT NULL LIMIT 4',
        )
        .all(partitionId, ownerAcct) as Record<string, unknown>[],
    );
  }
  addRows(
    engine.db
      .prepare(
        'SELECT * FROM tm_posts WHERE partition_id = ? AND author_account_id IS NOT NULL AND month_day IS NOT NULL LIMIT 4',
      )
      .all(partitionId) as Record<string, unknown>[],
  );

  // 3. Operation-specific indexed slices
  if (request.op === 'month') {
    let targetMonth: string | null = isValidRecallYearMonth(request.month)
      ? request.month
      : null;
    if (!targetMonth && isValidPostId(request.postId)) {
      const postMonthRow = engine.db
        .prepare('SELECT published_month FROM tm_posts WHERE partition_id = ? AND post_id = ?')
        .get(partitionId, request.postId) as { published_month?: unknown } | undefined;
      if (postMonthRow && isValidRecallYearMonth(postMonthRow.published_month)) {
        targetMonth = postMonthRow.published_month;
      }
    }
    if (!targetMonth) {
      targetMonth = localDate.slice(0, 7);
    }
    addRows(
      engine.db
        .prepare('SELECT * FROM tm_posts WHERE partition_id = ? AND published_month = ?')
        .all(partitionId, targetMonth) as Record<string, unknown>[],
    );
    // Witness rows from nearest adjacent months via `tm_month` index for `prevMonth` / `nextMonth`
    const prevMonths = engine.db
      .prepare(
        `SELECT DISTINCT published_month FROM tm_posts
         WHERE partition_id = ? AND author_account_id IS NOT NULL AND month_day IS NOT NULL AND published_month < ?
         ORDER BY published_month DESC LIMIT 4`,
      )
      .all(partitionId, targetMonth) as Array<{ published_month: string }>;
    const nextMonths = engine.db
      .prepare(
        `SELECT DISTINCT published_month FROM tm_posts
         WHERE partition_id = ? AND author_account_id IS NOT NULL AND month_day IS NOT NULL AND published_month > ?
         ORDER BY published_month ASC LIMIT 4`,
      )
      .all(partitionId, targetMonth) as Array<{ published_month: string }>;
    const sampleMonthStmt = engine.db.prepare(
      'SELECT * FROM tm_posts WHERE partition_id = ? AND published_month = ? AND author_account_id IS NOT NULL LIMIT 2',
    );
    for (const m of [...prevMonths, ...nextMonths]) {
      addRows(sampleMonthStmt.all(partitionId, m.published_month) as Record<string, unknown>[]);
    }
  } else if (request.op === 'hidden') {
    const monthDays = new Set<string>(ledger.recall?.mutedMonthDays ?? []);
    if (isValidRecallMonthDay(request.monthDay)) {
      monthDays.add(request.monthDay);
    }
    if (monthDays.size > 0) {
      addRows(
        engine.db
          .prepare(
            'SELECT * FROM tm_posts WHERE partition_id = ? AND month_day IN (SELECT value FROM json_each(?))',
          )
          .all(partitionId, JSON.stringify([...monthDays])) as Record<string, unknown>[],
      );
    }
    const postIds = new Set<string>(ledger.recall?.hiddenPostIds ?? []);
    if (isValidPostId(request.postId)) {
      postIds.add(request.postId);
    }
    if (postIds.size > 0) {
      addRows(
        engine.db
          .prepare(
            'SELECT * FROM tm_posts WHERE partition_id = ? AND post_id IN (SELECT value FROM json_each(?))',
          )
          .all(partitionId, JSON.stringify([...postIds])) as Record<string, unknown>[],
      );
    }
  } else if (request.op === 'detail' || request.op === 'update') {
    if (isValidPostId(request.postId)) {
      addRows(
        engine.db
          .prepare('SELECT * FROM tm_posts WHERE partition_id = ? AND post_id = ?')
          .all(partitionId, request.postId) as Record<string, unknown>[],
      );
    }
    if (isValidRecallMonthDay(request.monthDay)) {
      addRows(
        engine.db
          .prepare('SELECT * FROM tm_posts WHERE partition_id = ? AND month_day = ?')
          .all(partitionId, request.monthDay) as Record<string, unknown>[],
      );
    }
    if ((ledger.recall?.hiddenPostIds.length ?? 0) > 0) {
      addRows(
        engine.db
          .prepare(
            'SELECT * FROM tm_posts WHERE partition_id = ? AND post_id IN (SELECT value FROM json_each(?))',
          )
          .all(partitionId, JSON.stringify(ledger.recall!.hiddenPostIds)) as Record<
          string,
          unknown
        >[],
      );
    }
  } else if (request.op === 'import' && Array.isArray(request.posts) && request.posts.length > 0) {
    const incomingIds = new Set<string>();
    for (const p of request.posts) {
      if (isValidPostId(p.postId)) incomingIds.add(p.postId);
      if (isValidPostId(p.inReplyToPostId)) incomingIds.add(p.inReplyToPostId);
    }
    if (incomingIds.size > 0) {
      addRows(
        engine.db
          .prepare(
            'SELECT * FROM tm_posts WHERE partition_id = ? AND post_id IN (SELECT value FROM json_each(?))',
          )
          .all(partitionId, JSON.stringify([...incomingIds])) as Record<string, unknown>[],
      );
    }
  }

  // 4. Bounded primary-key walk for cross-day self-thread parent chains
  const queriedMissingIds = new Set<string>();
  const selectAncestorsStmt = engine.db.prepare(
    'SELECT * FROM tm_posts WHERE partition_id = ? AND post_id IN (SELECT value FROM json_each(?))',
  );
  for (let depth = 0; depth < 32; depth += 1) {
    const needed: string[] = [];
    for (const rec of byId.values()) {
      const parentId = rec.inReplyToPostId;
      if (
        parentId &&
        isValidPostId(parentId) &&
        !byId.has(parentId) &&
        !queriedMissingIds.has(parentId)
      ) {
        queriedMissingIds.add(parentId);
        needed.push(parentId);
      }
    }
    if (needed.length === 0) break;
    addRows(selectAncestorsStmt.all(partitionId, JSON.stringify(needed)) as Record<string, unknown>[]);
  }

  return [...byId.values()];
}

export function recall(
  this: SqliteCoreEngine,
  rawRequest: RecallRequest,
  context: RecallContext,
): RecallReply {
  if (
    !context ||
    typeof context !== 'object' ||
    typeof context.nowMs !== 'number' ||
    !Number.isFinite(context.nowMs) ||
    typeof context.timeZone !== 'string'
  ) {
    return { ok: false, error: 'INVALID_INPUT', code: 'INVALID_INPUT' };
  }
  const localDate = resolveHostCivilDate(context.nowMs, context.timeZone);
  if (!localDate) {
    return { ok: false, error: 'INVALID_LOCAL_DATE', code: 'INVALID_LOCAL_DATE' };
  }

  return this.inTransaction(() => {
    const hostCheck = inspectRecallHostRow(this);
    if (
      hostCheck.status === 'corrupt' &&
      rawRequest &&
      typeof rawRequest === 'object' &&
      isRecallDeliveryOp(rawRequest.op)
    ) {
      return { ok: false, error: 'CORRUPT_RECALL_HOST', code: 'CORRUPT_RECALL_HOST' };
    }
    const host = hostCheck.status === 'valid' ? hostCheck.host : undefined;
    let request = rawRequest;

    if (
      request &&
      typeof request === 'object' &&
      request.op === 'click' &&
      (!request.partitionId || request.partitionId.trim() === '')
    ) {
      if (
        typeof request.token === 'string' &&
        request.token.length > 0 &&
        host?.clickToken?.token === request.token
      ) {
        request = {
          ...request,
          partitionId: host.clickToken.partitionId,
          authorityEpoch:
            typeof request.authorityEpoch === 'number' && request.authorityEpoch > 0
              ? request.authorityEpoch
              : host.clickToken.authorityEpoch,
        };
      } else {
        return { ok: false, error: '这条提醒已过期', code: 'EXPIRED_TOKEN' };
      }
    }

    if (!request || typeof request !== 'object') {
      return { ok: false, error: 'INVALID_INPUT', code: 'INVALID_INPUT' };
    }
    if (!request.partitionId) {
      return { ok: false, error: 'PARTITION_REQUIRED', code: 'PARTITION_REQUIRED' };
    }
    if (!isValidPartitionId(request.partitionId)) {
      return { ok: false, error: 'INVALID_PARTITION', code: 'INVALID_PARTITION' };
    }
    if (!isRecallRequest(request)) {
      return { ok: false, error: 'INVALID_INPUT', code: 'INVALID_INPUT' };
    }

    const ledger = this.getAuthorityState(request.partitionId);
    if (!ledger) {
      if (request.op === 'click') {
        return { ok: false, error: '这条提醒已过期', code: 'INVALID_PARTITION' };
      }
      return { ok: false, error: 'INVALID_PARTITION', code: 'INVALID_PARTITION' };
    }
    const recallRowCheck = inspectPartitionRecallRow(this, request.partitionId);
    if (
      recallRowCheck.status === 'corrupt' ||
      (ledger.recall !== undefined && !isValidRecallState(ledger.recall))
    ) {
      return { ok: false, error: 'CORRUPT_RECALL_STATE', code: 'CORRUPT_RECALL_STATE' };
    }
    if (ledger.mode !== 'SHARED_SQLITE') {
      if (request.op === 'click') {
        return { ok: false, error: '这条提醒已过期', code: 'EPOCH_MISMATCH' };
      }
      return { ok: false, error: 'EPOCH_MISMATCH', code: 'EPOCH_MISMATCH' };
    }
    if (ledger.migrationPhase !== 'IDLE') {
      return { ok: false, error: 'MIGRATION_FROZEN', code: 'MIGRATION_FROZEN' };
    }
    if (request.op !== 'click' && ledger.authorityEpoch !== request.authorityEpoch) {
      return { ok: false, error: 'EPOCH_MISMATCH', code: 'EPOCH_MISMATCH' };
    }

    const usedMutationIds = new Set<string>();
    if (request.mutationId && hasBookmarkMutationId(this, request.partitionId, request.mutationId)) {
      usedMutationIds.add(request.mutationId);
      if (request.op === 'update' || request.op === 'import') {
        return { ok: false, error: 'INVALID_INPUT', code: 'INVALID_INPUT' };
      }
    }

    const posts = collectIndexedCandidatePosts(
      this,
      request.partitionId,
      ledger,
      request,
      localDate,
    );

    const out = runRecallCommand({
      request,
      ledger,
      posts,
      host,
      context,
      usedMutationIds,
    });

    if (
      out.reply.ok &&
      out.state?.ownerAccountId &&
      hasOtherPartitionWithAccountId(this, request.partitionId, out.state.ownerAccountId)
    ) {
      return { ok: false, error: 'ACCOUNT_MISMATCH', code: 'ACCOUNT_MISMATCH' };
    }

    if (out.clear) {
      this.db
        .prepare('DELETE FROM tm_posts WHERE partition_id = ?')
        .run(request.partitionId);
    }
    if (out.upserts && out.upserts.length > 0) {
      const upsertStmt = prepareTimelineUpsertStmt(this);
      for (const rec of out.upserts) {
        if (rec.partitionId === request.partitionId) {
          runTimelineUpsertStmt(upsertStmt, rec);
        }
      }
    }
    if (out.state !== undefined) {
      writePartitionRecallState(this, request.partitionId, out.state, context.nowMs);
      if (out.state.ownerAccountId && !ledger.stableAccountId) {
        this.db
          .prepare(
            'UPDATE authority_ledger SET stable_account_id = COALESCE(stable_account_id, ?) WHERE partition_id = ?',
          )
          .run(out.state.ownerAccountId, request.partitionId);
      }
    }
    if (out.host !== undefined && hostCheck.status !== 'corrupt') {
      writeRecallHost(this, out.host, context.nowMs);
    }

    return out.reply;
  });
}

export function getAppliedRecallMutation(
  this: SqliteCoreEngine,
  input: {
    partitionId: string;
    mutationId: string;
    actorId: string;
    canManage: boolean;
    canImport: boolean;
  },
): ReconciledRecallMutation | null {
  if (!isValidPartitionId(input.partitionId) || !input.mutationId) return null;
  if (inspectPartitionRecallRow(this, input.partitionId).status === 'corrupt') return null;
  const ledger = this.getAuthorityState(input.partitionId);
  if (
    !ledger ||
    ledger.mode !== 'SHARED_SQLITE' ||
    ledger.migrationPhase !== 'IDLE' ||
    !ledger.recall ||
    !isValidRecallState(ledger.recall)
  ) {
    return null;
  }
  const reconciled = reconcileRecallMutation(ledger.recall, input.mutationId, {
    actorId: input.actorId,
    canManage: input.canManage,
    canImport: input.canImport,
  });
  if (!reconciled) return null;
  return {
    partitionId: input.partitionId,
    currentRecallRev: ledger.recall.recallRev,
    ...reconciled,
  };
}
