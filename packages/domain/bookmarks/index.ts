import type { BookmarkDeleteInput, BookmarkUpdateStateInput, StoredReminderRecord, BookmarkUpsertInput, StoredTombstoneRecord, StoredBookmarkRecord, ExternalLink } from '@xh/contracts';

const STATUS_TIE_PRIORITY: Record<StoredBookmarkRecord['status'], number> = {
  unread: 1,
  read: 2,
  archived: 3,
};

/**
 * Deterministic bookmark conflict merger (`ARCHITECTURE.md §4.2`):
 * - Reading status chooses newest `statusUpdatedAtMs`; ties broken by `archived > read > unread`;
 * - Text chooses non-excerpt over excerpt, else longer text;
 * - External links and media SHA-256 sets take union.
 */
export function mergeBookmarkRecordsDeterministic(
  a: StoredBookmarkRecord,
  b: StoredBookmarkRecord,
): StoredBookmarkRecord {
  let winningStatusRecord = a;
  if (b.statusUpdatedAtMs > a.statusUpdatedAtMs) {
    winningStatusRecord = b;
  } else if (
    b.statusUpdatedAtMs === a.statusUpdatedAtMs &&
    STATUS_TIE_PRIORITY[b.status] > STATUS_TIE_PRIORITY[a.status]
  ) {
    winningStatusRecord = b;
  }

  const pickAText =
    (!a.isExcerpt && b.isExcerpt) ||
    (a.isExcerpt === b.isExcerpt && a.text.length >= b.text.length);
  const textSrc = pickAText ? a : b;

  const linkMap = new Map<string, ExternalLink>();
  for (const l of [...a.externalLinks, ...b.externalLinks]) {
    if (!linkMap.has(l.url)) linkMap.set(l.url, l);
  }
  const mediaSet = new Set<string>([...a.mediaSha256s, ...b.mediaSha256s]);

  return {
    saveId: a.saveId,
    partitionId: a.partitionId,
    postId: a.postId,
    authorHandle: textSrc.authorHandle,
    authorName: textSrc.authorName,
    publishedDate: a.publishedDate <= b.publishedDate ? a.publishedDate : b.publishedDate,
    text: textSrc.text,
    isExcerpt: textSrc.isExcerpt,
    codeSnippet: a.codeSnippet ?? b.codeSnippet,
    externalLinks: [...linkMap.values()],
    mediaSha256s: [...mediaSet],
    verifiedMedia: a.verifiedMedia,
    savedDate: a.savedDate <= b.savedDate ? a.savedDate : b.savedDate,
    savedAtMs: Math.min(a.savedAtMs, b.savedAtMs),
    status: winningStatusRecord.status,
    statusUpdatedAtMs: Math.max(a.statusUpdatedAtMs, b.statusUpdatedAtMs),
    updatedRev: Math.max(a.updatedRev, b.updatedRev) + 1,
    lastMutationId: winningStatusRecord.lastMutationId,
  };
}


