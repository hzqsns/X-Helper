import {
  MAX_REF_CARD_LINKS,
  isValidNumericPostId,
  isValidSafeHttpsUrl,
  type ExternalLink,
} from '@xh/contracts';
import { handleOf } from '@xh/domain';
import {
  classifySelfOriginalPost,
  formatCivilDateAtUtcOffset,
  parseArchiveCreatedAtMs,
  parseGregorianDate,
  type SelfOriginalPostKind,
  type SelfPostClassificationInput,
} from '@xh/domain/timeline';
import {
  MAX_PASSIVE_TEXT_CHARS,
  PASSIVE_PLACEHOLDER_PARTITION_ID,
  isValidStableNumericAccountId,
  type PassiveTimelineRecord,
} from '../../runtime/passive';
import { isHiddenFromScreen } from '../feed/displayed-post';
import { activeHomeTab, articleSelector, cellSelector, outerUserNameSlot, readPost } from '../feed/post';

const EXCLUDED_TEXT_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'x-helper-cover',
  'x-helper-shield',
]);

const RESERVED_X_TOP_SEGMENTS = new Set([
  'home',
  'explore',
  'notifications',
  'messages',
  'search',
  'settings',
  'compose',
  'i',
  'bookmarks',
  'lists',
  'communities',
  'jobs',
  'grok',
  'premium',
  'tos',
  'privacy',
  'login',
  'logout',
  'signup',
  'account',
  'hashtag',
]);

const AUTHOR_ID_ATTRS = [
  'data-author-account-id',
  'data-author-id',
  'data-account-id',
  'data-user-id',
  'data-userid',
] as const;

const VIEWER_ID_ATTRS = ['data-account-id', 'data-user-id', 'data-userid'] as const;

const MAX_JSON_LD_SCRIPTS = 16;
const MAX_JSON_LD_CHARS = 256 * 1024;

const PINNED_SOCIAL_CONTEXT_RE =
  /^(?:Pinned|Pinned post|Pinned Tweet|已置顶|置顶|已釘選|釘選貼文|固定されたポスト|固定ツイート)$/i;
const RT_MENTION_PREFIX_RE = /^RT @([A-Za-z0-9_]{1,15}): \S/;
const QUOTED_X_STATUS_URL_RE =
  /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{1,15}\/status\/[0-9]{1,32}(?:[/?#].*)?$/i;
const FULL_X_STATUS_URL_RE =
  /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,32})(?:[/?#].*)?$/i;
const USER_ID_HREF_RE =
  /^(?:https:\/\/(?:www\.)?(?:x|twitter)\.com)?\/i\/user\/([1-9][0-9]{0,31})\/?$/i;
const EARLIER_REPLIES_RE =
  /(?:Show\s+(?:more|earlier)\s+replies|显示更多回复|顯示更多回覆)/i;
const REPLYING_TO_LABEL_RE = /(?:Replying\s+to|回复|回覆|返信先:?)\s*@/i;

export const DEFAULT_MAX_ARTICLES_PER_PASSIVE_SCAN = 60;

export interface VerifiedViewerIdentity {
  readonly handle: string;
  readonly accountId: string;
}

export interface ProfileRouteInfo {
  readonly handle: string;
  readonly tab: 'posts' | 'with_replies';
}

export interface StatusDetailRouteInfo {
  readonly authorHandle: string;
  readonly postId: string;
}

export interface PageStructuredEvidence {
  readonly profileRoute: ProfileRouteInfo | null;
  readonly statusRoute: StatusDetailRouteInfo | null;
  readonly profileConflict: boolean;
  readonly focalConflict: boolean;
  readonly profileOwner: {
    readonly handle: string;
    readonly accountId: string;
  } | null;
  readonly focalStatus: {
    readonly postId: string;
    readonly authorHandle: string;
    readonly authorAccountId: string;
  } | null;
}

export type PassiveDateFormatter =
  | ((publishedAtMs: number) => string | null)
  | { readonly kind: 'iana_time_zone'; readonly timeZone: string }
  | { readonly kind: 'utc_offset'; readonly utcOffsetMinutes: number };

export type PassiveAbandonReason =
  | 'unparsed_article'
  | 'hidden_or_masked'
  | 'insufficient_author_evidence'
  | 'ambiguous_author_evidence'
  | 'not_self_author'
  | 'missing_or_invalid_datetime'
  | 'indeterminate_truncation'
  | 'empty_content'
  | 'pure_repost'
  | 'reply_to_other'
  | 'unconfirmed_reply';

export interface ExtractColumnPassiveOptions {
  readonly doc?: Document;
  readonly pathname?: string;
  readonly viewer: VerifiedViewerIdentity;
  readonly nowMs: number;
  readonly maxArticles?: number;
  readonly dateFormatter?: PassiveDateFormatter;
  readonly confirmedComposedByPostId?: ReadonlyMap<string, string>;
  readonly confirmedSelfPostIds?: ReadonlySet<string>;
  readonly rejectedPostIds?: ReadonlySet<string>;
}

export interface ExtractColumnPassiveResult {
  readonly records: readonly PassiveTimelineRecord[];
  readonly newlyConfirmedPostIds: readonly string[];
  readonly newlyRejectedPostIds: readonly string[];
  readonly abandonedByReason: Readonly<Record<PassiveAbandonReason, number>>;
}

function createEmptyAbandonedCounts(): Record<PassiveAbandonReason, number> {
  return {
    unparsed_article: 0,
    hidden_or_masked: 0,
    insufficient_author_evidence: 0,
    ambiguous_author_evidence: 0,
    not_self_author: 0,
    missing_or_invalid_datetime: 0,
    indeterminate_truncation: 0,
    empty_content: 0,
    pure_repost: 0,
    reply_to_other: 0,
    unconfirmed_reply: 0,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function quoteLargeJsonIntegers(rawJson: string): string {
  let out = '';
  let lastCopied = 0;
  let inString = false;
  let i = 0;
  while (i < rawJson.length) {
    const ch = rawJson[i]!;
    if (inString) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      i += 1;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i;
      i += 1;
      while (i < rawJson.length) {
        const c = rawJson[i]!;
        if (
          (c >= '0' && c <= '9') ||
          c === '.' ||
          c === 'e' ||
          c === 'E' ||
          c === '+' ||
          c === '-'
        ) {
          i += 1;
        } else {
          break;
        }
      }
      const token = rawJson.slice(start, i);
      if (/^-?\d{16,}$/.test(token)) {
        out += `${rawJson.slice(lastCopied, start)}"${token}"`;
        lastCopied = i;
      }
      continue;
    }
    i += 1;
  }
  return lastCopied === 0 ? rawJson : out + rawJson.slice(lastCopied);
}

function normalizeJsonLdId(value: unknown): { id: string | null; malformed: boolean } {
  if (value === undefined || value === null || value === '') {
    return { id: null, malformed: false };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return { id: null, malformed: false };
    return isValidStableNumericAccountId(trimmed)
      ? { id: trimmed, malformed: false }
      : { id: null, malformed: true };
  }
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value > 0) {
      const asStr = String(value);
      return isValidStableNumericAccountId(asStr)
        ? { id: asStr, malformed: false }
        : { id: null, malformed: true };
    }
    return { id: null, malformed: true };
  }
  return { id: null, malformed: true };
}

export function parseProfileRoute(pathname: string): ProfileRouteInfo | null {
  const m = /^\/([A-Za-z0-9_]{1,15})(?:\/(with_replies))?\/?$/.exec(pathname);
  if (!m) return null;
  const handle = handleOf(m[1]!);
  if (!handle || RESERVED_X_TOP_SEGMENTS.has(handle)) return null;
  return {
    handle,
    tab: m[2] === 'with_replies' ? 'with_replies' : 'posts',
  };
}

export function parseStatusDetailRoute(pathname: string): StatusDetailRouteInfo | null {
  const m = /^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,32})\/?$/.exec(pathname);
  if (!m) return null;
  const authorHandle = handleOf(m[1]!);
  const postId = m[2]!;
  if (!authorHandle || RESERVED_X_TOP_SEGMENTS.has(authorHandle) || !isValidNumericPostId(postId)) {
    return null;
  }
  return { authorHandle, postId };
}

