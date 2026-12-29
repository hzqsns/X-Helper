import type { DiagnosticSummary } from '../content/diagnostics';
import { handleOf } from '@xh/domain';
import type { LibraryReply, LibraryRequest, SaveRequest, SaveResult } from '../../messaging/registry';

export interface XPageContext {
  viewer: string;
  tabId: number;
}

export interface CurrentPostPreview {
  postId: string;
  authorHandle: string;
  text: string;
}

async function queryViewerFromTab(tabId: number): Promise<string | null> {
  try {
    const result: unknown = await chrome.tabs.sendMessage(tabId, { type: 'filter.viewer' }, { frameId: 0 });
    if (typeof result === 'string' && result.length > 0 && result === handleOf(result)) {
      return result;
    }
  } catch {
    /* Tab does not host X content script */
  }
  return null;
}

export async function resolveXContext(explicitTabId?: number, expectedViewer?: string): Promise<XPageContext> {
  if (explicitTabId !== undefined && Number.isSafeInteger(explicitTabId) && explicitTabId >= 0) {
    const viewer = await queryViewerFromTab(explicitTabId);
    if (viewer && (!expectedViewer || viewer === expectedViewer)) {
      return { viewer, tabId: explicitTabId };
    }
    throw new Error('Account unavailable');
  }

  const extPrefix = chrome.runtime.getURL('');
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.id !== undefined && !active.url?.startsWith(extPrefix)) {
    const viewer = await queryViewerFromTab(active.id);
    if (viewer && (!expectedViewer || viewer === expectedViewer)) {
      return { viewer, tabId: active.id };
    }
    throw new Error('Account unavailable');
  }

  // Fallback for standalone workbench tab: bind only when unambiguous in current window
  const windowTabs = await chrome.tabs.query({ currentWindow: true });
  const matches: XPageContext[] = [];
  for (const t of windowTabs) {
    if (t.id === undefined || t.url?.startsWith(extPrefix)) continue;
    const viewer = await queryViewerFromTab(t.id);
    if (viewer && (!expectedViewer || viewer === expectedViewer)) {
      matches.push({ viewer, tabId: t.id });
    }
  }
  if (matches.length === 1) {
    return matches[0]!;
  }
  throw new Error('Account unavailable');
}

export async function currentAccount(explicitTabId?: number): Promise<string> {
  const ctx = await resolveXContext(explicitTabId);
  return ctx.viewer;
}

export interface FeedVisibility {
  showing: boolean;
  count: number;
  manualCount?: number;
}

export async function controlVisibility(
  viewer: string,
  action: 'status' | 'show' | 'hide' | 'clearManual',
  explicitTabId?: number,
): Promise<FeedVisibility | null> {
  try {
    const ctx = await resolveXContext(explicitTabId, viewer);
    const result: unknown = await chrome.tabs.sendMessage(
      ctx.tabId,
      { type: 'filter.visibility', viewer, action },
      { frameId: 0 },
    );
    if (
      result &&
      typeof result === 'object' &&
      'showing' in result &&
      typeof result.showing === 'boolean' &&
      'count' in result &&
      typeof result.count === 'number' &&
      Number.isSafeInteger(result.count) &&
      result.count >= 0
    ) {
      const manualCount =
        'manualCount' in result &&
        typeof result.manualCount === 'number' &&
        Number.isSafeInteger(result.manualCount) &&
        result.manualCount > 0
          ? result.manualCount
          : undefined;
      return {
        showing: result.showing,
        count: result.count,
        ...(manualCount !== undefined ? { manualCount } : {}),
      };
    }
  } catch {
    // Tab may have navigated away or switched streams
  }
  return null;
}

export async function currentPostPreview(viewer: string, explicitTabId?: number): Promise<CurrentPostPreview | null> {
  try {
    const ctx = await resolveXContext(explicitTabId, viewer);
    const result: unknown = await chrome.tabs.sendMessage(
      ctx.tabId,
      { type: 'library.snapshot', viewer },
      { frameId: 0 },
    );
    if (
      result &&
      typeof result === 'object' &&
      'postId' in result &&
      typeof result.postId === 'string' &&
      'authorHandle' in result &&
      typeof result.authorHandle === 'string' &&
      'text' in result &&
      typeof result.text === 'string'
    ) {
      return { postId: result.postId, authorHandle: result.authorHandle, text: result.text };
    }
  } catch {
    // Not on a post detail page
  }
  return null;
}

export async function controlDiagnostics(
  action: 'status' | 'start' | 'stop',
  explicitTabId?: number,
  expectedViewer?: string,
): Promise<DiagnosticSummary | null> {
  try {
    const ctx = await resolveXContext(explicitTabId, expectedViewer);
    const result: unknown = await chrome.tabs.sendMessage(
      ctx.tabId,
      { type: 'diagnostics.control', action },
      { frameId: 0 },
    );
    if (result && typeof result === 'object' && 'status' in result) {
      return result as DiagnosticSummary;
    }
  } catch {
    /* Tab may not host content script */
  }
  return null;
}

export async function openExtensionWorkbench(params: {
  tabId?: number;
  viewer?: string;
  section?: 'library' | 'rules' | 'allowed' | 'settings';
}): Promise<void> {
  const qs = new URLSearchParams();
  if (params.tabId !== undefined) qs.set('tabId', String(params.tabId));
  if (params.viewer) qs.set('viewer', params.viewer);
  if (params.section) qs.set('section', params.section);
  const query = qs.toString();
  const url = chrome.runtime.getURL('workbench.html') + (query ? `?${query}` : '');
  await chrome.tabs.create({ url });
}

export function saveRules(request: SaveRequest): Promise<SaveResult> {
  return chrome.runtime.sendMessage(request);
}

export function libraryRequest(input: LibraryRequest): Promise<LibraryReply> {
  return chrome.runtime.sendMessage(input);
}
