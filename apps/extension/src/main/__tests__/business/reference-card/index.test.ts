import { describe, expect, it, vi } from 'vitest';
import { createExtensionRefCardSender } from '../../../business/reference-card';
import { createMemoryExtensionDbBackend } from '../../../../../../../tests/fixtures/memory';
import { createExtensionIdbProvider } from '../../../core/storage/repositories';
import type { Binding } from '../../../core/storage/bindings';
import type { DisplayedRefCardPost } from '@xh/contracts';

function makePost(overrides: Partial<DisplayedRefCardPost> = {}): DisplayedRefCardPost {
  return {
    postId: '12345',
    authorHandle: 'linmo_dev',
    authorName: '林默',
    publishedDate: '2026-12-28',
    text: '原帖外层可见正文',
    isExcerpt: false,
    externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'github.com/electron/fuses' }],
    ...overrides,
  };
}

describe('Extension DT-01 reference card sender (anti-tamper, partition isolation, zero implicit writes)', () => {
  it('never creates partitions, bookmarks, or footprints when unpaired and rejects tampered or stale tab context', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const bindings = new Map<string, Binding>();
    const openRefCard = vi.fn();

    let livePost = makePost();
    let contextOk = true;
    const send = createExtensionRefCardSender({
      extIdb,
      sharedRpc: { openRefCard },
      bindingStore: async id => bindings.get(id),
      verifyTabPost: async () => (contextOk ? { ok: true, livePost } : { ok: false, code: 'STALE_CONTEXT' }),
    });

    // 1. Unpaired with 0 partitions -> UNPAIRED, zero writes to extIdb
    const unpaired0 = await send(7, {
      reqId: 'req_1',
      viewer: 'alice',
      routePathname: '/home',
      post: makePost(),
    });
    expect(unpaired0).toMatchObject({ ok: false, code: 'UNPAIRED' });
    expect(await extIdb.listPartitions()).toHaveLength(0);
    expect(openRefCard).not.toHaveBeenCalled();

    // 2. Partition exists for @alice but has no pairing binding -> UNPAIRED, zero bookmarks/footprints written
    await extIdb.ensurePartition({ partitionId: 'part_01alice', displayHandle: 'alice', footprintState: 'active' });
    const unpaired1 = await send(7, {
      reqId: 'req_2',
      viewer: 'alice',
      routePathname: '/home',
      post: makePost(),
    });
    expect(unpaired1).toMatchObject({ ok: false, code: 'UNPAIRED' });
    expect(await extIdb.getBookmark('part_01alice', '12345')).toBeNull();
    expect(await extIdb.countRawFootprintsInStore('part_01alice')).toBe(0);

    // 3. Pair @alice (`part_01alice`), then tamper with `post.text` in request -> rejected before RPC!
    bindings.set('part_01alice', {
      token: { pairingId: 'pair_alice', partitionId: 'part_01alice', sessionEpoch: 1, authRev: 1 },
    });
    const tampered = await send(7, {
      reqId: 'req_3',
      viewer: 'alice',
      routePathname: '/home',
      post: makePost({ text: '篡改后的虚假正文' }),
    });
    expect(tampered).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(openRefCard).not.toHaveBeenCalled();

    // 4. Stale tab context (account switch or route leave) -> rejected with STALE_CONTEXT before RPC!
    contextOk = false;
    const stale = await send(7, {
      reqId: 'req_4',
      viewer: 'alice',
      routePathname: '/home',
      post: livePost,
    });
    expect(stale).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
    expect(openRefCard).not.toHaveBeenCalled();
    contextOk = true;
    livePost = makePost();
  });

  it('requires explicit partition choice on multiple same-handle partitions, blocks foreign partitions, and maps offline prompt', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const bindings = new Map<string, Binding>();

    await extIdb.ensurePartition({ partitionId: 'part_alice_one', displayHandle: 'alice' });
    await extIdb.ensurePartition({ partitionId: 'part_alice_two', displayHandle: 'alice' });
    await extIdb.ensurePartition({ partitionId: 'part_bob_other', displayHandle: 'bob' });

    bindings.set('part_alice_two', {
      token: { pairingId: 'pair_a2', partitionId: 'part_alice_two', sessionEpoch: 1, authRev: 1 },
    });
    bindings.set('part_bob_other', {
      token: { pairingId: 'pair_bob', partitionId: 'part_bob_other', sessionEpoch: 1, authRev: 1 },
    });

    let rpcReply: Awaited<ReturnType<Parameters<typeof createExtensionRefCardSender>[0]['sharedRpc']['openRefCard']>> = {
      ok: true,
      reqId: 'req_ok',
      cardId: 'ref_1',
      uiReady: true,
      deduplicated: false,
    };
    const openRefCard = vi.fn(async () => rpcReply);

    const send = createExtensionRefCardSender({
      extIdb,
      sharedRpc: { openRefCard },
      bindingStore: async id => bindings.get(id),
      verifyTabPost: async () => ({ ok: true, livePost: makePost() }),
    });

    // 1. Two @alice partitions without explicit partitionId -> PARTITION_REQUIRED (never guesses!)
    const ambiguous = await send(3, {
      reqId: 'req_amb',
      viewer: 'alice',
      routePathname: '/home',
      post: makePost(),
    });
    expect(ambiguous).toEqual({
      ok: false,
      code: 'PARTITION_REQUIRED',
      error: '当前账号存在多个资料库，请先选择目标分区',
      candidates: [
        { partitionId: 'part_alice_one', displayHandle: 'alice', paired: false },
        { partitionId: 'part_alice_two', displayHandle: 'alice', paired: true },
      ],
    });
    expect(openRefCard).not.toHaveBeenCalled();

    // 2. Trying to send using @bob's foreign partition while logged in as @alice -> FORBIDDEN!
    const foreign = await send(3, {
      reqId: 'req_foreign',
      viewer: 'alice',
      routePathname: '/home',
      partitionId: 'part_bob_other',
      post: makePost(),
    });
    expect(foreign).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(openRefCard).not.toHaveBeenCalled();

    // 3. Explicit paired partition `part_alice_two` when Desktop is offline (`CORE_UNAVAILABLE`) -> exact offline copy!
    rpcReply = { ok: false, code: 'CORE_UNAVAILABLE', error: 'socket refused' };
    const offline = await send(3, {
      reqId: 'req_off',
      viewer: 'alice',
      routePathname: '/home',
      partitionId: 'part_alice_two',
      post: makePost(),
    });
    expect(offline).toEqual({
      ok: false,
      code: 'DESKTOP_GUI_OFFLINE',
      error: '桌面参考窗未运行，未发送',
    });

    // 4. Online delivery succeeds with zero local DB side effects
    rpcReply = { ok: true, reqId: 'req_ok', cardId: 'ref_9', uiReady: true, deduplicated: false };
    const delivered = await send(3, {
      reqId: 'req_ok',
      viewer: 'alice',
      routePathname: '/home',
      partitionId: 'part_alice_two',
      post: makePost(),
    });
    expect(delivered).toEqual({
      ok: true,
      reqId: 'req_ok',
      cardId: 'ref_9',
      uiReady: true,
      deduplicated: false,
    });
    expect(await extIdb.getBookmark('part_alice_two', '12345')).toBeNull();
  });

  it('rejects reply posts on detail routes and aborts on final pre-send tab/route/snapshot drift after IDB reads', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    await extIdb.ensurePartition({ partitionId: 'part_01alice', displayHandle: 'alice' });

    let verifyCount = 0;
    let driftOnFinalVerify = false;
    const openRefCard = vi.fn(async () => ({
      ok: true as const,
      reqId: 'req_final',
      cardId: 'ref_1',
      uiReady: true as const,
      deduplicated: false,
    }));

    const send = createExtensionRefCardSender({
      extIdb,
      sharedRpc: { openRefCard },
      bindingStore: async () => ({
        token: { pairingId: 'pair_a', partitionId: 'part_01alice', sessionEpoch: 1, authRev: 1 },
      }),
      verifyTabPost: async () => {
        verifyCount += 1;
        if (driftOnFinalVerify && verifyCount >= 2) {
          return { ok: false, code: 'STALE_CONTEXT' };
        }
        return { ok: true, livePost: makePost() };
      },
    });

    // 1. Reply post (`postId: '12345'`, `authorHandle: 'linmo_dev'`) on another focal status URL `/mori/status/99999` -> rejected!
    const replyOnDetail = await send(5, {
      reqId: 'req_reply_block',
      viewer: 'alice',
      routePathname: '/mori/status/99999',
      post: makePost(),
    });
    expect(replyOnDetail).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
    expect(openRefCard).not.toHaveBeenCalled();

    // 2. Unsupported route `/explore` -> rejected!
    const unsupportedRoute = await send(5, {
      reqId: 'req_explore',
      viewer: 'alice',
      routePathname: '/explore',
      post: makePost(),
    });
    expect(unsupportedRoute).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
    expect(openRefCard).not.toHaveBeenCalled();

    // 3. Tab switches account or navigates DURING async IDB/binding reads (final pre-send verify fails) -> aborts before RPC!
    verifyCount = 0;
    driftOnFinalVerify = true;
    const driftedBeforeSend = await send(5, {
      reqId: 'req_drift',
      viewer: 'alice',
      routePathname: '/linmo_dev/status/12345',
      post: makePost(),
    });
    expect(verifyCount).toBe(2);
    expect(driftedBeforeSend).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
    expect(openRefCard).not.toHaveBeenCalled();
  });
});
