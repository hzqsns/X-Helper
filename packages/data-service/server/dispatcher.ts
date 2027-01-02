import {
  isRecallDeliveryOp,
  isRecallRequest,
  isValidOpenRefCardPayload,
  isValidSearchBookmarkFilter,
  isValidSearchScope,
  type AuthRequestToken,
  type AuthorityLedgerRecord,
  type BookmarkDeleteInput,
  type BookmarkUpdateStateInput,
  type BookmarkUpsertInput,
  type FootprintControlInput,
  type FootprintRecordInput,
  type PairingCapability,
  type PairingGrant,
  type PartitionMigrationBundle,
  type RecallContext,
  type SearchPartitionInput,
  type TimelineImportBatchInput,
} from '@xh/contracts';
import { handleOf } from '@xh/domain';
import type { Socket } from 'node:net';
import type { MediaStoreInput } from '../engine/models';
import { MAX_CORE_FRAME_BYTES } from '../protocol';
import {
  redactLedgerRecall,
  type LocalCoreService,
  type SocketRpcRequest,
  type SocketRpcResponse,
} from './service';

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
  'store.bookmarkDelete': 'import_delete',
  'store.storeMediaAsset': 'write_bookmarks',
  'store.footprintRecord': 'write_footprints',
  'store.footprintControl': 'manage_settings',
  'store.timelineImportBatch': 'import_delete',
  'desk.pingRefReady': 'send_ref_card',
  'desk.openRefCard': 'send_ref_card',
};
function hasRecallManagementScope(grant: PairingGrant): boolean {
  return (
    grant.capabilities.includes('read_search') &&
    grant.capabilities.includes('manage_settings') &&
    grant.recallManagementGranted === true
  );
}

