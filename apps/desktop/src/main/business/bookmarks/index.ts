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

export async function saveReferenceToOriginPartition(
  params: {
    sourcePartitionId: string;
    row: SearchResultRow;
    mutationId: string;
    nowMs: number;
  },
  service: {
    getAuthorityState(id: string): Promise<AuthorityLedgerRecord | null>;
    bookmarkUpsert(input: BookmarkUpsertInput): Promise<StorageResult<object>>;
  },
) {
  const ledger = await service.getAuthorityState(params.sourcePartitionId);
  if (!ledger || ledger.mode !== 'SHARED_SQLITE') {
    return { ok: false as const, error: '该账号尚未启用桌面本地共享存储' };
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
      codeSnippet: params.row.codeSnippet,
      externalLinks: params.row.externalLinks,
    },
  });
}
