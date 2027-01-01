import { downloadCache } from '../core/storage/download-cache';
import {
  createExtensionInsightsService,
  type ExtensionInsightsService,
} from '../business/insights';
import { nextMedia, finishSwitched } from '../business/migration/media';
import {
  createExtensionRefCardSender,
  type VerifyTabDisplayedPostReply,
} from '../business/reference-card';
import { handleOf } from '@xh/domain';
import { isValidPartitionId } from '@xh/contracts';
import {
  actions,
  validLibraryWatchMessage,
  type InsightsLocalInvalidationEvent,
  type LibraryRequest,
  type LibraryReply,
  type LibraryWatchServerEvent,
  type SendRefCardRequest,
  type SendRefCardResult,
} from '../../messaging/registry';
import { createExtensionStorageRouter } from './router';
import { binding } from '../core/storage/bindings';
import { createIndexedDbExtensionBackend } from '../core/storage/idb-backend';
import { createExtensionIdbProvider, type ExtensionDbBackend } from '../core/storage/repositories';
import { createSharedCoreRpcClient } from '../core/native-messaging/core-rpc-client';
import { connectNative } from '../core/native-messaging/port';
import { activePost, activeTab } from '../core/active-tab';
import type { DownloadCache, SharedCoreRpcClient } from '../core/ports';

const failure = (message: string): LibraryReply => ({ ok: false, message });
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
  createPartitionId?: () => string;
  createMutationId?: () => string;
  now?: () => number;
  timeZone?: () => string;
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

