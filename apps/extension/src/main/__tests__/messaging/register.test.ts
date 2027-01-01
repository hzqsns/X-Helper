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
  validInsightsBookmarkRatesMessage,
  validInsightsListPartitionsMessage,
  validLibraryMessage,
  validPatchPersonalMessage,
  validSendRefCardMessage,
} from '../../../messaging/registry';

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
});
