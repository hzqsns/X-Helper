import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_INSIGHTS_PAYLOAD_KEYS,
  getInsightsMetricGroup,
  INSIGHTS_ATOMIC_METRIC_SPECS,
  INSIGHTS_ATOMIC_METRICS,
  INSIGHTS_DERIVED_METRIC_SPECS,
  INSIGHTS_DERIVED_METRICS,
  INSIGHTS_EVENT_NAMES,
  INSIGHTS_METRIC_CODES,
  INSIGHTS_METRIC_GROUPS,
  INSIGHTS_SURFACE_BATCH_FLUSH_WINDOW_MS,
  INSIGHTS_SURFACE_BATCH_MAX_FIELD_DELTA,
  INSIGHTS_SURFACE_BATCH_MAX_PRIMARY_ACTIONS,
  INSIGHTS_SURFACE_SOURCE_POLICIES,
  inspectInsightsPayloadPrivacy,
  isValidInsightsAtomicMetric,
  isValidInsightsDerivedMetric,
  isValidInsightsEventName,
  isValidInsightsMetricCode,
  isValidInsightsMetricGroup,
  isValidInsightsSurfaceSourceRole,
  validateInsightsAuthorityDeltas,
  validateInsightsStoredCounts,
  validateInsightsSurfaceDeltaBatch,
  validateStrictObjectKeys,
} from '@xh/domain';

