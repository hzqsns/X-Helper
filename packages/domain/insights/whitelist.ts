import { isNonNegativeSafeInteger } from './trends';

export const INSIGHTS_SURFACE_BATCH_MAX_PRIMARY_ACTIONS = 20;
export const INSIGHTS_SURFACE_BATCH_MAX_FIELD_DELTA = 20;
export const INSIGHTS_SURFACE_BATCH_FLUSH_WINDOW_MS = 5_000;

export const INSIGHTS_EVENT_NAMES = [
  'feed.hidden',
  'feed.manual_hide',
  'feed.reveal',
  'bookmark.created',
  'bookmark.marked_read',
  'search.completed',
  'search.result_action',
  'reference.shown',
  'timeline.added',
  'reading.recorded',
  'reminder.confirmed',
  'reminder.opened',
  'digest.opened',
  'reencounter.opened',
] as const;
export type InsightsEventName = (typeof INSIGHTS_EVENT_NAMES)[number];

export const INSIGHTS_METRIC_GROUPS = [
  'feed',
  'bookmarks',
  'search',
  'timeline',
  'reading',
  'reminders',
] as const;
export type InsightsMetricGroup = (typeof INSIGHTS_METRIC_GROUPS)[number];

export const INSIGHTS_SURFACE_SOURCE_ROLES = [
  'extension_feed',
  'extension_workbench',
  'extension_reminder_host',
  'desktop_workbench',
  'desktop_palette',
  'desktop_main_reference',
  'desktop_reminder_host',
] as const;
export type InsightsSurfaceSourceRole = (typeof INSIGHTS_SURFACE_SOURCE_ROLES)[number];

export const INSIGHTS_ATOMIC_METRICS = [
  'masked_posts_count',
  'manual_hides_count',
  'temporary_reveals_count',
  'bookmarks_added_count.manual_only',
  'bookmarks_added_count.native_linked',
  'rereads_completed_count',
  'searches_count',
  'empty_searches_count',
  'verified_recall_actions_count.copy_link',
  'verified_recall_actions_count.copy_post_url',
  'verified_recall_actions_count.copy_text',
  'verified_recall_actions_count.open_post',
  'reference_shown_count',
  'timeline_imported_count',
  'timeline_observed_count',
  'reading_sessions_count',
  'reminders_delivered_count',
  'reminders_opened_count',
  'digest_opens_count',
  'reencounter_opens_count',
] as const;
export type InsightsAtomicMetricCode = (typeof INSIGHTS_ATOMIC_METRICS)[number];

export const INSIGHTS_DERIVED_METRICS = [
  'bookmarks_added_count',
  'verified_recall_actions_count',
] as const;
export type InsightsDerivedMetricCode = (typeof INSIGHTS_DERIVED_METRICS)[number];

export const INSIGHTS_METRIC_CODES = [
  ...INSIGHTS_ATOMIC_METRICS,
  ...INSIGHTS_DERIVED_METRICS,
] as const;
export type InsightsMetricCode = (typeof INSIGHTS_METRIC_CODES)[number];

export type InsightsProducerCategory = 'surface' | 'authority';

export interface InsightsSurfaceSourcePolicy {
  readonly source: InsightsSurfaceSourceRole;
  readonly requiredHostRole:
    | 'extension_feed'
    | 'workbench'
    | 'palette'
    | 'reminder_host'
    | 'desktop_main_reference';
  readonly endpointOrigin: 'extension' | 'desktop';
  readonly allowedModes: readonly ('EXT_IDB' | 'SHARED_SQLITE')[];
  readonly requiresConfirmedWebBinding: boolean;
}

export const INSIGHTS_SURFACE_SOURCE_POLICIES: Readonly<
  Record<InsightsSurfaceSourceRole, InsightsSurfaceSourcePolicy>
