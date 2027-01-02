import {
  MAX_REF_CARD_LINKS,
  isValidDisplayedRefCardPost,
  isValidSafeHttpsUrl,
  type DisplayedRefCardPost,
  type ExternalLink,
} from '@xh/contracts';
import { handleOf } from '@xh/domain';
import { outerUserNameSlot, readPost } from './post';

const EXCLUDED_TEXT_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'x-helper-cover',
  'x-helper-shield',
]);

function isInternalXHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'x.com' ||
    h.endsWith('.x.com') ||
    h === 'twitter.com' ||
    h.endsWith('.twitter.com') ||
    h === 'twimg.com' ||
    h.endsWith('.twimg.com')
  );
}

function getComputedStyleSafe(el: Element): CSSStyleDeclaration | null {
  const view = el.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null);
  if (!view || typeof view.getComputedStyle !== 'function') return null;
  try {
    return view.getComputedStyle(el);
  } catch {
    return null;
  }
}

function hasRealBrowserLayout(article: HTMLElement): boolean {
  const rect = article.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function isInsideClosedDetails(el: Element): boolean {
  let cur: Element | null = el;
  while (cur && cur !== cur.ownerDocument?.documentElement) {
    const parentDetails: HTMLDetailsElement | null = cur.parentElement?.closest('details') ?? null;
    if (!parentDetails) return false;
    if (!parentDetails.hasAttribute('open')) {
      const summary = el.closest('summary');
      if (!summary || summary.parentElement !== parentDetails) {
        return true;
      }
    }
    cur = parentDetails;
  }
  return false;
}

function isSingleNodeVisuallyHidden(node: Element, isTargetElement: boolean): boolean {
  if (EXCLUDED_TEXT_TAGS.has(node.localName)) return true;
  if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return true;
  if (node.hasAttribute('inert') || (node instanceof HTMLElement && node.inert === true)) return true;

  if (node instanceof HTMLElement) {
    const inlineDisplay = node.style.display.trim().toLowerCase();
    const inlineVisibility = node.style.visibility.trim().toLowerCase();
    const inlineOpacity = node.style.opacity.trim();
    const inlineCv = node.style.getPropertyValue('content-visibility').trim().toLowerCase();
    if (inlineDisplay === 'none') return true;
    if (inlineVisibility === 'hidden' || inlineVisibility === 'collapse') return true;
    if (inlineOpacity !== '' && Number(inlineOpacity) <= 0) return true;
    if (inlineCv === 'hidden') return true;
    if (isTargetElement && node.style.fontSize.trim() === '0px') return true;
  }

  const cs = getComputedStyleSafe(node);
  if (cs) {
    const display = (cs.display || '').trim().toLowerCase();
    if (display === 'none') return true;

    const visibility = (cs.visibility || '').trim().toLowerCase();
    if (visibility === 'hidden' || visibility === 'collapse') return true;

    const opacity = (cs.opacity || '').trim();
    if (opacity !== '' && Number(opacity) <= 0) return true;

    const contentVisibility = (
      cs.getPropertyValue('content-visibility') ||
      (cs as CSSStyleDeclaration & { contentVisibility?: string }).contentVisibility ||
      ''
    )
      .trim()
      .toLowerCase();
    if (contentVisibility === 'hidden') return true;

    if (isTargetElement && (cs.fontSize || '').trim() === '0px') return true;
    const clipPath = (cs.getPropertyValue('clip-path') || '').trim().toLowerCase();
    if (clipPath === 'inset(100%)' || clipPath === 'inset(50%)' || clipPath === 'circle(0px)') {
      return true;
    }
  }

  return false;
}

/**
 * Walks `el` and every ancestor up to `documentElement` so CSS rules applied via class,
 * stylesheet, or ancestor (`display:none`, `visibility:hidden`, `opacity:0`, `content-visibility:hidden`,
 * `hidden`, `aria-hidden`, `inert`, closed `<details>`) exclude the entire subtree.
 */
export function isHiddenFromScreen(el: Element, realLayout = false): boolean {
  if (isInsideClosedDetails(el)) return true;

  let cur: Element | null = el;
  const docEl = el.ownerDocument?.documentElement ?? null;
  while (cur && cur !== docEl) {
    if (isSingleNodeVisuallyHidden(cur, cur === el)) return true;
    cur = cur.parentElement;
  }

  if (realLayout && el.localName !== 'br') {
    const cs = getComputedStyleSafe(el);
    if (cs?.display !== 'contents') {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return true;
    }
  }

  return false;
}

function isOutsideOuterArticleScope(el: Element, outerArticle: HTMLElement): boolean {
  if (el === outerArticle) return false;
  if (el.localName === 'article') return true;
  if (el.closest('article') !== outerArticle) return true;
  const embedded = el.closest('[data-testid="quoteTweet"], div[role="link"][tabindex="0"]');
  if (embedded && outerArticle.contains(embedded)) return true;
  return false;
}

function stripDisallowedControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || (code >= 0x20 && code !== 0x7f)) {
      out += raw[i]!;
    }
  }
  return out;
}

