import type {
  BookmarkDeleteInput,
  BookmarkUpdateStateInput,
  SearchResultRow,
  StorageProvider,
  StorageResult,
} from '@xh/contracts';

async function checkSharedTarget(
  request: Pick<BookmarkDeleteInput, 'partitionId' | 'authorityEpoch'>,
  selected: () => string | null,
  service: Pick<StorageProvider, 'getAuthorityState'>,
) {
  const ledger = await service.getAuthorityState(request.partitionId);
  if (!ledger || ledger.partitionId !== request.partitionId || ledger.mode !== 'SHARED_SQLITE' ||
      ledger.authorityEpoch !== request.authorityEpoch || selected() !== request.partitionId) {
    return { ok: false as const, error: '资料库已切换，请重新打开收藏' };
  }
  if (ledger.migrationPhase !== 'IDLE') {
    return { ok: false as const, error: '正在迁移本机资料，暂时无法修改收藏' };
  }
  return null;
}

export async function deleteBookmark(
  request: BookmarkDeleteInput & { expectedStatus: BookmarkUpdateStateInput['status'] },
  selected: () => string | null,
  service: Pick<StorageProvider, 'getAuthorityState' | 'bookmarkDelete'>,
) {
  const rejected = await checkSharedTarget(request, selected, service);
  if (rejected) return rejected;
  const result = await service.bookmarkDelete(request);
  if (!result.ok) return result;
  if (result.superseded || result.deletedSaveId !== request.saveId || result.postId !== request.postId) {
    return { ok: false as const, error: '收藏已变化，请重新查看' };
  }
  // A reverse migration can supersede an otherwise valid acknowledgement.
  return await checkSharedTarget(request, selected, service) ?? { ok: true as const };
}

export async function updateStatus(
  request: BookmarkUpdateStateInput,
  selected: () => string | null,
  service: Pick<StorageProvider, 'getAuthorityState' | 'bookmarkUpdateState'>,
) {
  const rejected = await checkSharedTarget(request, selected, service);
  if (rejected) return rejected;
  // Preserve the epoch and generation from the displayed search result. The
  // worker checks both inside the same transaction that updates the bookmark.
  const result = await service.bookmarkUpdateState(request);
  if (!result.ok) return result;
  if (result.superseded || result.saveId !== request.saveId || result.postId !== request.postId ||
      result.status !== request.status || selected() !== request.partitionId) {
    return { ok: false as const, error: '收藏状态已变化，请重新查看' };
  }
  return result;
}

export interface ReferencePersistenceRejection {
  ok: false;
  requiresConfirm?: boolean;
  savedHandle?: string;
  code?: string;
  restoreEvidence?: { authorityEpoch: number; deletedSaveId: string };
  error: string;
}

export async function saveReferenceToOriginPartition(
  params: {
    sourcePartitionId: string;
    row: SearchResultRow;
    mutationId: string;
    nowMs: number;
    restore?: { authorityEpoch: number; deletedSaveId: string };
    verifyBeforeWrite?: () => ReferencePersistenceRejection | null;
  },
  service: Pick<StorageProvider, 'getAuthorityState' | 'bookmarkUpsert'>,
): Promise<StorageResult<object> | ReferencePersistenceRejection> {
  const ledger = await service.getAuthorityState(params.sourcePartitionId);
  if (!ledger || ledger.mode !== 'SHARED_SQLITE' || ledger.partitionId !== params.sourcePartitionId ||
      params.row.partitionId !== ledger.partitionId ||
      (params.restore && params.restore.authorityEpoch !== ledger.authorityEpoch)) {
    return { ok: false as const, code: 'EPOCH_MISMATCH', error: '该账号尚未启用桌面本地共享存储' };
  }
  if (ledger.migrationPhase !== 'IDLE') {
    return { ok: false as const, code: 'MIGRATION_FROZEN', error: '正在迁移本机资料，暂时冻结写入' };
  }
  const guardFailure = params.verifyBeforeWrite?.();
  if (guardFailure) {
    return guardFailure;
  }
  const written = await service.bookmarkUpsert({
    partitionId: params.sourcePartitionId,
    authorityEpoch: ledger.authorityEpoch,
    mutationId: params.mutationId,
    trigger: 'manual',
    ...(params.restore ? { clearTombstone: true, deletedSaveId: params.restore.deletedSaveId } : {}),
    requestCreatedAtMs: params.nowMs,
    post: {
      postId: params.row.postId,
      authorHandle: params.row.authorHandle,
      authorName: params.row.authorName,
      publishedDate: params.row.publishedDate,
      text: params.row.text,
      isExcerpt: params.row.isExcerpt,
      ...(params.row.codeSnippet !== undefined ? { codeSnippet: params.row.codeSnippet } : {}),
      externalLinks: params.row.externalLinks,
    },
  });
  if (!written.ok) {
    if (!params.restore && written.code === 'TOMBSTONE_SUPPRESSED' && written.deletedSaveId &&
        /^[A-Za-z0-9_-]{1,128}$/.test(written.deletedSaveId)) {
      return { ok: false, code: written.code, error: written.error,
        restoreEvidence: { authorityEpoch: ledger.authorityEpoch, deletedSaveId: written.deletedSaveId } };
    }
    return written;
  }
  if (written.superseded || written.postId !== params.row.postId || !written.saveId ||
      written.saveId === params.restore?.deletedSaveId) {
    return { ok: false, code: 'STALE_CONTEXT', error: '收藏已变化，请重新查看' };
  }
  return written;
}