function collectElementAccountIds(
  el: Element,
  attrNames: readonly string[],
  scopeGuard?: (candidate: Element) => boolean,
): { readonly ids: readonly string[]; readonly hasMalformed: boolean } {
  const found = new Set<string>();
  let hasMalformed = false;

  for (const attr of attrNames) {
    const raw = el.getAttribute(attr);
    if (raw === null) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (isValidStableNumericAccountId(trimmed)) {
      found.add(trimmed);
    } else {
      hasMalformed = true;
    }
  }

  const selfHref = el.getAttribute('href')?.trim() ?? '';
  if (selfHref) {
    const selfUserMatch = USER_ID_HREF_RE.exec(selfHref);
    if (selfUserMatch?.[1]) found.add(selfUserMatch[1]);
  }

  for (const anchor of el.querySelectorAll('a[href]')) {
    if (scopeGuard && !scopeGuard(anchor)) continue;
    const href = anchor.getAttribute('href')?.trim() ?? '';
    const m = USER_ID_HREF_RE.exec(href);
    if (m?.[1]) {
      found.add(m[1]);
    }
  }

  for (const propEl of el.querySelectorAll('[itemprop="identifier"]')) {
    if (scopeGuard && !scopeGuard(propEl)) continue;
    const rawVal = (propEl.getAttribute('content') ?? propEl.textContent ?? '').trim();
    if (!rawVal) continue;
    if (isValidStableNumericAccountId(rawVal)) {
      found.add(rawVal);
    } else {
      hasMalformed = true;
    }
  }

  return { ids: [...found], hasMalformed };
}

function hasJsonLdType(rawType: unknown, expected: readonly string[]): boolean {
  if (typeof rawType === 'string') return expected.includes(rawType);
  if (Array.isArray(rawType)) {
    return rawType.some(item => typeof item === 'string' && expected.includes(item));
  }
  return false;
}

function flattenJsonLdEntities(parsed: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const queue: unknown[] = Array.isArray(parsed) ? [...parsed] : [parsed];
  while (queue.length > 0 && out.length < 64) {
    const cur = queue.shift();
    if (!isPlainObject(cur)) continue;
    out.push(cur);
    if (Array.isArray(cur['@graph'])) {
      for (const item of cur['@graph']) {
        queue.push(item);
      }
    }
  }
  return out;
}

export function readPageStructuredEvidence(
  doc: Document = document,
  pathname: string = location.pathname,
): PageStructuredEvidence {
  const profileRoute = parseProfileRoute(pathname);
  const statusRoute = parseStatusDetailRoute(pathname);

  const profileIds = new Set<string>();
  let profileConflict = false;
  const focalIds = new Set<string>();
  let focalConflict = false;

  // Verify profile header `[data-testid="UserName"]` inside `primaryColumn` when on a profile route
  if (profileRoute) {
    const columns = doc.querySelectorAll('[data-testid="primaryColumn"]');
    if (columns.length === 1) {
      const columnEl = columns[0]!;
      const headerRelationControls = [
        ...columnEl.querySelectorAll(
          '[data-testid$="-follow"], [data-testid$="-unfollow"], [data-testid$="-unblock"]',
        ),
      ].filter(ctrl => !ctrl.closest('article'));
      for (const ctrl of headerRelationControls) {
        const label = ctrl.getAttribute('aria-label') ?? '';
        const mentions = label.match(/@[A-Za-z0-9_]+/g) ?? [];
        if (mentions.some(m => handleOf(m) === profileRoute.handle)) {
          // Header follow/unfollow targeting this profile handle means a foreign profile header
          const testId = ctrl.getAttribute('data-testid') ?? '';
          const idPrefix = /^([1-9][0-9]{0,31})-(?:follow|unfollow|unblock)$/.exec(testId)?.[1];
          if (idPrefix) profileIds.add(idPrefix);
        }
      }

      const headerSlots = [...columnEl.querySelectorAll('[data-testid="UserName"]')].filter(
        el => !el.closest('article'),
      );
      if (headerSlots.length > 1) {
        profileConflict = true;
      } else if (headerSlots.length === 1) {
        const headerEl = headerSlots[0]!;
        const headerMentions = (headerEl.textContent ?? '').match(/@[A-Za-z0-9_]+/g) ?? [];
        if (
          headerMentions.length > 0 &&
          headerMentions.some(mention => handleOf(mention) !== profileRoute.handle)
        ) {
          profileConflict = true;
        } else {
          const domIds = collectElementAccountIds(
            headerEl,
            AUTHOR_ID_ATTRS,
            el => !el.closest('article'),
          );
          if (domIds.hasMalformed) profileConflict = true;
          for (const id of domIds.ids) profileIds.add(id);
        }
      }
    }
  }

  const scripts = [...doc.querySelectorAll('script[type="application/ld+json"]')].slice(
    0,
    MAX_JSON_LD_SCRIPTS,
  );

  for (const script of scripts) {
    if (script.closest('article')) continue;
    const raw = (script.textContent ?? '').trim();
    if (!raw || raw.length > MAX_JSON_LD_CHARS) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(quoteLargeJsonIntegers(raw));
    } catch {
      continue;
    }

    for (const entity of flattenJsonLdEntities(parsed)) {
      if (profileRoute && hasJsonLdType(entity['@type'], ['ProfilePage'])) {
        const mainEntity = entity.mainEntity;
        if (!isPlainObject(mainEntity)) continue;
        const rawHandle =
          typeof mainEntity.additionalName === 'string'
            ? mainEntity.additionalName
            : typeof mainEntity.alternateName === 'string'
              ? mainEntity.alternateName
              : '';
        const entityHandle = handleOf(rawHandle);
        const normId = normalizeJsonLdId(mainEntity.identifier);
        if (normId.malformed) {
          profileConflict = true;
          continue;
        }
        if (entityHandle === profileRoute.handle && normId.id) {
          profileIds.add(normId.id);
        } else if (entityHandle && entityHandle !== profileRoute.handle) {
          profileConflict = true;
        }
      }

      if (
        statusRoute &&
        hasJsonLdType(entity['@type'], [
          'SocialMediaPosting',
          'DiscussionForumPosting',
          'BlogPosting',
        ])
      ) {
        const authorObj = entity.author;
        if (!isPlainObject(authorObj)) continue;
        const rawAuthorHandle =
          typeof authorObj.additionalName === 'string'
            ? authorObj.additionalName
            : typeof authorObj.alternateName === 'string'
              ? authorObj.alternateName
              : '';
        const entityAuthorHandle = handleOf(rawAuthorHandle);
        const normAuthorId = normalizeJsonLdId(authorObj.identifier);

        let targetHandle: string | null = null;
        let targetPostId: string | null = null;
        for (const urlCandidate of [entity.url, entity['@id']]) {
          if (typeof urlCandidate !== 'string') continue;
          const urlMatch = FULL_X_STATUS_URL_RE.exec(urlCandidate.trim());
          if (urlMatch) {
            targetHandle = handleOf(urlMatch[1]!);
            targetPostId = urlMatch[2]!;
            break;
          }
        }
        if (
          !targetPostId &&
          typeof entity.identifier === 'string' &&
          isValidNumericPostId(entity.identifier.trim())
        ) {
          targetPostId = entity.identifier.trim();
          targetHandle = entityAuthorHandle;
        }

        if (targetPostId === statusRoute.postId && targetHandle === statusRoute.authorHandle) {
          if (
            normAuthorId.malformed ||
            (entityAuthorHandle !== null && entityAuthorHandle !== statusRoute.authorHandle)
          ) {
            focalConflict = true;
          } else if (normAuthorId.id) {
            focalIds.add(normAuthorId.id);
          }
        }
      }
    }
  }

  if (profileIds.size > 1) profileConflict = true;
  if (focalIds.size > 1) focalConflict = true;

  const profileOwner =
    profileRoute && !profileConflict && profileIds.size === 1
      ? { handle: profileRoute.handle, accountId: [...profileIds][0]! }
      : null;

  const focalStatus =
    statusRoute && !focalConflict && focalIds.size === 1
      ? {
          postId: statusRoute.postId,
          authorHandle: statusRoute.authorHandle,
          authorAccountId: [...focalIds][0]!,
        }
      : null;

  return {
    profileRoute,
    statusRoute,
    profileConflict,
    focalConflict,
    profileOwner,
    focalStatus,
  };
}

