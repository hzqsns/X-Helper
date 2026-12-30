import { createMemoryExtensionDbBackend } from '../fixtures/memory';
import { expect, it } from 'vitest';
import { DEFAULT_DESKTOP_PREFERENCES } from '../../apps/desktop/src/main/core/preferences/index';
import { createExtensionIdbProvider } from '../../apps/extension/src/main/core/storage/repositories';
import { searchSinglePartition } from '@xh/domain';
import { createFilter } from '@xh/domain';

it('preserves local defaults and conservative unknown-relation pass-through across personal and subscribed lists (ADR-001)', () => {
  expect(DEFAULT_DESKTOP_PREFERENCES).toMatchObject({ theme: 'light', shortcut: 'Alt+Shift+Space', launchAtLogin: false });
  expect(createFilter('alice', { enabled: true, blocked: ['mori'], allowed: [] })(
    { id: '7', author: 'mori', viaOtherAccount: false, relation: 'unknown' })).toBe(false);
  expect(createFilter('alice', { enabled: true, blocked: ['mori'], allowed: [] })(
    { id: '7', author: 'mori', viaOtherAccount: false, relation: 'not-following' })).toBe(true);
  expect(createFilter('alice', { enabled: true, blocked: ['mori'], allowed: [] })(
    { id: '7', author: 'mori', viaOtherAccount: false, relation: 'following' })).toBe(false);
  expect(createFilter('alice', { enabled: true, blocked: [], subscribedBlocked: ['mori'], allowed: [] })(
    { id: '7', author: 'mori', viaOtherAccount: false, relation: 'unknown' })).toBe(false);
});

it('distinguishes unavailable search from no matches', () => {
  expect(searchSinglePartition({ partitionId: null, partitions: [], records: [], query: '', nowMs: 1,
    storageStatus: 'core_unavailable' })).toEqual({ status: 'core_unavailable', selectedPartition: null,
    normalizedRepoQuery: null, commands: [], dailyDigest: [], items: [], emptyReason: 'core_unavailable' });
});

it('a delayed manual clear cannot resurrect a deleted save', async () => {
  const db = createExtensionIdbProvider(createMemoryExtensionDbBackend());
  const partitionId = 'part_01mori';
  await db.ensurePartition({ partitionId, displayHandle: 'mori' });
  const save = { partitionId, authorityEpoch: 1, trigger: 'manual' as const, requestCreatedAtMs: 2, nowMs: 2,
    mutationId: 'first', post: { postId: '101', text: 'example', authorName: 'mori', authorHandle: 'mori',
    publishedDate: '2026-12-26', externalLinks: [] } };
  const result = await db.bookmarkUpsert(save);
  if (!result.ok) throw Error(result.code);
  await db.bookmarkDelete({ saveId: result.saveId, partitionId, authorityEpoch: 1, mutationId: 'del', postId: '101', nowMs: 3 });
  expect(await db.bookmarkUpsert({ ...save, deletedSaveId: result.saveId, clearTombstone: true, mutationId: 'late', nowMs: 4 }))
    .toMatchObject({ ok: false, code: 'TOMBSTONE_SUPPRESSED' });
});
