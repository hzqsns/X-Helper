import {
  isValidOpenRefCardPayload,
  isValidSearchBookmarkFilter,
  isValidSearchScope,
  type BookmarkDeleteInput,
  type BookmarkUpdateStateInput,
  type BookmarkUpsertInput,
  type FootprintControlInput,
  type FootprintRecordInput,
  type PairingCapability,
  type PartitionMigrationBundle,
  type SearchPartitionInput,
  type TimelineImportBatchInput,
} from '@xh/contracts';
import { handleOf } from '@xh/domain';
import type { Socket } from 'node:net';
import type { MediaStoreInput } from '../engine/models';
import type { SocketRpcRequest, SocketRpcResponse, LocalCoreService } from './service';

const OP_CAPABILITY_MAP: Record<string, PairingCapability> = {
  'core.getAuthorityState': 'read_search',
  'core.migrateBatch': 'import_delete',
  'core.reverseMigrateBatch': 'import_delete',
  'core.mediaBatch': 'import_delete',
  'core.migrationStatus': 'import_delete',
  'core.migrateStageForward': 'import_delete',
  'core.migrateCommitForward': 'import_delete',
  'core.migrateAbortForward': 'import_delete',
  'core.reverseMigrateFreezeAndExport': 'import_delete',
  'core.reverseMigrateCommit': 'import_delete',
  'core.reverseMigrateAbort': 'import_delete',
  'store.searchPartition': 'read_search',
  'store.watchPartition': 'read_search',
  'store.unwatchPartition': 'read_search',
  'store.getBookmark': 'read_search',
  'store.reconcileMutation': 'read_search',
  'store.bookmarkUpsert': 'write_bookmarks',
  'store.bookmarkUpdateState': 'write_bookmarks',
  'store.bookmarkDelete': 'write_bookmarks',
  'store.storeMediaAsset': 'write_bookmarks',
  'store.footprintRecord': 'write_footprints',
  'store.footprintControl': 'manage_settings',
  'store.timelineImportBatch': 'import_delete',
  'desk.pingRefReady': 'send_ref_card',
  'desk.openRefCard': 'send_ref_card',
};
export async function dispatchSocketRpc(
  core: LocalCoreService,
  req: SocketRpcRequest,
  peerSocket?: Socket,
): Promise<SocketRpcResponse> {
    const reqId = typeof req?.reqId === 'string' ? req.reqId : 'unknown';
    if (!core.isReady()) {
      return {
        reqId,
        ok: false,
        code: 'CORE_UNAVAILABLE',
        error: '本地 X-Helper 数据服务未就绪',
      };
    }

    try {
      if (!req || typeof req.op !== 'string' || typeof req.reqId !== 'string' || req.reqId.length > 160) {
        return { reqId: 'unknown', ok: false, code: 'INVALID_INPUT' };
      }
      if (req.op === 'core.ping') return { reqId, ok: true, data: { coreReady: true } };
      if (req.op === 'core.pairProfile') return await core.requestPairing(reqId, req.payload);
      if (!Object.hasOwn(OP_CAPABILITY_MAP, req.op)) return { reqId, ok: false, code: 'INVALID_OP' };
      if (!req.auth) return { reqId, ok: false, code: 'UNPAIRED' };
      const authCheck = await core.verifyAuth(req.auth, OP_CAPABILITY_MAP[req.op]!);
      if (!authCheck.ok) return { reqId, ...authCheck };
      const nowMs = core.now();
      const payload = { ...(req.payload as Record<string, unknown>), nowMs } as Record<string, unknown>;
      const sanitized: unknown = payload;
      const p = sanitized as { partitionId?: string; migrationId?: string; mutationId?: string; postId?: string;
        bundle?: PartitionMigrationBundle };
      if (!p || p.partitionId !== req.auth.partitionId || p.bundle) return { reqId, ok: false, code: 'FORBIDDEN' };
      if ('requestCreatedAtMs' in payload || ['store.bookmarkUpdateState', 'store.bookmarkUpsert'].includes(req.op)) {
        const time = payload.requestCreatedAtMs;
        if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0) return { reqId, ok: false, code: 'INVALID_INPUT' };
        payload.requestCreatedAtMs = Math.min(time, nowMs);
      }
      if (req.op === 'store.bookmarkUpdateState' && (typeof payload.status !== 'string' || !['read', 'archived', 'unread'].includes(payload.status))) {
        return { reqId, ok: false, code: 'INVALID_INPUT' };
      }
      if (req.op === 'core.getAuthorityState') {
        return { reqId, ok: true, data: { ledger: await core.getAuthorityState(req.auth.partitionId) } };
      }
      if (req.op.startsWith('core.')) {
        const { migrationId } = p;
        if (typeof migrationId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(migrationId)) return { reqId, ok: false, code: 'INVALID_INPUT' };
        if (req.op === 'core.mediaBatch') {
          const res = await core.mediaBatch(req.auth.pairingId, p);
          if (res.ok && res.ready) core.notifyChange();
          return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
        }
        if (req.op === 'core.migrationStatus') {
          const state = await core.migrationStatus(req.auth, migrationId);
          return state ? { reqId, ok: true, data: state } : { reqId, ok: false, code: 'FORBIDDEN' };
        }
        const reverse = req.op.startsWith('core.reverse');
        if (!await core.claimMigration(req.auth, migrationId, reverse ? 'reverse' : 'forward',
          req.op === 'core.migrateBatch' || req.op === 'core.reverseMigrateFreezeAndExport')) {
          return { reqId, ok: false, code: 'FORBIDDEN' };
        }
        if (['core.migrateBatch', 'core.migrateStageForward', 'core.reverseMigrateFreezeAndExport', 'core.reverseMigrateBatch'].includes(req.op)) {
          const res = await core.transfer(req.op, p);
          return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
        }
        if (req.op === 'core.migrateCommitForward') {
          const res = await core.commitForwardMigration(
            sanitized as Parameters<LocalCoreService['commitForwardMigration']>[0],
          );
          return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
        }
        if (req.op === 'core.migrateAbortForward') {
          const p = sanitized as { partitionId: string; migrationId: string; nowMs?: number };
          const res = await core.abortForwardMigration(p.partitionId, p.migrationId, p.nowMs);
          return { reqId, ok: true, data: res };
        }
        if (req.op === 'core.reverseMigrateCommit') {
          const p = sanitized as { partitionId: string; migrationId: string; nowMs?: number };
          const res = await core.commitReverseMigration(p.partitionId, p.migrationId, p.nowMs);
          return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
        }
        if (req.op === 'core.reverseMigrateAbort') {
          const p = sanitized as { partitionId: string; migrationId: string; nowMs?: number };
          const res = await core.abortReverseMigration(p.partitionId, p.migrationId, p.nowMs);
          return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
        }
      }

      const payloadObj = p;
      if (req.op === 'store.bookmarkUpsert') {
        const res = await core.bookmarkUpsert(sanitized as BookmarkUpsertInput);
        if (res.ok && !res.superseded) core.notifyChange();
        return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error, data: res };
      }
      if (req.op === 'store.bookmarkUpdateState') {
        const res = await core.bookmarkUpdateState(sanitized as BookmarkUpdateStateInput);
        if (res.ok && !res.superseded) core.notifyChange();
        return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error, data: res };
      }
      if (req.op === 'store.bookmarkDelete') {
        const res = await core.bookmarkDelete(sanitized as BookmarkDeleteInput);
        if (res.ok && !res.superseded) core.notifyChange();
        return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error, data: res };
      }
      if (req.op === 'store.getBookmark') {
        const state = await core.getAuthorityState(req.auth.partitionId);
        if (state?.mode !== 'SHARED_SQLITE' || state.migrationPhase !== 'IDLE') {
          return { reqId, ok: false, code: 'MIGRATION_FROZEN' };
        }
        const bm = await core.getBookmark(req.auth.partitionId, String(payloadObj.postId ?? ''));
        return { reqId, ok: true, data: { bookmark: bm } };
      }
      if (req.op === 'store.reconcileMutation') {
        const applied = await core.getAppliedMutation(
          req.auth.partitionId,
          String(payloadObj.mutationId ?? ''),
        );
        return { reqId, ok: true, data: { applied } };
      }
      if (req.op === 'store.storeMediaAsset') {
        const res = await core.storeMediaAsset(sanitized as MediaStoreInput);
        if (res.ok) {
          core.notifyChange();
          return { reqId, ok: true, data: { sha256: res.sha256, refCount: res.refCount } };
        }
        return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
      }
      if (req.op === 'store.footprintRecord') {
        const res = await core.footprintRecord(sanitized as FootprintRecordInput);
        if (res.ok) core.notifyChange();
        return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
      }
      if (req.op === 'store.footprintControl') {
        const res = await core.footprintControl(sanitized as FootprintControlInput);
        if (res.ok) core.notifyChange();
        return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
      }
      if (req.op === 'store.timelineImportBatch') {
        const res = await core.timelineImportBatch(sanitized as TimelineImportBatchInput);
        if (res.ok && (res.added || res.updated)) core.notifyChange();
        return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
      }
      if (req.op === 'store.watchPartition') {
        const state = await core.getAuthorityState(req.auth.partitionId);
        if (!state || state.mode !== 'SHARED_SQLITE') {
          return { reqId, ok: false, code: 'EPOCH_MISMATCH', error: '该分区尚未启用桌面本地共享存储' };
        }
        const revision = core.registerPeerPartitionWatch(
          peerSocket,
          req.auth.partitionId,
          req.auth.pairingId,
        );
        return { reqId, ok: true, data: { watching: true, partitionId: req.auth.partitionId, revision } };
      }
      if (req.op === 'store.unwatchPartition') {
        core.unregisterPeerPartitionWatch(peerSocket, req.auth.partitionId);
        return { reqId, ok: true, data: { watching: false, partitionId: req.auth.partitionId } };
      }
      if (req.op === 'store.searchPartition') {
        if (!isValidSearchScope(payload.scope) || !isValidSearchBookmarkFilter(payload.bookmarkFilter)) {
          return { reqId, ok: false, code: 'INVALID_INPUT' };
        }
        const res = await core.searchPartition(sanitized as SearchPartitionInput);
        if (res.ok) {
          // The extension popup consumes the first page. Include envelopes in the frame budget.
          const page = {
            ...res,
            partitionRevision: core.getPartitionRevision(req.auth.partitionId),
            items: res.items.slice(0, 50),
          };
          while (page.items.length && Buffer.byteLength(JSON.stringify(page)) > 990000) page.items.pop();
          if (res.items.length && !page.items.length) return { reqId, ok: false, code: 'FRAME_TOO_LARGE' };
          return { reqId, ok: true, data: page };
        }
        return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
      }
      if (req.op === 'desk.openRefCard') {
        if (!isValidOpenRefCardPayload(req.payload)) {
          return { reqId, ok: false, code: 'INVALID_INPUT', error: '参考卡请求格式或大小无效' };
        }
        const cleanViewer = handleOf(req.payload.sourceViewer);
        const ledger = await core.getAuthorityState(req.auth.partitionId);
        if (!ledger) {
          return { reqId, ok: false, code: 'INVALID_PARTITION', error: '目标分区不存在' };
        }
        if (
          !cleanViewer ||
          cleanViewer !== handleOf(authCheck.grant.displayHandle) ||
          cleanViewer !== handleOf(ledger.displayHandle)
        ) {
          return { reqId, ok: false, code: 'FORBIDDEN', error: '来源账号与已授权分区不匹配' };
        }
        if (!core.guiReady()) {
          return { reqId, ok: false, code: 'DESKTOP_GUI_OFFLINE', error: '桌面参考窗未运行，未发送' };
        }
        const res = await core.openRefCard({
          pairingId: authCheck.grant.pairingId,
          partitionId: req.auth.partitionId,
          sourceDisplayHandle: ledger.displayHandle,
          reqId: req.payload.reqId,
          grantCapabilities: authCheck.grant.capabilities,
          displayedPost: req.payload.displayedPost,
        });
        return res.ok ? { reqId, ok: true, data: res } : { reqId, ok: false, code: res.code, error: res.error };
      }
      return { reqId, ok: true, data: { guiReady: core.guiReady() } };
    } catch (error) {
      if (error instanceof Error && error.message === 'TIMEOUT_UNCONFIRMED') {
        return { reqId, ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '本机服务连接中断，操作状态待核对' };
      }
      return {
        reqId,
        ok: false,
        code: 'CORE_INTERNAL_ERROR',
        error: '本地服务无法处理请求',
      };
    }
  }
