import { handleOf } from '@xh/domain';
import type { Post } from '@xh/domain';

export const articleSelector = 'article[data-testid="tweet"]';
export const cellSelector = '[data-testid="cellInnerDiv"]';

export function activeHomeTab(column: Element): Element | null {
  const selected = [...column.querySelectorAll('[role="tablist"] [role="tab"][aria-selected="true"]')]
    .filter(tab => !tab.closest('article, [data-testid="cellInnerDiv"], [aria-hidden="true"], [hidden]'));
  return selected.length === 1 ? (selected[0] ?? null) : null;
}

// Both home timelines share /home. Never infer the active feed from the URL or tab order.
export function recommendedTab(column: Element): Element | null {
  const tab = activeHomeTab(column);
  if (!tab) return null;
  const name = (tab.textContent?.trim() || tab.getAttribute('aria-label') || '').trim();
  return /^(?:为你推荐|為你推薦|為您推薦|推荐|推薦|For\s+you|おすすめ|추천|Para ti|Pour vous|Für dich)$/iu.test(name)
    ? tab : null;
}

// The embedded author can have a second User-Name slot and its own time
// inside a focusable link even when the quoteTweet marker is absent.
function isOuter(article: Element, node: Element): boolean {
  const embedded = node.closest('[data-testid="quoteTweet"], div[role="link"][tabindex="0"]');
  return node.closest('article') === article && (!embedded || !article.contains(embedded));
}

// X renders the More menu outside the article. Only an exact, positive
// "Unfollow @author" action may grant protection. Never infer a negative.
export function menuConfirmsFollowing(article: HTMLElement, caret: Element, layers: Element, author: string) {
  const expanded = document.querySelectorAll('[data-testid="caret"][aria-expanded="true"]');
  if (expanded.length !== 1 || expanded[0] !== caret || !isOuter(article, caret)) return false;
  const menus = layers.querySelectorAll('[role="menu"]');
  const menu = menus[0];
  if (menus.length !== 1 || !menu || menu.closest('[hidden], [aria-hidden="true"]')) return false;
  const signals = [...menu.querySelectorAll('[role="menuitem"]')]
    .filter(item => !item.closest('[hidden], [aria-hidden="true"]'))
    .map(item => /^(取消关注|取消關注|取消跟隨|Unfollow|关注|關注|跟隨|Follow)\s*(@\w+)$/i.exec(item.textContent.trim()))
    .filter(match => match !== null);
  const signal = signals[0];
  return signals.length === 1 && !!signal && /^(取消|unfollow)/i.test(signal[1]!) && handleOf(signal[2]!) === author;
}

export function outerUserNameSlot(article: HTMLElement): HTMLElement | null {
  const slots = [...article.querySelectorAll<HTMLElement>('[data-testid="User-Name"]')].filter(
    el => isOuter(article, el),
  );
  return slots.length === 1 ? (slots[0] ?? null) : null;
}

export function currentViewer(): string | null {
  const links = document.querySelectorAll('a[data-testid="AppTabBar_Profile_Link"]');
  if (links.length !== 1) return null;
  const path = links[0]?.getAttribute('href') ?? '';
  return handleOf(/^\/(\w+)\/?$/.exec(path)?.[1] ?? '');
}

// Only accept an explicit action for *this* author. A missing button says nothing.
function relationship(article: Element, author: string): Post['relation'] | 'ambiguous' {
  const controls = article.querySelectorAll('[data-testid$="-follow"], [data-testid$="-unfollow"]');
  if (controls.length === 0) return 'unknown';
  if (controls.length !== 1) return 'ambiguous';
  const control = controls[0]!;
  const label = control.getAttribute('aria-label') ?? '';
  if (!isOuter(article, control) ||
      !control.matches('button, [role="button"]')) return 'ambiguous';
  const mentions = label.match(/@[a-zA-Z0-9_]+/g);
  if (mentions?.length !== 1 || handleOf(mentions[0]!) !== author) return 'ambiguous';
  if (control.getAttribute('data-testid')?.endsWith('-unfollow')) return 'following';
  return /^(?:Follow\s+|关注\s*|跟隨\s*)@\w+$/i.test(label) ? 'not-following' : 'ambiguous';
}

export function readPost(article: HTMLElement): Post | null {
  if (article.parentElement?.closest('article, [data-testid="quoteTweet"]')) return null;
  // Reject ambiguous timestamps instead of reading the first link inside a quote.
  const links = [...article.querySelectorAll('[data-testid="User-Name"] a[href] time')]
    .filter(el => isOuter(article, el));
  if (links.length !== 1) return null;
  const href = links[0]?.closest('a')?.getAttribute('href') ?? '';
  const match = /^\/(\w+)\/status\/([0-9]+)\/?$/.exec(href);
  const author = handleOf(match?.[1] ?? '');
  if (!author || !match?.[2]) return null;
  const slot = outerUserNameSlot(article);
  const profiles = [...(slot?.querySelectorAll('a[href]') ?? [])]
    .filter(el => isOuter(article, el))
    .map(link => /^\/(\w+)\/?$/.exec(link.getAttribute('href') ?? '')?.[1]);
  if (profiles.some(name => name && handleOf(name) !== author)) return null;
  const relation = relationship(article, author);
  return {
    id: match[2], author, relation: relation === 'ambiguous' ? 'unknown' : relation,
    ...(relation === 'ambiguous' || !slot ? { relationConflict: true } : {}),
    // A social context may be a repost by a followed account. Leave it intact.
    viaOtherAccount: !!article.closest(cellSelector)?.querySelector('[data-testid="socialContext"]')
      || !!article.querySelector('[data-testid="socialContext"]'),
  };
}
