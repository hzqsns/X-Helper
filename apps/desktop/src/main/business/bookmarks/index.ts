import type {
  AuthorityLedgerRecord,
  BookmarkUpdateStateInput,
  BookmarkUpsertInput,
  SearchResultRow,
  StorageResult,
} from '@xh/contracts';

export async function updateStatus(
  request: Omit<BookmarkUpdateStateInput, 'authorityEpoch'>,
  selected: () => string | null,
  service: {
    getAuthorityState(id: string): Promise<AuthorityLedgerRecord | null>;
    bookmarkUpdateState(input: BookmarkUpdateStateInput): Promise<StorageResult<object>>;
  },
) {
  const ledger = await service.getAuthorityState(request.partitionId);
  if (!ledger || ledger.mode !== 'SHARED_SQLITE' || selected() !== request.partitionId) {
    return { ok: false as const, error: '分区已切换或服务不可用' };
  }
  return service.bookmarkUpdateState({ ...request, authorityEpoch: ledger.authorityEpoch });
}

export interface ReferencePersistenceRejection {
  ok: false;
  requiresConfirm?: boolean;
  savedHandle?: string;
  code?: string;
  error: string;
}

export async function saveReferenceToOriginPartition(
  params: {
    sourcePartitionId: string;
    row: SearchResultRow;
    mutationId: string;
    nowMs: number;
    verifyBeforeWrite?: () => ReferencePersistenceRejection | null;
  },
  service: {
    getAuthorityState(id: string): Promise<AuthorityLedgerRecord | null>;
    bookmarkUpsert(input: BookmarkUpsertInput): Promise<StorageResult<object>>;
  },
): Promise<StorageResult<object> | ReferencePersistenceRejection> {
  const ledger = await service.getAuthorityState(params.sourcePartitionId);
  if (!ledger || ledger.mode !== 'SHARED_SQLITE') {
    return { ok: false as const, code: 'EPOCH_MISMATCH', error: '该账号尚未启用桌面本地共享存储' };
  }
  if (ledger.migrationPhase !== 'IDLE') {
    return { ok: false as const, code: 'MIGRATION_FROZEN', error: '正在迁移本机资料，暂时冻结写入' };
  }
  const guardFailure = params.verifyBeforeWrite?.();
  if (guardFailure) {
    return guardFailure;
  }
  return service.bookmarkUpsert({
    partitionId: params.sourcePartitionId,
    authorityEpoch: ledger.authorityEpoch,
    mutationId: params.mutationId,
    trigger: 'manual',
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
}