> = {
  extension_feed: {
    source: 'extension_feed',
    requiredHostRole: 'extension_feed',
    endpointOrigin: 'extension',
    allowedModes: ['EXT_IDB', 'SHARED_SQLITE'],
    requiresConfirmedWebBinding: true,
  },
  extension_workbench: {
    source: 'extension_workbench',
    requiredHostRole: 'workbench',
    endpointOrigin: 'extension',
    allowedModes: ['EXT_IDB', 'SHARED_SQLITE'],
    requiresConfirmedWebBinding: false,
  },
  extension_reminder_host: {
    source: 'extension_reminder_host',
    requiredHostRole: 'reminder_host',
    endpointOrigin: 'extension',
    allowedModes: ['EXT_IDB'],
    requiresConfirmedWebBinding: false,
  },
  desktop_workbench: {
    source: 'desktop_workbench',
    requiredHostRole: 'workbench',
    endpointOrigin: 'desktop',
    allowedModes: ['SHARED_SQLITE'],
    requiresConfirmedWebBinding: false,
  },
  desktop_palette: {
    source: 'desktop_palette',
    requiredHostRole: 'palette',
    endpointOrigin: 'desktop',
    allowedModes: ['SHARED_SQLITE'],
    requiresConfirmedWebBinding: false,
  },
  desktop_main_reference: {
    source: 'desktop_main_reference',
    requiredHostRole: 'desktop_main_reference',
    endpointOrigin: 'desktop',
    allowedModes: ['SHARED_SQLITE'],
    requiresConfirmedWebBinding: false,
  },
  desktop_reminder_host: {
    source: 'desktop_reminder_host',
    requiredHostRole: 'reminder_host',
    endpointOrigin: 'desktop',
    allowedModes: ['SHARED_SQLITE'],
    requiresConfirmedWebBinding: false,
  },
};

export interface InsightsAtomicMetricSpec {
  readonly code: InsightsAtomicMetricCode;
  readonly event: InsightsEventName;
  readonly group: InsightsMetricGroup;
  readonly category: InsightsProducerCategory;
  readonly allowedSurfaceSources: readonly InsightsSurfaceSourceRole[];
  readonly subCountOf?: InsightsAtomicMetricCode;
}

export interface InsightsDerivedMetricSpec {
  readonly code: InsightsDerivedMetricCode;
  readonly group: InsightsMetricGroup;
  readonly leafMetrics: readonly InsightsAtomicMetricCode[];
}

export const INSIGHTS_ATOMIC_METRIC_SPECS: Readonly<
  Record<InsightsAtomicMetricCode, InsightsAtomicMetricSpec>
