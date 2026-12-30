// Handle-based local lists only. Never treat a username as a permanent numeric ID.
export function handleOf(input: string): string | null {
  return /^@?[A-Za-z0-9_]{1,15}$/.test(input) ? input.replace(/^@/, '').toLowerCase() : null;
}

export const filterKey = (viewer: string) => 'filter.v1.' + viewer;
export interface Settings {
  enabled: boolean;
  blocked: string[];
  allowed: string[];
  subscribedBlocked?: string[];
}

function isHandleList(list: unknown, maxLen = 2000): list is string[] {
  return (
    Array.isArray(list) &&
    list.length <= maxLen &&
    list.every(name => typeof name === 'string' && name === handleOf(name))
  );
}

export function isSettings(value: unknown): value is Settings {
  if (!value || typeof value !== 'object') return false;
  const data = value as Partial<Settings>;
  return (
    typeof data.enabled === 'boolean' &&
    isHandleList(data.blocked) &&
    isHandleList(data.allowed) &&
    (data.subscribedBlocked === undefined || isHandleList(data.subscribedBlocked, 20000))
  );
}

export interface Post {
  id: string;
  author: string;
  relation: 'following' | 'not-following' | 'unknown';
  viaOtherAccount: boolean;
}

// Run the same pure policy against an immutable local snapshot, never per scroll event.
// Automatic list filtering (both personal `blocked` and remote `subscribedBlocked`) strictly
// requires confirmed `not-following` evidence, conservatively leaving `unknown` cards untouched
// (`AGENTS.md` §4.1 & `ADR-001`), while manual on-post "隐藏这条" handles explicit single-post hides.
export function createFilter(viewer: string, settings: Settings) {
  const personalBlocked = new Set(settings.blocked);
  const subscribedBlocked = new Set(settings.subscribedBlocked ?? []);
  const allowed = new Set(settings.allowed);
  return (post: Post): boolean => {
    if (!settings.enabled) return false;
    if (
      viewer === post.author ||
      allowed.has(post.author) ||
      post.viaOtherAccount ||
      post.relation !== 'not-following'
    ) {
      return false;
    }
    return personalBlocked.has(post.author) || subscribedBlocked.has(post.author);
  };
}

export type FilterVerdict =
  | 'self'
  | 'whitelist'
  | 'following'
  | 'repost_protected'
  | 'relation_unknown'
  | 'not_matched'
  | 'should_mask';

/**
 * Pure diagnostic classifier aligned 1:1 with `createFilter` without altering its recognition rules.
 */
export function evaluateFilterVerdict(viewer: string, settings: Settings, post: Post): FilterVerdict {
  const personalBlocked = new Set(settings.blocked);
  const subscribedBlocked = new Set(settings.subscribedBlocked ?? []);
  const allowed = new Set(settings.allowed);
  if (viewer === post.author) return 'self';
  if (allowed.has(post.author)) return 'whitelist';
  if (post.viaOtherAccount) return 'repost_protected';
  if (post.relation === 'following') return 'following';
  const inPersonal = personalBlocked.has(post.author);
  const inSubscribed = subscribedBlocked.has(post.author);
  if ((!inPersonal && !inSubscribed) || !settings.enabled) return 'not_matched';
  if (post.relation === 'unknown') return 'relation_unknown';
  return createFilter(viewer, settings)(post) ? 'should_mask' : 'not_matched';
}

