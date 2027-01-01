import { createPairing } from '../business/pairing';
import { createMigrations } from '../business/migration';
// Unified Extension Storage Router & Symmetric Migration Coordinator (`T-B2-01b/c` & `T-B2-02`):
// - Routes reads & writes to `ExtensionIdbProvider` when partition is in standalone `EXT_IDB` mode
// - Routes reads & writes to `SharedCoreRpcClient` when partition is in `SHARED_SQLITE` mode
// - Strictly forbids fallback writes/reads against sealed `ExtensionIdbProvider` when Desktop Core quits!
// - Coordinates crash-safe 4-phase Forward (`EXT_IDB -> SHARED_SQLITE`) and Reverse (`SHARED_SQLITE -> EXT_IDB`)
//   freeze-copy-verify-commit migrations with idempotent lost-receipt reconciliation.
// Zero Node / Electron / React / DOM imports.

import type {
  AuthRequestToken,
  AuthorityLedgerRecord,
  BookmarkDeleteInput,
  BookmarkUpdateStateInput,
  BookmarkUpsertInput,
  FootprintControlInput,
  FootprintRecordInput,
  RecallReply,
  RecallRequest,
  SearchPartitionInput,
  SearchPartitionResult,
  StorageProvider,
  StorageResult,
  StoredBookmarkRecord,
  TimelineImportBatchInput,
} from '@xh/contracts';
import type { ExtensionStorageRouterOptions } from '../core/ports';