function extractVisibleText(
  root: Node,
  outerArticle: HTMLElement,
  realLayout: boolean,
  options?: { excludeTime?: boolean; excludeShowMore?: boolean },
): string {
  if (root.nodeType === Node.TEXT_NODE) {
    return stripDisallowedControlChars(root.nodeValue ?? '');
  }
  if (root.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }
  const el = root as Element;
  if (EXCLUDED_TEXT_TAGS.has(el.localName)) return '';
  if (isOutsideOuterArticleScope(el, outerArticle)) return '';
  if (options?.excludeTime && el.localName === 'time') return '';
  if (options?.excludeShowMore && el.getAttribute('data-testid') === 'tweet-text-show-more-link') return '';
  if (el.localName === 'br') return '\n';
  if (isHiddenFromScreen(el, realLayout)) return '';

  let out = '';
  for (const child of el.childNodes) {
    out += extractVisibleText(child, outerArticle, realLayout, options);
  }
  return out;
}

function boxHasIndeterminateCssClip(box: HTMLElement, realLayout: boolean): boolean {
  const cs = getComputedStyleSafe(box);
  if (!cs) return false;

  const ov = (cs.overflow || '').trim().toLowerCase();
  const ovX = (cs.overflowX || ov).trim().toLowerCase();
  const ovY = (cs.overflowY || ov).trim().toLowerCase();
  const clamp = (
    cs.getPropertyValue('-webkit-line-clamp') ||
    (cs as CSSStyleDeclaration & { webkitLineClamp?: string }).webkitLineClamp ||
    cs.getPropertyValue('line-clamp') ||
    box.style.getPropertyValue('-webkit-line-clamp') ||
    (box.style as CSSStyleDeclaration & { webkitLineClamp?: string }).webkitLineClamp ||
    ''
  ).trim();
  const hasPositiveClamp = /^[1-9]\d*$/.test(clamp);
  const clipsY = ovY === 'hidden' || ovY === 'clip';
  const clipsX = ovX === 'hidden' || ovX === 'clip';
  const ellipsis = (cs.textOverflow || box.style.textOverflow || '').trim().toLowerCase() === 'ellipsis';

  if (realLayout) {
    if ((clipsY || hasPositiveClamp) && box.clientHeight > 0 && box.scrollHeight > box.clientHeight + 2) {
      return true;
    }
    if (clipsY && box.clientHeight === 0 && box.scrollHeight > 0) {
      return true;
    }
    if (!box.closest('a') && (clipsX || ellipsis) && box.clientWidth > 0 && box.scrollWidth > box.clientWidth + 2) {
      return true;
    }
    return false;
  }

  // Non-layout synthetic DOM fallback: reject explicit line-clamp, max-height, or fixed-height clipping containers
  if (hasPositiveClamp && (clipsY || ov === 'hidden' || ov === 'clip')) {
    return true;
  }
  const maxH = (cs.maxHeight || box.style.maxHeight || '').trim().toLowerCase();
  if ((clipsY || ov === 'hidden' || ov === 'clip') && maxH !== '' && maxH !== 'none') {
    return true;
  }
  const fixedH = (cs.height || box.style.height || '').trim().toLowerCase();
  if ((clipsY || ov === 'hidden' || ov === 'clip') && fixedH !== '' && fixedH !== 'auto') {
    return true;
  }
  if (!box.closest('a') && clipsX && ellipsis) {
    return true;
  }
  return false;
}