> = {
  masked_posts_count: {
    code: 'masked_posts_count',
    event: 'feed.hidden',
    group: 'feed',
    category: 'surface',
    allowedSurfaceSources: ['extension_feed'],
  },
  manual_hides_count: {
    code: 'manual_hides_count',
    event: 'feed.manual_hide',
    group: 'feed',
    category: 'surface',
    allowedSurfaceSources: ['extension_feed'],
  },
  temporary_reveals_count: {
    code: 'temporary_reveals_count',
    event: 'feed.reveal',
    group: 'feed',
    category: 'surface',
    allowedSurfaceSources: ['extension_feed'],
  },
  'bookmarks_added_count.manual_only': {
    code: 'bookmarks_added_count.manual_only',
    event: 'bookmark.created',
    group: 'bookmarks',
    category: 'authority',
    allowedSurfaceSources: [],
  },
  'bookmarks_added_count.native_linked': {
    code: 'bookmarks_added_count.native_linked',
    event: 'bookmark.created',
    group: 'bookmarks',
    category: 'authority',
    allowedSurfaceSources: [],
  },
  rereads_completed_count: {
    code: 'rereads_completed_count',
    event: 'bookmark.marked_read',
    group: 'bookmarks',
    category: 'authority',
    allowedSurfaceSources: [],
  },
  searches_count: {
    code: 'searches_count',
    event: 'search.completed',
    group: 'search',
    category: 'surface',
    allowedSurfaceSources: ['extension_workbench', 'desktop_workbench', 'desktop_palette'],
  },
  empty_searches_count: {
    code: 'empty_searches_count',
    event: 'search.completed',
    group: 'search',
    category: 'surface',
    allowedSurfaceSources: ['extension_workbench', 'desktop_workbench', 'desktop_palette'],
    subCountOf: 'searches_count',
  },
  'verified_recall_actions_count.copy_link': {
    code: 'verified_recall_actions_count.copy_link',
    event: 'search.result_action',
    group: 'search',
    category: 'surface',
    allowedSurfaceSources: ['extension_workbench', 'desktop_workbench', 'desktop_palette'],
  },
  'verified_recall_actions_count.copy_post_url': {
    code: 'verified_recall_actions_count.copy_post_url',
    event: 'search.result_action',
    group: 'search',
    category: 'surface',
    allowedSurfaceSources: ['extension_workbench', 'desktop_workbench', 'desktop_palette'],
  },
  'verified_recall_actions_count.copy_text': {
    code: 'verified_recall_actions_count.copy_text',
    event: 'search.result_action',
    group: 'search',
    category: 'surface',
    allowedSurfaceSources: ['extension_workbench', 'desktop_workbench', 'desktop_palette'],
  },
  'verified_recall_actions_count.open_post': {
    code: 'verified_recall_actions_count.open_post',
    event: 'search.result_action',
    group: 'search',
    category: 'surface',
    allowedSurfaceSources: ['extension_workbench', 'desktop_workbench', 'desktop_palette'],
  },
  reference_shown_count: {
    code: 'reference_shown_count',
    event: 'reference.shown',
    group: 'search',
    category: 'surface',
    allowedSurfaceSources: ['desktop_main_reference'],
  },
  timeline_imported_count: {
    code: 'timeline_imported_count',
    event: 'timeline.added',
    group: 'timeline',
    category: 'authority',
    allowedSurfaceSources: [],
  },
  timeline_observed_count: {
    code: 'timeline_observed_count',
    event: 'timeline.added',
    group: 'timeline',
    category: 'authority',
    allowedSurfaceSources: [],
  },
  reading_sessions_count: {
    code: 'reading_sessions_count',
    event: 'reading.recorded',
    group: 'reading',
    category: 'authority',
    allowedSurfaceSources: [],
  },
  reminders_delivered_count: {
    code: 'reminders_delivered_count',
    event: 'reminder.confirmed',
    group: 'reminders',
    category: 'authority',
    allowedSurfaceSources: [],
  },
  reminders_opened_count: {
    code: 'reminders_opened_count',
    event: 'reminder.opened',
    group: 'reminders',
    category: 'surface',
    allowedSurfaceSources: ['extension_reminder_host', 'desktop_reminder_host'],
  },
  digest_opens_count: {
    code: 'digest_opens_count',
    event: 'digest.opened',
    group: 'reminders',
    category: 'surface',
    allowedSurfaceSources: ['extension_workbench', 'desktop_workbench', 'desktop_palette'],
  },
  reencounter_opens_count: {
    code: 'reencounter_opens_count',
    event: 'reencounter.opened',
    group: 'reminders',
    category: 'surface',
    allowedSurfaceSources: ['extension_feed', 'extension_workbench', 'desktop_workbench'],
  },
};

export const INSIGHTS_DERIVED_METRIC_SPECS: Readonly<
  Record<InsightsDerivedMetricCode, InsightsDerivedMetricSpec>
> = {
  bookmarks_added_count: {
    code: 'bookmarks_added_count',
    group: 'bookmarks',
    leafMetrics: ['bookmarks_added_count.manual_only', 'bookmarks_added_count.native_linked'],
  },
  verified_recall_actions_count: {
    code: 'verified_recall_actions_count',
    group: 'search',
    leafMetrics: [
      'verified_recall_actions_count.copy_link',
      'verified_recall_actions_count.copy_post_url',
      'verified_recall_actions_count.copy_text',
      'verified_recall_actions_count.open_post',
    ],
  },
};

