import {
  isValidDisplayedRefCardPost,
  isValidPartitionId,
  isValidRefCardReqId,
  type DisplayedRefCardPost,
  type OpenRefCardReceipt,
  type PairingCapability,
  type PairingGrant,
  type PartitionSummary,
  type SearchResultRow,
  type StorageResult,
} from '@xh/contracts';
import { handleOf, isSafeHttpsUrl, normalizeRepoKey } from '@xh/domain';
import type { ReferenceCardData } from '../../../ipc/registry';

export const DEFAULT_MAX_REF_PAIRING_SOURCES = 32;
export const DEFAULT_MAX_REF_REQS_PER_SOURCE = 64;

export function prepareReference(
  row: SearchResultRow,
  selected: string | null,
  partitions: readonly PartitionSummary[],
) {
  const part = partitions.find(p => p.partitionId === row.partitionId);
  if (!part || part.partitionId !== selected) throw new Error('STALE_CONTEXT');
  return { sourcePartitionId: row.partitionId, sourceDisplayHandle: part.displayHandle, row };
}

export function buildEphemeralReferenceRow(
  partitionId: string,
  post: DisplayedRefCardPost,
): SearchResultRow {
  const cleanAuthor = handleOf(post.authorHandle) ?? post.authorHandle;
  const externalLinks = post.externalLinks.map(link => ({
    url: link.url,
    label: link.label,
    ...(link.isShortLink !== undefined ? { isShortLink: link.isShortLink } : {}),
  }));
  const matchedRepoKeys = externalLinks
    .filter(l => !l.isShortLink && isSafeHttpsUrl(l.url))
    .map(l => normalizeRepoKey(l.url))
    .filter((k): k is string => k !== null);

  return {
    partitionId,
    postId: post.postId,
    postUrl: `https://x.com/${cleanAuthor}/status/${post.postId}`,
    authorHandle: cleanAuthor,
    authorName: post.authorName.trim() || `@${cleanAuthor}`,
    publishedDate: post.publishedDate.trim(),
    text: post.text,
    isExcerpt: post.isExcerpt,
    ...(post.codeSnippet !== undefined ? { codeSnippet: post.codeSnippet } : {}),
    externalLinks,
    matchedRepoKeys,
    memoryBadges: {},
    isSyntheticSample: false,
  };
}

function sameCardBindingAndSnapshot(a: ReferenceCardData, b: ReferenceCardData): boolean {
  if (
    a.cardId !== b.cardId ||
    a.sourcePartitionId !== b.sourcePartitionId ||
    a.sourceDisplayHandle !== b.sourceDisplayHandle ||
    (a.originPairingId ?? undefined) !== (b.originPairingId ?? undefined) ||
    a.row.postId !== b.row.postId ||
    a.row.authorHandle !== b.row.authorHandle ||
    a.row.authorName !== b.row.authorName ||
    a.row.publishedDate !== b.row.publishedDate ||
    a.row.text !== b.row.text ||
    a.row.isExcerpt !== b.row.isExcerpt ||
    (a.row.codeSnippet ?? undefined) !== (b.row.codeSnippet ?? undefined) ||
    a.row.externalLinks.length !== b.row.externalLinks.length
  ) {
    return false;
  }
  for (let i = 0; i < a.row.externalLinks.length; i += 1) {
    const la = a.row.externalLinks[i]!;
    const lb = b.row.externalLinks[i]!;
    if (la.url !== lb.url || la.label !== lb.label || Boolean(la.isShortLink) !== Boolean(lb.isShortLink)) {
      return false;
    }
  }
  return true;
}

export interface IncomingOpenRefCardContext {
  pairingId: string;
  partitionId: string;
  sourceDisplayHandle: string;
  reqId: string;
  grantCapabilities: readonly PairingCapability[];
  displayedPost: DisplayedRefCardPost;
}