/**
 * Rejects text blocks whose visual truncation boundary cannot be determined from DOM structure
 * (e.g. CSS `overflow: hidden` + `max-height`, `-webkit-line-clamp`, or `text-overflow: ellipsis`
 * clipping overflowing text inside a single DOM node).
 */
function hasIndeterminateTruncation(
  textRoot: HTMLElement,
  outerArticle: HTMLElement,
  realLayout: boolean,
): boolean {
  let ancestor: HTMLElement | null = textRoot;
  while (ancestor && ancestor !== outerArticle.parentElement) {
    if (boxHasIndeterminateCssClip(ancestor, realLayout)) return true;
    if (ancestor === outerArticle) break;
    ancestor = ancestor.parentElement;
  }

  for (const child of textRoot.querySelectorAll<HTMLElement>('*')) {
    if (isOutsideOuterArticleScope(child, outerArticle)) continue;
    if (isHiddenFromScreen(child, realLayout)) continue;
    if (boxHasIndeterminateCssClip(child, realLayout)) return true;
  }
  return false;
}

function detectOuterIsExcerpt(article: HTMLElement, realLayout: boolean): boolean {
  const explicitMarkers = [
    ...article.querySelectorAll('[data-testid="tweet-text-show-more-link"]'),
  ].filter(
    el => !isOutsideOuterArticleScope(el, article) && !isHiddenFromScreen(el, realLayout),
  );
  if (explicitMarkers.length > 0) return true;

  const candidates = [
    ...article.querySelectorAll('button, a, [role="button"], [role="link"]'),
  ].filter(
    el =>
      !isOutsideOuterArticleScope(el, article) &&
      !el.closest('[data-testid="User-Name"]') &&
      !el.closest('x-helper-cover, x-helper-shield') &&
      !isHiddenFromScreen(el, realLayout),
  );
  return candidates.some(el => {
    const label = extractVisibleText(el, article, realLayout).replace(/\s+/g, ' ').trim();
    return /^(?:显示更多|顯示更多|Show\s+more)$/i.test(label);
  });
}

function extractOuterVisibleLinks(article: HTMLElement, realLayout: boolean): ExternalLink[] {
  const containers = [
    ...article.querySelectorAll<HTMLElement>('[data-testid="tweetText"], [data-testid="card.wrapper"]'),
  ].filter(
    el => !isOutsideOuterArticleScope(el, article) && !isHiddenFromScreen(el, realLayout),
  );

  const seen = new Set<string>();
  const links: ExternalLink[] = [];
  for (const container of containers) {
    for (const anchor of container.querySelectorAll('a[href]')) {
      if (links.length >= MAX_REF_CARD_LINKS) break;
      if (
        isOutsideOuterArticleScope(anchor, article) ||
        anchor.closest('[data-testid="User-Name"]') ||
        anchor.getAttribute('data-testid') === 'tweet-text-show-more-link' ||
        isHiddenFromScreen(anchor, realLayout)
      ) {
        continue;
      }
      const rawHref = anchor.getAttribute('href')?.trim() ?? '';
      if (!isValidSafeHttpsUrl(rawHref) || seen.has(rawHref)) continue;
      let hostname: string;
      try {
        hostname = new URL(rawHref).hostname.toLowerCase();
      } catch {
        continue;
      }
      if (isInternalXHostname(hostname)) continue;
      const visibleLabel = extractVisibleText(anchor, article, realLayout)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 512);
      if (!visibleLabel) continue;
      seen.add(rawHref);
      links.push({
        url: rawHref,
        label: visibleLabel,
        ...(hostname === 't.co' ? { isShortLink: true } : {}),
      });
    }
  }
  return links;
}

/**
 * Strictly extracts ONLY the currently visible outer post snapshot for `DT-01`:
 * - Excludes all nested `<article>` elements (whether or not marked `quoteTweet`)
 * - Uses computed styles + full ancestor chain to strip `display:none`, `visibility:hidden`,
 *   `opacity:0`, `content-visibility:hidden`, `hidden`, `aria-hidden`, `inert`, and zero-size boxes
 * - Rejects posts with indeterminate CSS overflow truncation (`max-height`/`line-clamp`/`ellipsis`)
 * - Performs zero background fetch or `t.co` expansion
 */
