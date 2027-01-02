import { downloadCache } from '../core/storage/download-cache';
import {
  createExtensionInsightsService,
  type ExtensionInsightsService,
  type RunInsightsHistoryFn,
} from '../business/insights';
import {
  createExtensionRecallService,
  type ExtensionRecallService,
} from '../business/recall';
import { nextMedia, finishSwitched } from '../business/migration/media';
import {
  createExtensionRefCardSender,
  type VerifyTabDisplayedPostReply,
} from '../business/reference-card';
import { handleOf } from '@xh/domain';
import {
  isValidPartitionId,
  isValidRecallAccountId,
  type RecallContext,
  type StorageResult,
  type RecallHostState,
  type RecallReply,
  type RecallRequest,
} from '@xh/contracts';
import {
  actions,
  isReadingAction,
  validLibraryMessage,
  validInsightsHistoryMessage,
  validLibraryWatchMessage,
  type InsightsLocalInvalidationEvent,
  type LibraryRequest,
  type LibraryReply,
  type LibraryWatchServerEvent,
  type RecallInvalidationEvent,
  type SendRefCardRequest,
  type SendRefCardResult,
} from '../../messaging/registry';
import { createExtensionStorageRouter } from './router';
import { binding } from '../core/storage/bindings';
import { createIndexedDbExtensionBackend, isInsightsHistoryAcceptanceEnabled } from '../core/storage/idb-backend';
import { checkLedgerAndViewerGate } from '../core/storage/insights-history';
import { getIdbRecallHost, runIdbRecall } from '../core/storage/recall';
import { confirmVerifiedLibrary, createExtensionIdbProvider, type ExtensionDbBackend } from '../core/storage/repositories';
import { createSharedCoreRpcClient } from '../core/native-messaging/core-rpc-client';
import { connectNative } from '../core/native-messaging/port';
import { activePost, activeTab, verifiedInsightsAccountId } from '../core/active-tab';
import {
  createChromeRecallHostPlatform,
  createExtensionRecallDeliveryController,
  type ExtensionRecallDeliveryController,
  type RecallHostPlatform,
} from '../core/recall-delivery';
import type { DownloadCache, SharedCoreRpcClient } from '../core/ports';

const failure = (message: string, code?: LibraryReply['code']): LibraryReply =>
  ({ ok: false, message, ...(code ? { code } : {}) });
const unavailable = '桌面服务已退出，本机未保存。启动 X-Helper 后可重试';

export interface AssembleLibraryDeps {
  backend?: ExtensionDbBackend;
  sharedRpc?: SharedCoreRpcClient;
  cache?: DownloadCache;
  bindingStore?: typeof binding;
  activeTabFn?: typeof activeTab;
  activePostFn?: typeof activePost;
  verifyTabPostFn?: (params: {
    tabId: number;
    viewer: string;
    postId: string;
    authorHandle: string;
    routePathname: string;
  }) => Promise<VerifyTabDisplayedPostReply | null>;
  queryTabViewerFn?: (tabId: number) => Promise<string | null>;
  runIdbRecallFn?: (
    backend: ExtensionDbBackend,
    request: RecallRequest,
    context: RecallContext,
  ) => Promise<RecallReply>;
  getIdbRecallHostFn?: (backend: ExtensionDbBackend) => Promise<RecallHostState | undefined>;
  verifyInsightsOwner?: typeof verifiedInsightsAccountId;
  runInsightsHistoryFn?: RunInsightsHistoryFn;
  insightsHistoryExperimentEnabled?: boolean;
  recallPlatform?: RecallHostPlatform;
  recallDeliveryReleaseEnabled?: boolean;
  createRecallToken?: () => string;
  createPartitionId?: () => string;
  createMutationId?: () => string;
  now?: () => number;
  timeZone?: () => string;
}

async function defaultQueryTabViewer(tabId: number): Promise<string | null> {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return null;
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.tabs?.get === 'function') {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.url && new URL(tab.url).origin !== 'https://x.com') {
        return null;
      }
    }
    const raw: unknown = await chrome.tabs.sendMessage(
      tabId,
      { type: 'filter.viewer' },
      { frameId: 0 },
    );
    return typeof raw === 'string' && raw.length > 0 && raw === handleOf(raw) ? raw : null;
  } catch {
    return null;
  }
}

async function defaultVerifyTabPost(params: {
  tabId: number;
  viewer: string;
  postId: string;
  authorHandle: string;
  routePathname: string;
}): Promise<VerifyTabDisplayedPostReply | null> {
  const tab = await chrome.tabs.get(params.tabId);
  if (tab.url) {
    const parsed = new URL(tab.url);
    if (parsed.origin !== 'https://x.com' || parsed.pathname !== params.routePathname) {
      return { ok: false, code: 'STALE_CONTEXT' };
    }
  }
  return (await chrome.tabs.sendMessage(
    params.tabId,
    {
      type: 'ref.verifyAndReadPost',
      viewer: params.viewer,
      postId: params.postId,
      authorHandle: params.authorHandle,
      routePathname: params.routePathname,
    },
    { frameId: 0 },
  )) as VerifyTabDisplayedPostReply | null;
}

