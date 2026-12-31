import {
  isValidDisplayedRefCardPost,
  isValidPartitionId,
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
    const viewerPartitions = allPartitions.filter(p => handleOf(p.displayHandle) === viewer);

    let targetPartitionId: string;
    let linked: Binding | undefined;

    if (input.partitionId !== undefined) {
      if (!isValidPartitionId(input.partitionId)) {
        return {
          ok: false,
          code: 'INVALID_PARTITION',
          error: '目标资料库标识无效，未发送',
        };
      }
      const matched = viewerPartitions.find(p => p.partitionId === input.partitionId);
      if (!matched) {
        const foreign =
          allPartitions.find(p => p.partitionId === input.partitionId) ??
          (await deps.extIdb.getAuthorityState(input.partitionId));
        if (foreign) {
          return {
            ok: false,
            code: 'FORBIDDEN',
            error: '所选资料库不属于当前登录账号，已拒绝发送',
          };
        }
        return {
          ok: false,
          code: 'INVALID_PARTITION',
          error: '所选资料库不存在，未发送',
        };
      }
      linked = await deps.bindingStore(matched.partitionId);
      if (!linked?.token || linked.token.partitionId !== matched.partitionId) {
        return {
          ok: false,
          code: 'UNPAIRED',
          error: '所选资料库尚未完成桌面配对，请先在扩展工作台配对',
        };
      }
      targetPartitionId = matched.partitionId;
    } else {
      if (viewerPartitions.length === 0) {
        return {
          ok: false,
          code: 'UNPAIRED',
          error: '请先在扩展工作台完成桌面配对',
        };
      }
      if (viewerPartitions.length > 1) {
        const candidates = await Promise.all(
          viewerPartitions.map(async p => {
            const b = await deps.bindingStore(p.partitionId);
            return {
              partitionId: p.partitionId,
              displayHandle: p.displayHandle,
              paired: Boolean(b?.token && b.token.partitionId === p.partitionId),
            };
          }),
        );
        return {
          ok: false,
          code: 'PARTITION_REQUIRED',
          candidates,
          error: '当前账号存在多个资料库，请先选择目标分区',
        };
      }
      const sole = viewerPartitions[0]!;
      linked = await deps.bindingStore(sole.partitionId);
      if (!linked?.token || linked.token.partitionId !== sole.partitionId) {
        return {
          ok: false,
          code: 'UNPAIRED',
          error: '请先在扩展工作台完成桌面配对',
        };
      }
      targetPartitionId = sole.partitionId;
    }

    // 3. Final pre-send verification of current tab, route, account, and snapshot immediately before RPC!
    const finalCheck = await checkLiveTabAndSnapshot({
      tabId,
      viewer,
      routePathname: input.routePathname,
      expectedPost: input.post,
    });
    if (!('livePost' in finalCheck)) {
      return finalCheck;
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