async function handleStoreRecallRpc(
  core: LocalCoreService,
  reqId: string,
  req: SocketRpcRequest,
): Promise<SocketRpcResponse> {
  const rawPayload = req.payload;
  const payloadObj =
    rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
      ? (rawPayload as Record<string, unknown>)
      : undefined;
  if (!payloadObj || 'bundle' in payloadObj) {
    return {
      reqId,
      ok: false,
      code: 'FORBIDDEN',
      error: 'FORBIDDEN',
      data: { ok: false, error: 'FORBIDDEN' },
    };
  }

  const payloadAuth =
    payloadObj.auth && typeof payloadObj.auth === 'object' && !Array.isArray(payloadObj.auth)
      ? (payloadObj.auth as AuthRequestToken)
      : undefined;
  if (
    req.auth &&
    payloadAuth &&
    (req.auth.pairingId !== payloadAuth.pairingId ||
      req.auth.partitionId !== payloadAuth.partitionId ||
      req.auth.sessionEpoch !== payloadAuth.sessionEpoch ||
      req.auth.authRev !== payloadAuth.authRev)
  ) {
    return {
      reqId,
      ok: false,
      code: 'FORBIDDEN',
      error: '认证凭据不一致',
      data: { ok: false, error: 'FORBIDDEN' },
    };
  }
  const auth = req.auth ?? payloadAuth;
  if (!auth) {
    return {
      reqId,
      ok: false,
      code: 'UNPAIRED',
      error: '该浏览器配置尚未配对',
      data: { ok: false, error: 'UNPAIRED' },
    };
  }

  const authCheck = await core.verifyAuth(auth, 'read_search');
  if (!authCheck.ok) {
    return {
      reqId,
      ok: false,
      code: authCheck.code,
      error: authCheck.error,
      data: { ok: false, error: authCheck.code },
    };
  }

  const candidateRequest =
    'request' in payloadObj && typeof payloadObj.op !== 'string'
      ? payloadObj.request
      : rawPayload;
  if (!candidateRequest || typeof candidateRequest !== 'object' || Array.isArray(candidateRequest)) {
    return {
      reqId,
      ok: false,
      code: 'INVALID_INPUT',
      error: 'INVALID_INPUT',
      data: { ok: false, error: 'INVALID_INPUT' },
    };
  }
  if ((candidateRequest as { partitionId?: unknown }).partitionId !== auth.partitionId) {
    return {
      reqId,
      ok: false,
      code: 'FORBIDDEN',
      error: '目标分区与已授权配对不匹配',
      data: { ok: false, error: 'FORBIDDEN' },
    };
  }
  if (!isRecallRequest(candidateRequest)) {
    return {
      reqId,
      ok: false,
      code: 'INVALID_INPUT',
      error: '回顾请求参数无效',
      data: { ok: false, error: 'INVALID_INPUT' },
    };
  }

  // Host-local reminder schedule / occupancy / delivery / click ops MUST NEVER execute over Socket RPC!
  if (isRecallDeliveryOp(candidateRequest.op)) {
    return {
      reqId,
      ok: false,
      code: 'FORBIDDEN',
      error: '本机提醒计划与投递操作禁止跨端调用',
      data: { ok: false, error: 'FORBIDDEN' },
    };
  }

  const { grant } = authCheck;
  const canManage = hasRecallManagementScope(grant);
  const canImport = grant.capabilities.includes('import_delete');

  if (candidateRequest.op === 'hidden' && !canManage) {
    return {
      reqId,
      ok: false,
      code: 'FORBIDDEN',
      error: '缺少那年今日回顾管理权限',
      data: { ok: false, error: 'FORBIDDEN' },
    };
  }
  if (candidateRequest.op === 'import') {
    if (!canImport) {
      return {
        reqId,
        ok: false,
        code: 'FORBIDDEN',
        error: '缺少 import_delete 导入权限',
        data: { ok: false, error: 'FORBIDDEN' },
      };
    }
    if (grant.stableAccountId !== null) {
      if (
        candidateRequest.ownerAccountId !== undefined &&
        candidateRequest.ownerAccountId !== grant.stableAccountId
      ) {
        return {
          reqId,
          ok: false,
          code: 'ACCOUNT_MISMATCH',
          error: 'ACCOUNT_MISMATCH',
          data: { ok: false, error: 'ACCOUNT_MISMATCH', code: 'ACCOUNT_MISMATCH' },
        };
      }
      if (
        Array.isArray(candidateRequest.posts) &&
        candidateRequest.posts.some(
          p => p.authorAccountId != null && p.authorAccountId !== grant.stableAccountId,
        )
      ) {
        return {
          reqId,
          ok: false,
          code: 'ACCOUNT_MISMATCH',
          error: 'ACCOUNT_MISMATCH',
          data: { ok: false, error: 'ACCOUNT_MISMATCH', code: 'ACCOUNT_MISMATCH' },
        };
      }
    }
  }
  if (candidateRequest.op === 'update') {
    if (candidateRequest.action === 'clear') {
      if (!canManage || !canImport) {
        return {
          reqId,
          ok: false,
          code: 'FORBIDDEN',
          error: '清空时间轴与回顾设置需同时具备 import_delete 与那年今日管理权限',
          data: { ok: false, error: 'FORBIDDEN' },
        };
      }
    } else if (!canManage) {
      return {
        reqId,
        ok: false,
        code: 'FORBIDDEN',
        error: '缺少那年今日回顾管理权限',
        data: { ok: false, error: 'FORBIDDEN' },
      };
    }
  }

  const context: RecallContext = {
    nowMs: core.now(),
    timeZone: core.timeZone(),
    canManage,
    canImport,
    canNotify: false,
    permissionGranted: false,
    actorId: grant.pairingId,
    authRev: grant.authRev,
  };

  const reply = await core.recall(candidateRequest, context);
  if (!reply.ok) {
    const code = reply.code ?? reply.error;
    return {
      reqId,
      ok: false,
      code,
      error: reply.error,
      data: reply,
    };
  }
  if (!reply.superseded && (candidateRequest.op === 'update' || candidateRequest.op === 'import')) {
    core.notifyChange();
  }
  const envelope: SocketRpcResponse = { reqId, ok: true, data: reply };
  if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > MAX_CORE_FRAME_BYTES) {
    return {
      reqId,
      ok: false,
      code: 'FRAME_TOO_LARGE',
      error: 'FRAME_TOO_LARGE',
      data: { ok: false, error: 'FRAME_TOO_LARGE' },
    };
  }
  return envelope;
}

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
      if (req.op === 'core.ping') return { reqId, ok: true, data: { coreReady: true, recallSupported: true } };
      if (req.op === 'core.pairProfile') return await core.requestPairing(reqId, req.payload);
      if (req.op === 'pairing.grantRecall' || req.op === 'core.requestRecallGrant') {
        return await core.requestRecallGrant(reqId, req.auth, req.payload);
      }
      if (req.op === 'store.recall') {
        return await handleStoreRecallRpc(core, reqId, req);
      }
      if (!Object.hasOwn(OP_CAPABILITY_MAP, req.op)) return { reqId, ok: false, code: 'INVALID_OP' };
      if (!req.auth) return { reqId, ok: false, code: 'UNPAIRED' };
      const authCheck = await core.verifyAuth(req.auth, OP_CAPABILITY_MAP[req.op]!);
      if (!authCheck.ok) return { reqId, ...authCheck };
      const canManageRecall = hasRecallManagementScope(authCheck.grant);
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
      const validStatus = (value: unknown) => typeof value === 'string' && ['read', 'archived', 'unread'].includes(value);
      if ((req.op === 'store.bookmarkUpdateState' && !validStatus(payload.status)) ||
          (['store.bookmarkUpdateState', 'store.bookmarkDelete'].includes(req.op) &&
           'expectedStatus' in payload && !validStatus(payload.expectedStatus))) {
        return { reqId, ok: false, code: 'INVALID_INPUT' };
      }
      if (req.op === 'core.getAuthorityState') {
        const preflight = await core.inspectPartitionRecallPreflight(req.auth.partitionId);
        if (preflight.recallCorrupted) {
          return {
            reqId,
            ok: false,
            code: 'INVALID_INPUT',
            error: '分区回顾状态已损坏或格式不兼容',
          };
        }
        return {
          reqId,
          ok: true,
          data: {
            ledger: preflight.ledger,
            recallSupported: true,
            hasRecallState: preflight.hasRecallState,
            grant: {
              capabilities: authCheck.grant.capabilities,
              recallManagementGranted: hasRecallManagementScope(authCheck.grant),
              authRev: authCheck.grant.authRev,
            },
          },
        };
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
        const callerStableAccountId = authCheck.grant.stableAccountId;
        const reverse = req.op.startsWith('core.reverse');
        // A legacy session must still be abortable after losing read access.
        if (reverse && req.op !== 'core.reverseMigrateAbort' && !authCheck.grant.capabilities.includes('read_search')) {
          return { reqId, ok: false, code: 'FORBIDDEN', error: '回迁导出需要读取和迁移权限' };
        }
        const isCreateSessionOp =
          req.op === 'core.migrateBatch' || req.op === 'core.reverseMigrateFreezeAndExport';
        if (
          !isCreateSessionOp &&
          !(await core.claimMigration(
            req.auth,
            migrationId,
            reverse ? 'reverse' : 'forward',
            false,
          ))
        ) {
          return { reqId, ok: false, code: 'FORBIDDEN' };
        }
        if (
          req.op === 'core.migrateBatch' ||
          req.op === 'core.migrateStageForward' ||
          req.op === 'core.migrateCommitForward' ||
          req.op === 'core.reverseMigrateFreezeAndExport' ||
          req.op === 'core.reverseMigrateBatch' ||
          req.op === 'core.reverseMigrateCommit'
        ) {
          const preflight = await core.inspectPartitionRecallPreflight(req.auth.partitionId);
          if (preflight.recallCorrupted) {
            return {
              reqId,
              ok: false,
              code: 'INVALID_INPUT',
              error: '分区回顾状态已损坏或格式不兼容，拒绝迁移并保留原数据',
            };
          }
          if (
            preflight.identityConflict ||
            (callerStableAccountId &&
              preflight.effectiveStableAccountId &&
              callerStableAccountId !== preflight.effectiveStableAccountId)
          ) {
            return {
              reqId,
              ok: false,
              code: 'FORBIDDEN',
              error: '检测到不可变账号 ID 冲突，拒绝整包迁移',
            };
          }
          if (!canManageRecall && preflight.hasRecallState) {
            return {
              reqId,
              ok: false,
              code: 'FORBIDDEN',
              error: '缺少那年今日回顾管理权限，无法迁移含非默认回顾状态的分区',
            };
          }
        }
        if (
          isCreateSessionOp &&
          !(await core.claimMigration(
            req.auth,
            migrationId,
            reverse ? 'reverse' : 'forward',
            true,
          ))
        ) {
          return { reqId, ok: false, code: 'FORBIDDEN' };
        }
        if (['core.migrateBatch', 'core.migrateStageForward', 'core.reverseMigrateFreezeAndExport', 'core.reverseMigrateBatch'].includes(req.op)) {
          const res = await core.transfer(req.op, {
            ...p,
            pairingId: req.auth.pairingId,
            canManageRecall,
            callerStableAccountId,
          });
          if (!res.ok) {
            return { reqId, ok: false, code: res.code, error: res.error };
          }
          const sanitizedData =
            'ledger' in res
              ? { ...res, ledger: redactLedgerRecall(res.ledger as AuthorityLedgerRecord | null) }
              : res;
          return { reqId, ok: true, data: sanitizedData };
        }
        if (req.op === 'core.migrateCommitForward') {
          const res = await core.commitForwardMigration({
            ...(sanitized as Parameters<LocalCoreService['commitForwardMigration']>[0]),
            canManageRecall,
            callerStableAccountId,
            timeZone: core.timeZone(),
          });
          return res.ok
            ? { reqId, ok: true, data: { ...res, ledger: redactLedgerRecall(res.ledger)! } }
            : { reqId, ok: false, code: res.code, error: res.error };
        }
        if (req.op === 'core.migrateAbortForward') {
          const p = sanitized as { partitionId: string; migrationId: string; nowMs?: number };
          const res = await core.abortForwardMigration(p.partitionId, p.migrationId, p.nowMs);
          return { reqId, ok: true, data: { ...res, ledger: redactLedgerRecall(res.ledger) } };
        }
        if (req.op === 'core.reverseMigrateCommit') {
          const p = sanitized as { partitionId: string; migrationId: string; nowMs?: number };
          const res = await core.commitReverseMigration(
            p.partitionId,
            p.migrationId,
            p.nowMs,
            canManageRecall,
            callerStableAccountId,
          );
          return res.ok
            ? { reqId, ok: true, data: { ...res, ledger: redactLedgerRecall(res.ledger)! } }
            : { reqId, ok: false, code: res.code, error: res.error };
        }
        if (req.op === 'core.reverseMigrateAbort') {
          const p = sanitized as { partitionId: string; migrationId: string; nowMs?: number };
          const res = await core.abortReverseMigration(p.partitionId, p.migrationId, p.nowMs);
          return res.ok
            ? { reqId, ok: true, data: { ...res, ledger: redactLedgerRecall(res.ledger)! } }
            : { reqId, ok: false, code: res.code, error: res.error };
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
        const mutationId = String(payloadObj.mutationId ?? '');
        const applied = await core.getAppliedMutation(req.auth.partitionId, mutationId);
        const recall = await core.getAppliedRecallMutation({
          partitionId: req.auth.partitionId,
          mutationId,
          actorId: authCheck.grant.pairingId,
          canManage: canManageRecall,
          canImport: authCheck.grant.capabilities.includes('import_delete'),
        });
        return { reqId, ok: true, data: { applied, recall } };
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
