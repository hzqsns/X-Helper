import { expect, test, vi } from 'vitest';
import { createMemoryExtensionDbBackend } from '../../../../../../../tests/fixtures/memory';
import { createSharedCoreRpcClient } from '../../../core/native-messaging/core-rpc-client';
import { createExtensionIdbProvider } from '../../../core/storage/repositories';
import { binding, type Binding } from '../../../core/storage/bindings';
import { sourcePart } from '../../../core/storage/archive';
import { finishSwitched, nextMedia } from '../../../business/migration/media';

vi.mock('../../../core/storage/bindings', () => ({ binding: vi.fn() }));
vi.mock(import('../../../core/storage/archive'), async original => ({ ...await original(), sourcePart: vi.fn() }));

test('heals a switched ledger after suspension, defers a missing file, continues and allows retry', async () => {
  const partitionId = 'part_repair';
  const link: Binding = { token: { partitionId, pairingId: 'profile', sessionEpoch: 1, authRev: 1 },
    migration: { id: 'already_done', reverse: false } };
  const backend = createMemoryExtensionDbBackend();
  const idb = createExtensionIdbProvider(backend);
  await idb.ensurePartition({ partitionId, displayHandle: 'mori' });
  for (const postId of ['1', '2']) {
    await idb.bookmarkUpsert({ partitionId, authorityEpoch: 1, trigger: 'manual', requestCreatedAtMs: 1,
      mutationId: postId, post: { postId, authorHandle: 'mori', authorName: 'Mori', text: 'media',
        publishedDate: '2026-12-22', externalLinks: [] } });
    await backend.transact(s => { s.bookmarks.get(partitionId + ':' + postId)!.mediaSha256s = [postId.repeat(64)]; });
  }
  const ledger = await idb.getAuthorityState(partitionId);
  if (!ledger) throw Error('ledger');
  await finishSwitched(backend, link, { ...ledger, mode: 'SHARED_SQLITE' });
  expect(link.migration).toBeUndefined();
  expect(link.media?.queue).toHaveLength(2);
  expect(binding).toHaveBeenCalledWith(partitionId, link);
  const rpc = createSharedCoreRpcClient({ connectNative: () => { throw Error('offline'); } });
  rpc.invokeRaw = vi.fn(async () => ({ ok: true }));
  vi.mocked(sourcePart).mockRejectedValueOnce(new DOMException('missing', 'NotFoundError'))
    .mockResolvedValue({ bytes: new Uint8Array([1]), total: 1, ext: 'jpg' });
  expect(await nextMedia(backend, rpc, link)).toMatchObject({ pendingMedia: 1, failedMedia: ['1'] });
  expect(await nextMedia(backend, rpc, link)).toMatchObject({ pendingMedia: 0, failedMedia: ['1'] });
  expect(link.media?.queue).toHaveLength(0);
  expect(await nextMedia(backend, rpc, link)).toMatchObject({ pendingMedia: 0 });
  expect(link.media).toBeUndefined();
});

test('only retires unreadable forward jobs after the original authority confirms the reference is stale', async () => {
  const partitionId = 'part_recheck';
  const postId = '123';
  const sha256 = 'a'.repeat(64);
  const backend = createMemoryExtensionDbBackend();
  const idb = createExtensionIdbProvider(backend);
  await idb.ensurePartition({ partitionId, displayHandle: 'mori' });
  await idb.bookmarkUpsert({ partitionId, authorityEpoch: 1, trigger: 'manual', requestCreatedAtMs: 1,
    mutationId: 'save_123', post: { postId, authorHandle: 'mori', authorName: 'Mori',
      publishedDate: '2026-12-22', text: 'media', externalLinks: [] } });
  const saved = await idb.getBookmark(partitionId, postId);
  if (!saved) throw Error('bookmark');
  const live = { ...saved, mediaSha256s: [sha256] };
  const rpc = createSharedCoreRpcClient({ connectNative: () => { throw Error('offline'); } });
  const read = vi.spyOn(rpc, 'getBookmark');
  const job = { postId, saveId: saved.saveId, sha256 };
  const makeLink = (): Binding => ({
    token: { partitionId, pairingId: 'pair_original', sessionEpoch: 1, authRev: 1 },
    media: { id: 'fwd_1', reverse: false, total: 1, index: 1, parts: 2, queue: [job] },
  });
  vi.mocked(sourcePart).mockRejectedValue(new DOMException('missing', 'NotFoundError'));
  const deferred = makeLink();
  read.mockResolvedValueOnce({ ok: false, code: 'CORE_UNAVAILABLE', error: 'offline' })
    .mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN', error: 'revoked' })
    .mockResolvedValueOnce({ ok: true, bookmark: { ...live, partitionId: 'other' } })
    .mockResolvedValueOnce({ ok: true, bookmark: live });
  for (let n = 0; n < 4; n++) {
    expect(await nextMedia(backend, rpc, deferred)).toMatchObject({ failedMedia: [postId] });
    expect(deferred.media).toMatchObject({ index: 0, failed: [job], queue: [] });
    expect(read).toHaveBeenLastCalledWith(deferred.token, postId);
  }
  read.mockResolvedValueOnce({ ok: true, bookmark: null });
  expect(await nextMedia(backend, rpc, deferred)).toMatchObject({ pendingMedia: 0, failedMedia: [] });
  expect(deferred.media).toBeUndefined();
  vi.mocked(sourcePart).mockRejectedValue(new Error('INVALID_MEDIA'));
  for (const bookmark of [{ ...live, saveId: 'new_save' }, { ...live, mediaSha256s: [] }]) {
    const link = makeLink();
    read.mockResolvedValueOnce({ ok: true, bookmark });
    expect(await nextMedia(backend, rpc, link)).toMatchObject({ ok: true, pendingMedia: 0, failedMedia: [] });
    expect(link.media).toBeUndefined();
    expect(binding).toHaveBeenLastCalledWith(partitionId, { token: link.token });
  }
});
