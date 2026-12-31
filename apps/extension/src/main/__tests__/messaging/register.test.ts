import { describe, expect, it } from 'vitest';
import { isTrustedExtensionUiUrl, isTrustedXTopFrameSender } from '../../../messaging/register';
import {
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
