import { isValidRecallAccountId } from '@xh/contracts';
import type { BookmarkUpsertInput } from '@xh/contracts';

async function verifyViewerOnTab(tabId: number, viewer: string): Promise<boolean> {
  try {
    return viewer === await chrome.tabs.sendMessage(tabId, { type: 'filter.viewer' }, { frameId: 0 });
  } catch {
    return false;
  }
}

export async function activeTab(viewer: string, sourceTabId?: number): Promise<number> {
  if (sourceTabId !== undefined) {
    if (!Number.isSafeInteger(sourceTabId) || sourceTabId < 0 || !(await verifyViewerOnTab(sourceTabId, viewer))) {
      throw Error('STALE_CONTEXT');
    }
    return sourceTabId;
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const extPrefix = chrome.runtime.getURL('');
  if (tab?.id !== undefined && !tab.url?.startsWith(extPrefix)) {
    if (await verifyViewerOnTab(tab.id, viewer)) return tab.id;
    throw Error('STALE_CONTEXT');
  }

  // Standalone workbench tab is active: accept ONLY if there is an unambiguous matching X tab in the current window
  const windowTabs = await chrome.tabs.query({ currentWindow: true });
  const matchedIds: number[] = [];
  for (const candidate of windowTabs) {
    if (candidate.id === undefined || candidate.url?.startsWith(extPrefix)) continue;
    if (await verifyViewerOnTab(candidate.id, viewer)) {
      matchedIds.push(candidate.id);
    }
  }
  if (matchedIds.length !== 1) {
    throw Error('STALE_CONTEXT');
  }
  return matchedIds[0]!;
}

export async function activePost(viewer: string, sourceTabId?: number, expectedPostId?: string) {
  const id = await activeTab(viewer, sourceTabId);
  const read = () => chrome.tabs.sendMessage(id, { type: 'library.snapshot', viewer }, { frameId: 0 });
  const initial: BookmarkUpsertInput['post'] | null = await read();
  if (!initial || await activeTab(viewer, sourceTabId) !== id) throw Error('STALE_CONTEXT');
  const current: BookmarkUpsertInput['post'] | null = await read();
  if (initial.postId !== current?.postId || initial.authorHandle !== current.authorHandle) throw Error('STALE_CONTEXT');
  if (expectedPostId !== undefined && current.postId !== expectedPostId) throw Error('STALE_CONTEXT');
  return current;
}

declare const __XH_TEST__: boolean;

// Only the isolated acceptance build requests this evidence. Never cache the
// answer across saves, workbench commands or service worker lifetimes.
export async function verifiedInsightsAccountId(viewer: string, tabId: number): Promise<string | null> {
  if (typeof __XH_TEST__ === 'undefined' || !__XH_TEST__) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    // Chrome may withhold tab.url without the tabs permission. In that case
    // the top-frame content script verifies its own origin before responding.
    if ((tab.url && new URL(tab.url).origin !== 'https://x.com') || tab.pendingUrl) return null;
    const accountId: unknown = await chrome.tabs.sendMessage(
      tabId, { type: 'insights.verifyOwner', viewer }, { frameId: 0 },
    );
    return typeof accountId === 'string' && isValidRecallAccountId(accountId) ? accountId : null;
  } catch {
    return null;
  }
}
