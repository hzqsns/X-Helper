import { describe, expect, it } from 'vitest';
import {
  MAX_REF_CARD_LINKS,
  MAX_REF_CARD_PAYLOAD_BYTES,
  MAX_REF_CARD_TEXT_CHARS,
  isValidDisplayedRefCardPost,
  isValidOpenRefCardPayload,
  isValidRefCardReqId,
  isValidSafeHttpsUrl,
  sameDisplayedRefCardPost,
  type DisplayedRefCardPost,
  type OpenRefCardPayload,
} from '../storage';

function makeValidPost(overrides: Partial<DisplayedRefCardPost> = {}): DisplayedRefCardPost {
  return {
    postId: '187200100200300',
    authorHandle: 'linmo_dev',
    authorName: '林默',
    publishedDate: '2026-12-28',
    text: '桌面参考卡最小契约测试正文',
    isExcerpt: false,
    externalLinks: [
      {
        url: 'https://github.com/electron/fuses',
        label: 'github.com/electron/fuses',
      },
    ],
    ...overrides,
  };
}

function makeValidPayload(overrides: Partial<OpenRefCardPayload> = {}): OpenRefCardPayload {
  return {
    partitionId: 'part_01mori',
    reqId: 'ref_req_001',
    sourceViewer: 'mori',
    displayedPost: makeValidPost(),
    ...overrides,
  };
}

describe('DT-01 reference card contracts & strict payload bounds', () => {
  it('accepts valid payloads including short links, excerpts, and link-only outer posts', () => {
    expect(isValidRefCardReqId('ref_req-01_ABC')).toBe(true);
    expect(isValidSafeHttpsUrl('https://github.com/electron/fuses')).toBe(true);
    expect(isValidOpenRefCardPayload(makeValidPayload())).toBe(true);
    expect(
      isValidOpenRefCardPayload(
        makeValidPayload({
          sourceViewer: '@mori',
          displayedPost: makeValidPost({
            text: '',
            isExcerpt: true,
            externalLinks: [{ url: 'https://t.co/abc123XYZ', label: 't.co/abc123XYZ', isShortLink: true }],
          }),
        }),
      ),
    ).toBe(true);
  });

  it('rejects malformed IDs, unsafe protocols, control characters, empty content, bundle smuggling, and oversized frames', () => {
    expect(isValidRefCardReqId('')).toBe(false);
    expect(isValidRefCardReqId('bad space')).toBe(false);
    expect(isValidRefCardReqId('a'.repeat(121))).toBe(false);

    expect(isValidSafeHttpsUrl('http://github.com/electron/fuses')).toBe(false);
    expect(isValidSafeHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isValidSafeHttpsUrl('file:///etc/passwd')).toBe(false);
    expect(isValidSafeHttpsUrl('https://example.com/with space')).toBe(false);

    // Non-numeric postId or unnormalized authorHandle
    expect(isValidDisplayedRefCardPost(makeValidPost({ postId: 'abc_123' }))).toBe(false);
    expect(isValidDisplayedRefCardPost(makeValidPost({ authorHandle: 'UpperCase' }))).toBe(false);
    expect(isValidDisplayedRefCardPost(makeValidPost({ authorHandle: '@mori' }))).toBe(false);

    // Control characters or empty metadata
    expect(isValidDisplayedRefCardPost(makeValidPost({ authorName: '   ' }))).toBe(false);
    expect(isValidDisplayedRefCardPost(makeValidPost({ authorName: '林默\n伪造' }))).toBe(false);
    expect(isValidDisplayedRefCardPost(makeValidPost({ publishedDate: '' }))).toBe(false);
    expect(isValidDisplayedRefCardPost(makeValidPost({ text: 'bad\u0000nul' }))).toBe(false);

    // Empty text AND empty links
    expect(isValidDisplayedRefCardPost(makeValidPost({ text: '   ', externalLinks: [] }))).toBe(false);

    // Exceeding text length, link count, or total UTF-8 byte budget (multi-byte CJK chars)
    expect(
      isValidDisplayedRefCardPost(makeValidPost({ text: 'a'.repeat(MAX_REF_CARD_TEXT_CHARS + 1) })),
    ).toBe(false);
    expect(
      isValidDisplayedRefCardPost(
        makeValidPost({
          externalLinks: Array.from({ length: MAX_REF_CARD_LINKS + 1 }, (_, i) => ({
            url: `https://example.com/${i}`,
            label: `link-${i}`,
          })),
        }),
      ),
    ).toBe(false);

    // Multi-byte UTF-8 payload exceeding 64 KiB even when individual string char counts are under char caps
    const heavyLinks = Array.from({ length: 30 }, (_, i) => ({
      url: `https://example.com/item/${i}/${'a'.repeat(1800)}`,
      label: '测'.repeat(200),
    }));
    const oversizedPayload = makeValidPayload({
      displayedPost: makeValidPost({
        text: '汉'.repeat(12_000),
        externalLinks: heavyLinks,
      }),
    });
    expect(JSON.stringify(oversizedPayload).length).toBeGreaterThan(MAX_REF_CARD_PAYLOAD_BYTES / 2);
    expect(isValidOpenRefCardPayload(oversizedPayload)).toBe(false);

    // Rejects smuggled `bundle` key
    expect(
      isValidOpenRefCardPayload({
        ...makeValidPayload(),
        bundle: {},
      }),
    ).toBe(false);
  });

  it('detects any field tamper in sameDisplayedRefCardPost', () => {
    const base = makeValidPost();
    expect(sameDisplayedRefCardPost(base, makeValidPost())).toBe(true);
    expect(sameDisplayedRefCardPost(base, makeValidPost({ text: '被篡改正文' }))).toBe(false);
    expect(sameDisplayedRefCardPost(base, makeValidPost({ authorHandle: 'other' }))).toBe(false);
    expect(sameDisplayedRefCardPost(base, makeValidPost({ authorName: 'Other' }))).toBe(false);
    expect(sameDisplayedRefCardPost(base, makeValidPost({ publishedDate: '2026-12-29' }))).toBe(false);
    expect(sameDisplayedRefCardPost(base, makeValidPost({ isExcerpt: true }))).toBe(false);
    expect(
      sameDisplayedRefCardPost(
        base,
        makeValidPost({
          externalLinks: [{ url: 'https://evil.example/phish', label: 'github.com/electron/fuses' }],
        }),
      ),
    ).toBe(false);
  });
});
