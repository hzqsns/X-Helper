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
  // Set only by individual confirmation. Never infer this from ordinary list membership.
  forYouMuted?: string[];
  mutePartitionId?: string;
  revision?: string;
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
    (data.forYouMuted === undefined || isHandleList(data.forYouMuted)) &&
    (data.mutePartitionId === undefined || (typeof data.mutePartitionId === 'string' && /^part_[a-f0-9-]{36}$/.test(data.mutePartitionId))) &&
    (data.revision === undefined || typeof data.revision === 'string') &&
    (data.subscribedBlocked === undefined || isHandleList(data.subscribedBlocked, 20000))
  );
}

export interface Post {
  id: string;
  author: string;
  relation: 'following' | 'not-following' | 'unknown';
  viaOtherAccount: boolean;
  // A mismatched/ambiguous control is not the same as a missing one.
  relationConflict?: boolean;
}

export type FilterVerdict =
  | 'self'
  | 'whitelist'
  | 'following'
  | 'repost_protected'
  | 'relation_unknown'
  | 'not_matched'
  | 'should_mask';

// Build the three lookups once per settings change, never once per scroll event.
export function createFilterVerdict(viewer: string, settings: Settings) {
  const ordinary = new Set([...settings.blocked, ...(settings.subscribedBlocked ?? [])]);
  const explicit = new Set(settings.forYouMuted ?? []);
  const allowed = new Set(settings.allowed);
  return (post: Post): FilterVerdict => {
    if (viewer === post.author) return 'self';
    if (allowed.has(post.author)) return 'whitelist';
    if (post.viaOtherAccount) return 'repost_protected';
    if (post.relation === 'following') return 'following';
    if (!settings.enabled || (!explicit.has(post.author) && !ordinary.has(post.author))) return 'not_matched';
    if (post.relationConflict) return 'relation_unknown';
    if (post.relation === 'not-following' || (post.relation === 'unknown' && explicit.has(post.author))) return 'should_mask';
    return 'relation_unknown';
  };
}

export function createFilter(viewer: string, settings: Settings) {
  const verdict = createFilterVerdict(viewer, settings);
  return (post: Post) => verdict(post) === 'should_mask';
}

export function evaluateFilterVerdict(viewer: string, settings: Settings, post: Post): FilterVerdict {
  return createFilterVerdict(viewer, settings)(post);
}
