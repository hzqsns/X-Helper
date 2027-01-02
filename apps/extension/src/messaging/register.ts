import { filterKey, handleOf } from '@xh/domain/filtering';
import { isBound, loadFilter, projectFilter, storeFilter } from '../main/core/filter-storage';
import {
  INSIGHTS_WATCH_PORT_NAME,
  LIBRARY_WATCH_PORT_NAME,
  PASSIVE_WATCH_PORT_NAME,
  RECALL_WATCH_PORT_NAME,
  isValidOptionalTabId,
  validInsightsBookmarkRatesMessage,
  validInsightsHistoryMessage,
  validInsightsListPartitionsMessage,
  validLibraryMessage,
  isReadingAction,
  validPassivePermissionMessage,
  validPassiveTimelineMessage,
  validPatchPersonalMessage,
  validRecallGrantMessage,
  validRecallPartitionsMessage,
  validRecallPermissionStateMessage,
  validRecallRunMessage,
  validRecallWakeMessage,
  validSendRefCardMessage,
  type ProtectedFilterReason,
  type SaveRequest,
  localHistoryAvailable,
} from './registry';
import { assembleExtensionRuntime } from '../main/composition/library';
import { activeTab } from '../main/core/active-tab';
import { RECALL_ALARM_NAME, isRecallNotificationId } from '../main/core/recall-delivery';
import { patchPersonalSettings, saveSettings } from '../main/business/filtering/settings';


export interface RegisterMessagesOptions {
  readonly historyExperimentEnabled?: boolean;
}

export function isTrustedExtensionUiUrl(
  rawUrl: string | undefined,
  resolvePageUrl: (page: string) => string,
): boolean {
  if (!rawUrl) return false;
  for (const page of ['popup.html', 'workbench.html']) {
    const exact = resolvePageUrl(page);
    if (rawUrl === exact || rawUrl.startsWith(exact + '?') || rawUrl.startsWith(exact + '#')) {
      return true;
    }
  }
  return false;
}

export function isTrustedWorkbenchUrl(
  rawUrl: string | undefined,
  resolvePageUrl: (page: string) => string,
): boolean {
  if (!rawUrl) return false;
  const exact = resolvePageUrl('workbench.html');
  return rawUrl === exact || rawUrl.startsWith(exact + '?') || rawUrl.startsWith(exact + '#');
}

export function isTrustedWorkbenchTopFrameSender(
  sender: { id?: string; frameId?: number; url?: string } | undefined,
  expectedExtensionId: string | undefined,
  resolvePageUrl: (page: string) => string,
): boolean {
  if (!sender || !expectedExtensionId || sender.id !== expectedExtensionId) {
    return false;
  }
  if (typeof sender.frameId !== 'number' || sender.frameId !== 0) {
    return false;
  }
  return isTrustedWorkbenchUrl(sender.url, resolvePageUrl);
}

export function isTrustedXTopFrameSender(sender: {
  frameId?: number;
  url?: string;
  tab?: { id?: number };
}): sender is { frameId?: number; url: string; tab: { id: number } } {
  const tabId = sender.tab?.id;
  if ((sender.frameId ?? 0) !== 0 || typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0) {
    return false;
  }
  if (!sender.url) return false;
  try {
    return new URL(sender.url).origin === 'https://x.com';
  } catch {
    return false;
  }
}

interface VerifiedPostContextReply {
  ok: boolean;
  protectedReason?: ProtectedFilterReason;
}

