import type { StorageProvider } from '@xh/contracts';

export async function generationContract(db: Pick<StorageProvider, 'ensurePartition' | 'bookmarkUpsert' |
  'bookmarkUpdateState' | 'bookmarkDelete' | 'getBookmark' | 'searchPartition'>) {
  const partitionId = 'part_contract';
  const { authorityEpoch } = await db.ensurePartition({ partitionId, displayHandle: 'alice' });
  const postId = '101';
  const base = { partitionId, authorityEpoch };
  const initial = { ...base, trigger: 'manual' as const, requestCreatedAtMs: 1, mutationId: 'first', nowMs: 1,
    post: { postId, authorHandle: 'mori', authorName: 'Mori', publishedDate: '2026-12-26',
      text: 'Example passage 中文', externalLinks: [] } };
  const saved = await db.bookmarkUpsert(initial);
  if (!saved.ok || !saved.saveId) throw Error('missing generation');
  const meta = await db.bookmarkUpsert({ ...initial, mutationId: 'meta' });
  if (!meta.ok || meta.saveId !== saved.saveId) throw Error('changed generation');
  for (const query of ['passage', '中文']) {
    const result = await db.searchPartition({ partitionId, querySeq: 1, query });
    if (!result.ok || result.items.length !== 1 || result.items[0]?.isSyntheticSample) throw Error('search mismatch');
  }
  const target = { ...base, postId, saveId: saved.saveId };
  const staleStatus = await db.bookmarkUpdateState({ ...target, mutationId: 'wrong-status', requestCreatedAtMs: 2,
    expectedStatus: 'read', status: 'archived' });
  if (staleStatus.ok || staleStatus.code !== 'STALE_CONTEXT' ||
      (await db.getBookmark(partitionId, postId))?.status !== 'unread') throw Error('stale status won');
  const collision = await db.bookmarkDelete({ ...target, mutationId: 'first', nowMs: 2 });
  if (collision.ok || collision.code !== 'INVALID_INPUT') throw Error('save id reused for delete');
  if ((await db.bookmarkUpdateState({ ...target, mutationId: 'meta', requestCreatedAtMs: 2, status: 'read' })).ok) {
    throw Error('save id reused for state');
  }
  const staleDelete = await db.bookmarkDelete({ ...target, mutationId: 'bad-delete', expectedStatus: 'read', nowMs: 2 });
  if (staleDelete.ok || staleDelete.code !== 'STALE_CONTEXT') throw Error('stale delete won');
  const deleted = await db.bookmarkDelete({ ...target, mutationId: 'delete', nowMs: 3 });
  if (!deleted.ok || deleted.deletedSaveId !== saved.saveId) throw Error('tombstone mismatch');
  const conflict = await db.bookmarkUpsert({ ...initial, mutationId: 'delete' });
  if (conflict.ok || conflict.code !== 'INVALID_INPUT') throw Error('delete id reused for save');
  const auto = await db.bookmarkUpsert({ ...initial, trigger: 'x_native_sync', mutationId: 'auto', requestCreatedAtMs: 4 });
  if (auto.ok || auto.code !== 'TOMBSTONE_SUPPRESSED') throw Error('automatic resurrection');
  if (auto.deletedSaveId) throw Error('auto-save received a restoration target');
  const manual = await db.bookmarkUpsert({ ...initial, mutationId: 'manual', requestCreatedAtMs: 4 });
  if (manual.ok || manual.deletedSaveId !== saved.saveId) throw Error('missing explicit restore target');
  const restore = { ...initial, clearTombstone: true, requestCreatedAtMs: 5, nowMs: 5, mutationId: 'restore' };
  if ((await db.bookmarkUpsert({ ...restore, deletedSaveId: 'stale' })).ok) throw Error('stale restore');
  const next = await db.bookmarkUpsert({ ...restore, deletedSaveId: saved.saveId });
  if (!next.ok || next.saveId === saved.saveId) throw Error('generation reused');
  const oldDelete = await db.bookmarkDelete({ ...target, mutationId: 'delete', nowMs: 7 });
  if (!oldDelete.ok || !oldDelete.superseded) throw Error('stale deletion replay');
  const replay = await db.bookmarkUpsert(initial);
  if (!replay.ok || !replay.superseded) throw Error('replay not marked superseded');
  const status = await db.bookmarkUpdateState({ ...target, mutationId: 'late', requestCreatedAtMs: 8, status: 'read' });
  if (status.ok || (await db.getBookmark(partitionId, postId))?.status !== 'unread') throw Error('old generation won');
}

