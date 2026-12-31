import { describe, expect, it } from 'vitest';
import { createFilter, evaluateFilterVerdict, isSettings } from '@xh/domain';
import type { Post, Settings } from '@xh/domain';

const settings: Settings = {
  enabled: true,
  blocked: ['demo', 'both_lists', 'reader', 'except'],
  allowed: ['except'],
  subscribedBlocked: ['remote_only', 'both_lists', 'except'],
};
const post: Post = { id: '12', author: 'demo', relation: 'not-following', viaOtherAccount: false };

describe('local & subscribed filtering rules (ADR-001 / AC-F01-01)', () => {
  it('validates settings snapshots including optional subscribedBlocked', () => {
    expect(isSettings({ enabled: true, blocked: ['demo'], allowed: [] })).toBe(true);
    expect(isSettings(settings)).toBe(true);
    expect(isSettings({ ...settings, blocked: [123] })).toBe(false);
    expect(isSettings({ ...settings, allowed: ['*'] })).toBe(false);
    expect(isSettings({ ...settings, subscribedBlocked: ['BadHandle'] })).toBe(false);
  });

  it('conservatively passes unknown relation through for personal, subscribed, and overlapping lists while masking confirmed not-following', () => {
    const match = createFilter('reader', settings);

    for (const author of ['demo', 'remote_only', 'both_lists'] as const) {
      // Confirmed not-following -> masked
      expect(match({ ...post, author, relation: 'not-following' })).toBe(true);
      expect(evaluateFilterVerdict('reader', settings, { ...post, author, relation: 'not-following' })).toBe(
        'should_mask',
      );

      // Unknown relation -> conservatively preserved (0 auto-masking)
      expect(match({ ...post, author, relation: 'unknown' })).toBe(false);
      expect(evaluateFilterVerdict('reader', settings, { ...post, author, relation: 'unknown' })).toBe(
        'relation_unknown',
      );

      // Explicit following -> protected
      expect(match({ ...post, author, relation: 'following' })).toBe(false);
      expect(evaluateFilterVerdict('reader', settings, { ...post, author, relation: 'following' })).toBe('following');

      // Repost -> protected
      expect(match({ ...post, author, relation: 'not-following', viaOtherAccount: true })).toBe(false);
      expect(
        evaluateFilterVerdict('reader', settings, { ...post, author, relation: 'not-following', viaOtherAccount: true }),
      ).toBe('repost_protected');
    }

    // Self, whitelist, unmatched, and disabled switch
    expect(match({ ...post, author: 'reader' })).toBe(false);
    expect(evaluateFilterVerdict('reader', settings, { ...post, author: 'reader' })).toBe('self');

    expect(match({ ...post, author: 'except' })).toBe(false);
    expect(evaluateFilterVerdict('reader', settings, { ...post, author: 'except' })).toBe('whitelist');

    expect(match({ ...post, author: 'new' })).toBe(false);
    expect(evaluateFilterVerdict('reader', settings, { ...post, author: 'new', relation: 'unknown' })).toBe(
      'not_matched',
    );

    expect(createFilter('reader', { ...settings, enabled: false })(post)).toBe(false);
    expect(evaluateFilterVerdict('reader', { ...settings, enabled: false }, post)).toBe('not_matched');
  });
});

it('allows only explicit unambiguous authors when evidence is absent, preserving exclusions', () => {
  const rules = { ...settings, forYouMuted: ['demo', 'reader', 'except'] };
  const explicit = createFilter('reader', rules);
  const missing: Post = { ...post, relation: 'unknown' };
  expect(explicit(missing)).toBe(true);
  expect(explicit({ ...missing, relationConflict: true })).toBe(false);
  expect(explicit({ ...missing, viaOtherAccount: true })).toBe(false);
  expect(explicit({ ...missing, relation: 'following' })).toBe(false);
  for (const author of ['remote_only', 'both_lists', 'except', 'reader', 'random']) {
    expect(explicit({ ...missing, author })).toBe(false);
  }
  expect(createFilter('reader', { ...rules, enabled: false })(missing)).toBe(false);
  expect(isSettings({ ...settings, forYouMuted: ['*'] })).toBe(false);
  expect(isSettings({ ...settings, mutePartitionId: 'demo' })).toBe(false);
});