/**
 * Explicit privacy & zero-telemetry redline fields (`PRIVACY-AND-METRICS.md §2–3`, `AC-F08-01`, `AC-F08-11`).
 * Any insights counter map or migration bucket carrying these fields (even nested) is rejected with `FORBIDDEN_CONTENT_FIELD`.
 */
export const FORBIDDEN_INSIGHTS_PAYLOAD_KEYS = [
  'postId',
  'post_id',
  'saveId',
  'save_id',
  'deletedSaveId',
  'reminderId',
  'mutationId',
  'querySeq',
  'sampleSeq',
  'ephemeralReqSeq',
  'reqId',
  'credentialId',
  'actionToken',
  'pairingSecret',
  'authorHandle',
  'viewerHandle',
  'displayHandle',
  'handle',
  'authorName',
  'displayName',
  'authorAccountId',
  'stableAccountId',
  'ownerAccountId',
  'accountId',
  'text',
  'body',
  'content',
  'tweet',
  'post',
  'codeSnippet',
  'markdown',
  'clipboard',
  'url',
  'href',
  'postUrl',
  'externalLinks',
  'mediaUrls',
  'mediaSha256s',
  'query',
  'keyword',
  'searchTerm',
  'blocklist',
  'allowlist',
  'route',
  'routePathname',
  'trajectory',
  'scrollHistory',
  'tabId',
  'timestamp',
  'timestampMs',
  'occurredAtMs',
  'savedAtMs',
  'seenAtMs',
  'updatedAtMs',
  'createdAtMs',
  'localDate',
  'date',
  'timeZone',
  'deviceId',
  'clientId',
  'installId',
  'userId',
  'telemetry',
  'endpoint',
  'uploadUrl',
  'copied_markdown',
] as const;

const EVENT_SET: ReadonlySet<string> = new Set(INSIGHTS_EVENT_NAMES);
const GROUP_SET: ReadonlySet<string> = new Set(INSIGHTS_METRIC_GROUPS);
const SURFACE_SOURCE_SET: ReadonlySet<string> = new Set(INSIGHTS_SURFACE_SOURCE_ROLES);
const ATOMIC_METRIC_SET: ReadonlySet<string> = new Set(INSIGHTS_ATOMIC_METRICS);
const DERIVED_METRIC_SET: ReadonlySet<string> = new Set(INSIGHTS_DERIVED_METRICS);
const ALL_METRIC_SET: ReadonlySet<string> = new Set(INSIGHTS_METRIC_CODES);
const FORBIDDEN_KEY_LOWER_SET: ReadonlySet<string> = new Set(
  FORBIDDEN_INSIGHTS_PAYLOAD_KEYS.map(key => key.toLowerCase()),
);

export type InsightsSurfaceDeltas = Partial<Record<InsightsAtomicMetricCode, number>>;
export type InsightsAuthorityDeltas = Partial<Record<InsightsAtomicMetricCode, number>>;

export type InsightsWhitelistErrorCode =
  | 'INVALID_PAYLOAD_SHAPE'
  | 'INVALID_SURFACE_SOURCE'
  | 'FORBIDDEN_CONTENT_FIELD'
  | 'DERIVED_METRIC_NOT_WRITABLE'
  | 'UNKNOWN_METRIC_KEY'
  | 'SOURCE_METRIC_FORBIDDEN'
  | 'INVALID_DELTA_VALUE'
  | 'FIELD_DELTA_EXCEEDS_LIMIT'
  | 'SUBCOUNT_EXCEEDS_TOTAL'
  | 'BATCH_QUOTA_EXCEEDED'
  | 'EMPTY_BATCH'
  | 'COUNTER_OVERFLOW';