export function assembleExtensionRuntime(deps: AssembleLibraryDeps = {}): {
  library: (input: LibraryRequest) => Promise<LibraryReply>;
  insights: ExtensionInsightsService;
  sendRefCard: (tabId: number, input: Omit<SendRefCardRequest, 'type'>) => Promise<SendRefCardResult>;
  attachWatchPort: (port: LibraryWatchPortLike) => void;
  attachInsightsWatchPort: (port: InsightsWatchPortLike) => void;
} {
  const backend = deps.backend ?? createIndexedDbExtensionBackend();
  const extIdb = createExtensionIdbProvider(backend);
  const sharedRpc = deps.sharedRpc ?? createSharedCoreRpcClient({ connectNative });
  const bindingStore = deps.bindingStore ?? binding;
  const activeTabFn = deps.activeTabFn ?? activeTab;
  const activePostFn = deps.activePostFn ?? activePost;
  const verifyTabPost = deps.verifyTabPostFn ?? defaultVerifyTabPost;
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
  const insights = createExtensionInsightsService({
    backend,
    activeTabFn,
    now,
    timeZone,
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
  const router = createExtensionStorageRouter({ extIdb, sharedRpc, cache: deps.cache ?? downloadCache });
  const busy = new Set<string>();
  const sendRefCard = createExtensionRefCardSender({
    extIdb,
    sharedRpc,
    bindingStore: id => bindingStore(id),
    verifyTabPost,
  });

  async function perform(input: LibraryRequest): Promise<LibraryReply> {
    const { action, viewer, partitionId } = input;
    if (!actions.includes(action) || !viewer || viewer !== handleOf(viewer)) return failure('请求无效');
    await activeTabFn(viewer, input.sourceTabId);
    if (action === 'create' || action === 'list') {
      let createdPartitionId: string | undefined;
      if (action === 'create') {
        createdPartitionId = createPartitionId();
        await router.ensurePartition({
          partitionId: createdPartitionId,
          displayHandle: viewer,
        });
      }
      const partitions = (await extIdb.listPartitions()).filter(p => p.displayHandle === viewer);
      const status = await Promise.all(partitions.map(async ledger => {
        const { partitionId, displayHandle, mode } = ledger;
        const link = await bindingStore(partitionId);
        if (link && !busy.has(partitionId)) {
          busy.add(partitionId);
          try { await finishSwitched(backend, link, ledger); } finally { busy.delete(partitionId); }
        }
        return { partitionId, displayHandle, mode, pendingMedia: link?.media?.queue.length ?? 0,
          failedMedia: link?.media?.failed?.map(item => item.postId), canCancel: ledger.migrationPhase === 'FWD_COPY_VERIFY' };
      }));
      return {
        ok: true,
        ...(createdPartitionId ? { createdPartitionId } : {}),
        message: createdPartitionId ? '已创建新的账号资料库' : '请选择本次操作的账号分区',
        partitions: status,
      };
    }
    if (!isValidPartitionId(partitionId)) return failure('请先选择分区');
    const ledger = await extIdb.getAuthorityState(partitionId);
    if (!ledger || ledger.displayHandle !== viewer) return failure('账号已变更，请重新打开面板');
    const linked = await bindingStore(partitionId);
    if (linked) {
      router.setPairingAuth(linked.token);
      if (action !== 'search' || !busy.has(partitionId)) {
        await finishSwitched(backend, linked, ledger);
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
      return { ok: true, canCancel: false, message: '已恢复扩展写入。如桌面仍冻结，请在桌面中止本次复制' };
    }
    if (action === 'media') return linked ? nextMedia(backend, sharedRpc, linked) : failure('请先配对');
    if (linked?.media?.queue.length && ['pair', 'reverse', 'migrate', 'previewMigrate'].includes(action)) {
      return failure('请先完成归档媒体迁移');
    }
    if (action === 'pair') {
      if (linked?.migration || linked?.pendingMutation) return failure('请先核对未完成的操作');
      const out = await router.pairWithSharedCore({ profileLabel: input.profileLabel?.trim() ?? '',
        incomingHandle: viewer, requestedPartitionId: partitionId });
      if (!out.ok || out.token.partitionId !== partitionId) return failure('未获授权，请检查本机 Host、桌面确认和账号分区');
      await bindingStore(partitionId, { ...linked, token: out.token });
      return { ok: true, message: '已配对，存储位置保持不变' };
    }
    if (action === 'previewMigrate') {
      if (linked?.pendingMutation) return failure('请先核对未完成的保存请求');
      if (!linked || linked.token.partitionId !== partitionId) return failure('请先完成桌面配对');
      if (linked.migration?.reverse) return failure('请先继续上次迁移');
      if (ledger.mode === 'SHARED_SQLITE' && !ledger.migrationPhase.endsWith('COMMITTING')) {
        return failure('当前资料库已处于桌面共享模式');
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
        linked.migration ??= { id: crypto.randomUUID(), reverse };
        await bindingStore(partitionId, linked);
        const params = { partitionId, migrationId: linked.migration.id };
        const out = reverse ? await router.reverseMigratePartitionToExtensionIdb(params) :
          await router.migratePartitionToSharedCore(params);
        if (!out.ok) return { ...failure(out.error), canCancel:
          (await extIdb.getAuthorityState(partitionId))?.migrationPhase === 'FWD_COPY_VERIFY' };
      }
      const updated = await extIdb.getAuthorityState(partitionId);
      if (!updated) return failure('迁移状态待核对');
      await finishSwitched(backend, linked, updated);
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
      if (!out.ok) return failure('本地数据服务暂时不可读，无法执行检索');
      const bookmarkItems = out.items.filter(row => row.memoryBadges.bookmarkStatus !== undefined);
      return {
        ok: true,
        ...(out.partitionRevision !== undefined ? { partitionRevision: out.partitionRevision } : {}),
        message: bookmarkItems.length ? '当前账号的收藏结果' : '未找到匹配的收藏',
        items: bookmarkItems.slice(0, 30).map(row => ({
          text: row.text.slice(0, 360),
          postId: row.postId,
          read: row.memoryBadges.bookmarkStatus === 'read',
          bookmarkStatus: row.memoryBadges.bookmarkStatus,
          authorHandle: row.authorHandle,
          publishedDate: row.publishedDate,
          postUrl: row.postUrl,
        })),
      };
    }
    if (linked?.pendingMutation) {
      const check = await sharedRpc.reconcileMutation(linked.token, linked.pendingMutation);
      if (!check.ok) {
        return { ok: false, saveOutcome: 'pending_unconfirmed', message: '保存状态待核对' };
      }
      delete linked.pendingMutation;
      await bindingStore(partitionId, linked);
      if (check.applied && 'superseded' in check.applied && check.applied.superseded) {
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
    const mutationId = createMutationId();
    if (ledger.mode === 'SHARED_SQLITE' && linked) {
      linked.pendingMutation = mutationId;
      await bindingStore(partitionId, linked);
    }
    const out = await router.bookmarkUpsert({ partitionId, post, mutationId, authorityEpoch: ledger.authorityEpoch,
      trigger: 'manual', requestCreatedAtMs: now() });
    if (linked?.pendingMutation && (out.ok || out.code !== 'TIMEOUT_UNCONFIRMED')) {
      delete linked.pendingMutation;
      await bindingStore(partitionId, linked);
    }
    if (out.ok) {
      if (out.superseded) {
        return { ok: false, saveOutcome: 'superseded', message: '该次收藏已失效' };
      }
      return { ok: true, saveOutcome: 'saved_current', savedPostId: post.postId, message: '已保存到本机' };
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
      return failure('无法确认当前账号或原帖，请在原帖详情页重试');
    }
  };

  const library = async (input: LibraryRequest) => {
    if (input.action === 'search') {
      return runPerformSafely(input);
    }
    const key = input.partitionId ?? input.viewer;
    if (busy.has(key)) return failure('当前分区正在处理上一项操作');
    busy.add(key);
    const shouldBroadcastLocalChange =
      input.action === 'create' ||
      input.action === 'migrate' ||
      input.action === 'reverse' ||
      input.action === 'cancelMigration' ||
      input.action === 'save' ||
      input.action === 'reconcile';
    if (input.action === 'migrate' || input.action === 'reverse') {
      notifyInsightsWatchers();
    }
    try {
      return await runPerformSafely(input);
    } finally {
      busy.delete(key);
      if (shouldBroadcastLocalChange) {
        notifyInsightsWatchers();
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
        try {
          await activeTabFn(raw.viewer, raw.sourceTabId);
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

  return { library, insights, sendRefCard, attachWatchPort, attachInsightsWatchPort };
}

export function assembleLibrary(deps: AssembleLibraryDeps = {}) {
  return assembleExtensionRuntime(deps).library;
}
