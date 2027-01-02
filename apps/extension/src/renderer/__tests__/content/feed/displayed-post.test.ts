// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readDisplayedRefPost } from '../../../content/feed/displayed-post';

afterEach(() => {
  document.head.replaceChildren();
  document.body.replaceChildren();
});

function mountWithStyles(cssText: string, innerHtml: string): HTMLElement {
  if (cssText) {
    const style = document.createElement('style');
    style.textContent = cssText;
    document.head.append(style);
  }
  const wrap = document.createElement('div');
  wrap.innerHTML = innerHtml;
  document.body.append(wrap);
  return wrap.querySelector('article')!;
}

describe('readDisplayedRefPost computed-style privacy filtering, unmarked nested article exclusion & truncation gate', () => {
  it('excludes class-styled display:none, visibility:hidden, opacity:0, content-visibility:hidden (direct & ancestor) and unmarked nested <article>', () => {
    const article = mountWithStyles(
      `
        .cls-none { display: none; }
        .cls-vis { visibility: hidden; }
        .cls-op { opacity: 0; }
        .cls-cv { content-visibility: hidden; }
      `,
      `
      <article data-testid="tweet">
        <div data-testid="User-Name">
          <span>林默</span>
          <a href="/linmo_dev/status/901001">@linmo_dev · <time datetime="2026-12-28T06:30:00.000Z">2小时</time></a>
        </div>
        <div data-testid="tweetText">
          shown
          <span class="cls-none">HIDDEN_NONE <a href="https://evil.example/none">none</a></span>
          <span class="cls-vis"><span>HIDDEN_VIS <a href="https://evil.example/vis">vis</a></span></span>
          <div class="cls-op"><span>HIDDEN_OP <a href="https://evil.example/op">op</a></span></div>
          <div class="cls-cv"><span>HIDDEN_CV <a href="https://evil.example/cv">cv</a></span></div>
          <span hidden>HIDDEN_ATTR <a href="https://evil.example/attr">attr</a></span>
          <span style="display:none">HIDDEN_INLINE <a href="https://evil.example/inline">inline</a></span>
          <details><summary>摘要可见</summary><span>HIDDEN_DETAILS <a href="https://evil.example/details">details</a></span></details>
          <article>
            <div data-testid="User-Name"><a href="/nested_plain/status/555">@nested_plain <time>3h</time></a></div>
            <div data-testid="tweetText">HIDDEN_UNMARKED_ARTICLE <a href="https://evil.example/nested-article">nested</a></div>
          </article>
          <a href="https://github.com/electron/fuses">github.com/electron/fuses</a>
        </div>
        <button data-testid="tweet-text-show-more-link" type="button">显示更多</button>
        <article>
          <div>外层兄弟级嵌套未标 quoteTweet 的 article <a href="https://evil.example/sibling-nested">sib</a></div>
        </article>
        <div data-testid="quoteTweet">
          <div data-testid="User-Name"><a href="/quoted_user/status/777">@quoted_user <time>4h</time></a></div>
          <div data-testid="tweetText">HIDDEN_QUOTE <a href="https://evil.example/quote">quote</a></div>
        </div>
        <div role="link" tabindex="0">
          <div data-testid="User-Name"><a href="/focus_quote/status/888">@focus_quote <time>5h</time></a></div>
          <div data-testid="tweetText">HIDDEN_FOCUSABLE_QUOTE <a href="https://evil.example/focus-quote">focus-quote</a></div>
        </div>
      </article>
      `,
    );

    const snap = readDisplayedRefPost(article);
    expect(snap).not.toBeNull();
    expect(snap?.postId).toBe('901001');
    expect(snap?.authorHandle).toBe('linmo_dev');
    expect(snap?.authorName).toBe('林默');
    expect(snap?.publishedDate).toBe('2026-12-28');
    expect(snap?.isExcerpt).toBe(true);
    expect(snap?.text).toContain('shown');
    expect(snap?.text).toContain('摘要可见');
    for (const forbidden of [
      'HIDDEN_NONE',
      'HIDDEN_VIS',
      'HIDDEN_OP',
      'HIDDEN_CV',
      'HIDDEN_ATTR',
      'HIDDEN_INLINE',
      'HIDDEN_DETAILS',
      'HIDDEN_UNMARKED_ARTICLE',
      '外层兄弟级嵌套',
      'HIDDEN_QUOTE',
      'HIDDEN_FOCUSABLE_QUOTE',
      '显示更多',
    ]) {
      expect(snap?.text).not.toContain(forbidden);
    }
    expect(snap?.externalLinks).toEqual([
      { url: 'https://github.com/electron/fuses', label: 'github.com/electron/fuses' },
    ]);
  });

  it('supports short-link-only outer posts while keeping isShortLink=true and zero network expansion', () => {
    const article = mountWithStyles(
      '',
      `
      <article data-testid="tweet">
        <div data-testid="User-Name"><a href="/mori/status/901002">@mori <time>45m</time></a></div>
        <div data-testid="card.wrapper">
          <a href="https://t.co/shortOnly99">t.co/shortOnly99</a>
        </div>
      </article>
      `,
    );

    expect(readDisplayedRefPost(article)).toEqual({
      postId: '901002',
      authorHandle: 'mori',
      authorName: '@mori',
      publishedDate: '45m',
      text: '',
      isExcerpt: false,
      externalLinks: [{ url: 'https://t.co/shortOnly99', label: 't.co/shortOnly99', isShortLink: true }],
    });
  });

  it('rejects indeterminate CSS truncation ranges (line-clamp / max-height / fixed-height / ellipsis overflow), ambiguous handles, masked posts, and nested articles', () => {
    const clamped = mountWithStyles(
      '.clamped { height: 36px; overflow: hidden; }',
      `
      <article data-testid="tweet">
        <div data-testid="User-Name"><a href="/alice/status/201">@alice <time>1h</time></a></div>
        <div data-testid="tweetText" class="clamped">第一行可见但后续被 CSS 截断无法确定边界</div>
      </article>
      `,
    );
    expect(readDisplayedRefPost(clamped)).toBeNull();

    const webkitLineClamped = mountWithStyles(
      '',
      `
      <article data-testid="tweet">
        <div data-testid="User-Name"><a href="/alice/status/2011">@alice <time>1h</time></a></div>
        <div data-testid="tweetText" id=" clamp-node">多行被 webkit-line-clamp 截断</div>
      </article>
      `,
    );
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const base = origGetComputedStyle(el);
      if (el.getAttribute('data-testid') === 'tweetText') {
        return new Proxy(base, {
          get(target, prop, receiver) {
            if (prop === 'overflow' || prop === 'overflowY') return 'hidden';
            if (prop === 'webkitLineClamp') return '2';
            if (prop === 'getPropertyValue') {
              return (name: string) => (name === '-webkit-line-clamp' ? '2' : target.getPropertyValue(name));
            }
            return Reflect.get(target, prop, receiver) as unknown;
          },
        });
      }
      return base;
    });
    try {
      expect(readDisplayedRefPost(webkitLineClamped)).toBeNull();
    } finally {
      styleSpy.mockRestore();
    }

    const maxHeightClipped = mountWithStyles(
      '',
      `
      <article data-testid="tweet">
        <div data-testid="User-Name"><a href="/alice/status/202">@alice <time>1h</time></a></div>
        <div data-testid="tweetText" style="max-height: 24px; overflow: hidden">无法确定截断位置的折叠容器</div>
      </article>
      `,
    );
    expect(readDisplayedRefPost(maxHeightClipped)).toBeNull();

    const ellipsisClipped = mountWithStyles(
      '.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      `
      <article data-testid="tweet">
        <div data-testid="User-Name"><a href="/alice/status/203">@alice <time>1h</time></a></div>
        <div data-testid="tweetText" class="ellipsis">单行省略号截断无法确定可见前缀范围</div>
      </article>
      `,
    );
    expect(readDisplayedRefPost(ellipsisClipped)).toBeNull();

    const spoofedAuthor = mountWithStyles(
      '',
      `
      <article data-testid="tweet">
        <div data-testid="User-Name"><span>@bob</span><a href="/alice/status/204"><time>1h</time></a></div>
        <div data-testid="tweetText">伪造身份</div>
      </article>
      `,
    );
    expect(readDisplayedRefPost(spoofedAuthor)).toBeNull();

    const nestedUnmarked = document.createElement('div');
    nestedUnmarked.innerHTML = `
      <article data-testid="tweet">
        <div data-testid="User-Name"><a href="/outer/status/205">@outer <time>1h</time></a></div>
        <article data-testid="tweet" id="inner-unmarked">
          <div data-testid="User-Name"><a href="/inner/status/206">@inner <time>1h</time></a></div>
          <div data-testid="tweetText">内层嵌套 article 自身不可作为独立原帖读取</div>
        </article>
      </article>
    `;
    document.body.append(nestedUnmarked);
    expect(readDisplayedRefPost(nestedUnmarked.querySelector<HTMLElement>('#inner-unmarked')!)).toBeNull();
  });
});