export async function verifiedMediaContract(db: Pick<StorageProvider, 'ensurePartition' | 'bookmarkUpsert' |
  'bookmarkDelete' | 'searchPartition'>, hash: string,
  store?: (target: { partitionId: string; postId: string; saveId: string; authorityEpoch: number }) => Promise<void>,
  fileExists?: () => Promise<boolean>) {
  const targets = [];
  for (const partitionId of ['part_image1', 'part_image2']) {
    const { authorityEpoch } = await db.ensurePartition({ partitionId, displayHandle: 'mori' });
    const postId = '902';
    const saved = await db.bookmarkUpsert({ partitionId, authorityEpoch, trigger: 'manual', mutationId: 'image',
      requestCreatedAtMs: 1, post: { postId, authorHandle: 'mori', authorName: 'Mori', text: 'archived',
        publishedDate: '2026-12-22', externalLinks: [], mediaSha256s: [hash] } });
    if (!saved.ok) throw Error(saved.code);
    const target = { partitionId, authorityEpoch, postId, saveId: saved.saveId };
    targets.push(target);
    await store?.(target);
    const result = await db.searchPartition({ partitionId, query: 'archived', querySeq: 1 });
    if (!result.ok || !result.items[0]?.memoryBadges.hasImageSnapshot) throw Error('verified media badge missing');
  }
  for (const [i, target] of targets.entries()) {
    const staleDelete = await db.bookmarkDelete({ ...target, mutationId: 'bad-delete', expectedStatus: 'read', nowMs: 2 });
  if (staleDelete.ok || staleDelete.code !== 'STALE_CONTEXT') throw Error('stale delete won');
  const deleted = await db.bookmarkDelete({ ...target, mutationId: 'remove' });
    if (!deleted.ok || fileExists && await fileExists() !== (i === 0)) throw Error('shared file GC failed');
  }
}

