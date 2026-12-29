import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { SqliteCoreEngine } from '../../../engine/database';

it('keeps composite rows and unread ordering when FTS is unavailable', async () => {
  const mediaDir = await mkdtemp(join(tmpdir(), 'xh-search-'));
  const engine = new SqliteCoreEngine({ dbPath: ':memory:', mediaDir });
  try {
    const partitionId = 'part_search';
    const { authorityEpoch } = engine.ensurePartition({ partitionId, displayHandle: 'mori' });
    const base = { partitionId, authorityEpoch };
    const post = { authorName: 'Mori', authorHandle: 'mori', publishedDate: '2026-12-23', externalLinks: [] };
    for (let n = 1; n <= 60; n++) {
      const postId = String(n);
      engine.bookmarkUpsert({ ...base, mutationId: 'save_' + n, trigger: 'manual', requestCreatedAtMs: n, nowMs: n,
        post: { ...post, postId, text: n === 1 ? 'Unique archived passage' : 'saved' } });
    }
    engine.timelineImportBatch({ ...base, nowMs: 100, posts: [{ ...post, postId: '1',
      text: 'excerpt', isExcerpt: true, source: 'official_archive' }] });
    const search = (query: string) => engine.searchPartition({ partitionId, querySeq: 1, query, nowMs: 101 });
    const first = search('');
    if (!first.ok) throw Error(first.code);
    expect(first.items).toHaveLength(50);
    expect(first.items[0]?.postId).toBe('1');
    expect(first.dailyDigest.map(item => item.postId)).toEqual(['1', '60', '59']);
    const indexed = search('passage');
    expect(indexed).toMatchObject({ items: [{ postId: '1', memoryBadges: { selfTimelineMonth: '2026-12' } }] });
    engine.db.exec('DROP TABLE posts_fts');
    expect(search('passage')).toEqual(indexed);
  } finally {
    engine.close();
    await rm(mediaDir, { recursive: true, force: true });
  }
});
