import {
  isValidDisplayedRefCardPost,
  isValidPartitionId,
  isValidRecallAccountId,
  isValidRefCardReqId,
  sameDisplayedRefCardPost,
  type DisplayedRefCardPost,
} from '@xh/contracts';
import { handleOf } from '@xh/domain';
import type { SharedCoreRpcClient } from '../../core/ports';
import type { Binding } from '../../core/storage/bindings';
import type { ExtensionIdbProvider } from '../../core/storage/repositories';
import type { SendRefCardRequest, SendRefCardResult } from '../../../messaging/registry';

export interface VerifyTabDisplayedPostReply {
  ok: boolean;
  code?: 'STALE_CONTEXT' | 'INVALID_INPUT';
  livePost?: DisplayedRefCardPost;
}

export interface ExtensionRefCardSenderDeps {
  extIdb: Pick<ExtensionIdbProvider, 'listPartitions' | 'getAuthorityState'>;
  sharedRpc: Pick<SharedCoreRpcClient, 'openRefCard'>;
  bindingStore: (partitionId: string) => Promise<Binding | undefined>;
  verifyOwner: (viewer: string, tabId: number) => Promise<string | null>;
  verifyTabPost: (params: {
    tabId: number;
    viewer: string;
    postId: string;
    authorHandle: string;
    routePathname: string;
  }) => Promise<VerifyTabDisplayedPostReply | null>;
}

function validateAllowedRefRoute(
  routePathname: string,
  postAuthorHandle: string,
  postId: string,
): { ok: true } | { ok: false; code: 'STALE_CONTEXT' | 'INVALID_INPUT'; error: string } {
  if (routePathname === '/home') {
    return { ok: true };
  }
  const match = /^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,32})\/?$/.exec(routePathname);
  const routeAuthor = match ? handleOf(match[1]!) : null;
  if (!match || !routeAuthor) {
    return {
      ok: false,
      code: 'STALE_CONTEXT',
      error: '当前页面不支持发送原帖参考卡，未发送',
    };
  }
  if (routeAuthor !== postAuthorHandle || match[2] !== postId) {
    return {
      ok: false,
      code: 'STALE_CONTEXT',
      error: '详情页仅允许发送主栏当前主帖，不能发送评论回复',
    };
  }
  return { ok: true };
}