export function planSave(input: BookmarkUpsertInput, existing: StoredBookmarkRecord | null | undefined,
  tomb: Pick<StoredTombstoneRecord, 'deletedSaveId' | 'deletedAtMs'> | undefined,
  author: string, nowMs: number, newId: string) {
  if (tomb && !(input.trigger === 'manual' && input.clearTombstone === true &&
    input.deletedSaveId === tomb.deletedSaveId && input.requestCreatedAtMs > tomb.deletedAtMs)) {
    return { ok: false as const, code: 'TOMBSTONE_SUPPRESSED' as const, error: '本地收藏已删除',
      ...(input.trigger === 'manual' && !input.clearTombstone ? { deletedSaveId: tomb.deletedSaveId } : {}) };
  }
  if (!tomb && input.clearTombstone) {
    return { ok: false as const, code: 'STALE_CONTEXT' as const, error: '收藏代次已变化' };
  }
  const incoming: StoredBookmarkRecord = {
    saveId: existing?.saveId ?? newId,
    partitionId: input.partitionId,
    postId: input.post.postId,
    authorHandle: author,
    authorName: input.post.authorName.trim() || `@${author}`,
    publishedDate: input.post.publishedDate,
    text: input.post.text,
    isExcerpt: Boolean(input.post.isExcerpt),
    codeSnippet: input.post.codeSnippet,
    externalLinks: [...input.post.externalLinks],
    mediaSha256s: [...(input.post.mediaSha256s ?? [])],
    savedDate: existing?.savedDate ?? new Date(nowMs).toISOString().slice(0, 10),
    savedAtMs: existing?.savedAtMs ?? nowMs,
    status: existing?.status ?? 'unread',
    statusUpdatedAtMs: existing?.statusUpdatedAtMs ?? nowMs,
    updatedRev: (existing?.updatedRev ?? 0) + 1,
    lastMutationId: input.mutationId,
  };

  const finalBm = existing
    ? {
        ...mergeBookmarkRecordsDeterministic(existing, incoming),
        status: existing.status,
        statusUpdatedAtMs: existing.statusUpdatedAtMs,
        updatedRev: existing.updatedRev + 1,
        lastMutationId: input.mutationId,
      }
    : incoming;

  return { ok: true as const, bookmark: finalBm };
}

export function sameSave(record: StoredBookmarkRecord | undefined | null, saveId: string) {
  return !!record && !!saveId && record.saveId === saveId;
}

export const mutationConflict = { ok: false, code: 'INVALID_INPUT', error: '请求编号已用于其他操作或帖子' } as const;

export function planStatus(input: BookmarkUpdateStateInput, current: StoredBookmarkRecord | undefined | null,
  deletedAtMs: number | undefined, nowMs: number) {
  if (!Object.hasOwn(STATUS_TIE_PRIORITY, input.status) || typeof input.status !== 'string') return mutationConflict;
  if (deletedAtMs !== undefined && deletedAtMs >= input.requestCreatedAtMs) {
    return { ok: false as const, code: 'TOMBSTONE_SUPPRESSED' as const, error: '收藏已删除，拒绝迟到状态更新' };
  }
  if (!current || !sameSave(current, input.saveId)) {
    return { ok: false as const, code: 'INVALID_INPUT' as const, error: '目标收藏不存在' };
  }
  if (input.expectedStatus !== undefined && input.expectedStatus !== current.status) {
    return { ok: false as const, code: 'STALE_CONTEXT' as const, error: '收藏状态已变化，请重新搜索核对' };
  }
  return { ok: true as const, cancelReminders: input.status !== 'unread',
    updated: { ...current, status: input.status, statusUpdatedAtMs: nowMs,
      updatedRev: current.updatedRev + 1, lastMutationId: input.mutationId } };
}

export function planDelete(input: BookmarkDeleteInput, current: StoredBookmarkRecord | undefined | null, nowMs: number) {
  if (!sameSave(current, input.saveId)) {
    return { ok: false as const, code: 'STALE_CONTEXT' as const, error: '收藏代次已变化' };
  }
  if (input.expectedStatus !== undefined && current?.status !== input.expectedStatus) {
    return { ok: false as const, code: 'STALE_CONTEXT' as const, error: '收藏状态已变化，请重新搜索核对' };
  }
  return { ok: true as const, tombstone: { partitionId: input.partitionId, postId: input.postId,
    deletedSaveId: input.saveId, deletedAtMs: nowMs, mutationId: input.mutationId } };
}

export function cancelReminder(rem: StoredReminderRecord, target: Pick<BookmarkDeleteInput, 'partitionId' | 'postId' | 'saveId'>,
  nowMs: number) {
  if (rem.partitionId !== target.partitionId || rem.postId !== target.postId || rem.saveId !== target.saveId ||
      rem.state === 'completed' || rem.state === 'cancelled') return null;
  return { ...rem, state: 'cancelled' as const, reminderRev: rem.reminderRev + 1, updatedAtMs: nowMs };
}