function isOutsideOuterArticle(el: Element, outerArticle: HTMLElement): boolean {
  if (el === outerArticle) return false;
  if (el.localName === 'article') return true;
  if (el.closest('article') !== outerArticle) return true;
  const embedded = el.closest('[data-testid="quoteTweet"], div[role="link"][tabindex="0"]');
  if (embedded && outerArticle.contains(embedded)) return true;
  return false;
}

function hasRepostSocialContext(article: HTMLElement): boolean {
  const cell = article.closest(cellSelector);
  const contexts = [
    ...(cell ? [...cell.querySelectorAll('[data-testid="socialContext"]')] : []),
    ...article.querySelectorAll('[data-testid="socialContext"]'),
  ];
  const unique = new Set(contexts);
  for (const ctx of unique) {
    const nestedOwner = ctx.closest('article');
    if (nestedOwner && nestedOwner !== article) continue;
    const text = (ctx.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!PINNED_SOCIAL_CONTEXT_RE.test(text)) {
      return true;
    }
  }
  return false;
}

function collectDirectArticleAuthorIds(
  article: HTMLElement,
  slot: HTMLElement,
): { readonly ids: readonly string[]; readonly hasMalformed: boolean } {
  const found = new Set<string>();
  let hasMalformed = false;

  const scopeGuard = (el: Element) => !isOutsideOuterArticle(el, article);

  for (const attr of AUTHOR_ID_ATTRS) {
    const raw = article.getAttribute(attr);
    if (raw === null) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (isValidStableNumericAccountId(trimmed)) found.add(trimmed);
    else hasMalformed = true;
  }

  const slotIds = collectElementAccountIds(slot, AUTHOR_ID_ATTRS, scopeGuard);
  if (slotIds.hasMalformed) hasMalformed = true;
  for (const id of slotIds.ids) found.add(id);

  for (const avatar of article.querySelectorAll('[data-testid^="UserAvatar-Container-"]')) {
    if (!scopeGuard(avatar)) continue;
    const avatarIds = collectElementAccountIds(avatar, AUTHOR_ID_ATTRS, scopeGuard);
    if (avatarIds.hasMalformed) hasMalformed = true;
    for (const id of avatarIds.ids) found.add(id);
  }

  for (const root of [...article.querySelectorAll('[itemprop="author"]')].filter(scopeGuard)) {
    for (const idNode of root.querySelectorAll('[itemprop="identifier"]')) {
      if (!scopeGuard(idNode)) continue;
      const rawVal = (idNode.getAttribute('content') ?? idNode.textContent ?? '').trim();
      if (!rawVal) continue;
      if (isValidStableNumericAccountId(rawVal)) found.add(rawVal);
      else hasMalformed = true;
    }
  }

  return { ids: [...found], hasMalformed };
}

/**
 * Resolves the logged-in viewer's handle AND credible public page-displayed stable numeric account ID.
 * Only inspects publicly rendered DOM identity elements, Schema.org JSON-LD matching the viewer on the
 * current page, or direct public stable author IDs on verified self-handle cards without follow controls.
 * Performs zero browser storage or session reads.
 * When only `@handle` is available (or when any two public signals conflict), conservatively returns `null`.
 */