function readVisiblePost(article: HTMLElement): DisplayedRefCardPost | null {
  const post = readPost(article);
  if (!post) return null;
  const realLayout = hasRealBrowserLayout(article);
  if (article.querySelector('x-helper-cover') || isHiddenFromScreen(article, realLayout)) {
    return null;
  }

  const slot = outerUserNameSlot(article);
  if (!slot || isOutsideOuterArticleScope(slot, article) || isHiddenFromScreen(slot, realLayout)) {
    return null;
  }

  const visibleTimes = [...slot.querySelectorAll('a[href] time')].filter(
    t => !isOutsideOuterArticleScope(t, article) && !isHiddenFromScreen(t, realLayout),
  );
  if (visibleTimes.length !== 1) return null;
  const timeEl = visibleTimes[0]!;
  const visibleTimeText = extractVisibleText(timeEl, article, realLayout).replace(/\s+/g, ' ').trim();
  if (!visibleTimeText) return null;
  const dtAttr = timeEl.getAttribute('datetime')?.trim() ?? '';
  const isoDate = /^(\d{4}-\d{2}-\d{2})(?:$|T|\s)/.exec(dtAttr)?.[1];
  const publishedDate = (isoDate ?? visibleTimeText).slice(0, 40);

  const slotTextWithoutTime = extractVisibleText(slot, article, realLayout, { excludeTime: true });
  const slotMentions = slotTextWithoutTime.match(/@[A-Za-z0-9_]+/g) ?? [];
  if (slotMentions.some(m => handleOf(m) !== post.author)) {
    return null;
  }
  const rawDisplayName = slotTextWithoutTime
    .replace(/@[A-Za-z0-9_]+/g, ' ')
    .replace(/[·•]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const authorName = rawDisplayName || `@${post.author}`;

  const outerTextNodes = [...article.querySelectorAll<HTMLElement>('[data-testid="tweetText"]')].filter(
    el => !isOutsideOuterArticleScope(el, article),
  );
  if (outerTextNodes.length > 1) return null;

  let text = '';
  if (outerTextNodes.length === 1) {
    const outerTextEl = outerTextNodes[0]!;
    if (!isHiddenFromScreen(outerTextEl, realLayout)) {
      if (hasIndeterminateTruncation(outerTextEl, article, realLayout)) {
        return null;
      }
      text = extractVisibleText(outerTextEl, article, realLayout, { excludeShowMore: true }).trim();
    }
  }

  // Also reject card wrappers with indeterminate CSS text clipping if there is no outer text
  for (const cardWrap of article.querySelectorAll<HTMLElement>('[data-testid="card.wrapper"]')) {
    if (isOutsideOuterArticleScope(cardWrap, article) || isHiddenFromScreen(cardWrap, realLayout)) {
      continue;
    }
    if (realLayout && boxHasIndeterminateCssClip(cardWrap, realLayout) && !text) {
      return null;
    }
  }

  const externalLinks = extractOuterVisibleLinks(article, realLayout);
  const isExcerpt = detectOuterIsExcerpt(article, realLayout);

  const candidate: DisplayedRefCardPost = {
    postId: post.id,
    authorHandle: post.author,
    authorName,
    publishedDate,
    text,
    isExcerpt,
    externalLinks,
  };
  return candidate;
}

export function readDisplayedRefPost(article: HTMLElement): DisplayedRefCardPost | null {
  const candidate = readVisiblePost(article);
  return isValidDisplayedRefCardPost(candidate) ? candidate : null;
}

// Manual bookmarks and reference cards see the same outer post. The smaller
// reference card payload cap must not truncate or reject a long bookmark.
export function readDisplayedBookmark(article: HTMLElement): DisplayedRefCardPost | null {
  const post = readVisiblePost(article);
  if (!post?.text || post.text.length > 64_000) return null;
  return { ...post, externalLinks: post.externalLinks.slice(0, 32) };
}