export interface LibraryWatchPortLike {
  postMessage(msg: LibraryWatchServerEvent): void;
  disconnect(): void;
  onMessage: { addListener(fn: (msg: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
}

export interface InsightsWatchPortLike {
  postMessage(msg: InsightsLocalInvalidationEvent): void;
  disconnect(): void;
  onDisconnect: { addListener(fn: () => void): void };
}

export interface RecallWatchPortLike {
  postMessage(msg: RecallInvalidationEvent): void;
  disconnect(): void;
  onDisconnect: { addListener(fn: () => void): void };
}

export function assembleExtensionRuntime(deps: AssembleLibraryDeps = {}): {
  library: (input: LibraryRequest) => Promise<LibraryReply>;
  insights: ExtensionInsightsService;
  recall: ExtensionRecallService;
  delivery: ExtensionRecallDeliveryController;
  notifyRecallChanged: () => void;
  sendRefCard: (tabId: number, input: Omit<SendRefCardRequest, 'type'>) => Promise<SendRefCardResult>;
  attachWatchPort: (port: LibraryWatchPortLike) => void;
  attachInsightsWatchPort: (port: InsightsWatchPortLike) => void;
  attachRecallWatchPort: (port: RecallWatchPortLike, wake?: boolean) => void;
} {
  const backend = deps.backend ?? createIndexedDbExtensionBackend();
  const extIdb = createExtensionIdbProvider(backend);
  const recallWatchPorts = new Set<RecallWatchPortLike>();
  function notifyRecallChanged(): void {
    for (const port of [...recallWatchPorts]) {
      try {
        port.postMessage({ type: 'recall.changed' });
      } catch {
        recallWatchPorts.delete(port);
      }
    }
  }
  const sharedRpc =
    deps.sharedRpc ??
    createSharedCoreRpcClient({
      connectNative,
      onAuthorityChangedBroadcast: () => notifyRecallChanged(),
      onPartitionInvalidatedBroadcast: () => notifyRecallChanged(),
    });
  if (deps.sharedRpc) {
    deps.sharedRpc.onPartitionInvalidated(() => notifyRecallChanged());
  }
  const bindingStore = deps.bindingStore ?? binding;
  const activeTabFn = deps.activeTabFn ?? activeTab;
  const activePostFn = deps.activePostFn ?? activePost;
  const verifyTabPost = deps.verifyTabPostFn ?? defaultVerifyTabPost;
  const queryTabViewer = deps.queryTabViewerFn ?? defaultQueryTabViewer;
  const runLocalRecallWithBackend = deps.runIdbRecallFn ?? runIdbRecall;
  const getLocalHostWithBackend = deps.getIdbRecallHostFn ?? getIdbRecallHost;
  const recallPlatform = deps.recallPlatform ?? createChromeRecallHostPlatform();
  const createPartitionId = deps.createPartitionId ?? (() => 'part_' + crypto.randomUUID().replaceAll('-', ''));
  const createMutationId = deps.createMutationId ?? (() => crypto.randomUUID());
  const now = deps.now ?? (() => Date.now());
  const timeZone =
    deps.timeZone ??
    (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
      } catch {
        return '';
      }
    });
  const insightsWatchPorts = new Set<InsightsWatchPortLike>();
  function notifyInsightsWatchers(): void {
    for (const port of [...insightsWatchPorts]) {
      try {
        port.postMessage({ type: 'insights.changed' });
      } catch {
        insightsWatchPorts.delete(port);
      }
    }
  }
  function attachInsightsWatchPort(port: InsightsWatchPortLike): void {
    insightsWatchPorts.add(port);
    port.onDisconnect.addListener(() => {
      insightsWatchPorts.delete(port);
    });
  }
  const verifyOwner = deps.verifyInsightsOwner ?? verifiedInsightsAccountId;
  const historyEnabled = isInsightsHistoryAcceptanceEnabled({ acceptanceEnabled: deps.insightsHistoryExperimentEnabled });
  const service = createExtensionInsightsService({
    verifyOwner,
    backend,
    activeTabFn,
    now,
    timeZone,
    onHistoryMutated: () => notifyInsightsWatchers(),
    ...(deps.runInsightsHistoryFn ? { runInsightsHistoryFn: deps.runInsightsHistoryFn } : {}),
    ...(deps.insightsHistoryExperimentEnabled !== undefined
      ? { historyExperimentEnabled: deps.insightsHistoryExperimentEnabled }
      : {}),
  });
  const delivery = createExtensionRecallDeliveryController({
    getLedger: partitionId => extIdb.getAuthorityState(partitionId),
    runLocalRecall: (request, context) => runLocalRecallWithBackend(backend, request, context),
    getLocalRecallHost: () => getLocalHostWithBackend(backend),
    now,
    timeZone,
    platform: recallPlatform,
    ...(deps.recallDeliveryReleaseEnabled !== undefined
      ? { deliveryReleaseEnabled: deps.recallDeliveryReleaseEnabled }
      : {}),
    ...(deps.createRecallToken ? { createToken: deps.createRecallToken } : {}),
    onInvalidate: () => notifyRecallChanged(),
  });
  function attachRecallWatchPort(port: RecallWatchPortLike, wake = true): void {
    recallWatchPorts.add(port);
    port.onDisconnect.addListener(() => {
      recallWatchPorts.delete(port);
    });
    if (wake) void delivery.checkDueAndSync('wakeup');
  }
  const createRouter = (provider = extIdb) => createExtensionStorageRouter({
    extIdb: provider,
    sharedRpc,
    cache: deps.cache ?? downloadCache,
    loadPairingAuth: async partitionId => {
      const saved = await bindingStore(partitionId);
      return saved?.token ?? null;
    },
    savePairingAuth: async (partitionId, token) => {
      const existing = await bindingStore(partitionId);
      await bindingStore(partitionId, { ...existing, token });
    },
    beforeMigrationFreeze: partitionId => delivery.pauseForMigration(partitionId),
    afterMigrationSettled: (partitionId, outcome) => delivery.settleMigration(partitionId, outcome),
  });
  const busy = new Set<string>();
  const migrating = new Set<string>();
  const recall = createExtensionRecallService({
    busyPartitions: busy,
    migrating,
    bindingStore,
    verifyOwner,
    listLocalPartitions: () => extIdb.listPartitions(),
    getLocalLedger: partitionId => extIdb.getAuthorityState(partitionId),
    hasLocalPairing: async partitionId => Boolean(await bindingStore(partitionId)),
    runLocalRecall: (request, context) => runLocalRecallWithBackend(backend, request, context),
    runSharedRecall: request => router.sharedRecall(request),
    inspectPairingAccess: partitionId => router.inspectPairingRecallAccess(partitionId),
    requestPairingRecallGrant: partitionId => router.requestRecallGrant(partitionId),
    reconcileSharedRecallMutation: async (partitionId, mutationId) => {
      const auth = await router.resolvePairingAuth(partitionId);
      if (!auth) {
        return { ok: false, code: 'UNPAIRED', error: '缺少配对令牌' };
      }
      return sharedRpc.reconcileMutation(auth, mutationId);
    },
    hasNotificationPermission: () => delivery.hasEffectiveNotificationPermission(),
    isDeliveryReleaseEnabled: () => delivery.isReleaseEnabled(),
    getLocalRecallHost: () => getLocalHostWithBackend(backend),
    syncBeforePlan: partitionId => delivery.syncForPlanQuery(partitionId),
    queryTabViewer,
    onLocalReply: reply => delivery.applyLocalReplySideEffects(reply),
    onStateMutated: () => notifyRecallChanged(),
    now,
    timeZone,
  });
  const router = createRouter();
  const insights: ExtensionInsightsService = {
    ...service,
    async runHistory(input) {
      if (!validInsightsHistoryMessage(input) || input.command.op === 'read') return service.runHistory(input);
      // Do not let a save started while paused count after opt-in or repopulate a just-cleared window.
      const key = input.command.partitionId;
      if (busy.has(key)) return { ok: false, code: 'UNAVAILABLE' };
      busy.add(key);
      try { return await service.runHistory(input); } finally { busy.delete(key); }
    },
  };
  const sendRefCard = createExtensionRefCardSender({
    extIdb,
    sharedRpc,
    bindingStore: id => bindingStore(id),
    verifyOwner,
    verifyTabPost,
  });

  async function perform(input: LibraryRequest): Promise<LibraryReply> {
    const { action, viewer, partitionId } = input;
    if (!actions.includes(action) || !viewer || viewer !== handleOf(viewer)) return failure('请求无效');
    if (isReadingAction(action) && (!historyEnabled || !validLibraryMessage(input))) return failure('请求无效');
    const sourceTab = await activeTabFn(viewer, input.sourceTabId);
    if (action === 'create' || action === 'createVerified' || action === 'list') {
      let createdPartitionId: string | undefined;
      let reverified = false;
      if (action === 'create') {
        createdPartitionId = createPartitionId();
        await router.ensurePartition({ partitionId: createdPartitionId, displayHandle: viewer });
      } else if (action === 'createVerified') {
        const owner = await verifyOwner(viewer, sourceTab);
        if (sourceTab !== input.sourceTabId || !owner || !isValidRecallAccountId(owner)) {
          return failure('未能核实账号，请检查 X 登录状态。仍可使用普通本机资料库。');
        }
        const partitions = await extIdb.listPartitions();
        const existing = partitions.filter(row => row.stableAccountId === owner || row.recall?.ownerAccountId === owner);
        const original = existing[0];
        if (existing.length > 1 || (original?.stableAccountId === owner && original.displayHandle === viewer)) {
          return failure('此账号已有绑定的资料库，请选择原资料库。');
        }
        if (await activeTabFn(viewer, sourceTab) !== sourceTab || await verifyOwner(viewer, sourceTab) !== owner) {
          return failure('账号已变化，请重新打开工作台');
        }
        const target = original?.partitionId ?? createPartitionId();
        if (busy.has(target)) return failure('资料库正在处理上一项操作，请稍后重试');
        busy.add(target);
        try {
          if (!await confirmVerifiedLibrary(backend, owner, viewer, target, original, now())) {
            return failure('资料库已变化或正在迁移，请稍后重试');
          }
          createdPartitionId = target;
          reverified = !!original;
        } finally { busy.delete(target); }
      }
      const candidates = (await extIdb.listPartitions()).filter(p => p.displayHandle === viewer);
      const owner = candidates.some(p => p.stableAccountId != null || p.recall?.ownerAccountId)
        ? await verifyOwner(viewer, sourceTab) : null;
      const partitions = candidates.filter(p => {
        const expected = p.stableAccountId ?? p.recall?.ownerAccountId;
        return expected == null || (owner && isValidRecallAccountId(owner) && expected === owner &&
          (!p.recall?.ownerAccountId || p.recall.ownerAccountId === owner));
      });
      const status = await Promise.all(partitions.map(async ledger => {
        const { partitionId, displayHandle, mode } = ledger;
        let link = await bindingStore(partitionId);
        if (link?.migration && !busy.has(partitionId)) {
          busy.add(partitionId);
          try {
            // Never write a pre-lock copy over a newer pending mutation or pairing.
            link = await bindingStore(partitionId);
            const current = await extIdb.getAuthorityState(partitionId);
            if (link && current) await finishSwitched(backend, link, current, bindingStore);
          } finally { busy.delete(partitionId); }
        }
        return {
          partitionId,
          displayHandle,
          mode,
          paired: Boolean(link),
          ...(ledger.stableAccountId ? { verified: true } : {}),
          pendingMedia: link?.media?.queue.length ?? 0,
          failedMedia: link?.media?.failed?.map(item => item.postId),
          canCancel: ledger.migrationPhase === 'FWD_COPY_VERIFY',
        };
      }));
      if (owner && await verifyOwner(viewer, sourceTab) !== owner) {
        return failure('账号已变化，请重新打开工作台', 'STALE_CONTEXT');
      }
      return {
        ok: true,
        ...(createdPartitionId ? { createdPartitionId } : {}),
        message: !partitions.length && candidates.length ? '请先核实 X 账号后再选择资料库' :
          reverified ? '已重新核实原资料库' : createdPartitionId ? '已创建新的账号资料库' : '请选择本次操作的账号分区',
        partitions: status,
        ...(partitions.length < candidates.length ? { requiresExplicitSelection: true } : {}),
      };
    }
    if (!isValidPartitionId(partitionId)) return failure('请先选择资料库');
    const ledger = await extIdb.getAuthorityState(partitionId);
    if (!ledger || ledger.displayHandle !== viewer) return failure('账号已变更，请重新打开面板', 'STALE_CONTEXT');
    const boundOwner = ledger.stableAccountId;
    const knownOwner = boundOwner ?? ledger.recall?.ownerAccountId;
    const stale = failure('无法核实当前账号，请重新打开工作台', 'STALE_CONTEXT');
    const matchesOwner = async () => !!knownOwner && isValidRecallAccountId(knownOwner) &&
      (!ledger.recall?.ownerAccountId || ledger.recall.ownerAccountId === knownOwner) &&
      await verifyOwner(viewer, sourceTab) === knownOwner;
    if (action === 'markRead' || action === 'markUnread' || action === 'archive' ||
        action === 'deleteBookmark' || action === 'restoreBookmark') {
      if (ledger.migrationPhase !== 'IDLE') return failure('正在迁移资料，写入已临时冻结，请稍后重试');
      if (ledger.authorityEpoch !== input.authorityEpoch) return failure('资料库已切换，请重新搜索核对');
      if (!boundOwner || sourceTab !== input.sourceTabId || !await matchesOwner()) return stale;
      const shared = ledger.mode === 'SHARED_SQLITE';
      const sharedLink = shared ? await bindingStore(partitionId) : undefined;
      if (shared && (!sharedLink || sharedLink.token.partitionId !== partitionId ||
          sharedLink.pendingMutation || sharedLink.migration)) return failure('请先核对共享资料库授权与上次操作');
      const post = action === 'restoreBookmark' ? await activePostFn(viewer, sourceTab, input.postId) : undefined;
      if (await activeTabFn(viewer, sourceTab) !== sourceTab || !await matchesOwner()) return stale;
      const local = createExtensionIdbProvider(backend, {
        verifiedAccountId: boundOwner, verifiedViewer: viewer, timeZone,
      });
      const nowMs = now();
      const request = { partitionId, authorityEpoch: input.authorityEpoch, mutationId: createMutationId() };
      // Keep the selected authority fixed. Persist the exact ID before sending a shared
      // write so a worker restart, lost reply or grant rotation can be reconciled read-only.
      const commit = async <T extends object>(send: () => Promise<StorageResult<T>>) => {
        if (sharedLink) {
          sharedLink.pendingMutation = request.mutationId;
          await bindingStore(partitionId, sharedLink);
        }
        const result = await send();
        if (sharedLink && (result.ok || result.code !== 'TIMEOUT_UNCONFIRMED')) {
          delete sharedLink.pendingMutation;
          await bindingStore(partitionId, sharedLink);
        }
        return result;
      };
      const failed = (res: { code: string; error: string }) =>
        failure(res.code === 'TIMEOUT_UNCONFIRMED' ? '收藏状态待核对，请在配对设置中核对上次操作' :
          res.code === 'CORE_UNAVAILABLE' ? '桌面服务已退出，未修改收藏状态' : res.error);
      let message: string;
      if (action === 'restoreBookmark') {
        if (!post || post.postId !== input.postId) return failure('原帖已变化，请重新打开后再试');
        const mutation = { ...request, post, trigger: 'manual', nowMs, requestCreatedAtMs: nowMs,
          clearTombstone: true, deletedSaveId: input.deletedSaveId } as const;
        const out = await commit(() => sharedLink ? sharedRpc.bookmarkUpsert(sharedLink.token, mutation)
          : local.bookmarkUpsert(mutation));
        if (!out.ok) return failed(out);
        if (out.superseded || !out.saveId || out.postId !== input.postId || out.saveId === input.deletedSaveId) {
          return failure('收藏已变化，请重新搜索核对');
        }
        message = '已重新保存到本机';
      } else if (action === 'deleteBookmark') {
        const mutation = { ...request, postId: input.postId, saveId: input.saveId,
          expectedStatus: input.expectedStatus, nowMs };
        const out = await commit(() => sharedLink ? sharedRpc.bookmarkDelete(sharedLink.token, mutation)
          : local.bookmarkDelete(mutation));
        if (!out.ok) return failed(out);
        if (out.superseded || out.postId !== input.postId || out.deletedSaveId !== input.saveId) {
          return failure('收藏已变化，请重新搜索核对');
        }
        message = '已删除本机收藏，X 上的书签不受影响';
      } else {
        const status = action === 'markRead' ? 'read' : action === 'markUnread' ? 'unread' : 'archived';
        const mutation = { ...request, postId: input.postId, saveId: input.saveId,
          expectedStatus: input.expectedStatus, status, requestCreatedAtMs: nowMs, nowMs } as const;
        const out = await commit(() => sharedLink ? sharedRpc.bookmarkUpdateState(sharedLink.token, mutation)
          : local.bookmarkUpdateState(mutation));
        if (!out.ok) return failed(out);
        if (out.superseded || out.status !== status || out.saveId !== input.saveId || out.postId !== input.postId) {
          return failure('收藏状态已变化，请重新搜索核对');
        }
        message = status === 'read' ? '已标为已读' : status === 'unread' ? '已恢复未读' : '已归档';
      }
      notifyInsightsWatchers();
      if (!await matchesOwner()) return failure('账号已变化，请重新打开工作台核对收藏状态');
      return { ok: true, message };
    }
    if (knownOwner != null && !await matchesOwner()) return stale;
    // Re-read the binding after reconciliation so later saves cannot restore a stale checkpoint.
    if (['pair', 'previewMigrate', 'migrate', 'reverse'].includes(action)) {
      const recallCheck = await recall.reconcilePendingSharedRecall(partitionId);
      if (!recallCheck.ok) return failure(recallCheck.error);
    }
    const linked = await bindingStore(partitionId);
    if (linked) {
      router.setPairingAuth(linked.token);
      // Search runs outside the mutation lock and must be strictly read-only.
      if (action !== 'search') {
        await finishSwitched(backend, linked, ledger, bindingStore);
      }
    }
    if (action === 'cancelMigration') {
      const migrationId = ledger.activeMigrationId;
      if (!migrationId || ledger.migrationPhase !== 'FWD_COPY_VERIFY') return failure('仅正向复制阶段可本地取消');
      const out = await extIdb.abortForwardMigration({ partitionId, migrationId });
      if (!out.ok) return failure(out.error);
      if (linked) {
        delete linked.migration;
        await bindingStore(partitionId, linked);
        await sharedRpc.invokeRaw('core.migrateAbortForward', { partitionId, migrationId }, linked.token).catch(() => {});
      }
      await delivery.settleMigration(partitionId, 'aborted_ext');
      return { ok: true, canCancel: false, message: '已恢复扩展写入。如桌面仍冻结，请在桌面中止本次复制' };
    }
    if (action === 'media') return linked ? nextMedia(backend, sharedRpc, linked, bindingStore) : failure('请先配对');
    if (action === 'grantRecall') {
      if (!linked || linked.token.partitionId !== partitionId) {
        return failure('请先完成桌面连接配对，再申请管理回顾');
      }
      if (linked.migration || ledger.migrationPhase !== 'IDLE') {
        return failure('请先完成或取消当前迁移后再申请管理回顾');
      }
      const granted = await router.requestRecallGrant(partitionId);
      if (!granted.ok) {
        const missingBase = granted.code === 'FORBIDDEN' && granted.error.includes('检查权限');
        return {
          ...failure(missingBase ? '请在桌面配对管理中检查权限' : granted.error),
          ...(missingBase ? { missingRecallBaseCapability: true } : {}),
        };
      }
      notifyRecallChanged();
      return {
        ok: true,
        message: '已在桌面确认「那年今日」回顾管理权限',
      };
    }
    // The migration receipt belongs to the original pairing, including jobs deferred for retry.
    const hasPendingMedia = Boolean(linked?.media?.queue.length || linked?.media?.failed?.length);
    if (hasPendingMedia && ['pair', 'reverse', 'migrate', 'previewMigrate'].includes(action)) {
      return failure('请先完成归档媒体迁移');
    }
    if (action === 'pair') {
      if (linked?.migration || (linked && linked.token.partitionId !== partitionId)) return failure('请先核对未完成的操作');
      const out = await router.pairWithSharedCore({ profileLabel: input.profileLabel?.trim() ?? '',
        ...(knownOwner ? { incomingStableAccountId: knownOwner, confirmVerifiedRename: true } : {}),
        incomingHandle: viewer, requestedPartitionId: partitionId });
      if (!out.ok || out.token.partitionId !== partitionId) return failure('未获授权。请确认桌面端和浏览器连接组件正在运行，在桌面弹窗核对账号、资料库尾号和权限后确认。');
      await bindingStore(partitionId, { ...linked, token: out.token });
      notifyRecallChanged();
      return { ok: true, message: linked?.pendingMutation ? '已重新配对，请核对上次操作' : '已配对，存储位置保持不变' };
    }
    if (action === 'previewMigrate') {
      if (linked?.pendingMutation) return failure('请先核对未完成的保存请求');
      if (!linked || linked.token.partitionId !== partitionId) return failure('请先完成桌面配对');
      if (linked.migration?.reverse) return failure('请先继续上次迁移');
      if (ledger.mode === 'SHARED_SQLITE' && !ledger.migrationPhase.endsWith('COMMITTING')) {
        return failure('当前资料库已处于桌面共享模式');
      }
      if (ledger.migrationPhase === 'IDLE') {
        const precheck = await router.preflightMigrationAccess(partitionId, linked.token, ledger);
        if (!precheck.ok) {
          const missingBase = precheck.code === 'FORBIDDEN' && precheck.error.includes('检查权限');
          return {
            ...failure(precheck.error),
            ...(precheck.code === 'FORBIDDEN' && precheck.error.includes('申请管理回顾')
              ? { requiresRecallGrant: true }
              : {}),
            ...(missingBase ? { missingRecallBaseCapability: true } : {}),
          };
        }
      }
      const summary = await extIdb.summarizeForwardMigration({ partitionId, nowMs: now() });
      if (!summary.ok) return failure(summary.error);
      const inFlight = Boolean(linked.migration && !linked.migration.reverse) || ledger.migrationPhase !== 'IDLE';
      return {
        ok: true,
        message: inFlight ? '检测到未完成的切换会话，将继续核对并完成切换' : '请核对桌面可见范围并确认切换',
        migrationPreview: {
          partitionId: summary.partitionId,
          displayHandle: summary.displayHandle,
          bookmarkCount: summary.bookmarkCount,
          timelineCount: summary.timelineCount,
          footprintState: summary.footprintState,
          validFootprintCount: summary.validFootprintCount,
          archivedMediaCount: summary.archivedMediaCount,
          inFlight,
        },
      };
    }
    if (action === 'migrate' || action === 'reverse') {
      if (linked?.pendingMutation) return failure('请先核对未完成的保存请求');
      if (!linked || linked.token.partitionId !== partitionId) return failure('请先完成桌面配对');
      const reverse = action === 'reverse';
      if (linked.migration && linked.migration.reverse !== reverse) return failure('请先继续上次迁移');
      const isResumingForward =
        !reverse &&
        (Boolean(linked.migration && !linked.migration.reverse) ||
          ledger.migrationPhase === 'FWD_COPY_VERIFY' ||
          ledger.migrationPhase === 'FWD_COMMITTING');
      if (!reverse && !isResumingForward && ledger.mode === 'EXT_IDB' && input.confirmMigration !== true) {
        return {
          ok: false,
          requiresMigrationConfirm: true,
          message: '首次切换到桌面共享前，请先核对桌面可见范围并明确确认',
        };
      }
      if (ledger.migrationPhase.endsWith('COMMITTING')) {
        const result = await router.reconcilePendingMigration(partitionId);
        if (!result.ok) return failure(result.error);
      } else if ((ledger.mode === 'SHARED_SQLITE') === reverse) {
        if (ledger.migrationPhase === 'IDLE') {
          const precheck = await router.preflightMigrationAccess(partitionId, linked.token, ledger);
          if (!precheck.ok) {
            const missingBase = precheck.code === 'FORBIDDEN' && precheck.error.includes('检查权限');
            return {
              ...failure(precheck.error),
              ...(precheck.code === 'FORBIDDEN' && precheck.error.includes('申请管理回顾')
                ? { requiresRecallGrant: true }
                : {}),
              ...(missingBase ? { missingRecallBaseCapability: true } : {}),
            };
          }
        }
        linked.migration ??= { id: crypto.randomUUID(), reverse };
        await bindingStore(partitionId, linked);
        const params = { partitionId, migrationId: linked.migration.id };
        const out = reverse ? await router.reverseMigratePartitionToExtensionIdb(params) :
          await router.migratePartitionToSharedCore(params);
        if (!out.ok) {
          const latestAfterFail = await extIdb.getAuthorityState(partitionId);
          if (latestAfterFail?.migrationPhase === 'IDLE' && linked.migration) {
            delete linked.migration;
            await bindingStore(partitionId, linked);
          }
          const missingBase = out.code === 'FORBIDDEN' && out.error.includes('检查权限');
          return {
            ...failure(out.error),
            canCancel: latestAfterFail?.migrationPhase === 'FWD_COPY_VERIFY',
            ...(out.code === 'FORBIDDEN' && out.error.includes('申请管理回顾')
              ? { requiresRecallGrant: true }
              : {}),
            ...(missingBase ? { missingRecallBaseCapability: true } : {}),
          };
        }
      }
      const updated = await extIdb.getAuthorityState(partitionId);
      if (!updated) return failure('迁移状态待核对');
      await finishSwitched(backend, linked, updated, bindingStore);
      const pendingMedia = linked.media?.queue.length ?? 0;
      const text = reverse ? '已回迁至扩展' : '已迁移至桌面共享库';
      return { ok: true, pendingMedia, message: text + (pendingMedia ? '，待迁移媒体 ' + pendingMedia + ' 项' : '') };
    }
    if (action === 'search') {
      const out = await router.searchPartition({
        partitionId,
        querySeq: 1,
        query: input.query?.slice(0, 1024) ?? '',
        scope: 'bookmarks',
      });
      if (!out.ok) {
        if (knownOwner && !await matchesOwner()) return stale;
        return out.code === 'CORE_UNAVAILABLE'
          ? failure('本地数据服务暂时不可读，无法执行检索', 'CORE_UNAVAILABLE')
          : failure('请核对当前账号和资料库授权', 'STALE_CONTEXT');
      }
      let canManage = false;
      if (knownOwner && !boundOwner && !await matchesOwner()) return stale;
      if (ledger.stableAccountId) {
        const owner = await verifyOwner(viewer, sourceTab);
        const current = await extIdb.getAuthorityState(partitionId);
        const gate = checkLedgerAndViewerGate(current, partitionId, out.sourceEpochSnapshot.authorityEpoch,
          viewer, owner ?? undefined);
        const shared = ledger.mode === 'SHARED_SQLITE' && gate === 'SHARED_DESKTOP_ONLY' &&
          current?.mode === ledger.mode && current.authorityEpoch === out.sourceEpochSnapshot.authorityEpoch;
        if (owner !== ledger.stableAccountId || (gate && gate !== 'MIGRATION_FROZEN' && !shared)) {
          return failure('无法核实当前账号或资料库，请重新打开工作台', 'STALE_CONTEXT');
        }
        canManage = historyEnabled && (!gate || shared) && sourceTab === input.sourceTabId;
      }
      if (out.partitionId !== partitionId) return failure('资料库已变化，请重新搜索');
      const bookmarkItems = out.items.filter(row =>
        row.partitionId === partitionId && row.memoryBadges.bookmarkStatus !== undefined);
      const present = (row: typeof out.items[number]) => ({
        text: row.text,
        isExcerpt: row.isExcerpt,
        postId: row.postId,
        ...(canManage ? { saveId: row.saveId } : {}),
        read: row.memoryBadges.bookmarkStatus === 'read',
        bookmarkStatus: row.memoryBadges.bookmarkStatus,
        authorHandle: row.authorHandle,
        authorName: row.authorName,
        externalLinks: row.externalLinks,
        hasImageSnapshot: row.memoryBadges.hasImageSnapshot,
        publishedDate: row.publishedDate,
        postUrl: row.postUrl,
      });
      const showDigest = canManage && !input.query?.trim() && ledger.dailyDigestEnabled;
      return {
        ok: true,
        ...(canManage ? { authorityEpoch: out.sourceEpochSnapshot.authorityEpoch } : {}),
        ...(out.partitionRevision !== undefined ? { partitionRevision: out.partitionRevision } : {}),
        ...(showDigest ? { dailyDigest: out.dailyDigest.filter(row =>
          row.partitionId === partitionId && row.memoryBadges.bookmarkStatus === 'unread' && row.saveId)
          .slice(0, 3).map(present) } : {}),
        message: bookmarkItems.length ? '当前账号的收藏结果' : '未找到匹配的收藏',
        items: bookmarkItems.slice(0, 30).map(present),
      };
    }
    if (linked?.pendingMutation) {
      const check = await sharedRpc.reconcileMutation(linked.token, linked.pendingMutation);
      if (!check.ok) {
        if (check.code === 'UNPAIRED' || check.code === 'FORBIDDEN') {
          return {
            ok: false,
            saveOutcome: 'pending_unconfirmed',
            message: hasPendingMedia
              ? '授权已失效，归档媒体尚未同步，暂无法更换配对。请保留原始副本，上次操作仍待核对'
              : '授权已失效，请重新配对后核对上次操作',
          };
        }
        return { ok: false, saveOutcome: 'pending_unconfirmed', message: '保存状态待核对' };
      }
      delete linked.pendingMutation;
      await bindingStore(partitionId, linked);
      if (check.applied?.operation === 'delete' || check.applied?.operation === 'state') {
        const op = check.applied.operation === 'delete' ? '删除' : '状态变更';
        return {
          ok: action === 'reconcile',
          saveOutcome: check.applied.superseded ? 'reconciled_superseded' : 'reconciled_applied',
          reconciledPostId: check.applied.postId,
          message: '已核对，上次' + op + '曾生效' + (check.applied.superseded ? '，此后收藏已变化' : '') +
            (action === 'save' ? '。当前原帖本次未保存，请再次点击' : ''),
        };
      }
      if (check.applied?.superseded) {
        return {
          ok: action === 'reconcile',
          saveOutcome: 'reconciled_superseded',
          reconciledPostId: check.applied.postId,
          message:
            action === 'save'
              ? '已核对上次请求（原收藏已失效）；当前原帖尚未保存，请再次点击保存'
              : '已核对，原收藏已失效',
        };
      }
      if (check.applied) {
        return {
          ok: action === 'reconcile',
          saveOutcome: 'reconciled_applied',
          reconciledPostId: check.applied.postId,
          message:
            action === 'save'
              ? '已核对上次保存请求；当前原帖本次未重新写入，如需保存本帖请再次点击'
              : '已核对，保存请求曾生效',
        };
      }
      return {
        ok: action === 'reconcile',
        saveOutcome: 'reconciled_not_found',
        message:
          action === 'save'
            ? '暂未查到上次请求，当前原帖尚未保存，请再次点击保存'
            : '暂未查到该请求，请检查收藏',
      };
    }
    if (action !== 'save') {
      return { ok: true, saveOutcome: 'reconcile_none', message: '没有待核对的保存请求' };
    }
    const post = await activePostFn(viewer, input.sourceTabId, input.expectedPostId);
    if (knownOwner && !await matchesOwner()) return stale;
    const mutationId = createMutationId();
    if (ledger.mode === 'SHARED_SQLITE' && linked) {
      linked.pendingMutation = mutationId;
      await bindingStore(partitionId, linked);
    }
    let saveRouter = router;
    if (ledger.mode === 'EXT_IDB' && ledger.stableAccountId && historyEnabled) {
      // Scope the proof to this one operation; parallel tabs must not share it.
      saveRouter = createRouter(createExtensionIdbProvider(backend, {
        verifiedAccountId: ledger.stableAccountId, verifiedViewer: viewer, timeZone,
      }));
    }
    const out = await saveRouter.bookmarkUpsert({ partitionId, post, mutationId, authorityEpoch: ledger.authorityEpoch,
      trigger: 'manual', requestCreatedAtMs: now() });
    if (out.ok && (out.postId !== post.postId || !out.saveId)) {
      return { ok: false, saveOutcome: 'pending_unconfirmed', message: '保存状态待核对，请在「我的收藏」中确认。' };
    }
    if (linked?.pendingMutation && (out.ok || out.code !== 'TIMEOUT_UNCONFIRMED')) {
      delete linked.pendingMutation;
      await bindingStore(partitionId, linked);
    }
    if (out.ok) {
      if (out.superseded) {
        return { ok: false, saveOutcome: 'superseded', message: '该次收藏已失效' };
      }
      return { ok: true, saveOutcome: 'saved_current', savedPostId: out.postId, message: '已保存到本机' };
    }
    if (out.code === 'TOMBSTONE_SUPPRESSED' && historyEnabled && boundOwner &&
        sourceTab === input.sourceTabId && out.deletedSaveId && await matchesOwner()) {
      return { ...failure('此帖曾从本机删除。确认后将创建一条新收藏。'),
        restoreTarget: { postId: post.postId, deletedSaveId: out.deletedSaveId, authorityEpoch: ledger.authorityEpoch } };
    }
    if (out.code === 'TIMEOUT_UNCONFIRMED' && linked) {
      return { ok: false, saveOutcome: 'pending_unconfirmed', message: '保存状态待核对' };
    }
    return {
      ok: false,
      saveOutcome: 'failed',
      message: out.code === 'CORE_UNAVAILABLE' ? unavailable : out.error,
    };
  }

  const runPerformSafely = async (input: LibraryRequest): Promise<LibraryReply> => {
    try {
      return await perform(input);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('IDB_')) {
        return failure('本机资料库打开或升级失败。请关闭其他扩展页面后重试，仍失败请保留原库并从备份恢复');
      }
      if (isReadingAction(input.action)) {
        return failure('无法确认收藏操作结果，请重新打开工作台核对');
      }
      return failure('无法确认当前账号或原帖，请在原帖详情页重试', 'STALE_CONTEXT');
    }
  };