export function resolveVerifiedViewerIdentity(
  doc: Document = document,
  pathname: string = location.pathname,
): VerifiedViewerIdentity | null {
  const profileLinks = doc.querySelectorAll('a[data-testid="AppTabBar_Profile_Link"]');
  if (profileLinks.length !== 1) return null;
  const profileLink = profileLinks[0]!;
  const href = profileLink.getAttribute('href') ?? '';
  const handle = handleOf(/^\/(\w+)\/?$/.exec(href)?.[1] ?? '');
  if (!handle || RESERVED_X_TOP_SEGMENTS.has(handle)) return null;

  const switchers = doc.querySelectorAll('[data-testid="SideNav_AccountSwitcher_Button"]');
  if (switchers.length > 1) return null;
  const switcher = switchers[0] ?? null;
  if (switcher) {
    const mentions = (switcher.textContent ?? '').match(/@[A-Za-z0-9_]+/g) ?? [];
    if (mentions.some(m => handleOf(m) !== handle)) {
      return null;
    }
  }

  const candidateIds = new Set<string>();
  let hasMalformedOrConflict = false;

  const linkIds = collectElementAccountIds(profileLink, VIEWER_ID_ATTRS);
  if (linkIds.hasMalformed) hasMalformedOrConflict = true;
  for (const id of linkIds.ids) candidateIds.add(id);

  if (switcher) {
    const switcherIds = collectElementAccountIds(switcher, VIEWER_ID_ATTRS);
    if (switcherIds.hasMalformed) hasMalformedOrConflict = true;
    for (const id of switcherIds.ids) candidateIds.add(id);
  }

  const pageEvidence = readPageStructuredEvidence(doc, pathname);

  if (pageEvidence.profileRoute?.handle === handle) {
    if (pageEvidence.profileConflict) {
      hasMalformedOrConflict = true;
    }
    const columns = doc.querySelectorAll('[data-testid="primaryColumn"]');
    if (columns.length === 1) {
      const headerFollowControls = [
        ...columns[0]!.querySelectorAll(
          '[data-testid$="-follow"], [data-testid$="-unfollow"], [data-testid$="-unblock"]',
        ),
      ].filter(ctrl => !ctrl.closest('article'));
      if (headerFollowControls.length > 0) {
        hasMalformedOrConflict = true;
      }
    }
    if (pageEvidence.profileOwner && pageEvidence.profileOwner.handle === handle) {
      candidateIds.add(pageEvidence.profileOwner.accountId);
    }
  }

  if (pageEvidence.statusRoute?.authorHandle === handle) {
    if (pageEvidence.focalConflict) {
      hasMalformedOrConflict = true;
    }
    if (pageEvidence.focalStatus && pageEvidence.focalStatus.authorHandle === handle) {
      candidateIds.add(pageEvidence.focalStatus.authorAccountId);
    }
  }

  const columns = doc.querySelectorAll('[data-testid="primaryColumn"]');
  if (columns.length === 1) {
    const col = columns[0]!;
    const outerArticles = [...col.querySelectorAll<HTMLElement>(articleSelector)]
      .filter(
        article =>
          !article.parentElement?.closest('article, [data-testid="quoteTweet"]') &&
          !article.closest('[hidden], [aria-hidden="true"]'),
      )
      .slice(0, DEFAULT_MAX_ARTICLES_PER_PASSIVE_SCAN);

    for (const article of outerArticles) {
      const basePost = readPost(article);
      if (!basePost || basePost.author !== handle) continue;
      if (hasRepostSocialContext(article)) continue;
      const outerControls = [
        ...article.querySelectorAll(
          '[data-testid$="-follow"], [data-testid$="-unfollow"], [data-testid$="-unblock"]',
        ),
      ].filter(ctrl => !isOutsideOuterArticle(ctrl, article));
      if (outerControls.length > 0) continue;
      const slot = outerUserNameSlot(article);
      if (!slot) continue;
      const direct = collectDirectArticleAuthorIds(article, slot);
      if (direct.hasMalformed) hasMalformedOrConflict = true;
      for (const id of direct.ids) candidateIds.add(id);
    }
  }

  if (hasMalformedOrConflict || candidateIds.size !== 1) {
    return null;
  }

  return {
    handle,
    accountId: [...candidateIds][0]!,
  };
}

