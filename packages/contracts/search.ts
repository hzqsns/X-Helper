export interface PartitionSummary {
  /** Immutable internal partition ID (never use mutable @handle as primary key). */
  partitionId: string;
  /** Current display @handle (without leading @). */
  displayHandle: string;
  displayName: string;
  footprintState: 'off' | 'active' | 'paused';
  dailyDigestEnabled: boolean;
}

export interface ExternalLink {
  url: string;
  label: string;
  isShortLink?: boolean;
}

export interface SyntheticKnowledgeRecord {
  partitionId: string;
  postId: string;
  authorHandle: string;
  authorName: string;
  publishedDate: string; // YYYY-MM-DD
  isSyntheticSample: true;
  /** Bookmark or timeline text & links (independent of footprint expiry). */
  persistentSnapshot?: {
    text: string;
    isExcerpt?: boolean;
    codeSnippet?: string;
    externalLinks: ExternalLink[];
    bookmark?: {
      savedDate: string;
      status: 'unread' | 'read' | 'archived';
      hasImageSnapshot?: boolean;
    };
    selfTimelineMonth?: string; // YYYY-MM
  };
  /** Ephemeral footprint snapshot (stripped immediately when expired or footprintState === 'off'). */
  footprintSnapshot?: {
    seenAtMs: number;
    expiresAtMs: number;
    seenLabel: string;
    text: string;
    isExcerpt?: boolean;
    externalLinks: ExternalLink[];
  };
}

export interface SearchResultRow {
  partitionId: string;
  postId: string;
  postUrl: string;
  authorHandle: string;
  authorName: string;
  publishedDate: string;
  text: string;
  isExcerpt: boolean;
  codeSnippet?: string;
  externalLinks: ExternalLink[];
  matchedRepoKeys: string[];
  saveId?: string;
  memoryBadges: {
    footprintSeenLabel?: string;
    bookmarkSavedDate?: string;
    bookmarkStatus?: 'unread' | 'read' | 'archived';
    hasImageSnapshot?: boolean;
    selfTimelineMonth?: string;
  };
  isSyntheticSample: boolean;
}

export type DeterministicCommandId =
  | 'jump_timeline_month'
  | 'pause_footprint'
  | 'resume_footprint'
  | 'open_daily_digest'
  | 'open_settings';

export interface MatchedCommand {
  id: DeterministicCommandId;
  title: string;
  subtitle: string;
  targetMonth?: string;
  availableInPhase1: boolean;
}

export type EmptyStateReason =
  | 'checked_no_match'
  | 'sources_disabled'
  | 'unmigrated_sample'
  | 'core_unavailable';

export interface PartitionSearchOutput {
  status: 'ok' | 'partition_required' | 'core_unavailable';
  selectedPartition: PartitionSummary | null;
  normalizedRepoQuery: string | null;
  commands: MatchedCommand[];
  dailyDigest: SearchResultRow[];
  items: SearchResultRow[];
  emptyReason: EmptyStateReason | null;
}

export type EnterKeyDecision =
  | { kind: 'copy_single_link'; link: ExternalLink }
  | { kind: 'choose_multiple_links'; links: ExternalLink[] }
  | { kind: 'open_action_menu'; reason: 'short_link' | 'excerpt_incomplete' | 'no_external_link' };

