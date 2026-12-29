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

export function outerUserNameSlot(article: HTMLElement): HTMLElement | null {
  const slots = [...article.querySelectorAll<HTMLElement>('[data-testid="User-Name"]')].filter(
    el => el.closest('article') === article && !el.closest('[data-testid="quoteTweet"]'),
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
function relationship(article: Element, author: string): Post['relation'] {
  const controls = article.querySelectorAll('[data-testid$="-follow"], [data-testid$="-unfollow"]');
  if (controls.length !== 1) return 'unknown';
  const control = controls[0]!;
  const label = control.getAttribute('aria-label') ?? '';
  if (control.closest('article') !== article || control.closest('[data-testid="quoteTweet"]') ||
      !control.matches('button, [role="button"]')) return 'unknown';
  const mentions = label.match(/@[a-zA-Z0-9_]+/g);
  if (mentions?.length !== 1 || handleOf(mentions[0]!) !== author) return 'unknown';
  if (control.getAttribute('data-testid')?.endsWith('-unfollow')) return 'following';
  return /^(?:Follow\s+|关注\s*|跟隨\s*)@\w+$/i.test(label) ? 'not-following' : 'unknown';
}

export function readPost(article: HTMLElement): Post | null {
  if (article.parentElement?.closest('article, [data-testid="quoteTweet"]')) return null;
  // Reject ambiguous timestamps instead of reading the first link inside a quote.
  const links = [...article.querySelectorAll('[data-testid="User-Name"] a[href] time')]
    .filter(el => el.closest('article') === article && !el.closest('[data-testid="quoteTweet"]'));
  if (links.length !== 1) return null;
  const href = links[0]?.closest('a')?.getAttribute('href') ?? '';
  const match = /^\/(\w+)\/status\/([0-9]+)\/?$/.exec(href);
  const author = handleOf(match?.[1] ?? '');
  if (!author || !match?.[2]) return null;
  return {
    id: match[2], author, relation: relationship(article, author),
    // A social context may be a repost by a followed account. Leave it intact.
    viaOtherAccount: !!article.closest(cellSelector)?.querySelector('[data-testid="socialContext"]')
      || !!article.querySelector('[data-testid="socialContext"]'),
  };
}
