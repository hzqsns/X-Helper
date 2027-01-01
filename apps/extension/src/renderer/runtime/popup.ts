import type { DiagnosticSummary } from '../content/diagnostics';
import { handleOf, type HistoryReply } from '@xh/domain';
import {
  INSIGHTS_IDB_BROADCAST_CHANNEL,
  INSIGHTS_WATCH_PORT_NAME,
  LIBRARY_WATCH_PORT_NAME,
  normalizeHistoryWireReply,
  validInsightsHistoryMessage,
  type InsightsBookmarkRatesReply,
  type InsightsBookmarkRatesRequest,
  type InsightsHistoryRequest,
  type InsightsListPartitionsReply,
  type InsightsListPartitionsRequest,
  type LibraryReply,
  type LibraryRequest,
  type LibraryWatchClientMessage,
  type LibraryWatchServerEvent,
  type SaveRequest,
  type SaveResult,
} from '../../messaging/registry';

declare const __XH_TEST__: boolean;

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
  unknown?: number;
  protectedHits?: number;
}

export async function controlVisibility(
  viewer: string,
  action: 'status' | 'show' | 'hide' | 'clearManual',
  explicitTabId?: number,
  expectedRevision?: string,
): Promise<FeedVisibility | null> {
  try {
    const ctx = await resolveXContext(explicitTabId, viewer);
    const requestStatus = (): Promise<unknown> => chrome.tabs.sendMessage(
      ctx.tabId,
      { type: 'filter.visibility', viewer, action, expectedRevision },
      { frameId: 0 },
    );
    // The local storage event can race a successful save. Never present counts
    // computed against the previous revision or replay a mutating action.
    let result = await requestStatus();
    if (action === 'status' && expectedRevision) {
      for (const ms of [16, 32, 64, 128]) {
        if (!result || typeof result !== 'object' || !('pending' in result) || result.pending !== true) break;
        await new Promise(resolve => setTimeout(resolve, ms));
        result = await requestStatus();
      }
    }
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
        ...('unknown' in result && typeof result.unknown === 'number' && result.unknown > 0 ? { unknown: result.unknown } : {}),
        ...('protectedHits' in result && typeof result.protectedHits === 'number' && result.protectedHits > 0
          ? { protectedHits: result.protectedHits } : {}),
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
  section?: 'library' | 'recall' | 'timeline' | 'insights' | 'rules' | 'allowed' | 'settings';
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

export function listInsightsPartitions(
  input: InsightsListPartitionsRequest,
): Promise<InsightsListPartitionsReply> {
  return chrome.runtime.sendMessage(input);
}

export function readBookmarkInsights(
  input: InsightsBookmarkRatesRequest,
): Promise<InsightsBookmarkRatesReply> {
  return chrome.runtime.sendMessage(input);
}

export function runInsightsHistoryRequest(
  input: InsightsHistoryRequest,
  options?: { readonly historyExperimentEnabled?: boolean },
): Promise<HistoryReply> {
  if (typeof __XH_TEST__ === 'undefined' || !__XH_TEST__ || options?.historyExperimentEnabled === false) {
    return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
  }
  if (!validInsightsHistoryMessage(input)) {
    return Promise.resolve({ ok: false, code: 'INVALID_INPUT' });
  }
  return chrome.runtime.sendMessage(input).then(
    (raw: unknown): HistoryReply => normalizeHistoryWireReply(raw, input.command),
    (): HistoryReply => ({ ok: false, code: 'UNAVAILABLE' }),
  );
}

/**
 * Subscribes strictly to intra-extension local changes (BroadcastChannel on IDB writes + local
 * background port) so cross-window migrations immediately clear & recheck without polling Native Host.
 */
export function subscribeInsightsLocalChanges(onChanged: () => void): () => void {
  let closed = false;
  let channel: BroadcastChannel | null = null;
  let port: chrome.runtime.Port | null = null;

  const emit = () => {
    if (!closed) {
      onChanged();
    }
  };

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(INSIGHTS_IDB_BROADCAST_CHANNEL);
      channel.onmessage = () => emit();
    } catch {
      channel = null;
    }
  }

  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.connect === 'function') {
    try {
      port = chrome.runtime.connect({ name: INSIGHTS_WATCH_PORT_NAME });
      port.onMessage.addListener((raw: unknown) => {
        if (raw && typeof raw === 'object' && 'type' in raw && raw.type === 'insights.changed') {
          emit();
        }
      });
      port.onDisconnect.addListener(() => {
        port = null;
      });
    } catch {
      port = null;
    }
  }

  return () => {
    if (closed) return;
    closed = true;
    if (channel) {
      try {
        channel.close();
      } catch {
        /* ignore */
      }
      channel = null;
    }
    if (port) {
      try {
        port.disconnect();
      } catch {
        /* ignore */
      }
      port = null;
    }
  };
}

export function subscribeLibraryPartitionWatch(
  params: {
    viewer: string;
    partitionId: string;
    sourceTabId?: number;
  },
  onEvent: (event: LibraryWatchServerEvent) => void,
): () => void {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.connect !== 'function') {
    return () => {};
  }
  let closed = false;
  let port: chrome.runtime.Port;
  try {
    port = chrome.runtime.connect({ name: LIBRARY_WATCH_PORT_NAME });
  } catch {
    return () => {};
  }

  port.onMessage.addListener((raw: unknown) => {
    if (closed || !raw || typeof raw !== 'object') return;
    const msg = raw as Partial<LibraryWatchServerEvent>;
    if (
      (msg.type === 'library.watchReady' || msg.type === 'library.partitionInvalidated') &&
      typeof msg.partitionId === 'string' &&
      typeof msg.revision === 'number'
    ) {
      onEvent(msg as LibraryWatchServerEvent);
    }
  });

  port.onDisconnect.addListener(() => {
    closed = true;
  });

  const watchMsg: LibraryWatchClientMessage = {
    type: 'watch',
    viewer: params.viewer,
    partitionId: params.partitionId,
    ...(params.sourceTabId !== undefined ? { sourceTabId: params.sourceTabId } : {}),
  };
  try {
    port.postMessage(watchMsg);
  } catch {
    closed = true;
  }

  return () => {
    if (closed) return;
    closed = true;
    try {
      port.postMessage({ type: 'unwatch' } satisfies LibraryWatchClientMessage);
    } catch {
      /* ignore */
    }
    try {
      port.disconnect();
    } catch {
      /* ignore */
    }
  };
}