export function createExtensionStorageRouter(options: ExtensionStorageRouterOptions) {
  const { extIdb, sharedRpc } = options;
  const authTokens = new Map<string, AuthRequestToken>();
  const pairing = createPairing(options, authTokens);

  async function resolveRoute(partitionId: string): Promise<
    | { mode: 'EXT_IDB'; ledger: AuthorityLedgerRecord | null }
    | { mode: 'SHARED_SQLITE'; ledger: AuthorityLedgerRecord; auth: AuthRequestToken | null }
  > {
    const localLedger = await extIdb.getAuthorityState(partitionId);
    if (localLedger && localLedger.mode === 'SHARED_SQLITE') {
      return {
        mode: 'SHARED_SQLITE',
        ledger: localLedger,
        auth: await pairing.resolvePairingAuth(partitionId),
      };
    }
    return { mode: 'EXT_IDB', ledger: localLedger };
  }

  const provider: StorageProvider = {
    async getAuthorityState(partitionId) {
      const local = await extIdb.getAuthorityState(partitionId);
      if (local && local.mode === 'SHARED_SQLITE') {
        const auth = await pairing.resolvePairingAuth(partitionId);
        const remote = await sharedRpc.getAuthorityState(partitionId, auth ?? undefined);
        return remote ?? local;
      }
      return local;
    },

    listPartitions() {
      return extIdb.listPartitions();
    },

    ensurePartition(input) {
      return extIdb.ensurePartition(input);
    },

    updatePartitionDisplayHandle(input) {
      return extIdb.updatePartitionDisplayHandle(input);
    },

    async bookmarkUpsert(input: BookmarkUpsertInput) {
      const route = await resolveRoute(input.partitionId);
      if (route.mode === 'EXT_IDB') {
        return extIdb.bookmarkUpsert(input);
      }
      if (!route.auth) {
        return {
          ok: false,
          code: 'UNPAIRED',
          error: '当前浏览器 Profile 未持有该共享分区的配对令牌',
        };
      }
      // STRICT ZERO-FALLBACK: Never write to sealed `extIdb` when Core is offline/unavailable!
      return sharedRpc.bookmarkUpsert(route.auth, {
        ...input,
        authorityEpoch: input.authorityEpoch || route.ledger.authorityEpoch,
      });
    },

    async bookmarkUpdateState(input: BookmarkUpdateStateInput) {
      const route = await resolveRoute(input.partitionId);
      if (route.mode === 'EXT_IDB') {
        return extIdb.bookmarkUpdateState(input);
      }
      if (!route.auth) {
        return { ok: false, code: 'UNPAIRED', error: '缺少共享分区配对令牌' };
      }
      return sharedRpc.bookmarkUpdateState(route.auth, {
        ...input,
        authorityEpoch: input.authorityEpoch || route.ledger.authorityEpoch,
      });
    },

    async bookmarkDelete(input: BookmarkDeleteInput) {
      const route = await resolveRoute(input.partitionId);
      if (route.mode === 'EXT_IDB') {
        return extIdb.bookmarkDelete(input);
      }
      if (!route.auth) {
        return { ok: false, code: 'UNPAIRED', error: '缺少共享分区配对令牌' };
      }
      return sharedRpc.bookmarkDelete(route.auth, {
        ...input,
        authorityEpoch: input.authorityEpoch || route.ledger.authorityEpoch,
      });
    },

    async getBookmark(partitionId: string, postId: string): Promise<StoredBookmarkRecord | null> {
      const route = await resolveRoute(partitionId);
      if (route.mode === 'EXT_IDB') {
        return extIdb.getBookmark(partitionId, postId);
      }
      if (!route.auth) return null;
      const res = await sharedRpc.getBookmark(route.auth, postId);
      return res.ok ? res.bookmark : null;
    },

    async footprintRecord(input: FootprintRecordInput) {
      const route = await resolveRoute(input.partitionId);
      if (route.mode === 'EXT_IDB') {
        return extIdb.footprintRecord(input);
      }
      if (!route.auth) {
        return { ok: false, code: 'UNPAIRED', error: '缺少共享分区配对令牌' };
      }
      return sharedRpc.footprintRecord(route.auth, input);
    },

    async footprintControl(input: FootprintControlInput) {
      const route = await resolveRoute(input.partitionId);
      if (route.mode === 'EXT_IDB') {
        return extIdb.footprintControl(input);
      }
      if (!route.auth) {
        return { ok: false, code: 'UNPAIRED', error: '缺少共享分区配对令牌' };
      }
      return sharedRpc.footprintControl(route.auth, input);
    },

    async timelineImportBatch(input: TimelineImportBatchInput) {
      const route = await resolveRoute(input.partitionId);
      if (route.mode === 'EXT_IDB') {
        return extIdb.timelineImportBatch(input);
      }
      if (!route.auth) {
        return { ok: false, code: 'UNPAIRED', error: '缺少共享分区配对令牌' };
      }
      return sharedRpc.timelineImportBatch(route.auth, input);
    },

    async searchPartition(input: SearchPartitionInput): Promise<StorageResult<SearchPartitionResult>> {
      if (!input.partitionId) {
        return {
          ok: false,
          code: 'PARTITION_REQUIRED',
          error: '必须明确选定单个分区后才能检索',
        };
      }
      const route = await resolveRoute(input.partitionId);
      if (route.mode === 'EXT_IDB') {
        return extIdb.searchPartition(input);
      }
      if (!route.auth) {
        return { ok: false, code: 'UNPAIRED', error: '缺少共享分区配对令牌' };
      }
      return sharedRpc.searchPartition(route.auth, input);
    },
  };

  async function sharedRecall(request: RecallRequest): Promise<RecallReply> {
    const route = await resolveRoute(request.partitionId);
    if (route.mode !== 'SHARED_SQLITE') {
      return { ok: false, error: 'EPOCH_MISMATCH', code: 'EPOCH_MISMATCH' };
    }
    if (!route.auth) {
      return { ok: false, error: 'UNPAIRED', code: 'UNPAIRED' };
    }
    // STRICT ZERO-FALLBACK: Never read/write sealed `extIdb` when Core is offline!
    return sharedRpc.recall(route.auth, {
      ...request,
      authorityEpoch: request.authorityEpoch || route.ledger.authorityEpoch,
    });
  }

  return {
    ...provider,
    sharedRecall,
    ...pairing,
    ...createMigrations(options, authTokens),
  };
}