export type InsightsWhitelistResult<T> =
  | ({ readonly ok: true } & T)
  | {
      readonly ok: false;
      readonly code: InsightsWhitelistErrorCode;
      readonly reason: string;
      readonly offendingKey?: string;
    };

export interface ValidatedInsightsSurfaceBatchDeltas {
  readonly source: InsightsSurfaceSourceRole;
  readonly deltas: Readonly<Partial<Record<InsightsAtomicMetricCode, number>>>;
  readonly touchedGroups: readonly InsightsMetricGroup[];
  readonly primaryActionCount: number;
}

export interface ValidatedInsightsAuthorityDeltas {
  readonly deltas: Readonly<Partial<Record<InsightsAtomicMetricCode, number>>>;
  readonly touchedGroups: readonly InsightsMetricGroup[];
}

export function isPlainStringKeyObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  return Object.getOwnPropertySymbols(value).length === 0;
}

export function isValidInsightsEventName(value: unknown): value is InsightsEventName {
  return typeof value === 'string' && EVENT_SET.has(value);
}

export function isValidInsightsMetricGroup(value: unknown): value is InsightsMetricGroup {
  return typeof value === 'string' && GROUP_SET.has(value);
}

export function isValidInsightsSurfaceSourceRole(
  value: unknown,
): value is InsightsSurfaceSourceRole {
  return typeof value === 'string' && SURFACE_SOURCE_SET.has(value);
}

export function isValidInsightsAtomicMetric(value: unknown): value is InsightsAtomicMetricCode {
  return typeof value === 'string' && ATOMIC_METRIC_SET.has(value);
}

export function isValidInsightsDerivedMetric(value: unknown): value is InsightsDerivedMetricCode {
  return typeof value === 'string' && DERIVED_METRIC_SET.has(value);
}

export function isValidInsightsMetricCode(value: unknown): value is InsightsMetricCode {
  return typeof value === 'string' && ALL_METRIC_SET.has(value);
}

export function getInsightsMetricGroup(metric: InsightsMetricCode): InsightsMetricGroup {
  if (isValidInsightsAtomicMetric(metric)) {
    return INSIGHTS_ATOMIC_METRIC_SPECS[metric].group;
  }
  return INSIGHTS_DERIVED_METRIC_SPECS[metric].group;
}

function findForbiddenKeyRecursive(value: unknown, depth = 0): string | null {
  if (depth > 8 || typeof value !== 'object' || value === null) {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = findForbiddenKeyRecursive(item, depth + 1);
      if (nested) return nested;
    }
    return null;
  }
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY_LOWER_SET.has(key.toLowerCase())) {
      return key;
    }
    const nested = findForbiddenKeyRecursive(child, depth + 1);
    if (nested) return nested;
  }
  return null;
}

/**
 * Recursively inspects an untrusted payload for forbidden content, trajectory, identity,
 * timestamp, or telemetry keys (`AC-F08-01`, `AC-F08-11`).
 */
export function inspectInsightsPayloadPrivacy(
  payload: unknown,
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: 'FORBIDDEN_CONTENT_FIELD';
      readonly offendingKey: string;
    } {
  const offendingKey = findForbiddenKeyRecursive(payload);
  if (offendingKey !== null) {
    return {
      ok: false,
      code: 'FORBIDDEN_CONTENT_FIELD',
      offendingKey,
    };
  }
  return { ok: true };
}

/**
 * Validates that an envelope object is a plain string-keyed object containing ONLY `allowedKeys`,
 * classifying any extra forbidden content/trajectory/telemetry field (top-level or nested) as
 * `FORBIDDEN_CONTENT_FIELD` and any other unexpected field as `INVALID_PAYLOAD_SHAPE`.
 */
