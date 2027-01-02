import { pairingMenu } from './pairing-menu';
import { deleteBookmark, saveReferenceToOriginPartition, updateStatus } from '../business/bookmarks';
import { createReferenceCardSessionManager, prepareReference } from '../business/reference-card';
import { isDesktopBookmarkChange, isDesktopBookmarkDelete } from '../../ipc/handlers/validate';
import { registerWindowHandlers } from '../../ipc/handlers/windows';
import { createDesktopWindows } from '../core/windows/factory';
import { createShortcuts } from '../core/shortcuts/binding';
import { registerLifecycle } from './lifecycle';
import { pairingDetail, recallGrantDetail } from '../business/pairing';
import { queryDesktopBookmarkInsights } from '../business/insights';
import { createDesktopRecallController } from '../business/recall';
import { searchLibrary } from '../business/search';
import { createRegistrar } from '../../ipc/register';
import { Menu, Tray, app, dialog, powerMonitor } from 'electron';
import type { WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { desktopDataset, effectiveSelectedPartitionId, reconcileEffectivePartitionSwitch } from './library-state';
import { testData } from './data-mode';
import {
  createElectronRecallNotificationAdapter,
  extractMacLaunchNotificationToken,
} from '../core/notifications/recall';
import { buildTrayIcon } from '../core/tray/icon';
import {
  isRecallRequest,
  type PartitionSummary,
  type SearchBookmarkFilter,
  type SearchResultRow,
  type SearchScope,
  type SyntheticKnowledgeRecord,
} from '@xh/contracts';
import { LocalCoreService } from '@xh/data-service';
import type { LocalCoreServiceOptions } from '@xh/data-service';
import type {
  DesktopInsightsQueryInput,
  DesktopBootstrapState,
  DesktopWorkbenchSection,
  ShortcutUpdateResult,
} from '../../ipc/registry';
import { DEFAULT_DESKTOP_PREFERENCES, loadDesktopPreferences, preferenceWriter } from '../core/preferences/index';
import type { StoredDesktopPreferences } from '../core/preferences/index';
import { DEFAULT_IDLE_DESTROY_DELAY_MS, waitUntilReferenceWindowLoaded } from '../core/windows/coordinator';

export function startDesktop() {
  const startupHr = process.hrtime.bigint();
  const isMac = process.platform === 'darwin';
  const isTestMode = !app.isPackaged && process.env.XHELPER_TEST_MODE === '1';
  const demo = testData(isTestMode);
  const disableBlurDismiss = isTestMode && process.env.XHELPER_DISABLE_BLUR_DISMISS === '1';
  const initialDiagnosticsEnabled = process.env.XHELPER_ENABLE_DIAGNOSTICS === '1';
  const testClockNowMs =
    isTestMode && process.env.XHELPER_TEST_NOW_MS && Number.isFinite(Number(process.env.XHELPER_TEST_NOW_MS))
      ? Number(process.env.XHELPER_TEST_NOW_MS)
      : undefined;
  const customIdleEvictMs =
    isTestMode && process.env.XHELPER_PALETTE_IDLE_DESTROY_MS &&
    Number.isFinite(Number(process.env.XHELPER_PALETTE_IDLE_DESTROY_MS))
      ? Number(process.env.XHELPER_PALETTE_IDLE_DESTROY_MS)
      : DEFAULT_IDLE_DESTROY_DELAY_MS;

  if (isTestMode && process.env.XHELPER_USER_DATA_DIR) {
    app.setPath('userData', process.env.XHELPER_USER_DATA_DIR);
  }

  const gotSingleInstance = isTestMode ? true : app.requestSingleInstanceLock();
  if (!gotSingleInstance) {
    app.quit();
    return;
  }

  const distDir = __dirname;
  const localHtmlPath = join(distDir, 'index.html');
  const preloadPath = join(distDir, 'preload.cjs');
  const sqliteWorkerPath = join(
    app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked') : distDir,
    'core-sqlite-worker.cjs',
  );
  const disableLocalCore = isTestMode && process.env.XHELPER_DISABLE_LOCAL_CORE === '1';

  if (process.platform === 'win32') {
    app.setAppUserModelId('org.xhelper.desktop');
  }

  let storedPrefs: StoredDesktopPreferences = { ...DEFAULT_DESKTOP_PREFERENCES };
  const writePrefs = preferenceWriter(app.getPath('userData'), () => storedPrefs, prefs => { storedPrefs = prefs; });
  let navigationSeq = 0;
  let activeWorkbenchSection: DesktopWorkbenchSection = 'library';
  let isQuittingApp = false;

  let localCore: LocalCoreService | null = null;
  let coreUnavailable = false;
  let revision = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let coreLibrarySnapshot: {
    hasSharedPartitions: boolean;
    partitions: readonly PartitionSummary[];
    records: readonly SyntheticKnowledgeRecord[];
  } = {
    hasSharedPartitions: false,
    partitions: [],
    records: [],
  };
  const syntheticBookmarkStatusOverrides = new Map<string, 'unread' | 'read' | 'archived'>();

  let tray: Tray | null = null;
  let lastEffectivePartitionId: string | null | undefined = undefined;
  let reconcilingPartitionSwitch = false;

  function nowMs(): number {
    return Number(process.hrtime.bigint() - startupHr) / 1_000_000;
  }

  function getWallClockNowMs(): number {
    return testClockNowMs ?? (localCore ? localCore.now() : Date.now());
  }

  function getHostTimeZone(): string {
    return isTestMode && process.env.XHELPER_TEST_TZ
      ? process.env.XHELPER_TEST_TZ
      : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }

  const windows = createDesktopWindows({
    isMac, preloadPath, localHtmlPath, disableBlurDismiss, nowMs, customIdleEvictMs, initialDiagnosticsEnabled,
    theme: () => storedPrefs.theme,
    quitting: () => isQuittingApp,
    onChange: () => { broadcastState(); refreshTrayMenu(); },
    onWorkbenchFocus: () => {
      if (!isQuittingApp) {
        recallController.checkClockOnWindowFocus();
        void recallNotifications.isPermissionGranted();
      }
    },
  });
  const { coordinator } = windows;
  const shortcuts = createShortcuts(() => coordinator.summonPalette('global_shortcut', nowMs()));

  let pendingLaunchNotificationToken: string | null = null;
  const onAppReadyLaunchInfo = (_event: unknown, launchInfo: unknown) => {
    if (!isMac || isQuittingApp) return;
    const launchToken = extractMacLaunchNotificationToken(launchInfo);
    if (launchToken) {
      pendingLaunchNotificationToken = launchToken;
    }
  };
  app.on('ready', onAppReadyLaunchInfo);

  function dispatchNotificationClick(token: string): void {
    if (isQuittingApp) return;
    void recallController.handleNotificationClick(token).then(outcome => {
      if (outcome.status !== 'select_partition') {
        void recallNotifications.withdraw(token);
      }
    });
  }

  const recallNotifications = createElectronRecallNotificationAdapter({
    isPackaged: app.isPackaged,
    isTestMode,
    onClick: token => {
      dispatchNotificationClick(token);
    },
    onPermissionRevoked: () => {
      if (!isQuittingApp) {
        void recallController.notifyPermissionRevoked();
      }
    },
  });

  const recallController = createDesktopRecallController<ReturnType<typeof setTimeout>>({
    isCoreAvailable: () => Boolean(localCore?.isReady() && !coreUnavailable && !isQuittingApp),
    isWorkbenchOpen: () =>
      Boolean(windows.workbenchWindow && !windows.workbenchWindow.isDestroyed()),
    nowMs: () => getWallClockNowMs(),
    getTimeZone: () => getHostTimeZone(),
    createToken: () => randomUUID().replace(/-/g, ''),
    setTimer: (callback, delayMs) => {
      const handle = setTimeout(callback, delayMs);
      handle.unref?.();
      return handle;
    },
    clearTimer: handle => {
      clearTimeout(handle);
    },
    core: {
      recall: async (request, context) => {
        if (!localCore?.isReady() || coreUnavailable) {
          return { ok: false, code: 'CORE_UNAVAILABLE', error: '桌面服务不可用，暂时无法读取回顾' };
        }
        const reply = await localCore.recall(request, context);
        if (reply.ok && !reply.superseded && (request.op === 'update' || request.op === 'import')) {
          // Refresh the library before the controller broadcasts this edit. A second,
          // deferred authority change would cancel the next year query.
          await refreshCoreLibrarySnapshot();
        }
        return reply;
      },
      getRecallHost: async () => {
        if (!localCore?.isReady() || coreUnavailable) {
          return undefined;
        }
        return await localCore.getRecallHost();
      },
      listRecallPartitions: async () => {
        if (!localCore?.isReady() || coreUnavailable) {
          throw new Error('CORE_UNAVAILABLE');
        }
        return await localCore.listRecallPartitions();
      },
      getAuthorityState: partitionId => {
        if (!localCore?.isReady() || coreUnavailable) {
          return Promise.reject(new Error('CORE_UNAVAILABLE'));
        }
        return localCore.getAuthorityState(partitionId);
      },
    },
    notifications: recallNotifications,
    onStateInvalidated: () => {
      if (!isQuittingApp) {
        broadcastState();
      }
    },
    onNavigateFromNotificationClick: async outcome => {
      if (isQuittingApp) return;
      if (outcome.clearCachedSelection && storedPrefs.selectedPartitionId !== null) {
        await writePrefs(() => ({ selectedPartitionId: null }));
        syncEffectivePartitionSelection();
        refreshTrayMenu();
      }
      if (outcome.status === 'select_partition' || outcome.status === 'unauthorized') {
        navigationSeq++;
        activeWorkbenchSection = 'recall';
      }
      coordinator.openWorkbench();
      if (isMac) {
        app.focus?.({ steal: true });
      }
    },
  });

  const refSession = createReferenceCardSessionManager({
    guiReady: () => app.isReady() && !isQuittingApp,
    pinCard: card => coordinator.pinReferenceCard(card),
    getActiveCard: () => coordinator.getActiveReferenceCard(),
    releaseFailedCard: cardId => {
      coordinator.closeReferenceCard(cardId);
    },
    waitUntilWindowReady: expectedCardId =>
      waitUntilReferenceWindowLoaded({
        expectedCardId,
        getReferenceWindow: () => windows.referenceWindow,
        getActiveCard: () => coordinator.getActiveReferenceCard(),
        isQuitting: () => isQuittingApp,
        pushBootstrapState: () => {
          const refWin = windows.referenceWindow;
          if (refWin && !refWin.isDestroyed()) {
            refWin.webContents.send('xh:state', buildScopedBootstrapState(refWin.webContents, false));
          }
        },
      }),
  });

  async function refreshCoreLibrarySnapshot(): Promise<void> {
    if (!localCore || !localCore.isReady()) return;
    try {
      const partitions = (await localCore.listPartitions()).filter(l => l.mode === 'SHARED_SQLITE')
        .map(({ partitionId, displayHandle, displayName, footprintState, dailyDigestEnabled }) =>
          ({ partitionId, displayHandle, displayName, footprintState, dailyDigestEnabled }));
      const snap = { partitions, hasSharedPartitions: partitions.length > 0, records: [] };
      revision++;
      coreUnavailable = false;
      coreLibrarySnapshot = snap;
      // Auto-select single paired partition when previous selectedPartitionId does not exist in shared DB
      if (
        snap.hasSharedPartitions &&
        snap.partitions.length === 1 &&
        storedPrefs.selectedPartitionId !== snap.partitions[0]!.partitionId
      ) {
        await writePrefs(() => ({ selectedPartitionId: snap.partitions[0]!.partitionId }));
      }
    } catch {
      coreUnavailable = true;
    }
  }

  function getEffectiveDesktopDataset() {
    return desktopDataset(coreUnavailable || !localCore?.isReady(), coreLibrarySnapshot.partitions, demo, syntheticBookmarkStatusOverrides);
  }

  function getEffectiveSelectedPartitionId(
    datasetPartitions: readonly PartitionSummary[] = getEffectiveDesktopDataset().partitions,
  ): string | null {
    return effectiveSelectedPartitionId(datasetPartitions, storedPrefs.selectedPartitionId);
  }

  function syncEffectivePartitionSelection(
    datasetPartitions: readonly PartitionSummary[] = getEffectiveDesktopDataset().partitions,
  ): string | null {
    const { effectivePartitionId, switched } = reconcileEffectivePartitionSwitch({
      previousEffectivePartitionId: lastEffectivePartitionId,
      partitions: datasetPartitions,
      storedSelectedPartitionId: storedPrefs.selectedPartitionId,
    });
    lastEffectivePartitionId = effectivePartitionId;
    if (switched && !reconcilingPartitionSwitch) {
      reconcilingPartitionSwitch = true;
      try {
        recallController.notifyPartitionSwitched({ silent: true });
        coordinator.notifyPartitionSwitched(effectivePartitionId, { broadcast: false });
      } finally {
        reconcilingPartitionSwitch = false;
      }
    }
    return effectivePartitionId;
  }

  /**
   * Builds window-scoped bootstrap state so temporary `DT-01` reference card post content
   * is NEVER sent to `windows.paletteWindow` or `windows.workbenchWindow` (`activeReferenceCard` is null there!).
   */
  function buildScopedBootstrapState(
    targetSender: WebContents | null,
    consumeEarlyBuffer = false,
  ): DesktopBootstrapState {
    const isReferenceSender =
      !!targetSender &&
      !!windows.referenceWindow &&
      !windows.referenceWindow.isDestroyed() &&
      targetSender === windows.referenceWindow.webContents;
    const isPaletteSender =
      !!targetSender &&
      !!windows.paletteWindow &&
      !windows.paletteWindow.isDestroyed() &&
      targetSender === windows.paletteWindow.webContents;
    const isWorkbenchSender =
      !!targetSender &&
      !!windows.workbenchWindow &&
      !windows.workbenchWindow.isDestroyed() &&
      targetSender === windows.workbenchWindow.webContents;

    let initialQueryBuffer = '';
    if (isPaletteSender && consumeEarlyBuffer) {
      initialQueryBuffer = windows.takeInput();
    }

    const dataset = getEffectiveDesktopDataset();
    const selectedPartitionId = syncEffectivePartitionSelection(dataset.partitions);

    return {
      prefs: {
        theme: storedPrefs.theme,
        shortcut: shortcuts.active ?? storedPrefs.shortcut,
        shortcutRegistered: shortcuts.registered,
        shortcutError: shortcuts.error,
        launchAtLogin: storedPrefs.launchAtLogin,
        simulatedPairingState: storedPrefs.simulatedPairingState,
      },
      selectedPartitionId,
      storageStatus: dataset.storageStatus,
      partitions: dataset.partitions,
      revision,
      records: isReferenceSender ? [] : dataset.records,
      activeReferenceSummary: coordinator.getActiveReferenceSummary(),
      activeReferenceCard: isReferenceSender ? coordinator.getActiveReferenceCard() : null,
      paletteSession: isPaletteSender
        ? {
            paletteInstanceId: windows.currentPaletteInstanceId,
            wakeupNonce: coordinator.getWakeupNonce(),
            initialQueryBuffer,
          }
        : null,
      activeWorkbenchSection,
      recallInvalidationSeq: recallController.getInvalidationSeq(),
      recallNotice: isWorkbenchSender ? recallController.getActiveNotice() : null,
      navigationSeq,
      wakeupNonce: coordinator.getWakeupNonce(),
      clockNowMs: testClockNowMs,
      metrics: coordinator.getMetrics(),
    };
  }

  function broadcastState() {
    syncEffectivePartitionSelection();
    for (const win of [windows.paletteWindow, windows.referenceWindow, windows.workbenchWindow]) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('xh:state', buildScopedBootstrapState(win.webContents, false));
      }
    }
  }

  /**
   * Transactional shortcut registration:
   * Registers the new accelerator FIRST before unregistering any previously working shortcut,
   * so a failed/invalid rebind preserves the previous working shortcut 100% intact!
   */
  function refreshTrayMenu() {
    if (!tray) return;
    const activeSummary = coordinator.getActiveReferenceSummary();
    const displayShortcut = shortcuts.active ?? `${storedPrefs.shortcut} · 未生效`;
    const menu = Menu.buildFromTemplate([
      {
        label: `唤起快捷搜索浮窗 (${displayShortcut})`,
        click: () => {
          const entryTs = nowMs();
          coordinator.summonPalette('tray_menu', entryTs);
        },
      },
      {
        label: '打开 X-Helper 桌面工作台',
        click: () => {
          navigationSeq++;
          activeWorkbenchSection = 'library';
          coordinator.openWorkbench();
        },
      },
      {
        label: activeSummary
          ? `显示当前置顶参考卡 (@${activeSummary.sourceDisplayHandle})`
          : '当前无置顶参考卡',
        enabled: !!activeSummary,
        click: () => {
          const refWin = windows.referenceWindow;
          if (refWin && !refWin.isDestroyed()) {
            refWin.showInactive();
          } else {
            const activeCard = coordinator.getActiveReferenceCard();
            if (activeCard) coordinator.pinReferenceCard(activeCard);
          }
        },
      },
      ...pairingMenu(
        () => localCore,
        () => {
          if (!isQuittingApp) {
            void refreshCoreLibrarySnapshot()
              .then(() => recallController.notifyAuthorityChanged())
              .then(broadcastState);
          }
        },
      ),
      {
        label: '快捷键与偏好设置…',
        click: () => {
          navigationSeq++;
          activeWorkbenchSection = 'settings';
          coordinator.openWorkbench();
        },
      },
      { type: 'separator' },
      {
        label: '彻底退出 X-Helper（暂停网页共享收藏/足迹与全局浮窗）',
        click: () => {
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
  }

  function registerSecureIpcHandlers() {
    const handle = createRegistrar(localHtmlPath, () => ({
      palette: windows.paletteWindow, reference: windows.referenceWindow, workbench: windows.workbenchWindow,
    }));

    function isFromPalette(event: Electron.IpcMainInvokeEvent): boolean {
      return (
        !!windows.paletteWindow &&
        !windows.paletteWindow.isDestroyed() &&
        event.sender === windows.paletteWindow.webContents
      );
    }

    handle('xh:searchPartition', (_event, raw) => {
      if (!localCore?.isReady() || coreUnavailable) throw new Error('CORE_UNAVAILABLE');
      const { partitionId, querySeq, query, scope, bookmarkFilter } = raw as {
        partitionId: string;
        querySeq: number;
        query: string;
        scope?: SearchScope;
        bookmarkFilter?: SearchBookmarkFilter;
      };
      const core = localCore;
      return searchLibrary({ partitionId, querySeq, query, scope, bookmarkFilter, nowMs: testClockNowMs },
        () => getEffectiveSelectedPartitionId(), input => core.searchPartition(input));
    });

    handle('xh:getBookmarkLiveInsights', (_event, raw) => {
      const { partitionId, querySeq } = raw as DesktopInsightsQueryInput;
      return queryDesktopBookmarkInsights(
        { partitionId, querySeq },
        {
          isCoreAvailable: () => Boolean(localCore?.isReady() && !coreUnavailable),
          getSelectedPartitionId: () => getEffectiveSelectedPartitionId(),
          getPartitionRevision: id =>
            localCore?.isReady() && !coreUnavailable ? localCore.getPartitionRevision(id) : -1,
          getDesktopRevision: () => revision,
          getNowMs: () => getWallClockNowMs(),
          getTimeZone: () => getHostTimeZone(),
          getAuthorityState: id => {
            if (!localCore?.isReady() || coreUnavailable) {
              return Promise.reject(new Error('CORE_UNAVAILABLE'));
            }
            return localCore.getAuthorityState(id);
          },
          queryCoreInsights: req => {
            if (!localCore?.isReady() || coreUnavailable) {
              return Promise.resolve({
                ok: false,
                code: 'CORE_UNAVAILABLE',
                error: '本地数据服务不可用，暂时无法读取或修改统计',
              });
            }
            return localCore.queryBookmarkLiveInsights(req);
          },
        },
      );
    });

    handle('xh:listRecallPartitions', () => {
      return recallController.listPartitions();
    });

    handle('xh:runRecall', (_event, raw) => {
      if (!isRecallRequest(raw)) {
        throw new Error('INVALID_ARGUMENT');
      }
      return recallController.runFromWorkbench(raw);
    });

    handle('xh:grantRecallManagement', (_event, partitionId: unknown) => {
      return typeof partitionId === 'string'
        ? recallController.grantManagement(partitionId)
        : Promise.resolve(false);
    });

    handle('xh:requestRecallNotificationPermission', () => {
      return recallController.requestNotificationPermission();
    });

    handle('xh:clearRecallNotice', event => {
      recallController.clearNotice();
      broadcastState();
      return buildScopedBootstrapState(event.sender);
    });

    handle('xh:getBootstrapState', event => {
      return buildScopedBootstrapState(event.sender, true);
    });

    handle('xh:selectPartition', async (event, partitionId: unknown) => {
      if (partitionId !== null && !getEffectiveDesktopDataset().partitions.some(p => p.partitionId === partitionId)) {
        throw new Error('INVALID_PARTITION');
      }
      const nextId = typeof partitionId === 'string' ? partitionId : null;
      await writePrefs(() => ({
        selectedPartitionId: nextId,
      }));
      syncEffectivePartitionSelection();
      refreshTrayMenu();
      broadcastState();
      return buildScopedBootstrapState(event.sender);
    });

    handle('xh:setTheme', async (event, theme: unknown) => {
      const nextTheme = theme === 'dark' ? 'dark' : 'light';
      await writePrefs(() => ({
        theme: nextTheme,
      }));
      broadcastState();
      return buildScopedBootstrapState(event.sender);
    });

    handle('xh:setShortcut', async (event, shortcut: unknown): Promise<ShortcutUpdateResult> => {
      if (typeof shortcut !== 'string' || !shortcut.trim()) {
        return {
          ok: false,
          error: shortcuts.active
            ? `请输入有效快捷键（已保留原可用快捷键 ${shortcuts.active}）`
            : '请输入有效快捷键',
          activeShortcut: shortcuts.active,
          rolledBack: shortcuts.active !== null,
          state: buildScopedBootstrapState(event.sender),
        };
      }
      const trimmed = shortcut.trim();
      const res = shortcuts.bind(trimmed);
      if (res.ok && res.activeShortcut) {
        await writePrefs(() => ({
          shortcut: res.activeShortcut!,
        }));
      }
      refreshTrayMenu();
      broadcastState();
      return {
        ok: res.ok,
        error: res.error,
        activeShortcut: res.activeShortcut,
        rolledBack: res.rolledBack,
        state: buildScopedBootstrapState(event.sender),
      };
    });

    handle('xh:toggleSimulatedPairing', async event => {
      if (!demo) throw new Error('DEMO_DISABLED');
      await writePrefs(prefs => ({
        simulatedPairingState:
          prefs.simulatedPairingState === 'unpaired_sample'
            ? 'paired_simulated_idle'
            : 'unpaired_sample',
      }));
      broadcastState();
      return buildScopedBootstrapState(event.sender);
    });

    registerWindowHandlers(handle, coordinator, isFromPalette, buildScopedBootstrapState, nowMs, isTestMode);

    handle('xh:pinReferenceCard', (event, row: unknown) => {
      const finishOp = isFromPalette(event) ? coordinator.beginPaletteOperation() : null;
      try {
        if (!row || typeof row !== 'object' || !('postId' in row) || !('partitionId' in row)) {
          throw new Error('INVALID_ROW');
        }
        const typedRow = row as SearchResultRow;
        const dataset = getEffectiveDesktopDataset();
        coordinator.pinReferenceCard(prepareReference(typedRow, getEffectiveSelectedPartitionId(dataset.partitions),
          dataset.partitions));
        return buildScopedBootstrapState(event.sender);
      } finally {
        finishOp?.();
      }
    });

    handle('xh:deleteBookmark', async (_event, raw: unknown) => {
      if (!isDesktopBookmarkDelete(raw)) return { ok: false, error: '收藏删除参数无效' };
      if (!localCore?.isReady() || !coreLibrarySnapshot.hasSharedPartitions ||
          getEffectiveDesktopDataset().storageStatus !== 'ready' || raw.partitionId !== getEffectiveSelectedPartitionId()) {
        return { ok: false, error: '未连接当前共享资料库，收藏未删除' };
      }
      try {
        const result = await deleteBookmark({ ...raw, mutationId: 'desk_delete_' + randomUUID() },
          () => getEffectiveSelectedPartitionId(), localCore);
        if (!result.ok) return { ok: false, error: result.error };
        await refreshCoreLibrarySnapshot();
        broadcastState();
        return { ok: true };
      } catch {
        return { ok: false, error: '收藏删除结果待核对，请重新查看' };
      }
    });

    handle('xh:updateBookmarkStatus', async (event, rawParams: unknown) => {
      const finishOp = isFromPalette(event) ? coordinator.beginPaletteOperation() : null;
      try {
        if (!isDesktopBookmarkChange(rawParams)) {
          return { ok: false, error: '收藏状态参数无效', state: buildScopedBootstrapState(event.sender) };
        }
        if (rawParams.partitionId !== getEffectiveSelectedPartitionId() || coreUnavailable ||
            !localCore?.isReady() || !coreLibrarySnapshot.hasSharedPartitions) {
          return { ok: false, error: '未连接当前共享资料库，状态未更新', state: buildScopedBootstrapState(event.sender) };
        }
        const res = await updateStatus({
          ...rawParams,
          mutationId: `desk_${randomUUID()}`,
          requestCreatedAtMs: Date.now(),
        }, () => getEffectiveSelectedPartitionId(), localCore);
        if (!res.ok) {
          return { ok: false, error: res.error, state: buildScopedBootstrapState(event.sender) };
        }
        await refreshCoreLibrarySnapshot();
        broadcastState();
        return { ok: true, state: buildScopedBootstrapState(event.sender) };
      } catch {
        return { ok: false, error: '收藏状态待核对，请重新查看', state: buildScopedBootstrapState(event.sender) };
      } finally {
        finishOp?.();
      }
    });

    handle('xh:closeReferenceCard', (event, cardId: unknown) => {
      coordinator.closeReferenceCard(typeof cardId === 'string' ? cardId : undefined);
      return buildScopedBootstrapState(event.sender);
    });

    handle('xh:saveReferenceCard', async (event, rawInput: unknown) => {
      const { cardId, confirmCrossPartition, restoreToken } = (rawInput ?? {}) as {
        cardId?: string;
        confirmCrossPartition?: boolean;
        restoreToken?: string;
      };
      const core = localCore;
      const outcome = await refSession.saveActiveCard({
        cardId,
        confirmCrossPartition,
        restoreToken,
        getCurrentSelectedPartitionId: () => getEffectiveSelectedPartitionId(),
        createMutationId: () => `desk_ref_${randomUUID()}`,
        nowMs: testClockNowMs ?? Date.now(),
        isCoreReady: () => Boolean(core?.isReady() && !coreUnavailable),
        listPairings: () => (core ? core.listPairings() : Promise.resolve([])),
        persistToOriginPartition: req => saveReferenceToOriginPartition(req, core!),
        allowDemoSyntheticSave:
          getEffectiveDesktopDataset().storageStatus === 'unmigrated_sample'
            ? card => {
                syntheticBookmarkStatusOverrides.set(
                  `${card.sourcePartitionId}:${card.row.postId}`,
                  'unread',
                );
                return true;
              }
            : undefined,
      });
      if (!outcome.ok) {
        return {
          ok: false,
          ...(outcome.restoreToken ? { restoreToken: outcome.restoreToken } : {}),
          ...(outcome.requiresConfirm ? { requiresConfirm: true } : {}),
          ...(outcome.savedHandle ? { savedHandle: outcome.savedHandle } : {}),
          error: outcome.error,
          state: buildScopedBootstrapState(event.sender),
        };
      }
      if (localCore?.isReady()) {
        await refreshCoreLibrarySnapshot();
      }
      broadcastState();
      return {
        ok: true,
        savedHandle: outcome.savedHandle,
        state: buildScopedBootstrapState(event.sender),
      };
    });

    handle('xh:openWorkbenchSection', (_event, section: unknown) => {
      navigationSeq++;
      activeWorkbenchSection =
        section === 'settings' ? 'settings' : section === 'recall' ? 'recall' : 'library';
      coordinator.openWorkbench();
    });

  }

  const onPowerWakeup = () => {
    if (!isQuittingApp) {
      void recallController.notifySystemWakeup().then(() => {
        if (!isQuittingApp) {
          return recallNotifications.attachDeliveredHistory?.();
        }
        return undefined;
      });
    }
  };

  registerLifecycle(async () => {
    try { await ready(); }
    catch {
      isQuittingApp = true;
      recallController.dispose();
      await localCore?.stop().catch(() => {});
      localCore = null;
      app.quit();
    }
  }, async () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    isQuittingApp = true;
    app.removeListener?.('ready', onAppReadyLaunchInfo);
    powerMonitor.removeListener('resume', onPowerWakeup);
    powerMonitor.removeListener('unlock-screen', onPowerWakeup);
    recallController.dispose();
    refSession.clearAll();
    coordinator.wipeAllEphemeralOnQuit();
    shortcuts.release();
    const core = localCore;
    localCore = null;
    await core?.stop();
  });

  async function ready() {
    if (isMac) {
      app.dock?.hide();
    }
    powerMonitor.on('resume', onPowerWakeup);
    powerMonitor.on('unlock-screen', onPowerWakeup);

    storedPrefs = await loadDesktopPreferences(app.getPath('userData'));

    if (demo && !storedPrefs.selectedPartitionId) storedPrefs.selectedPartitionId = demo.PHASE1_SYNTHETIC_PARTITIONS[0]?.partitionId ?? null;
    if (!disableLocalCore) {
      const coreOptions: LocalCoreServiceOptions = {
        userDataDir: app.getPath('userData'),
        guiReady: () => app.isReady() && !isQuittingApp,
        openRefCard: async ctx => {
          const res = await refSession.openFromExtension(ctx);
          if (res.ok) {
            refreshTrayMenu();
          }
          return res;
        },
        approvePairing: async proposal => {
          if (isTestMode && process.env.XHELPER_USER_DATA_DIR && process.env.XHELPER_TEST_APPROVE_PAIRING === '1') return true;
          const { response } = await dialog.showMessageBox({
            type: 'question', title: 'X-Helper', message: '允许此浏览器配置访问本机资料？',
            detail: pairingDetail(proposal), buttons: ['拒绝', '确认配对'], cancelId: 0, defaultId: 0,
          });
          return response === 1;
        },
        approveRecallGrant: async proposal => {
          if (isTestMode && process.env.XHELPER_USER_DATA_DIR && process.env.XHELPER_TEST_APPROVE_PAIRING === '1') {
            return true;
          }
          const { response } = await dialog.showMessageBox({
            type: 'question',
            title: 'X-Helper',
            message: proposal.isReissue
              ? '重新核验并重发此浏览器配置的「那年今日」管理凭据？'
              : '允许此浏览器配置管理「那年今日」回顾设置与屏蔽内容？',
            detail: recallGrantDetail(proposal),
            buttons: ['拒绝', proposal.isReissue ? '确认重发' : '确认授权'],
            cancelId: 0,
            defaultId: 0,
          });
          return response === 1;
        },
        clock: () => testClockNowMs ?? Date.now(),
        timeZone: () => getHostTimeZone(),
        onUnavailable: () => {
          coreUnavailable = true;
          void recallController.notifyAuthorityChanged();
          broadcastState();
        },
        workerScriptPath: sqliteWorkerPath,
        onDataChanged: () => {
          if (refreshTimer) return;
          refreshTimer = setTimeout(() => {
            refreshTimer = undefined;
            if (!isQuittingApp) {
              void refreshCoreLibrarySnapshot()
                .then(() => recallController.notifyAuthorityChanged())
                .then(broadcastState);
            }
          }, 20);
        },
      };
      const core = new LocalCoreService(coreOptions);
      localCore = core;
      try {
        await core.start();
        await refreshCoreLibrarySnapshot();
        await recallController.start();
      } catch {
        // Keep the workbench available even when the data directory cannot be opened.
        coreUnavailable = true;
        localCore = null;
        await core.stop().catch(() => {});
      }
    }

    lastEffectivePartitionId = getEffectiveSelectedPartitionId();
    registerSecureIpcHandlers();
    shortcuts.bind(storedPrefs.shortcut);

    tray = new Tray(buildTrayIcon());
    tray.setToolTip('X-Helper · 桌面助手');
    refreshTrayMenu();

    // Pre-warm hidden PaletteWindow unless explicitly disabled for 0-renderer cold rebuild testing
    if (process.env.XHELPER_PREWARM_PALETTE_ON_START !== '0') {
      windows.prewarm();
    }
    coordinator.recordColdStartReady(nowMs());

    if (process.env.XHELPER_OPEN_WORKBENCH_ON_START !== '0') {
      coordinator.openWorkbench();
    }

    if (pendingLaunchNotificationToken && !isQuittingApp) {
      const launchToken = pendingLaunchNotificationToken;
      pendingLaunchNotificationToken = null;
      dispatchNotificationClick(launchToken);
    }
  }
}