export function registerMessages(
  runtimeFactory: () => ReturnType<typeof assembleExtensionRuntime> = assembleExtensionRuntime,
  options?: RegisterMessagesOptions,
) {
  const isHistoryEnabled = localHistoryAvailable && (options?.historyExperimentEnabled ?? true);
  let runtime: ReturnType<typeof assembleExtensionRuntime> | undefined;
  let notificationClickBound = false;
  let notificationLevelBound = false;

  const getRuntime = () => {
    runtime ??= runtimeFactory();
    return runtime;
  };

  const ensureNotificationListeners = () => {
    if (
      !notificationClickBound &&
      typeof chrome !== 'undefined' &&
      typeof chrome.notifications?.onClicked?.addListener === 'function'
    ) {
      notificationClickBound = true;
      chrome.notifications.onClicked.addListener(notificationId => {
        if (isRecallNotificationId(notificationId)) {
          void getRuntime().delivery.handleNotificationClick(notificationId);
        }
      });
    }
    if (
      !notificationLevelBound &&
      typeof chrome !== 'undefined' &&
      typeof chrome.notifications?.onPermissionLevelChanged?.addListener === 'function'
    ) {
      notificationLevelBound = true;
      chrome.notifications.onPermissionLevelChanged.addListener(level => {
        if (level === 'granted') {
          getRuntime().notifyRecallChanged();
        } else {
          void getRuntime().delivery.checkDueAndSync('permission_revoked');
        }
      });
    }
  };

  // Synchronous MV3 Service Worker top-level lifecycle registrations (`ext.md` & `DATA-AND-CONTRACTS.md §4.2.2`)
  ensureNotificationListeners();

  chrome.runtime.onStartup?.addListener(() => {
    void getRuntime().delivery.checkDueAndSync('startup');
  });

  chrome.runtime.onInstalled?.addListener(() => {
    void getRuntime().delivery.checkDueAndSync('installed');
  });

  chrome.alarms?.onAlarm?.addListener(alarm => {
    if (alarm?.name === RECALL_ALARM_NAME) {
      void getRuntime().delivery.checkDueAndSync('alarm');
    }
  });

  chrome.permissions?.onAdded?.addListener(perms => {
    ensureNotificationListeners();
    if (perms?.permissions?.includes('notifications')) {
      getRuntime().notifyRecallChanged();
    }
  });

  chrome.permissions?.onRemoved?.addListener(perms => {
    if (perms?.permissions?.includes('notifications')) {
      void getRuntime().delivery.checkDueAndSync('permission_revoked');
    }
  });

  chrome.runtime.onConnect?.addListener(port => {
    if (port.name === PASSIVE_WATCH_PORT_NAME) {
      if (!port.sender || port.sender.id !== chrome.runtime.id || port.sender.frameId !== 0 ||
          !isTrustedXTopFrameSender(port.sender)) {
        port.disconnect();
        return;
      }
      // Invalidation only. No delivery wakeup, query results or settings on this port.
      getRuntime().attachRecallWatchPort(port, false);
      return;
    }
    if (port.name === RECALL_WATCH_PORT_NAME) {
      if (
        !isTrustedWorkbenchTopFrameSender(
          port.sender,
          chrome.runtime.id,
          page => chrome.runtime.getURL(page),
        )
      ) {
        port.disconnect();
        return;
      }
      getRuntime().attachRecallWatchPort(port);
      return;
    }
    if (port.name === INSIGHTS_WATCH_PORT_NAME) {
      if (
        !isTrustedWorkbenchTopFrameSender(
          port.sender,
          chrome.runtime.id,
          page => chrome.runtime.getURL(page),
        )
      ) {
        port.disconnect();
        return;
      }
      getRuntime().attachInsightsWatchPort(port);
      return;
    }
    if (
      port.name !== LIBRARY_WATCH_PORT_NAME ||
      port.sender?.id !== chrome.runtime.id ||
      (port.sender?.frameId ?? 0) !== 0 ||
      !isTrustedExtensionUiUrl(port.sender?.url, page => chrome.runtime.getURL(page))
    ) {
      port.disconnect();
      return;
    }
    getRuntime().attachWatchPort(port);
  });

  chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
    if (sender.id !== chrome.runtime.id || (sender.frameId ?? 0) !== 0) {
      return;
    }

    const trustedUi = isTrustedExtensionUiUrl(sender.url, page => chrome.runtime.getURL(page));
    if (message && typeof message === 'object' && 'type' in message && message.type === 'filter.read') {
      if (!trustedUi && !isTrustedXTopFrameSender(sender)) return;
      if (!('viewer' in message) || typeof message.viewer !== 'string' || message.viewer !== handleOf(message.viewer)) return;
      const tabId = trustedUi ? ('sourceTabId' in message ? message.sourceTabId : undefined) : sender.tab?.id;
      if (tabId === undefined || !isValidOptionalTabId(tabId)) return;
      const key = filterKey(message.viewer);
      void activeTab(message.viewer, tabId).then(() => loadFilter(key))
        .then(value => value ? projectFilter(key, value) : { enabled: false, blocked: [], allowed: [] })
        .then(reply, () => reply(null));
      return true;
    }

    if (validPassivePermissionMessage(message)) {
      if (sender.frameId !== 0 || !isTrustedXTopFrameSender(sender)) return;
      void getRuntime().recall.readPassivePermission(sender.tab.id, message.viewer)
        .then(reply, () => reply(null));
      return true;
    }

    if (message && typeof message === 'object' && 'type' in message && message.type === 'xh:passiveTimeline') {
      if (sender.frameId !== 0 || !isTrustedXTopFrameSender(sender)) {
        return;
      }
      if (!validPassiveTimelineMessage(message)) {
        reply({ ok: false, accepted: 0 });
        return;
      }
      void getRuntime()
        .recall.ingestPassiveTimeline(sender.tab.id, message.posts)
        .then(
          out => reply({ ok: out.ok, accepted: out.accepted }),
          () => reply({ ok: false, accepted: 0 }),
        );
      return true;
    }

    if (
      message &&
      typeof message === 'object' &&
      'type' in message &&
      typeof message.type === 'string' &&
      message.type.startsWith('recall.')
    ) {
      const trustedWorkbenchTopFrame = isTrustedWorkbenchTopFrameSender(
        sender,
        chrome.runtime.id,
        page => chrome.runtime.getURL(page),
      );
      if (!trustedWorkbenchTopFrame) {
        if (trustedUi) {
          reply({ ok: false, error: 'FORBIDDEN' });
        }
        return;
      }
      ensureNotificationListeners();
      if (message.type === 'recall.permissionState') {
        if (!validRecallPermissionStateMessage(message)) {
          reply({ ok: false, deliveryEnabled: false, granted: false });
          return;
        }
        const rt = getRuntime();
        void rt.delivery
          .hasEffectiveNotificationPermission()
          .then(
            granted =>
              reply({
                ok: true,
                deliveryEnabled: rt.delivery.isReleaseEnabled(),
                granted,
              }),
            () => reply({ ok: false, deliveryEnabled: false, granted: false }),
          );
        return true;
      }
      if (message.type === 'recall.partitions') {
        if (!validRecallPartitionsMessage(message)) {
          reply({ ok: false, error: 'INVALID_INPUT' });
          return;
        }
        void getRuntime()
          .recall.listPartitions()
          .then(
            partitions => reply({ ok: true, partitions }),
            () => reply({ ok: false, error: 'STORAGE_ERROR' }),
          );
        return true;
      }
      if (message.type === 'recall.run') {
        if (!validRecallRunMessage(message)) {
          reply({ ok: false, error: 'INVALID_INPUT' });
          return;
        }
        void getRuntime()
          .recall.runWorkbenchCommand(message.request)
          .then(reply, () => reply({ ok: false, error: 'STORAGE_ERROR' }));
        return true;
      }
      if (message.type === 'recall.grant') {
        if (!validRecallGrantMessage(message)) {
          reply({ ok: false, granted: false, error: 'INVALID_INPUT' });
          return;
        }
        void getRuntime()
          .recall.grantRecallManagement(message.partitionId)
          .then(
            granted => reply({ ok: granted, granted }),
            () => reply({ ok: false, granted: false, error: 'CORE_UNAVAILABLE' }),
          );
        return true;
      }
      if (message.type === 'recall.wake') {
        if (!validRecallWakeMessage(message)) {
          reply({ ok: false });
          return;
        }
        void getRuntime()
          .delivery.checkDueAndSync('wakeup')
          .then(
            () => reply({ ok: true }),
            () => reply({ ok: false }),
          );
        return true;
      }
      reply({ ok: false, error: 'INVALID_OP' });
      return;
    }

    if (message && typeof message === 'object' && 'type' in message && message.type === 'ref.sendToDesktop') {
      if (!isTrustedXTopFrameSender(sender)) {
        return;
      }
      if (!validSendRefCardMessage(message)) {
        reply({ ok: false, code: 'INVALID_INPUT', error: '参考卡请求参数无效，未发送' });
        return;
      }
      const { type: _ignored, ...rest } = message;
      void _ignored;
      void getRuntime().sendRefCard(sender.tab.id, rest).then(reply);
      return true;
    }

    if (message && typeof message === 'object' && 'type' in message && message.type === 'filter.patchPersonal') {
      if (!isTrustedXTopFrameSender(sender)) {
        return;
      }
      if (!validPatchPersonalMessage(message)) {
        reply({ ok: false, code: 'INVALID_INPUT', error: '请求参数无效。' });
        return;
      }
      const tabId = sender.tab.id;
      void (async () => {
        try {
          const key = filterKey(message.viewer);
          const mute = message.op === 'add_mute' || message.op === 'remove_mute';
          const verify = async (): Promise<ProtectedFilterReason> => {
            if (message.op === 'add_block' || message.op === 'add_allow' || mute) {
              const check = (await chrome.tabs.sendMessage(tabId, {
                type: 'filter.verifyPostContext', viewer: message.viewer, postId: message.postId,
                handle: message.handle, mute,
              }, { frameId: 0 })) as VerifiedPostContextReply | null;
              if (!check?.ok || check.protectedReason === undefined ||
                  (mute && check.protectedReason === 'not_for_you')) throw Error('STALE_CONTEXT');
              return check.protectedReason;
            }
            await activeTab(message.viewer, tabId);
            return null;
          };
          const reason = await verify();
          const res = await patchPersonalSettings(message, loadFilter, async (k, next, current) => {
            if (mute && current.mutePartitionId && !(await isBound(k, current.mutePartitionId))) {
              throw Error('LOCKED');
            }
            if (await verify().catch(() => 'stale') !== reason) throw Error('STALE_CONTEXT');
            await storeFilter(k, next, message.op === 'add_mute', current);
          }, reason);
          if (res.ok) res.settings = await projectFilter(key, res.settings);
          reply(res);
        } catch {
          reply({
            ok: false,
            code: 'STALE_CONTEXT',
            error: '无法确认当前页面状态，请刷新后重试。',
          });
        }
      })();
      return true;
    }

    if (
      message &&
      typeof message === 'object' &&
      'type' in message &&
      typeof message.type === 'string' &&
      message.type.startsWith('insights.')
    ) {
      const isLegacyPreviewOp =
        message.type === 'insights.listPartitions' ||
        message.type === 'insights.readBookmarkRates';
      const trustedWorkbenchTopFrame = isTrustedWorkbenchTopFrameSender(
        sender,
        chrome.runtime.id,
        page => chrome.runtime.getURL(page),
      );
      if (!trustedWorkbenchTopFrame) {
        if (trustedUi) {
          reply(
            isLegacyPreviewOp
              ? { ok: false, code: 'FORBIDDEN', message: '仅扩展独立工作台可访问使用洞察' }
              : { ok: false, code: 'FORBIDDEN' },
          );
        }
        return;
      }
      if (message.type === 'insights.listPartitions') {
        if (!validInsightsListPartitionsMessage(message)) {
          reply({ ok: false, code: 'INVALID_INPUT', message: '请求参数无效' });
          return;
        }
        void getRuntime().insights.listPartitions(message).then(reply);
        return true;
      }
      if (message.type === 'insights.readBookmarkRates') {
        if (!validInsightsBookmarkRatesMessage(message)) {
          reply({ ok: false, code: 'INVALID_INPUT', message: '请求参数无效' });
          return;
        }
        void getRuntime().insights.readBookmarkRates(message).then(reply);
        return true;
      }
      if (message.type === 'insights.history') {
        if (!isHistoryEnabled) {
          reply({ ok: false, code: 'UNAVAILABLE' });
          return;
        }
        if (!validInsightsHistoryMessage(message)) {
          reply({ ok: false, code: 'INVALID_INPUT' });
          return;
        }
        void getRuntime()
          .insights.runHistory(message)
          .then(reply, () => reply({ ok: false, code: 'STORAGE_ERROR' }));
        return true;
      }
      reply({ ok: false, code: 'INVALID_INPUT' });
      return;
    }

    if (!trustedUi) {
      return;
    }
    if (message && typeof message === 'object' && 'type' in message && message.type === 'library') {
      if (!validLibraryMessage(message)) {
        reply({ ok: false, message: '请求参数无效' });
        return;
      }
      if (isReadingAction(message.action) && (!isHistoryEnabled ||
          !isTrustedWorkbenchTopFrameSender(sender, chrome.runtime.id, page => chrome.runtime.getURL(page)))) {
        reply({ ok: false, message: '请在工作台管理收藏' });
        return;
      }
      void getRuntime().library(message).then(reply);
      return true;
    }
    const candidate = message as Partial<SaveRequest> | null;
    const targetViewer = candidate?.viewer;
    const targetTabId = candidate?.sourceTabId;
    if (!isValidOptionalTabId(targetTabId) || typeof targetViewer !== 'string') {
      reply({ ok: false, error: '无法确认账号或设置。' });
      return;
    }
    void (async () => {
      try {
        await activeTab(targetViewer, targetTabId);
      } catch {
        reply({ ok: false, error: '账号已变更或原标签页已关闭，请刷新后重试。' });
        return;
      }
      const res = await saveSettings(message, async (key, next) => {
        await activeTab(targetViewer, targetTabId);
        await storeFilter(key, next, candidate?.activateMutePartition === true);
      }, loadFilter);
      if (res.ok) {
        try {
          res.settings = await projectFilter(filterKey(targetViewer), res.settings);
        } catch {
          reply({ ok: false, error: '设置已写入，无法核对会话，请刷新后检查。' });
          return;
        }
      }
      reply(res);
    })();
    return true;
  });
}