export function validateStrictObjectKeys(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly code: 'INVALID_PAYLOAD_SHAPE' | 'FORBIDDEN_CONTENT_FIELD';
      readonly reason: string;
      readonly offendingKey?: string;
    } {
  if (!isPlainStringKeyObject(raw)) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD_SHAPE',
      reason: 'envelope_must_be_plain_object',
    };
  }
  for (const [key, val] of Object.entries(raw)) {
    if (!allowedKeys.has(key)) {
      if (FORBIDDEN_KEY_LOWER_SET.has(key.toLowerCase())) {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTENT_FIELD',
          reason: `forbidden_envelope_field:${key}`,
          offendingKey: key,
        };
      }
      const nestedForbidden = findForbiddenKeyRecursive(val);
      if (nestedForbidden !== null) {
        return {
          ok: false,
          code: 'FORBIDDEN_CONTENT_FIELD',
          reason: `forbidden_nested_envelope_field:${nestedForbidden}`,
          offendingKey: nestedForbidden,
        };
      }
      return {
        ok: false,
        code: 'INVALID_PAYLOAD_SHAPE',
        reason: `unexpected_envelope_field:${key}`,
        offendingKey: key,
      };
    }
  }
  return { ok: true, value: raw };
}

function classifyInvalidMetricKey(key: string, rawVal: unknown): {
  readonly code: 'FORBIDDEN_CONTENT_FIELD' | 'DERIVED_METRIC_NOT_WRITABLE' | 'UNKNOWN_METRIC_KEY';
  readonly offendingKey: string;
} {
  if (FORBIDDEN_KEY_LOWER_SET.has(key.toLowerCase())) {
    return { code: 'FORBIDDEN_CONTENT_FIELD', offendingKey: key };
  }
  const nestedForbidden = findForbiddenKeyRecursive(rawVal);
  if (nestedForbidden !== null) {
    return { code: 'FORBIDDEN_CONTENT_FIELD', offendingKey: nestedForbidden };
  }
  if (isValidInsightsDerivedMetric(key)) {
    return { code: 'DERIVED_METRIC_NOT_WRITABLE', offendingKey: key };
  }
  return { code: 'UNKNOWN_METRIC_KEY', offendingKey: key };
}

/**
 * Strictly validates a UI surface delta batch (`F08-INSIGHTS.md §2, §6.1`, `DATA-AND-CONTRACTS.md §5.2`, `AC-F08-01, 02`):
 * - Plain string-keyed object only; rejects nested objects, forbidden content/trajectory fields, derived rollup keys, and unknown keys.
 * - Enforces source-role metric ownership (e.g. `extension_feed` cannot submit `searches_count` or `bookmarks_added_count.*`).
 * - Enforces `0 <= fieldDelta <= 20` (non-negative safe integers).
 * - Enforces `0 <= empty_searches_count <= searches_count`.
 * - Enforces `1 <= primaryActionCount <= 20`, where `empty_searches_count` is a sub-count of `searches_count` and does not double-consume quota.
 */