export async function scopedCategorySearchContract(
  db: Pick<
    StorageProvider,
    | 'ensurePartition'
    | 'bookmarkUpsert'
    | 'bookmarkUpdateState'
    | 'bookmarkDelete'
    | 'timelineImportBatch'
    | 'footprintRecord'
    | 'searchPartition'
  >,
) {
  const partA = 'part_scoped_51a';
  const partB = 'part_scoped_51b';
  const baseNow = 1_000_000_000;
  const ledgerA = await db.ensurePartition({
    partitionId: partA,
    displayHandle: 'alice',
    footprintState: 'active',
    nowMs: baseNow,
  });
  const ledgerB = await db.ensurePartition({
    partitionId: partB,
    displayHandle: 'bob',
    footprintState: 'active',
    nowMs: baseNow,
  });

  // Exact 51-post fixture: 50000..50050 timeline posts (updatedAtMs = baseNow + 10),
  // ONLY 50000 also has an unread bookmark (savedAtMs = baseNow + 1)!
  const tmPosts = Array.from({ length: 51 }, (_, idx) => {
    const postId = String(50000 + idx);
    return {
      postId,
      authorHandle: 'alice',
      authorName: 'Alice',
      publishedDate: '2026-12-26',
      text: `TimelineOnly ${postId}`,
      externalLinks: idx === 50 ? [{ url: 'https://github.com/example/pure-timeline', label: 'pure-timeline' }] : [],
      source: 'official_archive' as const,
    };
  });
  const imported = await db.timelineImportBatch({
    partitionId: partA,
    authorityEpoch: ledgerA.authorityEpoch,
    posts: tmPosts,
    nowMs: baseNow + 10,
  });
  if (!imported.ok || imported.added !== 51) throw Error('51 timeline fixture failed');

  const bm50000 = await db.bookmarkUpsert({
    partitionId: partA,
    authorityEpoch: ledgerA.authorityEpoch,
    mutationId: 'bm_50000',
    requestCreatedAtMs: baseNow + 1,
    nowMs: baseNow + 1,
    trigger: 'manual',
    post: {
      postId: '50000',
      authorHandle: 'alice',
      authorName: 'Alice',
      publishedDate: '2026-12-26',
      text: 'OnlySaved 50000',
      externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'electron/fuses' }],
    },
  });
  if (!bm50000.ok) throw Error('bm_50000 failed');

  // Add a bookmark on 50010 then delete it -> still has timeline 50010, MUST NOT appear in bookmarks!
  const bmDeleted = await db.bookmarkUpsert({
    partitionId: partA,
    authorityEpoch: ledgerA.authorityEpoch,
    mutationId: 'bm_50010_add',
    requestCreatedAtMs: baseNow + 2,
    nowMs: baseNow + 2,
    trigger: 'manual',
    post: {
      postId: '50010',
      authorHandle: 'alice',
      authorName: 'Alice',
      publishedDate: '2026-12-26',
      text: 'DeletedBookmark 50010',
      externalLinks: [],
    },
  });
  if (!bmDeleted.ok) throw Error('bm_50010_add failed');
  const delRes = await db.bookmarkDelete({
    partitionId: partA,
    authorityEpoch: ledgerA.authorityEpoch,
    saveId: bmDeleted.saveId,
    mutationId: 'bm_50010_del',
    postId: '50010',
    nowMs: baseNow + 3,
  });
  if (!delRes.ok) throw Error('bm_50010_del failed');

  // Add 1 active pure footprint (60001) + 1 expired footprint (60002) + 1 other-partition bookmark (70001)
  await db.footprintRecord({
    partitionId: partA,
    authorityEpoch: ledgerA.authorityEpoch,
    clearEpoch: ledgerA.clearEpoch,
    nowMs: baseNow + 20,
    post: {
      postId: '60001',
      authorHandle: 'mori',
      authorName: 'Mori',
      publishedDate: '2026-12-26',
      text: 'PureFootprint 60001',
      externalLinks: [{ url: 'https://github.com/wxt-dev/wxt', label: 'wxt-dev/wxt' }],
    },
  });
  await db.footprintRecord({
    partitionId: partA,
    authorityEpoch: ledgerA.authorityEpoch,
    clearEpoch: ledgerA.clearEpoch,
    nowMs: 1_000, // > 7 days expired relative to baseNow!
    post: {
      postId: '60002',
      authorHandle: 'mori',
      authorName: 'Mori',
      publishedDate: '2026-12-01',
      text: 'ExpiredFootprint 60002',
      externalLinks: [],
    },
  });
  await db.bookmarkUpsert({
    partitionId: partB,
    authorityEpoch: ledgerB.authorityEpoch,
    mutationId: 'bm_partB',
    requestCreatedAtMs: baseNow + 5,
    nowMs: baseNow + 5,
    trigger: 'manual',
    post: {
      postId: '70001',
      authorHandle: 'bob',
      authorName: 'Bob',
      publishedDate: '2026-12-26',
      text: 'OtherPartitionBookmark 70001',
      externalLinks: [],
    },
  });

  const queryNow = baseNow + 100;

  // 1. Bookmarks scope empty query -> ONLY active bookmark 50000 (not 50001..50050, not deleted 50010, not footprint 60001, not partB 70001)!
  const bmOnly = await db.searchPartition({
    partitionId: partA,
    querySeq: 1,
    query: '',
    scope: 'bookmarks',
    nowMs: queryNow,
  });
  if (!bmOnly.ok || bmOnly.items.map(r => r.postId).join(',') !== '50000') {
    throw Error(`bookmarks scope leaked or dropped rows: ${bmOnly.ok ? bmOnly.items.map(r => r.postId).join(',') : bmOnly.code}`);
  }
  if (bmOnly.items[0]?.memoryBadges.bookmarkStatus !== 'unread' || bmOnly.items[0]?.memoryBadges.selfTimelineMonth !== '2026-12') {
    throw Error('composite badges lost on multi-source bookmark 50000');
  }

  // 2. Bookmarks keyword query for pure timeline text -> 0 results in bookmarks scope, 1 result in default mixed scope!
  const bmPureTmKeyword = await db.searchPartition({
    partitionId: partA,
    querySeq: 2,
    query: '50050',
    scope: 'bookmarks',
    nowMs: queryNow,
  });
  if (!bmPureTmKeyword.ok || bmPureTmKeyword.items.length !== 0) {
    throw Error('pure timeline 50050 leaked into bookmarks keyword search');
  }
  const mixedDefault = await db.searchPartition({
    partitionId: partA,
    querySeq: 3,
    query: '',
    nowMs: queryNow,
  });
  if (!mixedDefault.ok || mixedDefault.items.length !== 50 || mixedDefault.items[0]?.postId !== '60001') {
    throw Error('default mixed search compatibility broken');
  }

  // 3. Footprints scope -> ONLY active unexpired footprint 60001 (60002 expired!)
  const fpOnly = await db.searchPartition({
    partitionId: partA,
    querySeq: 4,
    query: '',
    scope: 'footprints',
    nowMs: queryNow,
  });
  if (!fpOnly.ok || fpOnly.items.map(r => r.postId).join(',') !== '60001') {
    throw Error('footprints scope mismatch');
  }

  // 4. Timeline scope -> includes 50050 and 50010 (whose bookmark was deleted), excludes pure footprint 60001
  const tmCheck = await db.searchPartition({
    partitionId: partA,
    querySeq: 5,
    query: '50010',
    scope: 'timeline',
    nowMs: queryNow,
  });
  if (!tmCheck.ok || tmCheck.items.map(r => r.postId).join(',') !== '50010' || tmCheck.items[0]?.memoryBadges.bookmarkStatus !== undefined) {
    throw Error('deleted bookmark still showed bookmarkStatus in timeline');
  }

  // 5. Over-50 read linkless bookmarks MUST NOT crowd out older unread/link bookmark 50000 when filtering unread or links!
  for (let i = 1; i <= 55; i++) {
    const pid = String(80000 + i);
    const up = await db.bookmarkUpsert({
      partitionId: partA,
      authorityEpoch: ledgerA.authorityEpoch,
      mutationId: `bm_read_${pid}`,
      requestCreatedAtMs: baseNow + 30 + i,
      nowMs: baseNow + 30 + i,
      trigger: 'manual',
      post: {
        postId: pid,
        authorHandle: 'mori',
        authorName: 'Mori',
        publishedDate: '2026-12-27',
        text: `Read linkless bookmark ${pid}`,
        externalLinks: [],
      },
    });
    if (!up.ok) throw Error('read bookmark seed failed');
    const st = await db.bookmarkUpdateState({
      partitionId: partA,
      authorityEpoch: ledgerA.authorityEpoch,
      saveId: up.saveId,
      mutationId: `bm_markread_${pid}`,
      requestCreatedAtMs: baseNow + 30 + i,
      nowMs: baseNow + 30 + i,
      postId: pid,
      status: 'read',
    });
    if (!st.ok) throw Error('mark read failed');
  }

  const unreadFiltered = await db.searchPartition({
    partitionId: partA,
    querySeq: 6,
    query: '',
    scope: 'bookmarks',
    bookmarkFilter: 'unread',
    nowMs: queryNow + 200,
  });
  if (!unreadFiltered.ok || unreadFiltered.items.map(r => r.postId).join(',') !== '50000') {
    throw Error('unread bookmark 50000 crowded out by >50 newer read bookmarks');
  }

  const linksFiltered = await db.searchPartition({
    partitionId: partA,
    querySeq: 7,
    query: '',
    scope: 'bookmarks',
    bookmarkFilter: 'links',
    nowMs: queryNow + 200,
  });
  if (!linksFiltered.ok || linksFiltered.items.map(r => r.postId).join(',') !== '50000') {
    throw Error('link bookmark 50000 crowded out by >50 newer linkless bookmarks');
  }
}
