import { filterKey, handleOf } from '@xh/domain/filtering';
import { isBound, loadFilter, projectFilter, storeFilter } from '../main/core/filter-storage';
import {
  INSIGHTS_WATCH_PORT_NAME,
  LIBRARY_WATCH_PORT_NAME,
  isValidOptionalTabId,
  validInsightsBookmarkRatesMessage,
  validInsightsListPartitionsMessage,
  validLibraryMessage,
  validPatchPersonalMessage,
  validSendRefCardMessage,
  type ProtectedFilterReason,
  type SaveRequest,
} from './registry';
import { assembleExtensionRuntime } from '../main/composition/library';
import { activeTab } from '../main/core/active-tab';
import { patchPersonalSettings, saveSettings } from '../main/business/filtering/settings';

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

export function registerMessages() {
  let runtime: ReturnType<typeof assembleExtensionRuntime> | undefined;

  chrome.runtime.onConnect?.addListener(port => {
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
      runtime ??= assembleExtensionRuntime();
      runtime.attachInsightsWatchPort(port);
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
    runtime ??= assembleExtensionRuntime();
    runtime.attachWatchPort(port);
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

    if (message && typeof message === 'object' && 'type' in message && message.type === 'ref.sendToDesktop') {
      if (!isTrustedXTopFrameSender(sender)) {
        return;
      }
      if (!validSendRefCardMessage(message)) {
        reply({ ok: false, code: 'INVALID_INPUT', error: '参考卡请求参数无效，未发送' });
        return;
      }
      runtime ??= assembleExtensionRuntime();
      const { type: _ignored, ...rest } = message;
      void _ignored;
      void runtime.sendRefCard(sender.tab.id, rest).then(reply);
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
      (message.type === 'insights.listPartitions' || message.type === 'insights.readBookmarkRates')
    ) {
      const trustedWorkbenchTopFrame = isTrustedWorkbenchTopFrameSender(
        sender,
        chrome.runtime.id,
        page => chrome.runtime.getURL(page),
      );
      if (!trustedWorkbenchTopFrame) {
        if (trustedUi) {
          reply({ ok: false, code: 'FORBIDDEN', message: '仅扩展独立工作台可访问使用洞察' });
        }
        return;
      }
      if (message.type === 'insights.listPartitions') {
        if (!validInsightsListPartitionsMessage(message)) {
          reply({ ok: false, code: 'INVALID_INPUT', message: '请求参数无效' });
          return;
        }
        runtime ??= assembleExtensionRuntime();
        void runtime.insights.listPartitions(message).then(reply);
        return true;
      }
      if (!validInsightsBookmarkRatesMessage(message)) {
        reply({ ok: false, code: 'INVALID_INPUT', message: '请求参数无效' });
        return;
      }
      runtime ??= assembleExtensionRuntime();
      void runtime.insights.readBookmarkRates(message).then(reply);
      return true;
    }

    if (!trustedUi) {
      return;
    }
    if (message && typeof message === 'object' && 'type' in message && message.type === 'library') {
      if (!validLibraryMessage(message)) {
        reply({ ok: false, message: '请求参数无效' });
        return;
      }
      runtime ??= assembleExtensionRuntime();
      void runtime.library(message).then(reply);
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