export function validateInsightsSurfaceDeltaBatch(
  rawDeltas: unknown,
  source: unknown,
): InsightsWhitelistResult<ValidatedInsightsSurfaceBatchDeltas> {
  if (!isValidInsightsSurfaceSourceRole(source)) {
    return {
      ok: false,
      code: 'INVALID_SURFACE_SOURCE',
      reason: 'unrecognized_surface_source_role',
    };
  }
  if (!isPlainStringKeyObject(rawDeltas)) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD_SHAPE',
      reason: 'surface_deltas_must_be_plain_object',
    };
  }

  const keys = Object.keys(rawDeltas);
  const normalized: Partial<Record<InsightsAtomicMetricCode, number>> = {};
  const groupSet = new Set<InsightsMetricGroup>();
  let primaryActionCount = 0;

  for (const key of keys) {
    const rawVal = rawDeltas[key];
    if (!isValidInsightsAtomicMetric(key)) {
      const classified = classifyInvalidMetricKey(key, rawVal);
      return {
        ok: false,
        code: classified.code,
        reason: 'non_whitelisted_metric_key',
        offendingKey: classified.offendingKey,
      };
    }

    const spec = INSIGHTS_ATOMIC_METRIC_SPECS[key];
    if (
      spec.category !== 'surface' ||
      !spec.allowedSurfaceSources.includes(source)
    ) {
      return {
        ok: false,
        code: 'SOURCE_METRIC_FORBIDDEN',
        reason: `metric_not_permitted_for_source:${source}`,
        offendingKey: key,
      };
    }

    if (typeof rawVal === 'object' && rawVal !== null) {
      const nestedForbidden = findForbiddenKeyRecursive(rawVal);
      return {
        ok: false,
        code: nestedForbidden ? 'FORBIDDEN_CONTENT_FIELD' : 'INVALID_DELTA_VALUE',
        reason: 'nested_object_not_allowed_in_counter_delta',
        offendingKey: nestedForbidden ?? key,
      };
    }

    if (!isNonNegativeSafeInteger(rawVal)) {
      return {
        ok: false,
        code: 'INVALID_DELTA_VALUE',
        reason: 'delta_must_be_non_negative_safe_integer',
        offendingKey: key,
      };
    }

    if (rawVal > INSIGHTS_SURFACE_BATCH_MAX_FIELD_DELTA) {
      return {
        ok: false,
        code: 'FIELD_DELTA_EXCEEDS_LIMIT',
        reason: 'single_field_delta_exceeds_20',
        offendingKey: key,
      };
    }

    if (rawVal > 0) {
      normalized[key] = rawVal;
      groupSet.add(spec.group);
      if (!spec.subCountOf) {
        primaryActionCount += rawVal;
      }
    }
  }

  const searchesDelta = normalized.searches_count ?? 0;
  const emptySearchesDelta = normalized.empty_searches_count ?? 0;
  if (emptySearchesDelta > searchesDelta) {
    return {
      ok: false,
      code: 'SUBCOUNT_EXCEEDS_TOTAL',
      reason: 'empty_searches_count_exceeds_searches_count',
      offendingKey: 'empty_searches_count',
    };
  }

  if (primaryActionCount === 0) {
    return {
      ok: false,
      code: 'EMPTY_BATCH',
      reason: 'surface_batch_requires_at_least_one_primary_action',
    };
  }

  if (primaryActionCount > INSIGHTS_SURFACE_BATCH_MAX_PRIMARY_ACTIONS) {
    return {
      ok: false,
      code: 'BATCH_QUOTA_EXCEEDED',
      reason: 'surface_batch_exceeds_20_primary_actions',
    };
  }

  const touchedGroups = INSIGHTS_METRIC_GROUPS.filter(g => groupSet.has(g));
  return {
    ok: true,
    source,
    deltas: normalized,
    touchedGroups,
    primaryActionCount,
  };
}

/**
 * Validates authoritative transaction counter deltas (`bookmark.created`, `bookmark.marked_read`,
 * `timeline.added`, `reading.recorded`, `reminder.confirmed`).
 * Note: large timeline archive batches may legitimately add >20 net-new posts in one transaction (`F08-INSIGHTS.md §2`).
 */
