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