export function createExtensionRefCardSender(deps: ExtensionRefCardSenderDeps) {
  async function checkLiveTabAndSnapshot(params: {
    tabId: number;
    viewer: string;
    routePathname: string;
    expectedPost: DisplayedRefCardPost;
  }): Promise<{ ok: true; livePost: DisplayedRefCardPost } | SendRefCardResult> {
    let verified: VerifyTabDisplayedPostReply | null;
    try {
      verified = await deps.verifyTabPost({
        tabId: params.tabId,
        viewer: params.viewer,
        postId: params.expectedPost.postId,
        authorHandle: params.expectedPost.authorHandle,
        routePathname: params.routePathname,
      });
    } catch {
      return {
        ok: false,
        code: 'STALE_CONTEXT',
        error: '无法确认当前页面状态，未发送',
      };
    }

    if (!verified?.ok || !verified.livePost || !isValidDisplayedRefCardPost(verified.livePost)) {
      const code = verified?.code === 'INVALID_INPUT' ? 'INVALID_INPUT' : 'STALE_CONTEXT';
      return {
        ok: false,
        code,
        error:
          code === 'INVALID_INPUT'
            ? '无法唯一确认原帖可见内容，未发送'
            : '当前账号或原帖上下文已变化，未发送',
      };
    }

    if (!sameDisplayedRefCardPost(params.expectedPost, verified.livePost)) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: '原帖可见内容与当前页面不一致，已拒绝发送',
      };
    }

    return { ok: true, livePost: verified.livePost };
  }

  return async function sendRefCard(
    tabId: number,
    input: Omit<SendRefCardRequest, 'type'>,
  ): Promise<SendRefCardResult> {
    const viewer = handleOf(input.viewer);
    if (
      !Number.isSafeInteger(tabId) ||
      tabId < 0 ||
      !viewer ||
      viewer !== input.viewer ||
      !isValidRefCardReqId(input.reqId) ||
      typeof input.routePathname !== 'string' ||
      !input.routePathname.startsWith('/') ||
      input.routePathname.length > 256 ||
      !isValidDisplayedRefCardPost(input.post)
    ) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: '参考卡请求参数无效，未发送',
      };
    }

    const routeGate = validateAllowedRefRoute(input.routePathname, input.post.authorHandle, input.post.postId);
    if (!routeGate.ok) {
      return routeGate;
    }

    // 1. Initial tab/context verification before reading any local partition list
    const initialCheck = await checkLiveTabAndSnapshot({
      tabId,
      viewer,
      routePathname: input.routePathname,
      expectedPost: input.post,
    });
    if (!('livePost' in initialCheck)) {
      return initialCheck;
    }

    // 2. Read-only partition & pairing lookup: NEVER auto-creates partitions, bookmarks, or footprints!
    const allPartitions = await deps.extIdb.listPartitions();
    const sameHandle = allPartitions.filter(p => handleOf(p.displayHandle) === viewer);
    if (input.partitionId !== undefined) {
      if (!isValidPartitionId(input.partitionId)) {
        return { ok: false, code: 'INVALID_PARTITION', error: '目标资料库标识无效，未发送' };
      }
      if (!sameHandle.some(p => p.partitionId === input.partitionId)) {
        const foreign =
          allPartitions.find(p => p.partitionId === input.partitionId) ??
          (await deps.extIdb.getAuthorityState(input.partitionId));
        return foreign
          ? { ok: false, code: 'FORBIDDEN', error: '所选资料库不属于当前登录账号，已拒绝发送' }
          : { ok: false, code: 'INVALID_PARTITION', error: '所选资料库不存在，未发送' };
      }
    }
    if (sameHandle.length === 0) {
      return { ok: false, code: 'UNPAIRED', error: '请先在扩展工作台完成桌面配对' };
    }

    const stale = { ok: false, code: 'STALE_CONTEXT', error: '当前账号或原帖上下文已变化，未发送' } as const;
    const needsOwner = sameHandle.some(p => p.stableAccountId != null || p.recall?.ownerAccountId != null);
    const readOwner = async () => {
      if (!needsOwner) return null;
      try {
        const id = await deps.verifyOwner(viewer, tabId);
        return isValidRecallAccountId(id) ? id : null;
      } catch {
        return null;
      }
    };
    const owner = await readOwner();
    const eligible = sameHandle.filter(p =>
      (p.stableAccountId == null || p.stableAccountId === owner) &&
      (p.recall?.ownerAccountId == null || p.recall.ownerAccountId === owner),
    );
    if (!eligible.length) return stale;

    // A new same-handle library during pairing lookup can also invalidate an implicit choice.
    const sameLibraries = async () => {
      const latest = (await deps.extIdb.listPartitions()).filter(p => handleOf(p.displayHandle) === viewer);
      const byId = new Map(latest.map(p => [p.partitionId, p]));
      return byId.size === sameHandle.length && sameHandle.every(p => {
        const current = byId.get(p.partitionId);
        return current &&
          current.stableAccountId === p.stableAccountId &&
          current.recall?.ownerAccountId === p.recall?.ownerAccountId;
      });
    };

    // Filtering a same-handle conflict must never turn an ordinary library into an implicit fallback.
    if (input.partitionId === undefined && sameHandle.length > 1) {
      const candidates = await Promise.all(
        eligible.map(async p => {
          const b = await deps.bindingStore(p.partitionId);
          return {
            partitionId: p.partitionId,
            displayHandle: p.displayHandle,
            paired: Boolean(b?.token && b.token.partitionId === p.partitionId),
          };
        }),
      );
      if (!await sameLibraries() || await readOwner() !== owner) return stale;
      return {
        ok: false,
        code: 'PARTITION_REQUIRED',
        candidates,
        error: candidates.length === 1 ? '请选择目标分区' : '当前账号存在多个资料库，请先选择目标分区',
      };
    }

    const target = input.partitionId === undefined
      ? eligible[0]
      : eligible.find(p => p.partitionId === input.partitionId);
    if (!target) return stale;
    const targetPartitionId = target.partitionId;
    const linked = await deps.bindingStore(targetPartitionId);
    if (!await sameLibraries()) return stale;

    // 3. Final pre-send verification of current tab, route, account, and snapshot immediately before RPC!
    const finalCheck = await checkLiveTabAndSnapshot({
      tabId,
      viewer,
      routePathname: input.routePathname,
      expectedPost: input.post,
    });
    if (!('livePost' in finalCheck)) return finalCheck;
    if (await readOwner() !== owner) return stale;
    if (!linked?.token || linked.token.partitionId !== targetPartitionId) {
      return {
        ok: false,
        code: 'UNPAIRED',
        error: input.partitionId === undefined
          ? '请先在扩展工作台完成桌面配对'
          : '所选资料库尚未完成桌面配对，请先在扩展工作台配对',
      };
    }

    const rpcRes = await deps.sharedRpc.openRefCard(linked.token, {
      partitionId: targetPartitionId,
      reqId: input.reqId,
      sourceViewer: viewer,
      displayedPost: finalCheck.livePost,
    });

    if (rpcRes.ok) {
      return {
        ok: true,
        reqId: rpcRes.reqId,
        cardId: rpcRes.cardId,
        uiReady: true,
        deduplicated: rpcRes.deduplicated,
      };
    }

    if (rpcRes.code === 'DESKTOP_GUI_OFFLINE' || rpcRes.code === 'CORE_UNAVAILABLE') {
      return {
        ok: false,
        code: 'DESKTOP_GUI_OFFLINE',
        error: '桌面参考窗未运行，未发送',
      };
    }
    if (rpcRes.code === 'SUPERSEDED') {
      return {
        ok: false,
        code: 'SUPERSEDED',
        error: rpcRes.error || '参考卡在就绪前已被新请求取代，未确认展示',
      };
    }
    if (rpcRes.code === 'TIMEOUT_UNCONFIRMED') {
      return {
        ok: false,
        code: 'TIMEOUT_UNCONFIRMED',
        error: '桌面参考窗响应超时，可点击重试',
      };
    }
    if (rpcRes.code === 'UNPAIRED') {
      return {
        ok: false,
        code: 'UNPAIRED',
        error: '浏览器配对未生效或已撤销，未发送',
      };
    }
    if (rpcRes.code === 'FORBIDDEN') {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: rpcRes.error || '当前配对未授予发送参考卡权限',
      };
    }
    if (rpcRes.code === 'INVALID_PARTITION') {
      return {
        ok: false,
        code: 'INVALID_PARTITION',
        error: rpcRes.error || '目标分区不存在，未发送',
      };
    }
    if (rpcRes.code === 'INVALID_RECEIPT') {
      return {
        ok: false,
        code: 'INVALID_RECEIPT',
        error: rpcRes.error || '桌面参考窗回执无效，未确认送达',
      };
    }
    return {
      ok: false,
      code: 'INVALID_INPUT',
      error: rpcRes.error || '参考卡请求格式或大小无效，未发送',
    };
  };
}
