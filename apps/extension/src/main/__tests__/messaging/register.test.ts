import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isTrustedExtensionUiUrl,
  isTrustedWorkbenchTopFrameSender,
  isTrustedWorkbenchUrl,
  isTrustedXTopFrameSender,
  registerMessages,
} from '../../../messaging/register';
import {
  INSIGHTS_WATCH_PORT_NAME,
  LIBRARY_WATCH_PORT_NAME,
  RECALL_WATCH_PORT_NAME,
  normalizeHistoryWireReply,
  sanitizeHistoryReportPayload,
  validHistoryCommand,
  validInsightsBookmarkRatesMessage,
  validInsightsHistoryMessage,
  validInsightsListPartitionsMessage,
  validLibraryMessage,
  validPassiveTimelineMessage,
  validPatchPersonalMessage,
  validRecallGrantMessage,
  validRecallPartitionsMessage,
  validRecallRunMessage,
  validSendRefCardMessage,
} from '../../../messaging/registry';
import { RECALL_ALARM_NAME } from '../../core/recall-delivery';

describe('extension privileged UI sender allowlist & content sender validation', () => {
  const resolveUrl = (page: string) => `chrome-extension://abcdefghijklmnop/${page}`;

  it('accepts popup.html and workbench.html with query/hash while rejecting content scripts and spoofed paths', () => {
    expect(isTrustedExtensionUiUrl('chrome-extension://abcdefghijklmnop/popup.html', resolveUrl)).toBe(true);
    expect(isTrustedExtensionUiUrl('chrome-extension://abcdefghijklmnop/workbench.html', resolveUrl)).toBe(true);
    expect(
      isTrustedExtensionUiUrl('chrome-extension://abcdefghijklmnop/workbench.html?tabId=12&section=rules', resolveUrl),
    ).toBe(true);
    expect(isTrustedExtensionUiUrl('chrome-extension://abcdefghijklmnop/workbench.html#allowed', resolveUrl)).toBe(
      true,
    );

    expect(isTrustedExtensionUiUrl('https://x.com/home', resolveUrl)).toBe(false);
    expect(isTrustedExtensionUiUrl('chrome-extension://abcdefghijklmnop/popup.html.evil', resolveUrl)).toBe(false);
    expect(isTrustedExtensionUiUrl('chrome-extension://otherext/workbench.html', resolveUrl)).toBe(false);
    expect(isTrustedExtensionUiUrl(undefined, resolveUrl)).toBe(false);
  });

  it('validates top-frame https://x.com senders and narrow patchPersonal messages', () => {
    expect(isTrustedXTopFrameSender({ frameId: 0, url: 'https://x.com/home', tab: { id: 3 } })).toBe(true);
    expect(isTrustedXTopFrameSender({ frameId: 1, url: 'https://x.com/home', tab: { id: 3 } })).toBe(false);
    expect(isTrustedXTopFrameSender({ frameId: 0, url: 'https://x.com.evil.example/home', tab: { id: 3 } })).toBe(false);
    expect(isTrustedXTopFrameSender({ frameId: 0, url: 'http://x.com/home', tab: { id: 3 } })).toBe(false);
    expect(isTrustedXTopFrameSender({ frameId: 0, url: 'https://x.com/home' })).toBe(false);

    expect(
      validPatchPersonalMessage({
        type: 'filter.patchPersonal',
        viewer: 'mori',
        op: 'add_block',
        handle: 'example',
        postId: '123456',
      }),
    ).toBe(true);
    expect(
      validPatchPersonalMessage({
        type: 'filter.patchPersonal',
        viewer: 'mori',
        op: 'add_block',
        handle: 'example',
      }),
    ).toBe(false);
    expect(
      validPatchPersonalMessage({
        type: 'filter.patchPersonal',
        viewer: 'mori',
        op: 'restore_handle',
        handle: 'example',
        restore: { undoId: 'undo', wasBlocked: false, wasAllowed: false, wasEnabled: true, autoEnabled: false },
      }),
    ).toBe(true);
  });

  it('validates optional sourceTabId on library requests', () => {
    expect(validLibraryMessage({ type: 'library', action: 'list', viewer: 'mori', sourceTabId: 7 })).toBe(true);
    expect(validLibraryMessage({ type: 'library', action: 'list', viewer: 'mori' })).toBe(true);
    expect(validLibraryMessage({ type: 'library', action: 'list', viewer: 'mori', sourceTabId: -1 })).toBe(false);
    expect(validLibraryMessage({ type: 'library', action: 'list', viewer: 'mori', sourceTabId: 1.5 })).toBe(false);
  });

  it('accepts only explicit markRead targets and never accepts identity evidence or counters from the UI', () => {
    const valid = { type: 'library', action: 'markRead', viewer: 'alice', sourceTabId: 12,
      partitionId: 'part_alice', authorityEpoch: 2, postId: '10001', saveId: 'save-123', expectedStatus: 'unread' };
    expect(validLibraryMessage(valid)).toBe(true);
    expect(validLibraryMessage({ ...valid, expectedStatus: 'archived' })).toBe(true);
    for (const action of ['archive', 'markUnread', 'deleteBookmark']) {
      expect(validLibraryMessage({ ...valid, action, expectedStatus: 'read' })).toBe(true);
      expect(validLibraryMessage({ ...valid, action, verifiedAccountId: '10001' })).toBe(false);
    }
    const restore = { type: 'library', action: 'restoreBookmark', viewer: 'alice', partitionId: valid.partitionId,
      authorityEpoch: 2, sourceTabId: 12, postId: valid.postId, deletedSaveId: valid.saveId };
    expect(validLibraryMessage(restore)).toBe(true);
    expect(validLibraryMessage({ ...restore, deletedSaveId: undefined })).toBe(false);
    expect(validLibraryMessage({ ...restore, saveId: valid.saveId })).toBe(false);
    for (const extra of [
      { expectedStatus: undefined }, { expectedStatus: 'read' }, { expectedStatus: 'other' },
      { sourceTabId: undefined }, { sourceTabId: -1 }, { viewer: 'Alice' }, { authorityEpoch: 0 },
      { authorityEpoch: 1.5 }, { partitionId: 'alice' }, { postId: '' }, { saveId: '' }, { saveId: 'a:b' },
      { expectedPostId: '10002' }, { mutationId: 'spoofed' }, { status: 'read' }, { verifiedAccountId: '10001' },
      { deltas: { rereads_completed_count: 20 } },
    ]) {
      expect(validLibraryMessage({ ...valid, ...extra })).toBe(false);
    }
  });

  it('validates ref.sendToDesktop messages strictly against route, partitionId, and displayed post bounds', () => {
    const validMsg = {
      type: 'ref.sendToDesktop',
      reqId: 'ref_req_01',
      viewer: 'mori',
      routePathname: '/home',
      partitionId: 'part_01mori',
      post: {
        postId: '123456',
        authorHandle: 'linmo_dev',
        authorName: '林默',
        publishedDate: '2026-12-28',
        text: '测试参考卡正文',
        isExcerpt: false,
        externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'electron/fuses' }],
      },
    };
    expect(validSendRefCardMessage(validMsg)).toBe(true);
    expect(validSendRefCardMessage({ ...validMsg, partitionId: undefined })).toBe(true);
    expect(validSendRefCardMessage({ ...validMsg, viewer: 'MORI' })).toBe(false);
    expect(validSendRefCardMessage({ ...validMsg, routePathname: 'https://evil.example' })).toBe(false);
    expect(validSendRefCardMessage({ ...validMsg, routePathname: '/home\nspoof' })).toBe(false);
    expect(validSendRefCardMessage({ ...validMsg, partitionId: 'bad_id' })).toBe(false);
    expect(
      validSendRefCardMessage({
        ...validMsg,
        post: { ...validMsg.post, externalLinks: [{ url: 'http://evil.example', label: 'evil' }] },
      }),
    ).toBe(false);
  });
});