function buildLocalDateFormatter(
  formatter?: PassiveDateFormatter,
): (publishedAtMs: number) => string | null {
  if (typeof formatter === 'function') {
    return ms => {
      try {
        return parseGregorianDate(formatter(ms))?.isoDate ?? null;
      } catch {
        return null;
      }
    };
  }
  if (formatter && formatter.kind === 'utc_offset') {
    return ms => formatCivilDateAtUtcOffset(ms, formatter.utcOffsetMinutes);
  }
  const explicitZone =
    formatter && formatter.kind === 'iana_time_zone' ? formatter.timeZone.trim() : '';
  let dtf: Intl.DateTimeFormat | null = null;
  try {
    const resolvedZone =
      explicitZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: resolvedZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    dtf = null;
  }

  return ms => {
    if (!Number.isSafeInteger(ms) || ms < 0) return null;
    if (dtf) {
      const parts = dtf.formatToParts(ms);
      const year = parts.find(p => p.type === 'year')?.value;
      const month = parts.find(p => p.type === 'month')?.value;
      const day = parts.find(p => p.type === 'day')?.value;
      if (!year || !month || !day) return null;
      return parseGregorianDate(`${year.padStart(4, '0')}-${month}-${day}`)?.isoDate ?? null;
    }
    const d = new Date(ms);
    const iso = `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return parseGregorianDate(iso)?.isoDate ?? null;
  };
}

function hasRealLayout(article: HTMLElement): boolean {
  const rect = article.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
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

function extractOuterVisibleText(
  root: Node,
  outerArticle: HTMLElement,
  realLayout: boolean,
  options?: { excludeTime?: boolean; excludeShowMore?: boolean },
): string {
  if (root.nodeType === Node.TEXT_NODE) {
    return stripDisallowedControlChars(root.nodeValue ?? '');
  }
  if (root.nodeType !== Node.ELEMENT_NODE) return '';
  const el = root as Element;
  if (EXCLUDED_TEXT_TAGS.has(el.localName)) return '';
  if (isOutsideOuterArticle(el, outerArticle)) return '';
  if (options?.excludeTime && el.localName === 'time') return '';
  if (options?.excludeShowMore && el.getAttribute('data-testid') === 'tweet-text-show-more-link') {
    return '';
  }
  if (el.localName === 'br') return '\n';
  if (isHiddenFromScreen(el, realLayout)) return '';
  let out = '';
  for (const child of el.childNodes) {
    out += extractOuterVisibleText(child, outerArticle, realLayout, options);
  }
  return out;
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

function boxHasIndeterminateClip(box: HTMLElement, realLayout: boolean): boolean {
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

  if (hasPositiveClamp && (clipsY || ov === 'hidden' || ov === 'clip')) return true;
  const maxH = (cs.maxHeight || box.style.maxHeight || '').trim().toLowerCase();
  if ((clipsY || ov === 'hidden' || ov === 'clip') && maxH !== '' && maxH !== 'none') return true;
  const fixedH = (cs.height || box.style.height || '').trim().toLowerCase();
  if ((clipsY || ov === 'hidden' || ov === 'clip') && fixedH !== '' && fixedH !== 'auto') return true;
  if (!box.closest('a') && clipsX && ellipsis) return true;
  return false;
}

function hasIndeterminateOuterTruncation(
  textRoot: HTMLElement,
  outerArticle: HTMLElement,
  realLayout: boolean,
): boolean {
  let ancestor: HTMLElement | null = textRoot;
  while (ancestor && ancestor !== outerArticle.parentElement) {
    if (boxHasIndeterminateClip(ancestor, realLayout)) return true;
    if (ancestor === outerArticle) break;
    ancestor = ancestor.parentElement;
  }
  for (const child of textRoot.querySelectorAll<HTMLElement>('*')) {
    if (isOutsideOuterArticle(child, outerArticle)) continue;
    if (isHiddenFromScreen(child, realLayout)) continue;
    if (boxHasIndeterminateClip(child, realLayout)) return true;
  }
  return false;
}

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

function detectOuterExcerptFlag(
  article: HTMLElement,
  outerTextEl: HTMLElement | null,
  realLayout: boolean,
): boolean {
  if (
    article.getAttribute('data-is-excerpt') === 'true' ||
    outerTextEl?.getAttribute('data-truncated') === 'true'
  ) {
    return true;
  }
  const showMoreNodes = [
    ...article.querySelectorAll('[data-testid="tweet-text-show-more-link"]'),
  ].filter(el => !isOutsideOuterArticle(el, article) && !isHiddenFromScreen(el, realLayout));
  if (showMoreNodes.length > 0) return true;

  const interactiveNodes = [
    ...article.querySelectorAll('button, a, [role="button"], [role="link"]'),
  ].filter(
    el =>
      !isOutsideOuterArticle(el, article) &&
      !el.closest('[data-testid="User-Name"]') &&
      !el.closest('x-helper-cover, x-helper-shield') &&
      !isHiddenFromScreen(el, realLayout),
  );
  return interactiveNodes.some(el => {
    const label = extractOuterVisibleText(el, article, realLayout).replace(/\s+/g, ' ').trim();
    return /^(?:显示更多|顯示更多|Show\s+more)$/i.test(label);
  });
}

function extractLinksAndQuoteSignal(
  article: HTMLElement,
  realLayout: boolean,
): { readonly externalLinks: readonly ExternalLink[]; readonly hasQuotedStatusUrl: boolean } {
  const containers = [
    ...article.querySelectorAll<HTMLElement>(
      '[data-testid="tweetText"], [data-testid="card.wrapper"]',
    ),
  ].filter(el => !isOutsideOuterArticle(el, article) && !isHiddenFromScreen(el, realLayout));

  const seen = new Set<string>();
  const externalLinks: ExternalLink[] = [];
  let hasQuotedStatusUrl = false;

  for (const container of containers) {
    for (const anchor of container.querySelectorAll('a[href]')) {
      if (
        isOutsideOuterArticle(anchor, article) ||
        anchor.closest('[data-testid="User-Name"]') ||
        anchor.getAttribute('data-testid') === 'tweet-text-show-more-link' ||
        isHiddenFromScreen(anchor, realLayout)
      ) {
        continue;
      }
      const rawHref = anchor.getAttribute('href')?.trim() ?? '';
      if (!isValidSafeHttpsUrl(rawHref)) continue;
      if (QUOTED_X_STATUS_URL_RE.test(rawHref)) {
        hasQuotedStatusUrl = true;
        continue;
      }
      if (externalLinks.length >= MAX_REF_CARD_LINKS || seen.has(rawHref)) continue;
      let hostname: string;
      try {
        hostname = new URL(rawHref).hostname.toLowerCase();
      } catch {
        continue;
      }
      if (isInternalXHostname(hostname)) continue;
      const label = extractOuterVisibleText(anchor, article, realLayout)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 512);
      if (!label) continue;
      seen.add(rawHref);
      externalLinks.push({
        url: rawHref,
        label,
        ...(hostname === 't.co' ? { isShortLink: true } : {}),
      });
    }
  }

  return { externalLinks, hasQuotedStatusUrl };
}

function isPureRepostByTextOrStructure(
  article: HTMLElement,
  outerTextEl: HTMLElement | null,
  text: string,
  repostSocialContext: boolean,
): boolean {
  if (repostSocialContext || article.getAttribute('data-is-repost') === 'true') {
    return true;
  }
  const rtMatch = RT_MENTION_PREFIX_RE.exec(text);
  if (!rtMatch) return false;
  if (!outerTextEl) return true;

  const expectedHandle = handleOf(rtMatch[1]!);
  if (!expectedHandle) return true;

  for (const anchor of outerTextEl.querySelectorAll('a[href]')) {
    if (isOutsideOuterArticle(anchor, article)) continue;
    const href = anchor.getAttribute('href')?.trim() ?? '';
    const linkHandle =
      handleOf(/^\/([A-Za-z0-9_]{1,15})\/?$/.exec(href)?.[1] ?? '') ??
      handleOf(
        /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/?$/i.exec(href)?.[1] ?? '',
      );
    if (linkHandle === expectedHandle) {
      return true;
    }
  }

  if (
    outerTextEl.getAttribute('data-rt-technical') === 'true' ||
    (article.getAttribute('data-is-repost') === 'false' &&
      outerTextEl.querySelectorAll('span').length > 0)
  ) {
    return false;
  }
  return true;
}

function extractArticleReplySignal(
  article: HTMLElement,
  viewer: VerifiedViewerIdentity,
  realLayout: boolean,
): {
  readonly malformed: boolean;
  readonly isReply: boolean;
  readonly inReplyToPostId: string | null;
  readonly inReplyToAccountId: string | null;
  readonly mentionsForeignHandle: boolean;
} {
  let inReplyToPostId: string | null = null;
  for (const attr of ['data-in-reply-to-post-id', 'data-in-reply-to-status-id']) {
    const raw = article.getAttribute(attr);
    if (raw === null) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!isValidNumericPostId(trimmed) || (inReplyToPostId !== null && inReplyToPostId !== trimmed)) {
      return {
        malformed: true,
        isReply: true,
        inReplyToPostId: null,
        inReplyToAccountId: null,
        mentionsForeignHandle: false,
      };
    }
    inReplyToPostId = trimmed;
  }

  let inReplyToAccountId: string | null = null;
  for (const attr of ['data-in-reply-to-account-id', 'data-in-reply-to-user-id']) {
    const raw = article.getAttribute(attr);
    if (raw === null) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (
      !isValidStableNumericAccountId(trimmed) ||
      (inReplyToAccountId !== null && inReplyToAccountId !== trimmed)
    ) {
      return {
        malformed: true,
        isReply: true,
        inReplyToPostId: null,
        inReplyToAccountId: null,
        mentionsForeignHandle: false,
      };
    }
    inReplyToAccountId = trimmed;
  }

  let hasDomReplyBanner = false;
  let mentionsForeignHandle = false;
  let bannerParentStatusId: string | null = null;

  const candidateBlocks = [
    ...article.querySelectorAll<HTMLElement>('[data-testid="replyContext"], div, span'),
  ];
  for (const block of candidateBlocks) {
    if (isOutsideOuterArticle(block, article)) continue;
    if (
      block.closest(
        '[data-testid="User-Name"], [data-testid="tweetText"], [data-testid="card.wrapper"], [data-testid="socialContext"], x-helper-cover, x-helper-shield',
      )
    ) {
      continue;
    }
    if (
      block.querySelector(
        '[data-testid="User-Name"], [data-testid="tweetText"], [data-testid="card.wrapper"], [data-testid="quoteTweet"], article',
      )
    ) {
      continue;
    }
    if (isHiddenFromScreen(block, realLayout)) continue;
    const text = extractOuterVisibleText(block, article, realLayout).replace(/\s+/g, ' ').trim();
    if (!text || text.length > 240) continue;
    if (
      block.getAttribute('data-testid') !== 'replyContext' &&
      !REPLYING_TO_LABEL_RE.test(text)
    ) {
      continue;
    }
    hasDomReplyBanner = true;
    const mentions = text.match(/@[A-Za-z0-9_]+/g) ?? [];
    for (const m of mentions) {
      const h = handleOf(m);
      if (!h || h !== viewer.handle) {
        mentionsForeignHandle = true;
      }
    }
    for (const a of block.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href')?.trim() ?? '';
      const statusM = /^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,32})\/?$/.exec(href);
      if (statusM) {
        const sh = handleOf(statusM[1]!);
        if (sh && sh !== viewer.handle) mentionsForeignHandle = true;
        else if (sh === viewer.handle && isValidNumericPostId(statusM[2]!)) {
          bannerParentStatusId ??= statusM[2]!;
        }
        continue;
      }
      const userM = /^\/([A-Za-z0-9_]{1,15})\/?$/.exec(href);
      if (userM) {
        const uh = handleOf(userM[1]!);
        if (uh && uh !== viewer.handle) mentionsForeignHandle = true;
      }
    }
  }

  const isReply =
    hasDomReplyBanner || inReplyToPostId !== null || inReplyToAccountId !== null;

  return {
    malformed: false,
    isReply,
    inReplyToPostId: inReplyToPostId ?? bannerParentStatusId,
    inReplyToAccountId,
    mentionsForeignHandle,
  };
}

interface InspectedSelfCandidate {
  readonly article: HTMLElement;
  readonly containerGroup: Element | null;
  readonly postId: string;
  readonly authorName: string;
  readonly publishedDate: string;
  readonly publishedAtMs: number | null;
  readonly text: string;
  readonly isExcerpt: boolean;
  readonly externalLinks: readonly ExternalLink[];
  readonly isRepost: boolean;
  readonly isQuote: boolean;
  isReply: boolean;
  inReplyToPostId: string | null;
  inReplyToAccountId: string | null;
  readonly mentionsForeignHandle: boolean;
}

type OuterRowOutcome =
  | { readonly kind: 'self_candidate'; readonly postId: string; readonly data: InspectedSelfCandidate }
  | { readonly kind: 'foreign_or_unverified'; readonly postId: string | null; readonly hardRejected: boolean };

function columnHasEarlierRepliesBannerBeforeFirstArticle(
  column: Element,
  firstArticle: HTMLElement,
): boolean {
  for (const el of column.querySelectorAll('button, a, [role="button"], span')) {
    if (el.closest('article')) continue;
    const pos = firstArticle.compareDocumentPosition(el);
    if ((pos & Node.DOCUMENT_POSITION_PRECEDING) === 0) continue;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text.length > 0 && text.length <= 120 && EARLIER_REPLIES_RE.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts verified passive self-timeline records from an X timeline/profile/detail column:
 * - Demands public page-displayed non-handle stable numeric author evidence matching `viewer.accountId`
 * - Conservatively abandons when site evidence is handle-only, insufficient, or contradictory
 * - Reuses `@xh/domain/timeline` `classifySelfOriginalPost()` for identical 6-category verdicts with official archives
 * - Performs zero session reads, zero DOM mutation, zero network requests, and zero private runtime hooks
 */
export function extractColumnPassiveRecords(
  column: Element,
  options: ExtractColumnPassiveOptions,
): ExtractColumnPassiveResult {
  const doc = options.doc ?? column.ownerDocument ?? document;
  const pathname = options.pathname ?? location.pathname;
  const viewer = options.viewer;
  const formatDate = buildLocalDateFormatter(options.dateFormatter);
  const pageEvidence = readPageStructuredEvidence(doc, pathname);
  const abandoned = createEmptyAbandonedCounts();

  const activePanelId =
    pathname === '/home' ? activeHomeTab(column)?.getAttribute('aria-controls') ?? null : null;

  const maxArticles = Math.max(
    1,
    Math.min(200, options.maxArticles ?? DEFAULT_MAX_ARTICLES_PER_PASSIVE_SCAN),
  );
  const outerArticles = [...column.querySelectorAll<HTMLElement>(articleSelector)]
    .filter(article => {
      if (!column.contains(article)) return false;
      if (article.parentElement?.closest('article, [data-testid="quoteTweet"]')) return false;
      const panel = article.closest('[role="tabpanel"]');
      if (panel && activePanelId && panel.id !== activePanelId) return false;
      if (article.closest('[hidden], [aria-hidden="true"]')) return false;
      return true;
    })
    .slice(0, maxArticles);

  const confirmedIds = new Set<string>(options.confirmedSelfPostIds ?? []);
  const rejectedIds = new Set<string>(options.rejectedPostIds ?? []);
  const newlyConfirmed: string[] = [];
  const newlyRejected: string[] = [];
  const rows: OuterRowOutcome[] = [];

  for (const article of outerArticles) {
    const realLayout = hasRealLayout(article);
    if (article.querySelector('x-helper-cover') || isHiddenFromScreen(article, realLayout)) {
      abandoned.hidden_or_masked += 1;
      rows.push({ kind: 'foreign_or_unverified', postId: null, hardRejected: false });
      continue;
    }

    const basePost = readPost(article);
    if (!basePost || !isValidNumericPostId(basePost.id)) {
      abandoned.unparsed_article += 1;
      rows.push({ kind: 'foreign_or_unverified', postId: null, hardRejected: false });
      continue;
    }

    const slot = outerUserNameSlot(article);
    if (!slot || isOutsideOuterArticle(slot, article) || isHiddenFromScreen(slot, realLayout)) {
      abandoned.unparsed_article += 1;
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: false });
      continue;
    }

    // Any outer follow/unfollow/unblock button proves this card is NOT a self-authored card.
    const outerRelationControls = [
      ...article.querySelectorAll(
        '[data-testid$="-follow"], [data-testid$="-unfollow"], [data-testid$="-unblock"]',
      ),
    ].filter(ctrl => !isOutsideOuterArticle(ctrl, article));
    if (outerRelationControls.length > 0) {
      abandoned.not_self_author += 1;
      rejectedIds.add(basePost.id);
      newlyRejected.push(basePost.id);
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: true });
      continue;
    }

    const repostSocialContext = hasRepostSocialContext(article);
    const directIds = collectDirectArticleAuthorIds(article, slot);
    const authorIdSet = new Set<string>(directIds.ids);
    const authorMalformed = directIds.hasMalformed;

    if (
      pageEvidence.focalStatus &&
      basePost.id === pageEvidence.focalStatus.postId &&
      basePost.author === pageEvidence.focalStatus.authorHandle
    ) {
      authorIdSet.add(pageEvidence.focalStatus.authorAccountId);
    }

    if (
      pageEvidence.profileOwner &&
      basePost.author === pageEvidence.profileOwner.handle &&
      !repostSocialContext
    ) {
      authorIdSet.add(pageEvidence.profileOwner.accountId);
    }

    const composedOwnerId = options.confirmedComposedByPostId?.get(basePost.id);
    if (
      composedOwnerId &&
      composedOwnerId === viewer.accountId &&
      basePost.author === viewer.handle &&
      !repostSocialContext
    ) {
      authorIdSet.add(composedOwnerId);
    }

    if (authorMalformed || authorIdSet.size > 1) {
      abandoned.ambiguous_author_evidence += 1;
      rejectedIds.add(basePost.id);
      newlyRejected.push(basePost.id);
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: true });
      continue;
    }

    if (authorIdSet.size === 0) {
      if (basePost.author !== viewer.handle) {
        abandoned.not_self_author += 1;
        rejectedIds.add(basePost.id);
        newlyRejected.push(basePost.id);
        rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: true });
      } else {
        abandoned.insufficient_author_evidence += 1;
        rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: false });
      }
      continue;
    }

    const verifiedAuthorId = [...authorIdSet][0]!;
    if (verifiedAuthorId !== viewer.accountId || basePost.author !== viewer.handle) {
      abandoned.not_self_author += 1;
      rejectedIds.add(basePost.id);
      newlyRejected.push(basePost.id);
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: true });
      continue;
    }

    const visibleTimes = [...slot.querySelectorAll('a[href] time')].filter(
      t => !isOutsideOuterArticle(t, article) && !isHiddenFromScreen(t, realLayout),
    );
    if (visibleTimes.length !== 1) {
      abandoned.missing_or_invalid_datetime += 1;
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: false });
      continue;
    }
    const rawDatetime = visibleTimes[0]!.getAttribute('datetime')?.trim() ?? '';
    if (!rawDatetime) {
      abandoned.missing_or_invalid_datetime += 1;
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: false });
      continue;
    }

    const parsedTimestampMs = parseArchiveCreatedAtMs(rawDatetime);
    const publishedAtMs: number | null = parsedTimestampMs;
    const publishedDate: string | null =
      parsedTimestampMs !== null
        ? formatDate(parsedTimestampMs)
        : (parseGregorianDate(rawDatetime)?.isoDate ?? null);
    if (!publishedDate) {
      abandoned.missing_or_invalid_datetime += 1;
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: false });
      continue;
    }

    const slotText = extractOuterVisibleText(slot, article, realLayout, { excludeTime: true });
    const slotMentions = slotText.match(/@[A-Za-z0-9_]+/g) ?? [];
    if (slotMentions.some(m => handleOf(m) !== viewer.handle)) {
      abandoned.ambiguous_author_evidence += 1;
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: false });
      continue;
    }
    const cleanedName = slotText
      .replace(/@[A-Za-z0-9_]+/g, ' ')
      .replace(/[·•]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    const authorName = cleanedName || `@${viewer.handle}`;

    const outerTextNodes = [
      ...article.querySelectorAll<HTMLElement>('[data-testid="tweetText"]'),
    ].filter(el => !isOutsideOuterArticle(el, article));
    if (outerTextNodes.length > 1) {
      abandoned.unparsed_article += 1;
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: false });
      continue;
    }

    const outerTextEl = outerTextNodes[0] ?? null;
    let text = '';
    if (outerTextEl && !isHiddenFromScreen(outerTextEl, realLayout)) {
      if (hasIndeterminateOuterTruncation(outerTextEl, article, realLayout)) {
        abandoned.indeterminate_truncation += 1;
        rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: false });
        continue;
      }
      text = extractOuterVisibleText(outerTextEl, article, realLayout, {
        excludeShowMore: true,
      }).trim();
    }

    if (text.length > MAX_PASSIVE_TEXT_CHARS) {
      abandoned.empty_content += 1;
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: false });
      continue;
    }

    const { externalLinks, hasQuotedStatusUrl } = extractLinksAndQuoteSignal(article, realLayout);
    if (text.length === 0 && externalLinks.length === 0) {
      abandoned.empty_content += 1;
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: false });
      continue;
    }

    const isExcerpt = detectOuterExcerptFlag(article, outerTextEl, realLayout);
    const isRepost = isPureRepostByTextOrStructure(
      article,
      outerTextEl,
      text,
      repostSocialContext,
    );
    const hasEmbeddedQuote =
      hasQuotedStatusUrl ||
      [...article.querySelectorAll('[data-testid="quoteTweet"], article')].some(
        el => el !== article,
      );

    const replySignal = extractArticleReplySignal(article, viewer, realLayout);
    if (replySignal.malformed) {
      abandoned.unparsed_article += 1;
      rejectedIds.add(basePost.id);
      newlyRejected.push(basePost.id);
      rows.push({ kind: 'foreign_or_unverified', postId: basePost.id, hardRejected: true });
      continue;
    }

    const containerGroup =
      article.closest('[data-testid="conversationThread"]') ?? article.closest(cellSelector);

    const candidate: InspectedSelfCandidate = {
      article,
      containerGroup,
      postId: basePost.id,
      authorName,
      publishedDate,
      publishedAtMs,
      text,
      isExcerpt,
      externalLinks,
      isRepost,
      isQuote: hasEmbeddedQuote,
      isReply: replySignal.isReply,
      inReplyToPostId: replySignal.inReplyToPostId,
      inReplyToAccountId: replySignal.inReplyToAccountId,
      mentionsForeignHandle: replySignal.mentionsForeignHandle,
    };
    rows.push({ kind: 'self_candidate', postId: basePost.id, data: candidate });
  }

  // Structural conversation linking on Status Detail pages (`/<author>/status/<postId>`)
  if (pageEvidence.statusRoute && rows.length > 0 && outerArticles.length > 0) {
    const focalPostId = pageEvidence.statusRoute.postId;
    const focalIdx = rows.findIndex(r => r.postId === focalPostId);
    const hasHiddenEarlier = columnHasEarlierRepliesBannerBeforeFirstArticle(
      column,
      outerArticles[0]!,
    );
    if (hasHiddenEarlier && rows[0]?.kind === 'self_candidate') {
      rows[0].data.isReply = true;
    }

    for (let i = 1; i < rows.length; i += 1) {
      const cur = rows[i]!;
      if (cur.kind !== 'self_candidate') continue;
      cur.data.isReply = true;
      const prev = rows[i - 1]!;
      if (focalIdx >= 0 && i <= focalIdx) {
        if (cur.data.inReplyToPostId === null && prev.postId !== null) {
          cur.data.inReplyToPostId = prev.postId;
          if (prev.kind === 'self_candidate' && !cur.data.mentionsForeignHandle) {
            cur.data.inReplyToAccountId ??= viewer.accountId;
          }
        }
      } else if (
        focalIdx >= 0 &&
        i > focalIdx &&
        prev.kind === 'self_candidate' &&
        !cur.data.mentionsForeignHandle &&
        cur.data.inReplyToPostId === null
      ) {
        cur.data.inReplyToPostId = prev.postId;
        cur.data.inReplyToAccountId ??= viewer.accountId;
      }
    }
  } else {
    for (let i = 1; i < rows.length; i += 1) {
      const cur = rows[i]!;
      const prev = rows[i - 1]!;
      if (
        cur.kind === 'self_candidate' &&
        cur.data.containerGroup !== null &&
        prev.kind === 'self_candidate' &&
        prev.data.containerGroup === cur.data.containerGroup
      ) {
        cur.data.isReply = true;
        if (cur.data.inReplyToPostId === null && !cur.data.mentionsForeignHandle) {
          cur.data.inReplyToPostId = prev.postId;
          cur.data.inReplyToAccountId ??= viewer.accountId;
        }
      } else if (
        cur.kind === 'self_candidate' &&
        cur.data.containerGroup !== null &&
        prev.kind === 'foreign_or_unverified'
      ) {
        const prevArticle = outerArticles[i - 1];
        const prevGroup =
          prevArticle?.closest('[data-testid="conversationThread"]') ??
          prevArticle?.closest(cellSelector) ??
          null;
        if (prevGroup === cur.data.containerGroup) {
          cur.data.isReply = true;
          if (cur.data.inReplyToPostId === null && prev.postId !== null) {
            cur.data.inReplyToPostId = prev.postId;
          }
        }
      }
    }
  }

  const selfCandidates = rows
    .filter((r): r is Extract<OuterRowOutcome, { kind: 'self_candidate' }> => r.kind === 'self_candidate')
    .map(r => r.data);

  const acceptedKinds = new Map<string, SelfOriginalPostKind>();
  const terminalFailures = new Map<string, 'pure_repost' | 'reply_to_other' | 'unconfirmed_reply'>();

  let progressed = true;
  let guard = 0;
  while (progressed && guard <= selfCandidates.length) {
    progressed = false;
    guard += 1;
    for (const item of selfCandidates) {
      if (acceptedKinds.has(item.postId)) continue;
      const effectiveReplyAcct = item.mentionsForeignHandle
        ? item.inReplyToAccountId && item.inReplyToAccountId !== viewer.accountId
          ? item.inReplyToAccountId
          : 'foreign_account'
        : item.inReplyToAccountId;

      const classificationInput: SelfPostClassificationInput = {
        postId: item.postId,
        text: item.text,
        authorAccountId: viewer.accountId,
        isSelfAuthor: true,
        isRepost: item.isRepost,
        isQuote: item.isQuote,
        isReply: item.isReply,
        inReplyToPostId: item.inReplyToPostId,
        inReplyToAccountId: effectiveReplyAcct,
      };

      const verdict = classifySelfOriginalPost(classificationInput, {
        ownerAccountId: viewer.accountId,
        confirmedSelfPostIds: confirmedIds,
        rejectedPostIds: rejectedIds,
      });

      if (verdict.allowed) {
        acceptedKinds.set(item.postId, verdict.kind);
        terminalFailures.delete(item.postId);
        if (!confirmedIds.has(item.postId)) {
          confirmedIds.add(item.postId);
          newlyConfirmed.push(item.postId);
        }
        progressed = true;
      } else if (verdict.reason === 'pure_repost' || verdict.reason === 'reply_to_other') {
        terminalFailures.set(item.postId, verdict.reason);
        if (!rejectedIds.has(item.postId)) {
          rejectedIds.add(item.postId);
          newlyRejected.push(item.postId);
          progressed = true;
        }
      } else {
        terminalFailures.set(item.postId, 'unconfirmed_reply');
      }
    }
  }

  const recordsByPostId = new Map<string, PassiveTimelineRecord>();
  for (const item of selfCandidates) {
    const kind = acceptedKinds.get(item.postId);
    if (!kind) {
      const reason = terminalFailures.get(item.postId) ?? 'unconfirmed_reply';
      abandoned[reason] += 1;
      continue;
    }

    const nextRecord: PassiveTimelineRecord = {
      partitionId: PASSIVE_PLACEHOLDER_PARTITION_ID,
      postId: item.postId,
      authorAccountId: viewer.accountId,
      authorHandle: viewer.handle,
      authorName: item.authorName,
      publishedDate: item.publishedDate,
      publishedMonth: item.publishedDate.slice(0, 7),
      publishedAtMs: item.publishedAtMs,
      text: item.text,
      isExcerpt: item.isExcerpt,
      externalLinks: item.externalLinks,
      source: 'web_passive',
      updatedAtMs: options.nowMs,
      postKind: kind,
      ...(kind === 'self_quote' || item.isQuote ? { isQuote: true } : {}),
      ...(kind === 'self_thread'
        ? {
            isReply: true,
            inReplyToPostId: item.inReplyToPostId,
            inReplyToAccountId: viewer.accountId,
            isConfirmedSelfThread: true,
          }
        : {}),
    };

    const existingInColumn = recordsByPostId.get(item.postId);
    if (!existingInColumn) {
      recordsByPostId.set(item.postId, nextRecord);
      continue;
    }
    const keepExisting =
      (!existingInColumn.isExcerpt && nextRecord.isExcerpt) ||
      (existingInColumn.isExcerpt === nextRecord.isExcerpt &&
        existingInColumn.text.length >= nextRecord.text.length);
    if (!keepExisting) {
      recordsByPostId.set(item.postId, {
        ...nextRecord,
        publishedDate: existingInColumn.publishedDate,
        publishedMonth: existingInColumn.publishedMonth,
        publishedAtMs: existingInColumn.publishedAtMs ?? nextRecord.publishedAtMs ?? null,
      });
    }
  }

  return {
    records: [...recordsByPostId.values()],
    newlyConfirmedPostIds: newlyConfirmed,
    newlyRejectedPostIds: newlyRejected,
    abandonedByReason: abandoned,
  };
}