export type OpenRefCardOutcome =
  | ({ ok: true } & OpenRefCardReceipt)
  | {
      ok: false;
      code: 'DESKTOP_GUI_OFFLINE' | 'SUPERSEDED' | 'INVALID_INPUT' | 'FORBIDDEN';
      error: string;
    };

export type SaveRefCardFailure = {
  ok: false;
  requiresConfirm?: boolean;
  restoreToken?: string;
  savedHandle?: string;
  code?: string;
  error: string;
};

export type SaveRefCardOutcome =
  | {
      ok: true;
      savedHandle: string;
    }
  | SaveRefCardFailure;

export interface ReferenceCardSessionDeps {
  guiReady: () => boolean;
  pinCard: (card: Omit<ReferenceCardData, 'cardId'>) => ReferenceCardData;
  getActiveCard: () => ReferenceCardData | null;
  releaseFailedCard?: (cardId: string) => void;
  waitUntilWindowReady?: (expectedCardId: string) => Promise<void>;
  maxSources?: number;
  maxReqIdsPerSource?: number;
}

export interface SaveActiveReferenceCardParams {
  cardId: string | undefined;
  confirmCrossPartition?: boolean;
  restoreToken?: string;
  getCurrentSelectedPartitionId: () => string | null;
  createMutationId: () => string;
  nowMs: number;
  isCoreReady: () => boolean;
  listPairings: () => Promise<readonly PairingGrant[]>;
  persistToOriginPartition: (req: {
    sourcePartitionId: string;
    row: SearchResultRow;
    mutationId: string;
    nowMs: number;
    restore?: { authorityEpoch: number; deletedSaveId: string };
    verifyBeforeWrite: () => SaveRefCardFailure | null;
  }) => Promise<StorageResult<object> | (SaveRefCardFailure & {
    restoreEvidence?: { authorityEpoch: number; deletedSaveId: string };
  })>;
  allowDemoSyntheticSave?: (card: ReferenceCardData) => boolean;
}

