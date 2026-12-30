import type { PatchPersonalRequest, PatchPersonalResult } from '../../messaging/registry';

function isTrustedExtensionPage(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  for (const page of ['popup.html', 'workbench.html']) {
    const exact = chrome.runtime.getURL(page);
    if (rawUrl === exact || rawUrl.startsWith(exact + '?') || rawUrl.startsWith(exact + '#')) {
      return true;
    }
  }
  return false;
}

export function patchPersonalRule(input: Omit<PatchPersonalRequest, 'type'>): Promise<PatchPersonalResult> {
  return chrome.runtime.sendMessage({ type: 'filter.patchPersonal', ...input });
}

export function listenToFeed(
  onChange: (changes: Record<string, unknown>, area: string) => void,
  receive: (message: unknown, reply: (value: unknown) => void) => void,
) {
  const onMessage = (message: unknown, sender: chrome.runtime.MessageSender, reply: (value: unknown) => void) => {
    if (
      sender.id === chrome.runtime.id &&
      ((isTrustedExtensionPage(sender.url) && (sender.frameId ?? 0) === 0) ||
        (!sender.tab && (!sender.url || sender.url === chrome.runtime.getURL('background.js'))))
    ) {
      receive(message, reply);
    }
  };
  chrome.storage.onChanged.addListener(onChange);
  chrome.runtime.onMessage.addListener(onMessage);
  return () => {
    chrome.storage.onChanged.removeListener(onChange);
    chrome.runtime.onMessage.removeListener(onMessage);
  };
}