it('does not accept an implicit or unbound author mute', () => {
  const request = { type: 'filter.patchPersonal', op: 'add_mute', viewer: 'reader', handle: 'example', postId: '123' };
  expect(validPatchPersonalMessage(request)).toBe(false);
  expect(validPatchPersonalMessage({ ...request, confirmed: true })).toBe(true);
  expect(validPatchPersonalMessage({ ...request, postId: undefined, confirmed: true })).toBe(false);
  expect(validPatchPersonalMessage({ ...request, op: 'remove_mute', postId: undefined })).toBe(false);
});

describe('workbench-only insights sender isolation & payload validation (F08)', () => {
  const resolveUrl = (page: string) => `chrome-extension://abcdefghijklmnop/${page}`;

  afterEach(() => {
    delete (globalThis as { chrome?: unknown }).chrome;
    vi.restoreAllMocks();
  });

  it('allows ONLY workbench.html with explicit frameId === 0 for insights senders', () => {
    const extId = 'abcdefghijklmnop';
    const wbUrl = 'chrome-extension://abcdefghijklmnop/workbench.html?tabId=12&viewer=alice&section=insights';
    expect(isTrustedWorkbenchUrl('chrome-extension://abcdefghijklmnop/workbench.html', resolveUrl)).toBe(true);
    expect(isTrustedWorkbenchUrl(wbUrl, resolveUrl)).toBe(true);
    expect(isTrustedWorkbenchUrl('chrome-extension://abcdefghijklmnop/workbench.html#insights', resolveUrl)).toBe(
      true,
    );

    expect(isTrustedWorkbenchUrl('chrome-extension://abcdefghijklmnop/popup.html', resolveUrl)).toBe(false);
    expect(
      isTrustedWorkbenchUrl('chrome-extension://abcdefghijklmnop/popup.html?section=insights', resolveUrl),
    ).toBe(false);
    expect(isTrustedWorkbenchUrl('https://x.com/home', resolveUrl)).toBe(false);
    expect(isTrustedWorkbenchUrl('chrome-extension://abcdefghijklmnop/workbench.html.evil', resolveUrl)).toBe(false);
    expect(isTrustedWorkbenchUrl('chrome-extension://otherext/workbench.html', resolveUrl)).toBe(false);
    expect(isTrustedWorkbenchUrl(undefined, resolveUrl)).toBe(false);

    // Explicit frameId === 0 required (frameId: undefined or 1 must fail)
    expect(isTrustedWorkbenchTopFrameSender({ id: extId, frameId: 0, url: wbUrl }, extId, resolveUrl)).toBe(true);
    expect(isTrustedWorkbenchTopFrameSender({ id: extId, url: wbUrl }, extId, resolveUrl)).toBe(false);
    expect(isTrustedWorkbenchTopFrameSender({ id: extId, frameId: 1, url: wbUrl }, extId, resolveUrl)).toBe(false);
    expect(
      isTrustedWorkbenchTopFrameSender(
        { id: extId, frameId: 0, url: 'chrome-extension://abcdefghijklmnop/popup.html' },
        extId,
        resolveUrl,
      ),
    ).toBe(false);
    expect(isTrustedWorkbenchTopFrameSender({ id: 'other', frameId: 0, url: wbUrl }, extId, resolveUrl)).toBe(false);
  });

  it('strictly rejects extra time, timeZone, and unknown fields on insights messages', () => {
    const validList = {
      type: 'insights.listPartitions',
      viewer: 'alice',
      sourceTabId: 4,
    };
    expect(validInsightsListPartitionsMessage(validList)).toBe(true);
    expect(validInsightsListPartitionsMessage({ ...validList, viewer: 'ALICE' })).toBe(false);
    expect(validInsightsListPartitionsMessage({ ...validList, sourceTabId: -1 })).toBe(false);
    expect(validInsightsListPartitionsMessage({ ...validList, nowMs: 1000 })).toBe(false);
    expect(validInsightsListPartitionsMessage({ ...validList, timeZone: 'UTC' })).toBe(false);
    expect(validInsightsListPartitionsMessage({ ...validList, extra: true })).toBe(false);

    const validRates = {
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: 'part_01alice',
      querySeq: 1,
      expectedAuthorityEpoch: 2,
      sourceTabId: 8,
    };
    expect(validInsightsBookmarkRatesMessage(validRates)).toBe(true);
    expect(
      validInsightsBookmarkRatesMessage({
        type: 'insights.readBookmarkRates',
        viewer: 'alice',
        partitionId: '',
        querySeq: 1,
      }),
    ).toBe(true);
    expect(validInsightsBookmarkRatesMessage({ ...validRates, querySeq: 0 })).toBe(false);
    expect(validInsightsBookmarkRatesMessage({ ...validRates, expectedAuthorityEpoch: 0 })).toBe(false);
    expect(validInsightsBookmarkRatesMessage({ ...validRates, partitionId: 'x'.repeat(65) })).toBe(false);

    // Explicitly reject extra clock / timeZone / arbitrary fields
    for (const extra of [
      { nowMs: 123456 },
      { now: 123456 },
      { timeZone: 'UTC' },
      { timezone: 'Asia/Tokyo' },
      { startDate: '2026-12-01' },
      { endDate: '2026-12-30' },
      { owner: 'alice' },
    ]) {
      expect(validInsightsBookmarkRatesMessage({ ...validRates, ...extra })).toBe(false);
    }
  });

  it('requires explicit frameId === 0 for insights in registerMessages() without breaking existing UI messages', () => {
    type Listener = (
      message: unknown,
      sender: { id?: string; frameId?: number; url?: string; tab?: { id?: number } },
      reply: (res: unknown) => void,
    ) => unknown;
    type ConnectListener = (port: {
      name: string;
      sender?: { id?: string; frameId?: number; url?: string };
      disconnect: () => void;
      postMessage: (msg: unknown) => void;
      onMessage: { addListener: (fn: (msg: unknown) => void) => void };
      onDisconnect: { addListener: (fn: () => void) => void };
    }) => void;
    let capturedListener: Listener | undefined;
    let capturedConnect: ConnectListener | undefined;
    const tabsQuerySpy = vi.fn(async () => []);

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'abcdefghijklmnop',
        getURL: resolveUrl,
        onConnect: {
          addListener: (fn: ConnectListener) => {
            capturedConnect = fn;
          },
        },
        onMessage: {
          addListener: (fn: Listener) => {
            capturedListener = fn;
          },
        },
      },
      tabs: {
        query: tabsQuerySpy,
      },
    };

    registerMessages();
    expect(capturedListener).toBeTypeOf('function');
    expect(capturedConnect).toBeTypeOf('function');

    const validInsightsReq = {
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: 'part_01alice',
      querySeq: 1,
      sourceTabId: 3,
    };

    // 1. popup.html top frame -> FORBIDDEN
    const popupReply = vi.fn();
    expect(
      capturedListener!(
        validInsightsReq,
        { id: 'abcdefghijklmnop', frameId: 0, url: 'chrome-extension://abcdefghijklmnop/popup.html' },
        popupReply,
      ),
    ).toBeUndefined();
    expect(popupReply).toHaveBeenCalledWith({
      ok: false,
      code: 'FORBIDDEN',
      message: '仅扩展独立工作台可访问使用洞察',
    });

    // 2. workbench.html with omitted frameId (frameId: undefined) -> FORBIDDEN for insights
    const missingFrameReply = vi.fn();
    expect(
      capturedListener!(
        validInsightsReq,
        { id: 'abcdefghijklmnop', url: 'chrome-extension://abcdefghijklmnop/workbench.html' },
        missingFrameReply,
      ),
    ).toBeUndefined();
    expect(missingFrameReply).toHaveBeenCalledWith({
      ok: false,
      code: 'FORBIDDEN',
      message: '仅扩展独立工作台可访问使用洞察',
    });
    expect(tabsQuerySpy).not.toHaveBeenCalled();

    // 3. Existing library message with omitted frameId on popup.html -> UNAFFECTED (returns true, proceeds normally)
    const libReply = vi.fn();
    const libRet = capturedListener!(
      { type: 'library', action: 'list', viewer: 'ALICE_INVALID' },
      { id: 'abcdefghijklmnop', url: 'chrome-extension://abcdefghijklmnop/popup.html' },
      libReply,
    );
    expect(libRet).toBe(true);

    // 4. https://x.com content script -> ignored silently
    const xReply = vi.fn();
    expect(
      capturedListener!(
        validInsightsReq,
        { id: 'abcdefghijklmnop', frameId: 0, url: 'https://x.com/home', tab: { id: 3 } },
        xReply,
      ),
    ).toBeUndefined();
    expect(xReply).not.toHaveBeenCalled();

    // 5. workbench.html top frame with extra timeZone/nowMs -> INVALID_INPUT
    const extraFieldReply = vi.fn();
    expect(
      capturedListener!(
        { ...validInsightsReq, timeZone: 'UTC' },
        {
          id: 'abcdefghijklmnop',
          frameId: 0,
          url: 'chrome-extension://abcdefghijklmnop/workbench.html?section=insights',
        },
        extraFieldReply,
      ),
    ).toBeUndefined();
    expect(extraFieldReply).toHaveBeenCalledWith({
      ok: false,
      code: 'INVALID_INPUT',
      message: '请求参数无效',
    });

    // 6. Port connect isolation: xh.insights.watch requires workbench.html + explicit frameId === 0, while xh.library.watch keeps existing rule
    const makePort = (name: string, sender?: { id?: string; frameId?: number; url?: string }) => ({
      name,
      sender,
      disconnect: vi.fn(),
      postMessage: vi.fn(),
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: vi.fn() },
    });

    const popupInsightsPort = makePort(INSIGHTS_WATCH_PORT_NAME, {
      id: 'abcdefghijklmnop',
      frameId: 0,
      url: 'chrome-extension://abcdefghijklmnop/popup.html',
    });
    capturedConnect!(popupInsightsPort);
    expect(popupInsightsPort.disconnect).toHaveBeenCalledTimes(1);

    const noFrameInsightsPort = makePort(INSIGHTS_WATCH_PORT_NAME, {
      id: 'abcdefghijklmnop',
      url: 'chrome-extension://abcdefghijklmnop/workbench.html',
    });
    capturedConnect!(noFrameInsightsPort);
    expect(noFrameInsightsPort.disconnect).toHaveBeenCalledTimes(1);

    const validInsightsPort = makePort(INSIGHTS_WATCH_PORT_NAME, {
      id: 'abcdefghijklmnop',
      frameId: 0,
      url: 'chrome-extension://abcdefghijklmnop/workbench.html?section=insights',
    });
    capturedConnect!(validInsightsPort);
    expect(validInsightsPort.disconnect).not.toHaveBeenCalled();
    expect(validInsightsPort.onDisconnect.addListener).toHaveBeenCalledTimes(1);

    const existingLibPort = makePort(LIBRARY_WATCH_PORT_NAME, {
      id: 'abcdefghijklmnop',
      url: 'chrome-extension://abcdefghijklmnop/workbench.html',
    });
    capturedConnect!(existingLibPort);
    expect(existingLibPort.disconnect).not.toHaveBeenCalled();
  });

  it('synchronously registers SW lifecycle listeners, isolates recall.* to workbench top frame, and validates xh:passiveTimeline without query leakage (F05)', async () => {
    expect(validRecallPartitionsMessage({ type: 'recall.partitions' })).toBe(true);
    expect(validRecallPartitionsMessage({ type: 'recall.partitions', extra: 1 })).toBe(false);
    expect(
      validRecallGrantMessage({ type: 'recall.grant', partitionId: 'part_01mori' }),
    ).toBe(true);
    expect(
      validRecallRunMessage({
        type: 'recall.run',
        request: { partitionId: 'part_01mori', authorityEpoch: 1, querySeq: 1, op: 'summary' },
      }),
    ).toBe(true);
    // Page attempts to run internal delivery steps must fail validation
    for (const op of ['tick', 'verify', 'settle', 'click'] as const) {
      expect(
        validRecallRunMessage({
          type: 'recall.run',
          request: { partitionId: 'part_01mori', authorityEpoch: 1, querySeq: 1, op },
        }),
      ).toBe(false);
    }

    const validPassivePost = {
      partitionId: 'part_web_passive_untrusted',
      postId: '1874001',
      authorHandle: 'mori',
      authorName: 'Mori',
      authorAccountId: '88001',
      publishedDate: '2025-12-31',
      publishedMonth: '2025-12',
      publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
      text: '本人原创内容',
      isExcerpt: false,
      externalLinks: [{ url: 'https://github.com/example/repo', label: 'example/repo' }],
      source: 'web_passive' as const,
      updatedAtMs: 1000,
    };
    expect(validPassiveTimelineMessage({ type: 'xh:passiveTimeline', posts: [validPassivePost] })).toBe(true);
    expect(
      validPassiveTimelineMessage({
        type: 'xh:passiveTimeline',
        posts: [{ ...validPassivePost, authorAccountId: null }],
      }),
    ).toBe(false);
    expect(
      validPassiveTimelineMessage({
        type: 'xh:passiveTimeline',
        posts: [{ ...validPassivePost, source: 'official_archive' }],
      }),
    ).toBe(false);

    let onMessageFn: ((msg: unknown, sender: unknown, reply: (r: unknown) => void) => unknown) | undefined;
    let onConnectFn: ((port: unknown) => void) | undefined;
    let onStartupFn: (() => void) | undefined;
    let onInstalledFn: (() => void) | undefined;
    let onAlarmFn: ((alarm: { name: string }) => void) | undefined;
    let onPermRemovedFn: ((p: { permissions?: string[] }) => void) | undefined;
    let onNotifClickFn: ((id: string) => void) | undefined;
    let onNotifPermLevelFn: ((level: 'granted' | 'denied') => void) | undefined;

    Reflect.set(globalThis, 'chrome', {
      runtime: {
        id: 'abcdefghijklmnop',
        getURL: (p: string) => `chrome-extension://abcdefghijklmnop/${p}`,
        onMessage: {
          addListener: (fn: typeof onMessageFn) => {
            onMessageFn = fn;
          },
        },
        onConnect: {
          addListener: (fn: typeof onConnectFn) => {
            onConnectFn = fn;
          },
        },
        onStartup: {
          addListener: (fn: typeof onStartupFn) => {
            onStartupFn = fn;
          },
        },
        onInstalled: {
          addListener: (fn: typeof onInstalledFn) => {
            onInstalledFn = fn;
          },
        },
      },
      alarms: {
        onAlarm: {
          addListener: (fn: typeof onAlarmFn) => {
            onAlarmFn = fn;
          },
        },
      },
      permissions: {
        onAdded: { addListener: vi.fn() },
        onRemoved: {
          addListener: (fn: typeof onPermRemovedFn) => {
            onPermRemovedFn = fn;
          },
        },
      },
      notifications: {
        onClicked: {
          addListener: (fn: typeof onNotifClickFn) => {
            onNotifClickFn = fn;
          },
        },
        onPermissionLevelChanged: {
          addListener: (fn: typeof onNotifPermLevelFn) => {
            onNotifPermLevelFn = fn;
          },
        },
      },
    });

    const wakeTriggers: string[] = [];
    const clickedTokens: string[] = [];
    const passiveCalls: { tabId: number; count: number }[] = [];
    const readPassivePermission = vi.fn(async () => '88001');
    const attachPassiveWatch = vi.fn();
    let notifyChangedCount = 0;

    registerMessages(() => ({
      library: vi.fn(),
      insights: { listPartitions: vi.fn(), readBookmarkRates: vi.fn(), runHistory: vi.fn() },
      recall: {
        listPartitions: vi.fn(async () => [
          {
            partitionId: 'part_01mori',
            authorityEpoch: 1,
            displayHandle: 'mori',
            stableAccountId: '88001',
            mode: 'EXT_IDB' as const,
            canManage: true,
            canImport: true,
            canNotify: false,
          },
        ]),
        runWorkbenchCommand: vi.fn(),
        grantRecallManagement: vi.fn(async () => true),
        readPassivePermission,
        ingestPassiveTimeline: vi.fn(async (tabId: number, posts: readonly unknown[]) => {
          passiveCalls.push({ tabId, count: posts.length });
          return { ok: true, accepted: posts.length };
        }),
        reconcilePendingSharedRecall: vi.fn(async () => ({ ok: true as const })),
      },
      delivery: {
        isReleaseEnabled: () => false,
        hasEffectiveNotificationPermission: async () => false,
        syncForPlanQuery: vi.fn(async () => {}),
        applyLocalReplySideEffects: vi.fn(async () => {}),
        checkDueAndSync: vi.fn(async (trigger: string) => {
          wakeTriggers.push(trigger);
        }),
        handleNotificationClick: vi.fn(async (tok: string) => {
          clickedTokens.push(tok);
          return { ok: true as const };
        }),
        pauseForMigration: vi.fn(async () => {}),
        settleMigration: vi.fn(async () => {}),
      },
      notifyRecallChanged: () => {
        notifyChangedCount += 1;
      },
      sendRefCard: vi.fn(),
      attachWatchPort: vi.fn(),
      attachInsightsWatchPort: vi.fn(),
      attachRecallWatchPort: attachPassiveWatch,
    }));

    // 1. All SW listeners (including notifications.onPermissionLevelChanged) registered synchronously before any message arrives
    expect(onStartupFn).toBeTypeOf('function');
    expect(onInstalledFn).toBeTypeOf('function');
    expect(onAlarmFn).toBeTypeOf('function');
    expect(onPermRemovedFn).toBeTypeOf('function');
    expect(onNotifClickFn).toBeTypeOf('function');
    expect(onNotifPermLevelFn).toBeTypeOf('function');

    onStartupFn!();
    onInstalledFn!();
    onAlarmFn!({ name: 'unrelated_f06_alarm' });
    onAlarmFn!({ name: RECALL_ALARM_NAME });
    onPermRemovedFn!({ permissions: ['notifications'] });
    onNotifPermLevelFn!('denied');
    onNotifPermLevelFn!('granted');
    onNotifClickFn!('f06_unrelated_bookmark_reminder');
    onNotifClickFn!('');
    onNotifClickFn!('rcn_token_99');
    const reminderId = 'rcn_' + '0123456789abcdef'.repeat(2);
    onNotifClickFn!(reminderId);
    expect(wakeTriggers).toEqual([
      'startup',
      'installed',
      'alarm',
      'permission_revoked',
      'permission_revoked',
    ]);
    expect(notifyChangedCount).toBe(1);
    expect(clickedTokens).toEqual([reminderId]);

    // 2. Popup and content script are blocked from `recall.partitions` and `xh.recall.watch`
    const popupReply = vi.fn();
    onMessageFn!(
      { type: 'recall.partitions' },
      { id: 'abcdefghijklmnop', frameId: 0, url: 'chrome-extension://abcdefghijklmnop/popup.html' },
      popupReply,
    );
    expect(popupReply).toHaveBeenCalledWith({ ok: false, error: 'FORBIDDEN' });

    const contentReply = vi.fn();
    onMessageFn!(
      { type: 'recall.partitions' },
      { id: 'abcdefghijklmnop', frameId: 0, url: 'https://x.com/home', tab: { id: 9 } },
      contentReply,
    );
    expect(contentReply).not.toHaveBeenCalled();

    const popupRecallPort = {
      name: RECALL_WATCH_PORT_NAME,
      sender: { id: 'abcdefghijklmnop', frameId: 0, url: 'chrome-extension://abcdefghijklmnop/popup.html' },
      disconnect: vi.fn(),
      postMessage: vi.fn(),
      onDisconnect: { addListener: vi.fn() },
    };
    onConnectFn!(popupRecallPort);
    expect(popupRecallPort.disconnect).toHaveBeenCalledTimes(1);

    // 3. Workbench top frame succeeds without any open X tab
    const wbReply = vi.fn();
    expect(
      onMessageFn!(
        { type: 'recall.partitions' },
        { id: 'abcdefghijklmnop', frameId: 0, url: 'chrome-extension://abcdefghijklmnop/workbench.html?section=recall' },
        wbReply,
      ),
    ).toBe(true);
    await new Promise(r => setTimeout(r, 10));
    expect(wbReply).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, partitions: [expect.objectContaining({ partitionId: 'part_01mori' })] }),
    );

    const xSender = { id: 'abcdefghijklmnop', frameId: 0, url: 'https://x.com/mori', tab: { id: 5 } };
    const permission = { type: 'xh:passivePermission', viewer: 'mori' };
    const permitReply = vi.fn();
    for (const invalid of [
      { ...xSender, frameId: 1 }, { ...xSender, id: 'foreign' },
      { ...xSender, url: 'https://example.org/mori' }, { ...xSender, tab: {} },
    ]) {
      onMessageFn!(permission, invalid, permitReply);
      const denied = { name: 'xh.passive.watch', sender: invalid, disconnect: vi.fn() };
      onConnectFn!(denied);
      expect(denied.disconnect).toHaveBeenCalled();
    }
    onMessageFn!({ ...permission, ownerAccountId: '88001' }, xSender, permitReply);
    expect(readPassivePermission).not.toHaveBeenCalled();
    expect(onMessageFn!(permission, xSender, permitReply)).toBe(true);
    await Promise.resolve();
    expect(readPassivePermission).toHaveBeenCalledWith(5, 'mori');
    expect(permitReply).toHaveBeenCalledWith('88001');
    const watch = { name: 'xh.passive.watch', sender: xSender, disconnect: vi.fn() };
    onConnectFn!(watch);
    expect(attachPassiveWatch).toHaveBeenCalledWith(watch, false);

    // Top frame only. Reply includes the acknowledgement count but no history.
    const iframePassiveReply = vi.fn();
    onMessageFn!(
      { type: 'xh:passiveTimeline', posts: [validPassivePost] },
      { id: 'abcdefghijklmnop', frameId: 1, url: 'https://x.com/home', tab: { id: 5 } },
      iframePassiveReply,
    );
    expect(passiveCalls).toHaveLength(0);

    const xTopReply = vi.fn();
    expect(
      onMessageFn!(
        { type: 'xh:passiveTimeline', posts: [validPassivePost] },
        { id: 'abcdefghijklmnop', frameId: 0, url: 'https://x.com/mori', tab: { id: 5 } },
        xTopReply,
      ),
    ).toBe(true);
    await new Promise(r => setTimeout(r, 10));
    expect(passiveCalls).toEqual([{ tabId: 5, count: 1 }]);
    expect(xTopReply).toHaveBeenCalledWith({ ok: true, accepted: 1 });
  });

  it('enforces strict known-field contracts, blocks arbitrary count reporting, isolates insights.history to workbench top frame, and disables experimental path when gated off (F08 connect)', async () => {
    const validReadCmd = {
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      querySeq: 1,
      windowDays: 30 as const,
      op: 'read' as const,
    };
    const validToggleCmd = {
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      querySeq: 2,
      windowDays: 7 as const,
      op: 'setEnabled' as const,
      expectedRev: 1,
      enabled: false,
      mutationId: 'ihm-set-001',
    };
    const validClearCmd = {
      partitionId: 'part_01alice',
      authorityEpoch: 1,
      querySeq: 3,
      windowDays: 90 as const,
      op: 'clear' as const,
      expectedRev: 2,
      mutationId: 'ihm-clr-001',
    };

    expect(validHistoryCommand(validReadCmd)).toBe(true);
    expect(validHistoryCommand(validToggleCmd)).toBe(true);
    expect(validHistoryCommand(validClearCmd)).toBe(true);

    // Reject read carrying mutation fields, clear carrying enabled, or missing expectedRev / mutationId
    expect(validHistoryCommand({ ...validReadCmd, expectedRev: 1 })).toBe(false);
    expect(validHistoryCommand({ ...validReadCmd, enabled: true })).toBe(false);
    expect(validHistoryCommand({ ...validReadCmd, mutationId: 'ihm-1' })).toBe(false);
    expect(validHistoryCommand({ ...validClearCmd, enabled: false })).toBe(false);
    expect(validHistoryCommand({ ...validClearCmd, expectedRev: undefined })).toBe(false);
    expect(validHistoryCommand({ ...validClearCmd, mutationId: undefined })).toBe(false);
    expect(validHistoryCommand({ ...validToggleCmd, enabled: undefined })).toBe(false);
    expect(validHistoryCommand({ ...validToggleCmd, windowDays: 14 })).toBe(false);

    // Reject arbitrary count reporting ops and any extra/content/clock keys
    for (const forbiddenCmd of [
      { ...validReadCmd, op: 'accumulate' },
      { ...validReadCmd, op: 'write' },
      { ...validReadCmd, deltas: { bookmarks_added_count: 5 } },
      { ...validReadCmd, counts: { rereads_completed_count: 2 } },
      { ...validReadCmd, localDate: '2026-12-28' },
      { ...validReadCmd, nowMs: 12345 },
      { ...validReadCmd, timeZone: 'UTC' },
      { ...validReadCmd, postId: '999' },
    ]) {
      expect(validHistoryCommand(forbiddenCmd)).toBe(false);
    }

    const validWireMsg = {
      type: 'insights.history' as const,
      viewer: 'alice',
      sourceTabId: 12,
      command: validReadCmd,
    };
    expect(validInsightsHistoryMessage(validWireMsg)).toBe(true);
    expect(validInsightsHistoryMessage({ ...validWireMsg, nowMs: 123 })).toBe(false);
    expect(validInsightsHistoryMessage({ ...validWireMsg, timeZone: 'UTC' })).toBe(false);
    expect(validInsightsHistoryMessage({ ...validWireMsg, viewer: 'ALICE' })).toBe(false);

    // Report sanitizer strips internal retention fields and unhooked metrics, rejecting mismatched echo fields
    const sampleTrend = { granularity: 'day', summary: { total: 1, coverage: 'observed' }, points: [] };
    const cleaned = sanitizeHistoryReportPayload(
      {
        partitionId: 'part_01alice',
        authorityEpoch: 1,
        querySeq: 1,
        insightsEnabled: true,
        insightsRev: 2,
        insightsTimeZone: 'Asia/Shanghai',
        windowDays: 30,
        metrics: {
          bookmarks_added_count: sampleTrend,
          rereads_completed_count: sampleTrend,
          masked_posts_count: sampleTrend,
          searches_count: sampleTrend,
        },
        searchZeroResultRate: { numerator: 1, denominator: 2, fractionText: '1/2', percentageText: '50.0%' },
        prunedPartitionBuckets: [{ secret: true }],
        liveBookmarks30d: { totalActiveCount: 8 },
        expiredBucketCount: 3,
      },
      validReadCmd,
    );
    expect(cleaned).not.toBeNull();
    expect(Object.keys(cleaned!).sort()).toEqual([
      'authorityEpoch',
      'insightsEnabled',
      'insightsRev',
      'insightsTimeZone',
      'metrics',
      'partitionId',
      'querySeq',
      'searchZeroResultRate',
      'windowDays',
    ]);
    expect(Object.keys(cleaned!.metrics).sort()).toEqual([
      'bookmarks_added_count',
      'rereads_completed_count',
    ]);
    expect(cleaned!.searchZeroResultRate).toBeNull();

    expect(
      normalizeHistoryWireReply(
        { ok: true, report: { ...cleaned, querySeq: 999 } },
        validReadCmd,
      ),
    ).toEqual({ ok: false, code: 'UNAVAILABLE' });

    // Verify registerMessages sender checks, arbitrary insights.* blocking, and production gate
    type MsgListener = (
      msg: unknown,
      sender: { id?: string; frameId?: number; url?: string; tab?: { id?: number } },
      reply: (res: unknown) => void,
    ) => unknown;
    let listener: MsgListener | undefined;
    Reflect.set(globalThis, 'chrome', {
      runtime: {
        id: 'abcdefghijklmnop',
        getURL: resolveUrl,
        onConnect: { addListener: vi.fn() },
        onMessage: {
          addListener: (fn: MsgListener) => {
            listener = fn;
          },
        },
      },
      tabs: { query: vi.fn(async () => []) },
    });

    const runHistorySpy = vi.fn(async () => ({ ok: true as const, report: cleaned! }));
    const listSpy = vi.fn(async () => ({ ok: true as const, partitions: [] }));
    const librarySpy = vi.fn(async () => ({ ok: true, message: 'ok' }));
    const markRead = { type: 'library', action: 'markRead', viewer: 'alice', sourceTabId: 12,
      partitionId: 'part_01alice', authorityEpoch: 1, postId: '1234', saveId: 'save_1234', expectedStatus: 'unread' };

    const makeStubRuntime = () => ({
      library: librarySpy,
      insights: {
        listPartitions: listSpy,
        readBookmarkRates: vi.fn(),
        runHistory: runHistorySpy,
      },
      recall: {
        listPartitions: vi.fn(async () => []),
        runWorkbenchCommand: vi.fn(),
        grantRecallManagement: vi.fn(async () => false),
        readPassivePermission: vi.fn(async () => null),
        ingestPassiveTimeline: vi.fn(async () => ({ ok: true, accepted: 0 })),
        reconcilePendingSharedRecall: vi.fn(async () => ({ ok: true as const })),
      },
      delivery: {
        isReleaseEnabled: () => false,
        hasEffectiveNotificationPermission: async () => false,
        applyLocalReplySideEffects: vi.fn(async () => {}),
        checkDueAndSync: vi.fn(async () => {}),
        syncForPlanQuery: vi.fn(async () => {}),
        handleNotificationClick: vi.fn(async () => ({ ok: true as const })),
        pauseForMigration: vi.fn(async () => {}),
        settleMigration: vi.fn(async () => {}),
      },
      notifyRecallChanged: vi.fn(),
      sendRefCard: vi.fn(),
      attachWatchPort: vi.fn(),
      attachInsightsWatchPort: vi.fn(),
      attachRecallWatchPort: vi.fn(),
    });

    // 1. Production-disabled mode (`historyExperimentEnabled: false`): `insights.history` returns UNAVAILABLE, 0 runtime calls, while `listPartitions` continues working
    registerMessages(makeStubRuntime, { historyExperimentEnabled: false });

    const wbSender = {
      id: 'abcdefghijklmnop',
      frameId: 0,
      url: 'chrome-extension://abcdefghijklmnop/workbench.html?section=insights',
    };
    const disabledReply = vi.fn();
    listener!(validWireMsg, wbSender, disabledReply);
    expect(disabledReply).toHaveBeenCalledWith({ ok: false, code: 'UNAVAILABLE' });
    expect(runHistorySpy).not.toHaveBeenCalled();
    listener!(markRead, wbSender, disabledReply);
    expect(disabledReply).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false }));
    expect(librarySpy).not.toHaveBeenCalled();

    const listReply = vi.fn();
    expect(
      listener!({ type: 'insights.listPartitions', viewer: 'alice' }, wbSender, listReply),
    ).toBe(true);
    await new Promise(r => setTimeout(r, 10));
    expect(listSpy).toHaveBeenCalledTimes(1);

    // 2. Experimental slice enabled: blocks popup, iframe, content script, and arbitrary `insights.accumulate`
    registerMessages(makeStubRuntime);
    for (const invalid of [
      { ...wbSender, url: resolveUrl('popup.html') }, { ...wbSender, frameId: 1 },
      { ...wbSender, frameId: undefined }, { ...wbSender, url: 'https://x.com/home' },
    ]) {
      listener!(markRead, invalid, vi.fn());
    }
    expect(librarySpy).not.toHaveBeenCalled();
    expect(listener!(markRead, wbSender, vi.fn())).toBe(true);
    expect(librarySpy).toHaveBeenCalledExactlyOnceWith(markRead);

    const popupHistReply = vi.fn();
    listener!(
      validWireMsg,
      { id: 'abcdefghijklmnop', frameId: 0, url: 'chrome-extension://abcdefghijklmnop/popup.html' },
      popupHistReply,
    );
    expect(popupHistReply).toHaveBeenCalledWith({ ok: false, code: 'FORBIDDEN' });

    const contentHistReply = vi.fn();
    listener!(
      validWireMsg,
      { id: 'abcdefghijklmnop', frameId: 0, url: 'https://x.com/home', tab: { id: 3 } },
      contentHistReply,
    );
    expect(contentHistReply).not.toHaveBeenCalled();

    const accumulateReply = vi.fn();
    listener!(
      { type: 'insights.accumulate', viewer: 'alice', deltas: { masked_posts_count: 1 } },
      wbSender,
      accumulateReply,
    );
    expect(accumulateReply).toHaveBeenCalledWith({ ok: false, code: 'INVALID_INPUT' });
    expect(runHistorySpy).not.toHaveBeenCalled();

    const okHistReply = vi.fn();
    expect(listener!(validWireMsg, wbSender, okHistReply)).toBe(true);
    await new Promise(r => setTimeout(r, 10));
    expect(runHistorySpy).toHaveBeenCalledWith(validWireMsg);
    expect(okHistReply).toHaveBeenCalledWith({ ok: true, report: cleaned });
  });
});
