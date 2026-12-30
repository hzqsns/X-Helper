import {
  isValidOptionalTabId,
  validLibraryMessage,
  validPatchPersonalMessage,
  type ProtectedFilterReason,
  type SaveRequest,
} from './registry';
import { assembleLibrary } from '../main/composition/library';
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
  let library: ReturnType<typeof assembleLibrary> | undefined;
  const readStorage = async (key: string) => (await chrome.storage.local.get(key))[key];
  const writeStorage = (key: string, value: unknown) => chrome.storage.local.set({ [key]: value });

  chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
    if (sender.id !== chrome.runtime.id || (sender.frameId ?? 0) !== 0) {
      return;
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
          let protectedReason: ProtectedFilterReason = null;
          if (message.op === 'add_block' || message.op === 'add_allow') {
            const check = (await chrome.tabs.sendMessage(
              tabId,
              {
                type: 'filter.verifyPostContext',
                viewer: message.viewer,
                postId: message.postId,
                handle: message.handle,
              },
              { frameId: 0 },
            )) as VerifiedPostContextReply | null;
            if (!check?.ok) {
              reply({
                ok: false,
                code: 'STALE_CONTEXT',
                error: '当前账号或原帖上下文已变化，未修改名单。',
              });
              return;
            }
            protectedReason = check.protectedReason ?? null;
          } else {
            const liveViewer: unknown = await chrome.tabs.sendMessage(
              tabId,
              { type: 'filter.viewer' },
              { frameId: 0 },
            );
            if (liveViewer !== message.viewer) {
              reply({
                ok: false,
                code: 'STALE_CONTEXT',
                error: '当前登录账号已切换，未执行撤销。',
              });
              return;
            }
          }
          const res = await patchPersonalSettings(message, readStorage, writeStorage, protectedReason);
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

    if (!isTrustedExtensionUiUrl(sender.url, page => chrome.runtime.getURL(page))) {
      return;
    }
    if (message && typeof message === 'object' && 'type' in message && message.type === 'library') {
      if (!validLibraryMessage(message)) {
        reply({ ok: false, message: '请求参数无效' });
        return;
      }
      library ??= assembleLibrary();
      void library(message).then(reply);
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
      const res = await saveSettings(message, writeStorage, readStorage);
      reply(res);
    })();
    return true;
  });
}