describe('F08 finite event/metric whitelist, source ownership & privacy payload guard (AC-F08-01, AC-F08-11)', () => {
  it('locks exact 14 logical events, 6 metric groups, 20 atomic persisted metrics, and 2 derived rollups without filter total sum', () => {
    expect(INSIGHTS_EVENT_NAMES).toHaveLength(14);
    expect(INSIGHTS_METRIC_GROUPS).toEqual([
      'feed',
      'bookmarks',
      'search',
      'timeline',
      'reading',
      'reminders',
    ]);
    expect(INSIGHTS_ATOMIC_METRICS).toHaveLength(20);
    expect(INSIGHTS_DERIVED_METRICS).toEqual([
      'bookmarks_added_count',
      'verified_recall_actions_count',
    ]);
    expect(INSIGHTS_METRIC_CODES).toHaveLength(22);

    expect(INSIGHTS_SURFACE_BATCH_MAX_PRIMARY_ACTIONS).toBe(20);
    expect(INSIGHTS_SURFACE_BATCH_MAX_FIELD_DELTA).toBe(20);
    expect(INSIGHTS_SURFACE_BATCH_FLUSH_WINDOW_MS).toBe(5_000);

    for (const ev of INSIGHTS_EVENT_NAMES) {
      expect(isValidInsightsEventName(ev)).toBe(true);
    }
    expect(isValidInsightsEventName('telemetry.upload')).toBe(false);

    for (const grp of INSIGHTS_METRIC_GROUPS) {
      expect(isValidInsightsMetricGroup(grp)).toBe(true);
    }
    expect(isValidInsightsMetricGroup('diagnostics')).toBe(false);

    for (const code of INSIGHTS_ATOMIC_METRICS) {
      expect(isValidInsightsAtomicMetric(code)).toBe(true);
      expect(isValidInsightsDerivedMetric(code)).toBe(false);
      expect(isValidInsightsMetricCode(code)).toBe(true);
      expect(getInsightsMetricGroup(code)).toBe(INSIGHTS_ATOMIC_METRIC_SPECS[code].group);
    }
    for (const derived of INSIGHTS_DERIVED_METRICS) {
      expect(isValidInsightsDerivedMetric(derived)).toBe(true);
      expect(isValidInsightsAtomicMetric(derived)).toBe(false);
      expect(isValidInsightsMetricCode(derived)).toBe(true);
      expect(getInsightsMetricGroup(derived)).toBe(INSIGHTS_DERIVED_METRIC_SPECS[derived].group);
    }

    // Feed metrics must never be combined into a "total filtered posts" rollup (F08-INSIGHTS.md §3)
    expect(isValidInsightsMetricCode('filtered_posts_total')).toBe(false);
    expect(isValidInsightsMetricCode('copied_markdown')).toBe(false);
    expect(isValidInsightsSurfaceSourceRole('extension_feed')).toBe(true);
    expect(isValidInsightsSurfaceSourceRole('reference_window')).toBe(false);
  });

  it('rejects any payload carrying content, handles, post/account IDs, URLs, queries, timestamps, or telemetry keys (top-level or nested)', () => {
    expect(FORBIDDEN_INSIGHTS_PAYLOAD_KEYS.length).toBeGreaterThan(30);

    for (const badKey of [
      'postId',
      'saveId',
      'authorHandle',
      'viewerHandle',
      'text',
      'url',
      'query',
      'timestampMs',
      'localDate',
      'deviceId',
      'telemetry',
      'copied_markdown',
    ]) {
      expect(inspectInsightsPayloadPrivacy({ [badKey]: 'synthetic_marker' })).toEqual({
        ok: false,
        code: 'FORBIDDEN_CONTENT_FIELD',
        offendingKey: badKey,
      });
      expect(
        validateInsightsSurfaceDeltaBatch(
          { masked_posts_count: 1, [badKey]: 'synthetic_marker' },
          'extension_feed',
        ),
      ).toMatchObject({
        ok: false,
        code: 'FORBIDDEN_CONTENT_FIELD',
        offendingKey: badKey,
      });
    }

    // Nested content inside an otherwise valid metric key is caught and rejected as FORBIDDEN_CONTENT_FIELD
    expect(
      validateInsightsSurfaceDeltaBatch(
        { masked_posts_count: { count: 1, text: 'synthetic post body' } },
        'extension_feed',
      ),
    ).toMatchObject({
      ok: false,
      code: 'FORBIDDEN_CONTENT_FIELD',
      offendingKey: 'text',
    });

    expect(
      inspectInsightsPayloadPrivacy({
        nested: [{ deep: { PostURL: 'https://x.com/alice/status/100' } }],
      }),
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN_CONTENT_FIELD',
      offendingKey: 'PostURL',
    });

    // Strict envelope whitelist distinguishes forbidden content keys vs unknown structural keys
    const allowedBatchKeys = new Set(['partitionId', 'source', 'deltas']);
    expect(
      validateStrictObjectKeys(
        { partitionId: 'part_01alice', source: 'extension_feed', deltas: {}, text: 'forbidden' },
        allowedBatchKeys,
      ),
    ).toMatchObject({
      ok: false,
      code: 'FORBIDDEN_CONTENT_FIELD',
      offendingKey: 'text',
    });
    expect(
      validateStrictObjectKeys(
        {
          partitionId: 'part_01alice',
          source: 'extension_feed',
          deltas: {},
          extraWrapper: { query: 'secret' },
        },
        allowedBatchKeys,
      ),
    ).toMatchObject({
      ok: false,
      code: 'FORBIDDEN_CONTENT_FIELD',
      offendingKey: 'query',
    });
    expect(
      validateStrictObjectKeys(
        { partitionId: 'part_01alice', source: 'extension_feed', deltas: {}, unexpectedFlag: 1 },
        allowedBatchKeys,
      ),
    ).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD_SHAPE',
      offendingKey: 'unexpectedFlag',
    });
    expect(INSIGHTS_SURFACE_SOURCE_POLICIES.extension_feed).toEqual({
      source: 'extension_feed',
      requiredHostRole: 'extension_feed',
      endpointOrigin: 'extension',
      allowedModes: ['EXT_IDB', 'SHARED_SQLITE'],
      requiresConfirmedWebBinding: true,
    });
  });

  it('enforces per-source metric ownership, 20-action batch limits, non-double-counted empty_searches_count sub-count, and plain-object shapes', () => {
    // Valid feed batch up to 20 primary actions across 3 feed metrics
    const validFeed = validateInsightsSurfaceDeltaBatch(
      {
        masked_posts_count: 16,
        manual_hides_count: 1,
        temporary_reveals_count: 3,
      },
      'extension_feed',
    );
    expect(validFeed).toEqual({
      ok: true,
      source: 'extension_feed',
      deltas: {
        masked_posts_count: 16,
        manual_hides_count: 1,
        temporary_reveals_count: 3,
      },
      touchedGroups: ['feed'],
      primaryActionCount: 20,
    });

    // Sub-count rule: 20 searches with 20 empty searches === 20 primary actions (sub-count does NOT double-consume quota)
    const maxSearchBatch = validateInsightsSurfaceDeltaBatch(
      {
        searches_count: 20,
        empty_searches_count: 20,
      },
      'desktop_palette',
    );
    expect(maxSearchBatch).toEqual({
      ok: true,
      source: 'desktop_palette',
      deltas: {
        searches_count: 20,
        empty_searches_count: 20,
      },
      touchedGroups: ['search'],
      primaryActionCount: 20,
    });

    // 20 searches + 1 result action === 21 primary actions -> BATCH_QUOTA_EXCEEDED
    expect(
      validateInsightsSurfaceDeltaBatch(
        {
          searches_count: 20,
          empty_searches_count: 5,
          'verified_recall_actions_count.copy_link': 1,
        },
        'desktop_palette',
      ),
    ).toMatchObject({
      ok: false,
      code: 'BATCH_QUOTA_EXCEEDED',
    });

    // Single field > 20 -> FIELD_DELTA_EXCEEDS_LIMIT
    expect(
      validateInsightsSurfaceDeltaBatch({ masked_posts_count: 21 }, 'extension_feed'),
    ).toMatchObject({
      ok: false,
      code: 'FIELD_DELTA_EXCEEDS_LIMIT',
      offendingKey: 'masked_posts_count',
    });

    // empty_searches_count > searches_count -> SUBCOUNT_EXCEEDS_TOTAL
    expect(
      validateInsightsSurfaceDeltaBatch(
        { searches_count: 2, empty_searches_count: 3 },
        'extension_workbench',
      ),
    ).toMatchObject({
      ok: false,
      code: 'SUBCOUNT_EXCEEDS_TOTAL',
      offendingKey: 'empty_searches_count',
    });
    expect(
      validateInsightsSurfaceDeltaBatch({ empty_searches_count: 1 }, 'extension_workbench'),
    ).toMatchObject({
      ok: false,
      code: 'SUBCOUNT_EXCEEDS_TOTAL',
    });

    // Source ownership blocks cross-source and authoritative metrics on surface endpoint
    expect(
      validateInsightsSurfaceDeltaBatch({ searches_count: 1 }, 'extension_feed'),
    ).toMatchObject({
      ok: false,
      code: 'SOURCE_METRIC_FORBIDDEN',
      offendingKey: 'searches_count',
    });
    expect(
      validateInsightsSurfaceDeltaBatch(
        { 'bookmarks_added_count.manual_only': 1 },
        'desktop_workbench',
      ),
    ).toMatchObject({
      ok: false,
      code: 'SOURCE_METRIC_FORBIDDEN',
      offendingKey: 'bookmarks_added_count.manual_only',
    });
    expect(
      validateInsightsSurfaceDeltaBatch({ reference_shown_count: 1 }, 'desktop_palette'),
    ).toMatchObject({
      ok: false,
      code: 'SOURCE_METRIC_FORBIDDEN',
      offendingKey: 'reference_shown_count',
    });

    // Derived rollups and unknown keys cannot be written directly
    expect(
      validateInsightsSurfaceDeltaBatch(
        { verified_recall_actions_count: 2 },
        'desktop_workbench',
      ),
    ).toMatchObject({
      ok: false,
      code: 'DERIVED_METRIC_NOT_WRITABLE',
      offendingKey: 'verified_recall_actions_count',
    });
    expect(
      validateInsightsSurfaceDeltaBatch({ arbitrary_custom_tag: 1 }, 'extension_feed'),
    ).toMatchObject({
      ok: false,
      code: 'UNKNOWN_METRIC_KEY',
      offendingKey: 'arbitrary_custom_tag',
    });

    // Negative, float, NaN, empty/all-zero, array, and symbol-key objects are rejected
    for (const badVal of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1']) {
      expect(
        validateInsightsSurfaceDeltaBatch({ masked_posts_count: badVal }, 'extension_feed'),
      ).toMatchObject({
        ok: false,
        code: 'INVALID_DELTA_VALUE',
      });
    }
    expect(
      validateInsightsSurfaceDeltaBatch({ masked_posts_count: 0 }, 'extension_feed'),
    ).toMatchObject({
      ok: false,
      code: 'EMPTY_BATCH',
    });
    expect(validateInsightsSurfaceDeltaBatch([], 'extension_feed')).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD_SHAPE',
    });
    const withSymbol = Object.assign({ masked_posts_count: 1 }, { [Symbol('tag')]: 1 });
    expect(validateInsightsSurfaceDeltaBatch(withSymbol, 'extension_feed')).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD_SHAPE',
    });
  });

  it('validates authoritative deltas (including >20 archive timeline imports) and stored daily count invariants', () => {
    const timelineAuth = validateInsightsAuthorityDeltas({
      timeline_imported_count: 200,
    });
    expect(timelineAuth).toEqual({
      ok: true,
      deltas: { timeline_imported_count: 200 },
      touchedGroups: ['timeline'],
    });

    // Surface metrics cannot enter via authoritative delta validator
    expect(validateInsightsAuthorityDeltas({ masked_posts_count: 1 })).toMatchObject({
      ok: false,
      code: 'SOURCE_METRIC_FORBIDDEN',
    });
    expect(validateInsightsAuthorityDeltas({ bookmarks_added_count: 1 })).toMatchObject({
      ok: false,
      code: 'DERIVED_METRIC_NOT_WRITABLE',
    });

    // Stored counts check sub-count invariant and derived rollup MAX_SAFE_INTEGER overflow
    expect(
      validateInsightsStoredCounts({
        searches_count: 6,
        empty_searches_count: 1,
        'bookmarks_added_count.manual_only': 2,
        'bookmarks_added_count.native_linked': 1,
      }),
    ).toMatchObject({
      ok: true,
      groupsWithCounts: ['bookmarks', 'search'],
    });

    expect(
      validateInsightsStoredCounts({
        searches_count: 2,
        empty_searches_count: 5,
      }),
    ).toMatchObject({
      ok: false,
      code: 'SUBCOUNT_EXCEEDS_TOTAL',
    });

    expect(
      validateInsightsStoredCounts({
        'bookmarks_added_count.manual_only': Number.MAX_SAFE_INTEGER,
        'bookmarks_added_count.native_linked': 1,
      }),
    ).toMatchObject({
      ok: false,
      code: 'COUNTER_OVERFLOW',
    });
  });
});