  const library = async (input: LibraryRequest) => {
    if (input.action === 'search') {
      return runPerformSafely(input);
    }
    const key = input.partitionId ?? input.viewer;
    if (busy.has(key)) return failure('当前资料库正在处理上一项操作');
    busy.add(key);
    const shouldBroadcastLocalChange =
      input.action === 'create' || input.action === 'createVerified' ||
      input.action === 'pair' ||
      input.action === 'grantRecall' ||
      input.action === 'migrate' ||
      input.action === 'reverse' ||
      input.action === 'cancelMigration' ||
      input.action === 'save' ||
      input.action === 'reconcile';
    if (input.action === 'migrate' || input.action === 'reverse') {
      migrating.add(key);
      notifyInsightsWatchers();
      notifyRecallChanged();
    }
    try {
      return await runPerformSafely(input);
    } finally {
      migrating.delete(key);
      busy.delete(key);
      if (shouldBroadcastLocalChange) {
        notifyInsightsWatchers();
        notifyRecallChanged();
      }
    }
  };

  function attachWatchPort(port: LibraryWatchPortLike): void {
    let closed = false;
    let watchSeq = 0;
    let watchedPartitionId: string | null = null;
    let unsubscribeRpc: (() => void) | null = null;
    let opChain = Promise.resolve();

    const enqueueOp = (task: () => Promise<void>): void => {
      opChain = opChain.then(async () => {
        try {
          await task();
        } catch {
          /* Contain transient storage or RPC throws per step without auto-retry or breaking opChain */
        }
      });
    };

    const releaseActive = async () => {
      if (unsubscribeRpc) {
        const unsub = unsubscribeRpc;
        unsubscribeRpc = null;
        try {
          unsub();
        } catch {
          /* ignore */
        }
      }
      if (watchedPartitionId !== null) {
        const prev = watchedPartitionId;
        watchedPartitionId = null;
        await sharedRpc.releasePartitionWatch(prev);
      }
    };

    port.onMessage.addListener((raw: unknown) => {
      if (closed || !validLibraryWatchMessage(raw)) return;
      const mySeq = ++watchSeq;
      enqueueOp(async () => {
        await releaseActive();
        if (closed || mySeq !== watchSeq || raw.type === 'unwatch') {
          return;
        }
        if (raw.viewer !== handleOf(raw.viewer)) {
          return;
        }
        let tabId: number;
        try {
          tabId = await activeTabFn(raw.viewer, raw.sourceTabId);
        } catch {
          return;
        }
        if (closed || mySeq !== watchSeq) return;

        // Strictly avoid activating Native Messaging for unpaired or unmigrated EXT_IDB partitions!
        const ledger = await extIdb.getAuthorityState(raw.partitionId);
        if (
          closed ||
          mySeq !== watchSeq ||
          !ledger ||
          ledger.displayHandle !== raw.viewer ||
          ledger.mode !== 'SHARED_SQLITE'
        ) {
          return;
        }
        const owner = ledger.stableAccountId ?? ledger.recall?.ownerAccountId;
        if (owner != null && (!isValidRecallAccountId(owner) ||
            (ledger.recall?.ownerAccountId && ledger.recall.ownerAccountId !== owner) ||
            await verifyOwner(raw.viewer, tabId) !== owner)) return;
        const linked = await bindingStore(raw.partitionId);
        if (closed || mySeq !== watchSeq || !linked || linked.token.partitionId !== raw.partitionId) {
          return;
        }

        const res = await sharedRpc.acquirePartitionWatch(linked.token);
        if (!res.ok) return;
        if (closed || mySeq !== watchSeq) {
          await sharedRpc.releasePartitionWatch(raw.partitionId);
          return;
        }

        watchedPartitionId = raw.partitionId;
        unsubscribeRpc = sharedRpc.onPartitionInvalidated(ev => {
          if (closed || watchedPartitionId !== raw.partitionId || ev.partitionId !== raw.partitionId) {
            return;
          }
          try {
            port.postMessage({
              type: 'library.partitionInvalidated',
              partitionId: ev.partitionId,
              revision: ev.revision,
            });
          } catch {
            /* port already closed */
          }
        });

        try {
          port.postMessage({
            type: 'library.watchReady',
            partitionId: raw.partitionId,
            revision: res.revision,
          });
        } catch {
          /* port already closed */
        }
      });
    });

    port.onDisconnect.addListener(() => {
      if (closed) return;
      closed = true;
      watchSeq += 1;
      enqueueOp(releaseActive);
    });
  }

  return {
    library,
    insights,
    recall,
    delivery,
    notifyRecallChanged,
    sendRefCard,
    attachWatchPort,
    attachInsightsWatchPort,
    attachRecallWatchPort,
  };
}

export function assembleLibrary(deps: AssembleLibraryDeps = {}) {
  return assembleExtensionRuntime(deps).library;
}
