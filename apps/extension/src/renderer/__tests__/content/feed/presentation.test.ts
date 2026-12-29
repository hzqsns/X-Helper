// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPresentation } from '../../../content/feed/presentation';

function rect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: 540,
    width: 540,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('hardened virtualizer presentation & gap probe', () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it('orders virtualized rows by translateY so recycled out-of-order DOM siblings do not trigger false fallback', async () => {
    const column = document.createElement('main');
    const virtual = document.createElement('section');
    virtual.style.position = 'relative';
    // Deliberately put recycled rowBottom (y=143 after reflow) BEFORE rowTop (y=0) in DOM child order!
    virtual.innerHTML = `
      <div id="cBottom" data-testid="cellInnerDiv" style="position:absolute;transform:translateY(143px)">
        <article data-testid="tweet" id="aBottom"></article>
      </div>
      <div id="cHidden" data-testid="cellInnerDiv" style="position:absolute;transform:translateY(143px)">
        <article data-testid="tweet" id="aHidden"></article>
      </div>
      <div id="cSpacer" data-testid="cellInnerDiv" style="position:absolute;transform:translateY(143px)"></div>
      <div id="cTop" data-testid="cellInnerDiv" style="position:absolute;transform:translateY(0px)">
        <article data-testid="tweet" id="aTop"></article>
      </div>
    `;
    column.append(virtual);
    document.body.append(column);

    const cTop = column.querySelector<HTMLElement>('#cTop')!;
    const cHidden = column.querySelector<HTMLElement>('#cHidden')!;
    const cSpacer = column.querySelector<HTMLElement>('#cSpacer')!;
    const cBottom = column.querySelector<HTMLElement>('#cBottom')!;
    const aHidden = column.querySelector<HTMLElement>('#aHidden')!;

    vi.spyOn(cTop, 'getBoundingClientRect').mockImplementation(() => rect(0, 143));
    vi.spyOn(cHidden, 'getBoundingClientRect').mockImplementation(() =>
      cHidden.style.display === 'none' ? rect(0, 0) : rect(143, 32),
    );
    vi.spyOn(cSpacer, 'getBoundingClientRect').mockImplementation(() => rect(143, 0));
    vi.spyOn(cBottom, 'getBoundingClientRect').mockImplementation(() => rect(143, 143));

    const queue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      queue.push(cb);
      return queue.length;
    });

    const pres = createPresentation(column, false, el => {
      pres.apply(el, 'demo/2', 'demo', () => {});
    });
    pres.apply(aHidden, 'demo/2', 'demo', () => {});
    expect(cHidden.style.display).toBe('none');

    // Drain 4 animation frames: out-of-order DOM siblings sorted by translateY have 0px gap -> stays hidden!
    for (let i = 0; i < 4 && queue.length; i++) {
      const fn = queue.shift()!;
      fn(16 * (i + 1));
    }
    expect(cHidden.style.display).toBe('none');
    expect(aHidden.querySelector('x-helper-cover')).toBeNull();
    pres.reset();
  });

  it('keeps shared multi-post compact bar at 32px without falsely escalating to full-height mask', () => {
    const column = document.createElement('main');
    column.innerHTML = `
      <div id="sharedCell" data-testid="cellInnerDiv" style="position:absolute;transform:translateY(0px)">
        <article data-testid="tweet" id="parentPost"><div>父帖</div></article>
        <article data-testid="tweet" id="replyPost"><div>好友回复</div></article>
      </div>
      <div id="nextCell" data-testid="cellInnerDiv" style="position:absolute;transform:translateY(400px)">
        <article data-testid="tweet" id="nextPost"></article>
      </div>
    `;
    document.body.append(column);
    const sharedCell = column.querySelector<HTMLElement>('#sharedCell')!;
    const nextCell = column.querySelector<HTMLElement>('#nextCell')!;
    const parentPost = column.querySelector<HTMLElement>('#parentPost')!;

    vi.spyOn(sharedCell, 'getBoundingClientRect').mockImplementation(() => rect(0, 132));
    vi.spyOn(nextCell, 'getBoundingClientRect').mockImplementation(() => rect(400, 140));

    const queue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      queue.push(cb);
      return queue.length;
    });

    const pres = createPresentation(column, false, el => {
      pres.apply(el, 'demo/1', 'demo', () => {}, '本次已隐藏 @demo');
    });
    pres.apply(parentPost, 'demo/1', 'demo', () => {}, '本次已隐藏 @demo');

    for (let i = 0; i < 4 && queue.length; i++) {
      queue.shift()!(16 * (i + 1));
    }
    const cover = parentPost.querySelector('x-helper-cover');
    expect(cover).not.toBeNull();
    expect(cover!.hasAttribute('compact')).toBe(true);
    expect(cover!.shadowRoot!.textContent).toContain('本次已隐藏 @demo');
    pres.reset();
  });
});