export function createReferenceCardSessionManager(deps: ReferenceCardSessionDeps) {
  const maxSources = Math.max(1, deps.maxSources ?? DEFAULT_MAX_REF_PAIRING_SOURCES);
  const maxReqIdsPerSource = Math.max(1, deps.maxReqIdsPerSource ?? DEFAULT_MAX_REF_REQS_PER_SOURCE);
  // Bounded per-pairingId idempotency index storing ONLY opaque cardId AFTER confirmed render (zero post body!).
  const receiptsByPairing = new Map<string, Map<string, string>>();
  // In-flight delivery promises keyed by pairingId -> reqId so concurrent duplicate reqIds await real render completion.
  const inFlightByPairing = new Map<string, Map<string, Promise<OpenRefCardOutcome>>>();
  // Tracks whether the current cardId has confirmed DOM readiness at least once and how many requests are actively awaiting it.
  let confirmedCardId: string | null = null;
  // At most one rejected manual save may offer a one-shot restore. Never retain the post body.
  let pendingRestore: {
    token: string; cardId: string; partitionId: string; pairingId?: string; postId: string;
    selected: string | null; evidence: { authorityEpoch: number; deletedSaveId: string };
  } | null = null;
  let saveSequence = 0;
  const activeWaitersByCardId = new Map<string, number>();

  function lookupReceipt(pairingId: string, reqId: string): string | undefined {
    const bucket = receiptsByPairing.get(pairingId);
    if (!bucket || !bucket.has(reqId)) return undefined;
    const cardId = bucket.get(reqId)!;
    bucket.delete(reqId);
    bucket.set(reqId, cardId);
    receiptsByPairing.delete(pairingId);
    receiptsByPairing.set(pairingId, bucket);
    return cardId;
  }

  function recordReceipt(pairingId: string, reqId: string, cardId: string) {
    let bucket = receiptsByPairing.get(pairingId);
    if (bucket) {
      receiptsByPairing.delete(pairingId);
    } else {
      if (receiptsByPairing.size >= maxSources) {
        const oldestSource = receiptsByPairing.keys().next().value;
        if (oldestSource !== undefined) receiptsByPairing.delete(oldestSource);
      }
      bucket = new Map<string, string>();
    }
    if (bucket.has(reqId)) {
      bucket.delete(reqId);
    } else if (bucket.size >= maxReqIdsPerSource) {
      const oldestReq = bucket.keys().next().value;
      if (oldestReq !== undefined) bucket.delete(oldestReq);
    }
    bucket.set(reqId, cardId);
    receiptsByPairing.set(pairingId, bucket);
  }

  function lookupInFlight(pairingId: string, reqId: string): Promise<OpenRefCardOutcome> | undefined {
    return inFlightByPairing.get(pairingId)?.get(reqId);
  }

  function setInFlight(pairingId: string, reqId: string, promise: Promise<OpenRefCardOutcome>) {
    let bucket = inFlightByPairing.get(pairingId);
    if (!bucket) {
      bucket = new Map<string, Promise<OpenRefCardOutcome>>();
      inFlightByPairing.set(pairingId, bucket);
    }
    bucket.set(reqId, promise);
  }

  function clearInFlight(pairingId: string, reqId: string, expected: Promise<OpenRefCardOutcome>) {
    const bucket = inFlightByPairing.get(pairingId);
    if (!bucket) return;
    if (bucket.get(reqId) === expected) {
      bucket.delete(reqId);
      if (bucket.size === 0) inFlightByPairing.delete(pairingId);
    }
  }

  async function openFromExtension(ctx: IncomingOpenRefCardContext): Promise<OpenRefCardOutcome> {
    if (!deps.guiReady()) {
      return {
        ok: false,
        code: 'DESKTOP_GUI_OFFLINE',
        error: '桌面参考窗未运行，未发送',
      };
    }
    const cleanSourceHandle = handleOf(ctx.sourceDisplayHandle);
    if (
      typeof ctx.pairingId !== 'string' ||
      ctx.pairingId.length === 0 ||
      ctx.pairingId.length > 160 ||
      !isValidPartitionId(ctx.partitionId) ||
      !cleanSourceHandle ||
      !isValidRefCardReqId(ctx.reqId) ||
      !isValidDisplayedRefCardPost(ctx.displayedPost)
    ) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: '参考卡参数校验未通过',
      };
    }
    if (!ctx.grantCapabilities.includes('send_ref_card')) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: '当前配对未授予 send_ref_card 权限',
      };
    }

    const existingCardId = lookupReceipt(ctx.pairingId, ctx.reqId);
    if (existingCardId !== undefined) {
      return {
        ok: true,
        reqId: ctx.reqId,
        cardId: existingCardId,
        uiReady: true,
        deduplicated: true,
      };
    }

    const existingInFlight = lookupInFlight(ctx.pairingId, ctx.reqId);
    if (existingInFlight) {
      const sharedOutcome = await existingInFlight;
      return sharedOutcome.ok ? { ...sharedOutcome, deduplicated: true } : sharedOutcome;
    }

    const deliveryPromise = (async (): Promise<OpenRefCardOutcome> => {
      const row = buildEphemeralReferenceRow(ctx.partitionId, ctx.displayedPost);
      const pinned = deps.pinCard({
        sourcePartitionId: ctx.partitionId,
        sourceDisplayHandle: cleanSourceHandle,
        originPairingId: ctx.pairingId,
        row,
      });
      if (confirmedCardId !== null && confirmedCardId !== pinned.cardId) {
        confirmedCardId = null;
      }
      activeWaitersByCardId.set(pinned.cardId, (activeWaitersByCardId.get(pinned.cardId) ?? 0) + 1);

      const decrementWaiters = (): number => {
        const remaining = (activeWaitersByCardId.get(pinned.cardId) ?? 1) - 1;
        if (remaining <= 0) {
          activeWaitersByCardId.delete(pinned.cardId);
          return 0;
        }
        activeWaitersByCardId.set(pinned.cardId, remaining);
        return remaining;
      };

      try {
        await deps.waitUntilWindowReady?.(pinned.cardId);
        if (!deps.guiReady()) {
          throw new Error('DESKTOP_GUI_OFFLINE');
        }
        const liveAfterWait = deps.getActiveCard();
        if (!liveAfterWait) {
          throw new Error('DESKTOP_GUI_OFFLINE');
        }
        if (liveAfterWait.cardId !== pinned.cardId) {
          throw new Error('REFERENCE_CARD_SUPERSEDED');
        }
      } catch (err) {
        const remainingWaiters = decrementWaiters();
        const liveOnCatch = deps.getActiveCard();
        const wasSuperseded =
          (err instanceof Error && err.message === 'REFERENCE_CARD_SUPERSEDED') ||
          (liveOnCatch !== null && liveOnCatch.cardId !== pinned.cardId);
        if (wasSuperseded) {
          return {
            ok: false,
            code: 'SUPERSEDED',
            error: '参考卡在就绪前已被新请求取代，未确认展示',
          };
        }
        if (
          confirmedCardId !== pinned.cardId &&
          remainingWaiters === 0 &&
          liveOnCatch?.cardId === pinned.cardId
        ) {
          deps.releaseFailedCard?.(pinned.cardId);
        }
        return {
          ok: false,
          code: 'DESKTOP_GUI_OFFLINE',
          error: '桌面参考窗未运行，未发送',
        };
      }

      decrementWaiters();
      confirmedCardId = pinned.cardId;
      recordReceipt(ctx.pairingId, ctx.reqId, pinned.cardId);
      return {
        ok: true,
        reqId: ctx.reqId,
        cardId: pinned.cardId,
        uiReady: true,
        deduplicated: false,
      };
    })();

    setInFlight(ctx.pairingId, ctx.reqId, deliveryPromise);
    try {
      return await deliveryPromise;
    } finally {
      clearInFlight(ctx.pairingId, ctx.reqId, deliveryPromise);
    }
  }

  async function saveActiveCard(params: SaveActiveReferenceCardParams): Promise<SaveRefCardOutcome> {
    const initialCard = deps.getActiveCard();
    if (!initialCard || !params.cardId || initialCard.cardId !== params.cardId) {
      return {
        ok: false,
        error: '参考卡已关闭或已更新',
      };
    }

    const sequence = ++saveSequence;
    const offered = pendingRestore;
    pendingRestore = null;
    if (params.restoreToken !== undefined && (!offered || !params.restoreToken ||
        offered.token !== params.restoreToken || offered.cardId !== initialCard.cardId ||
        offered.partitionId !== initialCard.sourcePartitionId || offered.postId !== initialCard.row.postId ||
        offered.pairingId !== initialCard.originPairingId || offered.selected !== params.getCurrentSelectedPartitionId() ||
        initialCard.row.isSyntheticSample)) {
      return { ok: false, code: 'STALE_CONTEXT', error: '恢复请求已失效，请重新保存收藏' };
    }

    const verifyCardAndPartitionUnchanged = (): SaveRefCardFailure | null => {
      const liveCard = deps.getActiveCard();
      if (sequence !== saveSequence || !liveCard || !sameCardBindingAndSnapshot(initialCard, liveCard) ||
          (params.restoreToken && offered?.selected !== params.getCurrentSelectedPartitionId())) {
        return {
          ok: false,
          error: '参考卡已关闭或已更新',
        };
      }
      if (
        params.getCurrentSelectedPartitionId() !== initialCard.sourcePartitionId &&
        !params.confirmCrossPartition
      ) {
        return {
          ok: false,
          requiresConfirm: true,
          savedHandle: initialCard.sourceDisplayHandle,
          error: `该卡片来自 @${initialCard.sourceDisplayHandle}，请确认保存至 @${initialCard.sourceDisplayHandle} 的收藏`,
        };
      }
      return null;
    };

    // Demo-only local synthetic sample path (strictly barred for extension-sent cards!)
    if (!initialCard.originPairingId && initialCard.row.isSyntheticSample && params.allowDemoSyntheticSave) {
      const preCheck = verifyCardAndPartitionUnchanged();
      if (preCheck) return preCheck;
      if (params.allowDemoSyntheticSave(initialCard)) {
        return { ok: true, savedHandle: initialCard.sourceDisplayHandle };
      }
    }

    if (!params.isCoreReady()) {
      return {
        ok: false,
        code: 'CORE_UNAVAILABLE',
        error: '本地数据服务不可用，未能保存',
      };
    }

    // 1. Independently re-verify original pairing source & explicit write_bookmarks permission
    if (initialCard.originPairingId) {
      const grants = await params.listPairings();
      const grant = grants.find(g => g.pairingId === initialCard.originPairingId);
      if (!grant || grant.revokedAtMs !== null) {
        return {
          ok: false,
          code: 'UNPAIRED',
          error: '来源浏览器配对已断开或已撤销授权，无法保存收藏',
        };
      }
      if (
        grant.partitionId !== initialCard.sourcePartitionId ||
        handleOf(grant.displayHandle) !== handleOf(initialCard.sourceDisplayHandle)
      ) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          error: '参考卡原始分区或账号校验失败，已阻止写入',
        };
      }
      if (!grant.capabilities.includes('write_bookmarks')) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          error: '来源浏览器连接未授予收藏写入权限（write_bookmarks），无法保存收藏',
        };
      }
    }

    // Re-check active card identity immediately after async pairing verification
    const liveAfterAuth = deps.getActiveCard();
    if (!liveAfterAuth || !sameCardBindingAndSnapshot(initialCard, liveAfterAuth)) {
      return {
        ok: false,
        error: '参考卡已关闭或已更新',
      };
    }

    // 2. Delegate persistence to shared origin-partition writer, re-verifying active card & live desktop partition after ledger await
    const mutationId = params.createMutationId();
    const res = await params.persistToOriginPartition({
      sourcePartitionId: initialCard.sourcePartitionId,
      row: initialCard.row,
      mutationId,
      ...(params.restoreToken && offered ? { restore: offered.evidence } : {}),
      nowMs: params.nowMs,
      verifyBeforeWrite: verifyCardAndPartitionUnchanged,
    });
    if (!res.ok) {
      if (!params.restoreToken && !initialCard.row.isSyntheticSample && res.code === 'TOMBSTONE_SUPPRESSED' &&
          'restoreEvidence' in res && res.restoreEvidence) {
        const stale = verifyCardAndPartitionUnchanged();
        if (stale) return stale;
        pendingRestore = { token: mutationId, cardId: initialCard.cardId, partitionId: initialCard.sourcePartitionId,
          pairingId: initialCard.originPairingId, postId: initialCard.row.postId,
          selected: params.getCurrentSelectedPartitionId(), evidence: res.restoreEvidence };
        return { ok: false, code: res.code, restoreToken: mutationId, error: '这条本机收藏已删除' };
      }
      if ('requiresConfirm' in res && res.requiresConfirm) {
        return res;
      }
      return {
        ok: false,
        ...('code' in res && res.code ? { code: res.code } : {}),
        error: res.error,
      };
    }

    return {
      ok: true,
      savedHandle: initialCard.sourceDisplayHandle,
    };
  }

  function clearAll() {
    pendingRestore = null;
    saveSequence++;
    receiptsByPairing.clear();
    inFlightByPairing.clear();
    confirmedCardId = null;
    activeWaitersByCardId.clear();
  }

  return {
    openFromExtension,
    saveActiveCard,
    clearAll,
    getTrackedSourceCount: () => receiptsByPairing.size,
    getTrackedReqCountForSource: (pairingId: string) => receiptsByPairing.get(pairingId)?.size ?? 0,
  };
}