export function validateInsightsAuthorityDeltas(
  rawDeltas: unknown,
): InsightsWhitelistResult<ValidatedInsightsAuthorityDeltas> {
  if (!isPlainStringKeyObject(rawDeltas)) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD_SHAPE',
      reason: 'authority_deltas_must_be_plain_object',
    };
  }

  const normalized: Partial<Record<InsightsAtomicMetricCode, number>> = {};
  const groupSet = new Set<InsightsMetricGroup>();

  for (const key of Object.keys(rawDeltas)) {
    const rawVal = rawDeltas[key];
    if (!isValidInsightsAtomicMetric(key)) {
      const classified = classifyInvalidMetricKey(key, rawVal);
      return {
        ok: false,
        code: classified.code,
        reason: 'non_whitelisted_metric_key',
        offendingKey: classified.offendingKey,
      };
    }

    const spec = INSIGHTS_ATOMIC_METRIC_SPECS[key];
    if (spec.category !== 'authority') {
      return {
        ok: false,
        code: 'SOURCE_METRIC_FORBIDDEN',
        reason: 'surface_metric_cannot_be_written_as_authority_delta',
        offendingKey: key,
      };
    }

    if (typeof rawVal === 'object' && rawVal !== null) {
      const nestedForbidden = findForbiddenKeyRecursive(rawVal);
      return {
        ok: false,
        code: nestedForbidden ? 'FORBIDDEN_CONTENT_FIELD' : 'INVALID_DELTA_VALUE',
        reason: 'nested_object_not_allowed_in_counter_delta',
        offendingKey: nestedForbidden ?? key,
      };
    }

    if (!isNonNegativeSafeInteger(rawVal)) {
      return {
        ok: false,
        code: 'INVALID_DELTA_VALUE',
        reason: 'delta_must_be_non_negative_safe_integer',
        offendingKey: key,
      };
    }

    if (rawVal > 0) {
      normalized[key] = rawVal;
      groupSet.add(spec.group);
    }
  }

  const touchedGroups = INSIGHTS_METRIC_GROUPS.filter(g => groupSet.has(g));
  return {
    ok: true,
    deltas: normalized,
    touchedGroups,
  };
}

/**
 * Validates a persisted daily `counts` map (used on storage read/write and migration payload verification).
 */
export function validateInsightsStoredCounts(
  rawCounts: unknown,
): InsightsWhitelistResult<{
  readonly counts: Readonly<Partial<Record<InsightsAtomicMetricCode, number>>>;
  readonly groupsWithCounts: readonly InsightsMetricGroup[];
}> {
  if (!isPlainStringKeyObject(rawCounts)) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD_SHAPE',
      reason: 'stored_counts_must_be_plain_object',
    };
  }

  const normalized: Partial<Record<InsightsAtomicMetricCode, number>> = {};
  const groupSet = new Set<InsightsMetricGroup>();

  for (const key of Object.keys(rawCounts)) {
    const rawVal = rawCounts[key];
    if (!isValidInsightsAtomicMetric(key)) {
      const classified = classifyInvalidMetricKey(key, rawVal);
      return {
        ok: false,
        code: classified.code,
        reason: 'non_whitelisted_stored_metric_key',
        offendingKey: classified.offendingKey,
      };
    }
    if (!isNonNegativeSafeInteger(rawVal)) {
      return {
        ok: false,
        code: 'INVALID_DELTA_VALUE',
        reason: 'stored_count_must_be_non_negative_safe_integer',
        offendingKey: key,
      };
    }
    normalized[key] = rawVal;
    groupSet.add(INSIGHTS_ATOMIC_METRIC_SPECS[key].group);
  }

  const searches = normalized.searches_count ?? 0;
  const emptySearches = normalized.empty_searches_count ?? 0;
  if (emptySearches > searches) {
    return {
      ok: false,
      code: 'SUBCOUNT_EXCEEDS_TOTAL',
      reason: 'stored_empty_searches_exceeds_searches',
      offendingKey: 'empty_searches_count',
    };
  }

  for (const derivedCode of INSIGHTS_DERIVED_METRICS) {
    const spec = INSIGHTS_DERIVED_METRIC_SPECS[derivedCode];
    let sum = 0;
    for (const leaf of spec.leafMetrics) {
      const v = normalized[leaf] ?? 0;
      if (v > Number.MAX_SAFE_INTEGER - sum) {
        return {
          ok: false,
          code: 'COUNTER_OVERFLOW',
          reason: `derived_sum_overflow:${derivedCode}`,
          offendingKey: leaf,
        };
      }
      sum += v;
    }
  }

  return {
    ok: true,
    counts: normalized,
    groupsWithCounts: INSIGHTS_METRIC_GROUPS.filter(g => groupSet.has(g)),
  };
}
