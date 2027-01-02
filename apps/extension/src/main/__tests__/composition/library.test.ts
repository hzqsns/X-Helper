import { describe, expect, it, vi } from 'vitest';
import { assembleExtensionRuntime, assembleLibrary, type LibraryWatchPortLike } from '../../composition/library';
import type { LibraryWatchServerEvent } from '../../../messaging/registry';
import type { Binding } from '../../core/storage/bindings';
import type { SharedCoreRpcClient } from '../../core/ports';
import { createSharedCoreRpcClient } from '../../core/native-messaging/core-rpc-client';
import { createMemoryExtensionDbBackend } from '../../../../../../tests/fixtures/memory';
import { createIndexedDbExtensionBackend } from '../../core/storage/idb-backend';
import { createExtensionIdbProvider } from '../../core/storage/repositories';
import { installIdbHarness } from '../core/storage/idb-harness';
import { createDefaultRecallState, type AuthRequestToken, type PartitionMigrationBundle } from '@xh/contracts';

function createStubSharedRpc(overrides: Partial<SharedCoreRpcClient> = {}): SharedCoreRpcClient {
  const base = createSharedCoreRpcClient({
    connectNative: () => {
      throw new Error('Specified native messaging host not found.');
    },
  });
  return {
    ...base,
    ...overrides,
  };
}

describe('F06/F08 explicit workbench mark read', () => {
  const partitionId = 'part_alice_read';
  const postId = '1234';
  const nowMs = Date.parse('2026-12-28T12:00:00Z');
  const context = { type: 'library', viewer: 'alice', sourceTabId: 7, partitionId } as const;
  const search = { ...context, action: 'search', query: '' } as const;
  const history = { type: 'insights.history', viewer: 'alice', sourceTabId: 7,
    command: { op: 'read', partitionId, authorityEpoch: 1, querySeq: 1, windowDays: 30 } } as const;

  async function setup(enabled = true) {
    const backend = createMemoryExtensionDbBackend();
    const db = createExtensionIdbProvider(backend);
    await db.ensurePartition({ partitionId, stableAccountId: '10001', displayHandle: 'alice' });
    const save = { partitionId, authorityEpoch: 1, mutationId: 'initial', requestCreatedAtMs: nowMs - 10,
      nowMs: nowMs - 10, trigger: 'manual', post: { postId, authorHandle: 'mori', authorName: 'Mori',
        publishedDate: '2026-12-27', text: 'Synthetic reading example', externalLinks: [] } } as const;
    const saved = await db.bookmarkUpsert(save);
    if (!saved.ok) throw Error(saved.error);
    const verify = vi.fn(async (): Promise<string | null> => '10001');
    const activeTab = vi.fn(async () => context.sourceTabId);
    const rpc = vi.fn<SharedCoreRpcClient['bookmarkUpdateState']>();
    let clock = nowMs;
    const runtime = assembleExtensionRuntime({
      backend, now: () => clock++, timeZone: () => 'UTC', bindingStore: async () => undefined,
      activeTabFn: activeTab, verifyInsightsOwner: verify, insightsHistoryExperimentEnabled: enabled,
      activePostFn: async () => save.post,
      sharedRpc: createStubSharedRpc({ bookmarkUpdateState: rpc }),
    });
    const mark = { ...context, action: 'markRead', authorityEpoch: 1, postId, saveId: saved.saveId,
      expectedStatus: 'unread' } as const;
    const readCount = async () => {
      const reply = await runtime.insights.runHistory(history);
      if (!reply.ok) throw Error(reply.code);
      return reply.report.metrics.rereads_completed_count?.summary.total;
    };
    return { backend, db, save, mark, verify, rpc, runtime, library: runtime.library, readCount };
  }

  it('never counts opening or retries, changes only the selected generation and invalidates insights once', async () => {
    const { library, mark, readCount, db, runtime } = await setup();
    const changed = vi.fn();
    runtime.attachInsightsWatchPort({ postMessage: changed, disconnect() {}, onDisconnect: { addListener() {} } });
    expect(await library(search)).toMatchObject({
      authorityEpoch: 1, items: [{ postId, saveId: mark.saveId, bookmarkStatus: 'unread' }],
    });
    expect(await readCount()).toBeNull();
    const concurrent = await Promise.all([library(mark), library(mark)]);
    expect(concurrent.filter(reply => reply.ok)).toHaveLength(1);
    expect((await library(mark)).ok).toBe(false);
    expect(await db.getBookmark(partitionId, postId)).toMatchObject({ saveId: mark.saveId, status: 'read', updatedRev: 2 });
    expect((await library(search)).items?.[0]).toMatchObject({ bookmarkStatus: 'read', read: true });
    expect(changed).toHaveBeenCalledExactlyOnceWith({ type: 'insights.changed' });
    expect(await readCount()).toBe(1);
  });

  it('allows explicit state changes when history is paused without turning it back on', async () => {
    const { runtime, library, mark, db, readCount } = await setup();
    const paused = await runtime.insights.runHistory({ ...history, command: { ...history.command,
      op: 'setEnabled', enabled: false, expectedRev: 1, mutationId: 'pause-reading' } });
    expect(paused.ok).toBe(true);
    expect((await library(mark)).ok).toBe(true);
    expect((await db.getBookmark(partitionId, postId))?.status).toBe('read');
    expect(await readCount()).toBeNull();
    expect(await runtime.insights.runHistory(history)).toMatchObject({ report: { insightsEnabled: false } });
  });

  it('rejects an old unread click after archiving and counts an explicit archived-to-read click exactly once', async () => {
    const { library, mark, db, readCount } = await setup();
    const archived = { ...mark, expectedStatus: 'archived' } as const;
    expect((await library(archived)).ok).toBe(false);
    const target = { partitionId, postId, saveId: mark.saveId, authorityEpoch: 1 };
    await db.bookmarkUpdateState({ ...target, mutationId: 'archive', requestCreatedAtMs: nowMs - 8,
      nowMs: nowMs - 8, status: 'archived' });
    expect((await library(mark)).ok).toBe(false);
    expect((await library(search)).items?.[0]).toMatchObject({ saveId: mark.saveId, bookmarkStatus: 'archived' });
    expect(await readCount()).toBeNull();
    expect((await library(archived)).ok).toBe(true);
    expect((await library(archived)).ok).toBe(false);
    expect(await db.getBookmark(partitionId, postId)).toMatchObject({ saveId: mark.saveId, status: 'read', updatedRev: 3 });
    expect(await readCount()).toBe(1);
  });

  it('rejects stale epochs, tombstones and clicks that target a superseded save', async () => {
    const { library, mark, save, db, readCount } = await setup();
    expect((await library({ ...mark, authorityEpoch: 2 })).ok).toBe(false);
    const target = { partitionId, postId, saveId: mark.saveId, authorityEpoch: 1 };
    await db.bookmarkDelete({ ...target, mutationId: 'delete', nowMs: nowMs - 6 });
    expect((await library(mark)).ok).toBe(false);
    const restored = await db.bookmarkUpsert({ ...save, mutationId: 'restore', clearTombstone: true,
      deletedSaveId: mark.saveId, requestCreatedAtMs: nowMs - 3, nowMs: nowMs - 3 });
    expect(restored.ok).toBe(true);
    expect((await library(mark)).ok).toBe(false);
    expect((await db.getBookmark(partitionId, postId))?.status).toBe('unread');
    expect(await readCount()).toBeNull();
  });

  it('revalidates live evidence and the stored owner inside the write, including a same-handle switch', async () => {
    const { library, mark, verify, backend, db } = await setup();
    verify.mockResolvedValueOnce(null);
    expect((await library(mark)).ok).toBe(false);
    verify.mockResolvedValueOnce('20002');
    expect((await library(search)).items).toBeUndefined();
    verify.mockResolvedValueOnce('10001').mockResolvedValueOnce('20002');
    expect((await library(mark)).ok).toBe(false);
    verify.mockResolvedValueOnce('10001').mockImplementationOnce(async () => {
      await backend.transact(s => {
        s.ledgers.set(partitionId, { ...s.ledgers.get(partitionId)!, stableAccountId: '20002' });
      });
      return '10001';
    });
    expect((await library(mark)).ok).toBe(false);
    expect((await db.getBookmark(partitionId, postId))?.status).toBe('unread');
    expect(await backend.read(s => s.insightsAcceptance?.size ?? 0)).toBe(0);
  });

  it('does not route a frozen or switched partition into Shared Core or write the sealed copy', async () => {
    const { library, mark, db, rpc } = await setup();
    const migration = { partitionId, migrationId: 'migration-read' };
    expect((await db.freezeForForwardMigration(migration)).ok).toBe(true);
    expect((await library(mark)).ok).toBe(false);
    expect((await db.confirmForwardMigrationCommitted({ ...migration, newAuthorityEpoch: 2 })).ok).toBe(true);
    expect((await library({ ...mark, authorityEpoch: 2 })).ok).toBe(false);
    expect((await db.getBookmark(partitionId, postId))?.status).toBe('unread');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('guards every bound operation, including paired metadata, against a recycled handle', async () => {
    const { backend } = await setup();
    const bindingStore = vi.fn(async () => undefined);
    const runtime = assembleExtensionRuntime({ backend, bindingStore, activeTabFn: async () => 7,
      verifyInsightsOwner: async () => '20002' });
    expect(await runtime.library({ ...context, action: 'list' })).toMatchObject({
      ok: true, requiresExplicitSelection: true, partitions: [],
    });
    expect(await runtime.insights.listPartitions({ type: 'insights.listPartitions', viewer: 'alice', sourceTabId: 7 }))
      .toMatchObject({ ok: true, partitions: [] });
    for (const action of ['pair', 'search', 'previewMigrate', 'migrate', 'cancelMigration', 'reverse',
      'grantRecall', 'save', 'reconcile', 'media'] as const) {
      expect(await runtime.library({ ...context, action })).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
    }
    expect(bindingStore).not.toHaveBeenCalled();
  });

  it('reconfirms a changed handle by ID without creating a second library or adopting a namesake', async () => {
    const { library, db } = await setup();
    const request = { type: 'library', viewer: 'alice_new', sourceTabId: 7, action: 'createVerified' } as const;
    expect(await library(request)).toMatchObject({ ok: true, createdPartitionId: partitionId });
    expect(await db.listPartitions()).toMatchObject([{ partitionId, displayHandle: 'alice_new', stableAccountId: '10001' }]);
    expect((await library(search)).ok).toBe(false);
    expect((await library({ ...search, viewer: 'alice_new' })).items?.[0]?.postId).toBe(postId);
    expect((await library(request)).ok).toBe(false);
  });

  it('requires explicit proof before confirming an archive owner and never duplicates a binding', async () => {
    const { backend, db, library, verify } = await setup();
    await backend.transact(s => {
      s.ledgers.set(partitionId, { ...s.ledgers.get(partitionId)!, stableAccountId: null,
        recall: createDefaultRecallState('10001') });
    });
    const request = { type: 'library', viewer: 'alice', sourceTabId: 7, action: 'createVerified' } as const;
    verify.mockResolvedValueOnce(null);
    expect(await library({ ...context, action: 'list' })).toMatchObject({ partitions: [], requiresExplicitSelection: true });
    expect((await library(search)).authorityEpoch).toBeUndefined();
    expect(await library(request)).toMatchObject({ createdPartitionId: partitionId });
    expect((await library(search)).authorityEpoch).toBe(1);
    expect(await db.listPartitions()).toHaveLength(1);
  });

  it('requires the displayed status for edits and tombstone generation for restoration', async () => {
    const { library, mark, db, readCount } = await setup();
    expect((await library({ ...mark, action: 'archive' })).ok).toBe(true);
    expect((await library(mark)).ok).toBe(false);
    expect((await library({ ...mark, action: 'deleteBookmark' })).ok).toBe(false);
    expect((await library({ ...mark, action: 'markUnread', expectedStatus: 'archived' })).ok).toBe(true);
    expect(await readCount()).toBeNull();
    expect((await library({ ...mark, action: 'deleteBookmark' })).ok).toBe(true);
    expect(await library({ ...context, action: 'save' })).toMatchObject({ ok: false,
      restoreTarget: { deletedSaveId: mark.saveId, postId } });
    const restore = { ...context, action: 'restoreBookmark', authorityEpoch: 1, postId, deletedSaveId: mark.saveId } as const;
    expect((await library({ ...restore, deletedSaveId: 'wrong' })).ok).toBe(false);
    expect((await library(restore)).ok).toBe(true);
    expect((await db.getBookmark(partitionId, postId))?.saveId).not.toBe(mark.saveId);
    expect((await library(mark)).ok).toBe(false);
  });

  it.each([false, true])('keeps in-flight and deferred media on the original pairing (reverse=%s)', async reverse => {
    const { backend, db, mark } = await setup();
    if (!reverse) {
      const migration = { partitionId, migrationId: 'mig-media' };
      await db.freezeForForwardMigration(migration);
      await db.confirmForwardMigrationCommitted({ ...migration, newAuthorityEpoch: 2 });
    }
    const token = { pairingId: 'pair_original', partitionId, sessionEpoch: 1, authRev: 1 };
    const job = { postId, saveId: mark.saveId, sha256: 'a'.repeat(64) };
    const invokeRaw = vi.fn<SharedCoreRpcClient['invokeRaw']>(async () =>
      ({ ok: false, code: 'FORBIDDEN', error: 'no new grants' }));
    for (const failed of [true, false]) {
      const link: Binding = { token, media: { id: 'mig-media', reverse, total: 1, index: 0,
        queue: failed ? [] : [job], failed: failed ? [job] : [] } };
      const before = structuredClone(link);
      const bindingStore = vi.fn(async () => link);
      const library = assembleLibrary({ backend, activeTabFn: async () => 7, verifyInsightsOwner: async () => '10001',
        bindingStore, sharedRpc: createStubSharedRpc({ invokeRaw }) });
      for (const action of ['pair', 'previewMigrate', 'migrate', 'reverse'] as const) {
        expect(await library({ ...context, action, profileLabel: 'Test' }))
          .toMatchObject({ ok: false, message: expect.stringContaining('归档媒体') });
      }
      expect(link).toEqual(before);
      expect(invokeRaw).not.toHaveBeenCalled();
    }
  });

  it('never writes back an old binding from an unlocked search after a worker restart', async () => {
    const { backend, db } = await setup();
    const migration = { partitionId, migrationId: 'mig_interrupted' };
    await db.freezeForForwardMigration(migration);
    await db.confirmForwardMigrationCommitted({ ...migration, newAuthorityEpoch: 2 });
    let link: Binding = {
      token: { pairingId: 'pair_old', partitionId, sessionEpoch: 1, authRev: 1 },
      migration: { id: migration.migrationId, reverse: false },
    };
    const store = vi.fn(async (_id: string, next?: Binding) => {
      if (next) link = structuredClone(next);
      return structuredClone(link);
    });
    const library = assembleLibrary({
      backend, bindingStore: store, activeTabFn: async () => 7, verifyInsightsOwner: async () => '10001',
      sharedRpc: createStubSharedRpc(),
    });
    await library(search);
    expect(store).toHaveBeenCalled();
    expect(store.mock.calls.every(([, next]) => next === undefined)).toBe(true);
    expect(link.migration?.id).toBe(migration.migrationId);
    await library({ type: 'library', viewer: 'alice', action: 'list', sourceTabId: 7 });
    expect(link.migration).toBeUndefined();
  });

  it('retains the original shared mutation through re-pairing and reconciles without writing again', async () => {
    const { backend, db, mark } = await setup();
    const migration = { partitionId, migrationId: 'mig-repair' };
    await db.freezeForForwardMigration(migration);
    await db.confirmForwardMigrationCommitted({ ...migration, newAuthorityEpoch: 2 });
    const token = { pairingId: 'pair_old', partitionId, sessionEpoch: 1, authRev: 1 };
    let link: Binding = { token };
    const write = vi.fn<SharedCoreRpcClient['bookmarkDelete']>(async () =>
      ({ ok: false, code: 'TIMEOUT_UNCONFIRMED', error: 'timeout' }));
    const reconcile = vi.fn<SharedCoreRpcClient['reconcileMutation']>(async auth =>
      auth.pairingId === token.pairingId ? { ok: false, code: 'UNPAIRED', error: 'revoked' }
        : { ok: true, applied: null });
    const invokeRaw = vi.fn<SharedCoreRpcClient['invokeRaw']>(async () => ({
      ok: true, data: { grant: { ...token, pairingId: 'pair_new', capabilities: ['write_bookmarks'] } },
    }));
    const library = assembleLibrary({ backend, activeTabFn: async () => 7, verifyInsightsOwner: async () => '10001',
      bindingStore: async (_id, value) => { if (value) link = value; return link; },
      sharedRpc: createStubSharedRpc({ invokeRaw, bookmarkDelete: write, reconcileMutation: reconcile }) });
    const remove = { ...mark, authorityEpoch: 2, action: 'deleteBookmark' } as const;
    expect((await library(remove)).ok).toBe(false);
    const pending = link.pendingMutation;
    expect(pending).toBeTruthy();
    expect((await library(remove)).ok).toBe(false);
    link.media = { id: 'mig-repair', reverse: false, total: 1, index: 0, queue: [],
      failed: [{ postId, saveId: mark.saveId, sha256: 'a'.repeat(64) }] };
    expect(await library({ ...context, action: 'reconcile' })).toMatchObject({
      ok: false, saveOutcome: 'pending_unconfirmed', message: expect.stringContaining('保留原始副本'),
    });
    expect(link.pendingMutation).toBe(pending);
    delete link.media;
    expect((await library({ ...context, action: 'reconcile' })).message).toContain('重新配对');
    expect((await library({ ...context, action: 'pair', profileLabel: 'test' })).ok).toBe(true);
    expect(invokeRaw).toHaveBeenCalledWith('core.pairProfile', expect.objectContaining({ incomingStableAccountId: '10001' }));
    expect(link.pendingMutation).toBe(pending);
    expect((await library({ ...context, action: 'reconcile' })).ok).toBe(true);
    expect(reconcile).toHaveBeenLastCalledWith(expect.objectContaining({ pairingId: 'pair_new' }), pending);
    expect(link.pendingMutation).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
    expect((await db.getBookmark(partitionId, postId))?.saveId).toBe(mark.saveId);
  });

  it('serializes opt-in and clear against an in-flight change to the same library', async () => {
    const { library, mark, runtime } = await setup();
    const change = library(mark);
    for (const op of ['clear', 'setEnabled']) {
      const result = await runtime.insights.runHistory({ ...history, command: { ...history.command,
        op, expectedRev: 1, mutationId: 'ihm-test-busy', ...(op === 'setEnabled' ? { enabled: false } : {}) } });
      expect(result).toEqual({ ok: false, code: 'UNAVAILABLE' });
    }
    expect((await change).ok).toBe(true);
  });

  it('hides the action and rejects direct requests with the acceptance gate disabled', async () => {
    const { library, mark, verify, db } = await setup(false);
    const result = await library(search);
    expect(result.authorityEpoch).toBeUndefined();
    expect(result.items?.[0]?.saveId).toBeUndefined();
    expect((await library(mark)).ok).toBe(false);
    expect(verify).toHaveBeenCalledTimes(2);
    expect((await db.getBookmark(partitionId, postId))?.status).toBe('unread');
  });
});

describe('extension library composition (P1-01 & P1-02)', () => {
  it('keeps the shared checkpoint when the save reply refers to another post', async () => {
    const backend = createMemoryExtensionDbBackend();
    const db = createExtensionIdbProvider(backend);
    const partitionId = 'part_receipt';
    await db.ensurePartition({ partitionId, displayHandle: 'alice' });
    await db.freezeForForwardMigration({ partitionId, migrationId: 'mig_init', nowMs: 10 });
    await db.confirmForwardMigrationCommitted({ partitionId, migrationId: 'mig_init', newAuthorityEpoch: 2, nowMs: 11 });
    let binding: Binding = { token: { pairingId: 'pair_alice', partitionId, sessionEpoch: 1, authRev: 1 } };
    const lib = assembleLibrary({
      backend,
      bindingStore: async (_id, next) => (binding = next ?? binding),
      activeTabFn: async () => 7,
      activePostFn: async () => ({ postId: '2002', authorHandle: 'mori', authorName: '@mori',
        publishedDate: '2026-12-28', text: 'Current Post', externalLinks: [] }),
      createMutationId: () => 'mut_pending',
      sharedRpc: createStubSharedRpc({
        async bookmarkUpsert() {
          return { ok: true, postId: '1001', saveId: 'old', status: 'unread', updatedRev: 1 };
        },
      }),
    });
    const result = await lib({ type: 'library', action: 'save', viewer: 'alice', partitionId,
      expectedPostId: '2002', sourceTabId: 7 });
    expect(result).toMatchObject({ ok: false, saveOutcome: 'pending_unconfirmed' });
    expect(result.savedPostId).toBeUndefined();
    expect(binding.pendingMutation).toBe('mut_pending');
    expect(await db.getBookmark(partitionId, '2002')).toBeNull();
  });

  it('returns explicit createdPartitionId when adding a second same-handle partition and never falls back on offline shared partition', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const bindings = new Map<string, Binding>();
    let seq = 0;

    const lib = assembleLibrary({
      backend,
      sharedRpc: createStubSharedRpc(),
      bindingStore: async (id, next) => {
        if (next) bindings.set(id, next);
        return bindings.get(id);
      },
      activeTabFn: async () => 10,
      activePostFn: async () => ({
        postId: '1234',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-12-28',
        text: 'Post 1234',
        externalLinks: [],
      }),
      createPartitionId: () => `part_000000000000000${++seq}`,
    });

    const first = await lib({ type: 'library', action: 'create', viewer: 'alice', sourceTabId: 10 });
    expect(first.ok).toBe(true);
    expect(first.createdPartitionId).toBe('part_0000000000000001');

    const second = await lib({ type: 'library', action: 'create', viewer: 'alice', sourceTabId: 10 });
    expect(second.ok).toBe(true);
    expect(second.createdPartitionId).toBe('part_0000000000000002');
    expect(second.partitions?.map(p => p.partitionId)).toEqual([
      'part_0000000000000001',
      'part_0000000000000002',
    ]);

    // Transition second partition to SHARED_SQLITE and verify offline save fails honestly with 0 sealed IDB writes
    const frozen = await extIdb.freezeForForwardMigration({
      partitionId: 'part_0000000000000002',
      migrationId: 'mig_1',
      nowMs: 100,
    });
    expect(frozen.ok).toBe(true);
    await extIdb.confirmForwardMigrationCommitted({
      partitionId: 'part_0000000000000002',
      migrationId: 'mig_1',
      newAuthorityEpoch: 2,
      nowMs: 101,
    });
    const token: AuthRequestToken = {
      pairingId: 'pair_1',
      partitionId: 'part_0000000000000002',
      sessionEpoch: 1,
      authRev: 1,
    };
    bindings.set('part_0000000000000002', { token });

    const offlineSave = await lib({
      type: 'library',
      action: 'save',
      viewer: 'alice',
      partitionId: 'part_0000000000000002',
      expectedPostId: '1234',
      sourceTabId: 10,
    });
    expect(offlineSave.ok).toBe(false);
    expect(offlineSave.saveOutcome).toBe('failed');
    expect(offlineSave.message).toContain('本机未保存');
    expect((await extIdb.listPartitions()).length).toBe(2);
    expect(await extIdb.getBookmark('part_0000000000000001', '1234')).toBeNull();
    expect(await extIdb.getBookmark('part_0000000000000002', '1234')).toBeNull();
  });

  it('distinguishes read-only pendingMutation reconciliation from saving the current post (P1-02)', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partitionId = 'part_shared_alice_0001';
    await extIdb.ensurePartition({ partitionId, displayHandle: 'alice' });
    await extIdb.freezeForForwardMigration({ partitionId, migrationId: 'mig_init', nowMs: 10 });
    await extIdb.confirmForwardMigrationCommitted({
      partitionId,
      migrationId: 'mig_init',
      newAuthorityEpoch: 2,
      nowMs: 11,
    });

    const token: AuthRequestToken = {
      pairingId: 'pair_alice',
      partitionId,
      sessionEpoch: 1,
      authRev: 1,
    };
    const bindings = new Map<string, Binding>();
    let reconcileReply: Awaited<ReturnType<SharedCoreRpcClient['reconcileMutation']>> = {
      ok: true,
      applied: null,
    };
    let upsertSuperseded = false;
    const savedInCore: string[] = [];

    const lib = assembleLibrary({
      backend,
      bindingStore: async (id, next) => {
        if (next) bindings.set(id, next);
        return bindings.get(id);
      },
      activeTabFn: async () => 7,
      activePostFn: async (_viewer, _tabId, expectedPostId) => ({
        postId: expectedPostId ?? '2002',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-12-28',
        text: 'Current Post B (bridge)',
        externalLinks: [],
      }),
      sharedRpc: createStubSharedRpc({
        async reconcileMutation() {
          return reconcileReply;
        },
        async bookmarkUpsert(_auth, input) {
          if (!upsertSuperseded) savedInCore.push(input.post.postId);
          return {
            ok: true,
            saveId: `save_${input.post.postId}`,
            superseded: upsertSuperseded,
            postId: input.post.postId,
            status: 'unread',
            updatedRev: 1,
          };
        },
      }),
    });

    // 1. Reconcile still unreachable -> pending_unconfirmed, pendingMutation kept
    bindings.set(partitionId, { token, pendingMutation: 'mut_old_a' });
    reconcileReply = { ok: false, code: 'CORE_UNAVAILABLE', error: 'offline' };
    const stillUnconfirmed = await lib({
      type: 'library',
      action: 'save',
      viewer: 'alice',
      partitionId,
      expectedPostId: '2002',
      sourceTabId: 7,
    });
    expect(stillUnconfirmed.ok).toBe(false);
    expect(stillUnconfirmed.saveOutcome).toBe('pending_unconfirmed');
    expect(bindings.get(partitionId)?.pendingMutation).toBe('mut_old_a');
    expect(savedInCore).toEqual([]);

    // 2. Old pendingMutation not found -> save returns ok:false + reconciled_not_found, 0 writes for post B
    reconcileReply = { ok: true, applied: null };
    const notFound = await lib({
      type: 'library',
      action: 'save',
      viewer: 'alice',
      partitionId,
      expectedPostId: '2002',
      sourceTabId: 7,
    });
    expect(notFound.ok).toBe(false);
    expect(notFound.saveOutcome).toBe('reconciled_not_found');
    expect(bindings.get(partitionId)?.pendingMutation).toBeUndefined();
    expect(savedInCore).toEqual([]);

    // 3. Old pendingMutation for post A ('1001') applied while user clicks save on post B ('2002')
    bindings.set(partitionId, { token, pendingMutation: 'mut_old_a2' });
    reconcileReply = {
      ok: true,
      applied: {
        postId: '1001',
        saveId: 'save_1001',
        updatedRev: 1,
        status: 'unread',
      },
    };
    const oldApplied = await lib({
      type: 'library',
      action: 'save',
      viewer: 'alice',
      partitionId,
      expectedPostId: '2002',
      sourceTabId: 7,
    });
    expect(oldApplied.ok).toBe(false);
    expect(oldApplied.saveOutcome).toBe('reconciled_applied');
    expect(oldApplied.reconciledPostId).toBe('1001');
    expect(savedInCore).toEqual([]);

    // 4. Old pendingMutation superseded
    bindings.set(partitionId, { token, pendingMutation: 'mut_old_sup' });
    reconcileReply = {
      ok: true,
      applied: {
        postId: '1001',
        saveId: 'save_1001',
        updatedRev: 1,
        status: 'unread',
        superseded: true,
      },
    };
    const oldSuperseded = await lib({
      type: 'library',
      action: 'save',
      viewer: 'alice',
      partitionId,
      expectedPostId: '2002',
      sourceTabId: 7,
    });
    expect(oldSuperseded.ok).toBe(false);
    expect(oldSuperseded.saveOutcome).toBe('reconciled_superseded');
    expect(savedInCore).toEqual([]);

    // 5. Current upsert superseded by newer delete -> ok:false + superseded
    upsertSuperseded = true;
    const currentSuperseded = await lib({
      type: 'library',
      action: 'save',
      viewer: 'alice',
      partitionId,
      expectedPostId: '2002',
      sourceTabId: 7,
    });
    expect(currentSuperseded.ok).toBe(false);
    expect(currentSuperseded.saveOutcome).toBe('superseded');
    expect(savedInCore).toEqual([]);

    // 6. Explicit retry of post B ('2002') succeeds with saved_current and exactly 1 saved record
    upsertSuperseded = false;
    const savedNow = await lib({
      type: 'library',
      action: 'save',
      viewer: 'alice',
      partitionId,
      expectedPostId: '2002',
      sourceTabId: 7,
    });
    expect(savedNow.ok).toBe(true);
    expect(savedNow.saveOutcome).toBe('saved_current');
    expect(savedNow.savedPostId).toBe('2002');
    expect(savedInCore).toEqual(['2002']);
  });

  it('computes read-only first-migration preview without freezing and blocks unconfirmed first migration (P1-05)', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partAlice = 'part_alice_mig_0001';
    const partOther = 'part_bob_mig_0002';
    const baseNow = 10_000_000_000;

    await extIdb.ensurePartition({
      partitionId: partAlice,
      displayHandle: 'alice',
      footprintState: 'active',
      nowMs: baseNow,
    });
    await extIdb.ensurePartition({
      partitionId: partOther,
      displayHandle: 'bob',
      footprintState: 'active',
      nowMs: baseNow,
    });

    // 1. Pre-clear footprint (clearEpoch = 1), then clear partition so clearEpoch becomes 2
    await extIdb.footprintRecord({
      partitionId: partAlice,
      authorityEpoch: 1,
      clearEpoch: 1,
      nowMs: baseNow + 10,
      post: {
        postId: '3001',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-12-20',
        text: 'Cleared footprint',
        externalLinks: [],
      },
    });
    await extIdb.footprintControl({
      partitionId: partAlice,
      authorityEpoch: 1,
      action: 'clear_partition',
      nowMs: baseNow + 20,
    });

    // 2. Expired footprint (recorded 8 days before preview nowMs) + 2 valid footprints + 1 other-partition footprint
    const previewNow = baseNow + 8 * 24 * 3600 * 1000;
    await extIdb.footprintRecord({
      partitionId: partAlice,
      authorityEpoch: 1,
      clearEpoch: 2,
      nowMs: baseNow + 30,
      post: {
        postId: '3002',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-12-20',
        text: 'Expired footprint',
        externalLinks: [],
      },
    });
    for (const pid of ['3003', '3004']) {
      await extIdb.footprintRecord({
        partitionId: partAlice,
        authorityEpoch: 1,
        clearEpoch: 2,
        nowMs: previewNow - 1000,
        post: {
          postId: pid,
          authorHandle: 'mori',
          authorName: '@mori',
          publishedDate: '2026-12-28',
          text: `Valid footprint ${pid}`,
          externalLinks: [],
        },
      });
    }
    await extIdb.footprintRecord({
      partitionId: partOther,
      authorityEpoch: 1,
      clearEpoch: 1,
      nowMs: previewNow - 1000,
      post: {
        postId: '3999',
        authorHandle: 'bob',
        authorName: '@bob',
        publishedDate: '2026-12-28',
        text: 'Other partition footprint',
        externalLinks: [],
      },
    });

    await extIdb.bookmarkUpsert({
      partitionId: partAlice,
      authorityEpoch: 1,
      mutationId: 'm_bm1',
      requestCreatedAtMs: previewNow - 500,
      nowMs: previewNow - 500,
      trigger: 'manual',
      post: {
        postId: '4001',
        authorHandle: 'mori',
        authorName: '@mori',
        publishedDate: '2026-12-28',
        text: 'Saved post',
        externalLinks: [],
        mediaSha256s: ['a'.repeat(64)],
      },
    });
    await extIdb.timelineImportBatch({
      partitionId: partAlice,
      authorityEpoch: 1,
      nowMs: previewNow - 400,
      posts: [
        {
          postId: '5001',
          authorHandle: 'alice',
          authorName: '@alice',
          publishedDate: '2026-12-28',
          text: 'Self timeline post',
          externalLinks: [],
          source: 'official_archive',
        },
      ],
    });

    const bindings = new Map<string, Binding>();
    let liveViewer = 'alice';
    const lib = assembleLibrary({
      backend,
      now: () => previewNow,
      bindingStore: async (id, next) => {
        if (next) bindings.set(id, next);
        return bindings.get(id);
      },
      activeTabFn: async viewer => {
        if (viewer !== liveViewer) throw new Error('STALE_CONTEXT');
        return 12;
      },
      sharedRpc: createStubSharedRpc({
        async invokeRaw(op) {
          if (op === 'core.pairProfile') {
            return {
              reqId: 'r_pair',
              ok: true,
              data: {
                grant: {
                  pairingId: 'pair_alice_1',
                  partitionId: partAlice,
                  profileLabel: 'Daily Chrome',
                  sessionEpoch: 1,
                  authRev: 1,
                  capabilities: ['read_search', 'write_bookmarks', 'import_delete'],
                  createdAtMs: previewNow,
                },
                ledger: (await extIdb.getAuthorityState(partAlice))!,
              },
            };
          }
          if (op === 'core.getAuthorityState') {
            return {
              reqId: 'r_state',
              ok: true,
              data: {
                ledger: (await extIdb.getAuthorityState(partAlice))!,
                recallSupported: true,
                hasRecallState: false,
                grant: {
                  capabilities: ['read_search', 'write_bookmarks', 'import_delete'],
                  recallManagementGranted: false,
                  authRev: 1,
                },
              },
            };
          }
          return { reqId: 'r_other', ok: false, code: 'CORE_UNAVAILABLE', error: 'offline' };
        },
      }),
    });

    // Pairing alone leaves authority in EXT_IDB
    const paired = await lib({
      type: 'library',
      action: 'pair',
      viewer: 'alice',
      partitionId: partAlice,
      profileLabel: 'Daily Chrome',
      sourceTabId: 12,
    });
    expect(paired.ok).toBe(true);
    expect((await extIdb.getAuthorityState(partAlice))?.mode).toBe('EXT_IDB');

    // Preview counts ONLY the 2 valid footprints for partAlice and leaves ledger IDLE & unfrozen
    const preview = await lib({
      type: 'library',
      action: 'previewMigrate',
      viewer: 'alice',
      partitionId: partAlice,
      sourceTabId: 12,
    });
    expect(preview.ok).toBe(true);
    expect(preview.migrationPreview).toEqual({
      partitionId: partAlice,
      displayHandle: 'alice',
      bookmarkCount: 1,
      timelineCount: 1,
      footprintState: 'active',
      validFootprintCount: 2,
      archivedMediaCount: 1,
      inFlight: false,
    });
    const ledgerAfterPreview = await extIdb.getAuthorityState(partAlice);
    expect(ledgerAfterPreview?.mode).toBe('EXT_IDB');
    expect(ledgerAfterPreview?.migrationPhase).toBe('IDLE');
    expect(ledgerAfterPreview?.activeMigrationId).toBeNull();
    expect(bindings.get(partAlice)?.migration).toBeUndefined();

    // Calling migrate without confirmMigration: true is blocked before any freeze!
    const unconfirmed = await lib({
      type: 'library',
      action: 'migrate',
      viewer: 'alice',
      partitionId: partAlice,
      sourceTabId: 12,
    });
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.requiresMigrationConfirm).toBe(true);
    expect((await extIdb.getAuthorityState(partAlice))?.migrationPhase).toBe('IDLE');
    expect(bindings.get(partAlice)?.migration).toBeUndefined();

    // Account switch after preview before confirmMigration is rejected with STALE_CONTEXT
    liveViewer = 'bob';
    const switchedAccount = await lib({
      type: 'library',
      action: 'migrate',
      viewer: 'alice',
      partitionId: partAlice,
      confirmMigration: true,
      sourceTabId: 12,
    });
    expect(switchedAccount.ok).toBe(false);
    expect((await extIdb.getAuthorityState(partAlice))?.migrationPhase).toBe('IDLE');
  });

  it('scopes extension library search strictly to bookmarks and excludes 50 newer pure timeline posts (P2-02)', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partitionId = 'part_alice_51fixture';
    await extIdb.ensurePartition({ partitionId, displayHandle: 'alice', nowMs: 1 });
    await extIdb.timelineImportBatch({
      partitionId,
      authorityEpoch: 1,
      nowMs: 10,
      posts: Array.from({ length: 51 }, (_, i) => ({
        postId: String(50000 + i),
        authorHandle: 'alice',
        authorName: 'Alice',
        publishedDate: '2026-12-26',
        text: `TimelineOnly ${50000 + i}`,
        externalLinks: [],
        source: 'official_archive' as const,
      })),
    });
    await extIdb.bookmarkUpsert({
      partitionId,
      authorityEpoch: 1,
      mutationId: 'm_only_50000',
      requestCreatedAtMs: 1,
      nowMs: 1,
      trigger: 'manual',
      post: {
        postId: '50000',
        authorHandle: 'alice',
        authorName: 'Alice',
        publishedDate: '2026-12-26',
        text: 'OnlySaved 50000',
        externalLinks: [],
      },
    });

    const lib = assembleLibrary({
      backend,
      sharedRpc: createStubSharedRpc(),
      bindingStore: async () => undefined,
      activeTabFn: async () => 1,
    });

    const reply = await lib({
      type: 'library',
      action: 'search',
      viewer: 'alice',
      partitionId,
      query: '',
      sourceTabId: 1,
    });
    expect(reply.ok).toBe(true);
    expect(reply.items?.map(i => i.postId)).toEqual(['50000']);
    expect(reply.items?.[0]?.bookmarkStatus).toBe('unread');
    expect(reply.items?.[0]?.read).toBe(false);
  });

  it('never activates Native Messaging watch for unpaired or EXT_IDB partitions, isolates invalidation by partitionId, and releases on unwatch/disconnect', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partUnpaired = 'part_alice_unpaired_01';
    const partSharedA = 'part_alice_shared_aa';
    const partSharedB = 'part_alice_shared_bb';

    await extIdb.ensurePartition({ partitionId: partUnpaired, displayHandle: 'alice' });
    for (const pid of [partSharedA, partSharedB]) {
      await extIdb.ensurePartition({ partitionId: pid, displayHandle: 'alice' });
      await extIdb.freezeForForwardMigration({ partitionId: pid, migrationId: `m_${pid}`, nowMs: 10 });
      await extIdb.confirmForwardMigrationCommitted({
        partitionId: pid,
        migrationId: `m_${pid}`,
        newAuthorityEpoch: 2,
        nowMs: 11,
      });
    }

    const bindings = new Map<string, Binding>([
      [
        partSharedA,
        { token: { pairingId: 'p_a', partitionId: partSharedA, sessionEpoch: 1, authRev: 1 } },
      ],
      [
        partSharedB,
        { token: { pairingId: 'p_b', partitionId: partSharedB, sessionEpoch: 1, authRev: 1 } },
      ],
    ]);

    const acquired: string[] = [];
    const released: string[] = [];
    let activeTabCalls = 0;
    let authorityReads = 0;
    const origRead = backend.read.bind(backend);
    const trackedBackend = {
      ...backend,
      async read<T>(fn: Parameters<typeof backend.read>[0]): Promise<T> {
        authorityReads += 1;
        return origRead(fn) as Promise<T>;
      },
    };
    const rpcListeners = new Set<(ev: { partitionId: string; revision: number }) => void>();

    const runtime = assembleExtensionRuntime({
      backend: trackedBackend,
      bindingStore: async id => bindings.get(id),
      activeTabFn: async viewer => {
        activeTabCalls += 1;
        if (viewer !== 'alice') throw new Error('STALE_CONTEXT');
        return 3;
      },
      sharedRpc: createStubSharedRpc({
        onPartitionInvalidated(listener) {
          rpcListeners.add(listener);
          return () => rpcListeners.delete(listener);
        },
        async acquirePartitionWatch(auth) {
          acquired.push(auth.partitionId);
          return { ok: true, revision: 7 };
        },
        async releasePartitionWatch(partitionId) {
          released.push(partitionId);
        },
      }),
    });

    function createMockWatchPort() {
      const msgHandlers: ((msg: unknown) => void)[] = [];
      const discHandlers: (() => void)[] = [];
      const events: LibraryWatchServerEvent[] = [];
      const port: LibraryWatchPortLike = {
        postMessage(msg) {
          events.push(msg);
        },
        disconnect() {},
        onMessage: { addListener: fn => msgHandlers.push(fn) },
        onDisconnect: { addListener: fn => discHandlers.push(fn) },
      };
      runtime.attachWatchPort(port);
      return {
        events,
        send: (msg: unknown) => msgHandlers.forEach(fn => fn(msg)),
        close: () => discHandlers.forEach(fn => fn()),
      };
    }

    // 1a. Unpaired / EXT_IDB partition evaluated independently (not skipped by mySeq) -> reaches ledger check, 0 RPC watches
    const portExt = createMockWatchPort();
    portExt.send({ type: 'watch', viewer: 'alice', partitionId: partUnpaired, sourceTabId: 3 });
    await new Promise(r => setTimeout(r, 20));
    expect(activeTabCalls).toBe(1);
    expect(authorityReads).toBe(1);
    expect(acquired).toEqual([]);
    expect(portExt.events).toEqual([]);

    // 1b. Wrong viewer evaluated independently -> rejected at activeTabFn before ledger read, 0 RPC watches
    portExt.send({ type: 'watch', viewer: 'bob', partitionId: partSharedA, sourceTabId: 3 });
    await new Promise(r => setTimeout(r, 20));
    expect(activeTabCalls).toBe(2);
    expect(authorityReads).toBe(1);
    expect(acquired).toEqual([]);
    expect(portExt.events).toEqual([]);
    portExt.close();

    // 2. Shared partition A activates watch and only receives events for partSharedA (never partSharedB)
    const portA = createMockWatchPort();
    portA.send({ type: 'watch', viewer: 'alice', partitionId: partSharedA, sourceTabId: 3 });
    await new Promise(r => setTimeout(r, 20));
    expect(acquired).toEqual([partSharedA]);
    expect(portA.events).toEqual([{ type: 'library.watchReady', partitionId: partSharedA, revision: 7 }]);

    for (const fn of rpcListeners) {
      fn({ partitionId: partSharedB, revision: 8 });
      fn({ partitionId: partSharedA, revision: 9 });
    }
    expect(portA.events).toEqual([
      { type: 'library.watchReady', partitionId: partSharedA, revision: 7 },
      { type: 'library.partitionInvalidated', partitionId: partSharedA, revision: 9 },
    ]);

    // 3. Explicit unwatch followed by disconnect releases watch strictly ONCE
    portA.send({ type: 'unwatch' });
    await new Promise(r => setTimeout(r, 20));
    portA.close();
    portA.close();
    await new Promise(r => setTimeout(r, 20));
    expect(released).toEqual([partSharedA]);
  });

  it('recovers opChain after transient getAuthorityState or bindingStore throws without unhandled rejection, auto-retry, or double release', async () => {
    const baseBackend = createMemoryExtensionDbBackend();
    const seedIdb = createExtensionIdbProvider(baseBackend);
    const partShared = 'part_alice_fault_recovery';
    await seedIdb.ensurePartition({ partitionId: partShared, displayHandle: 'alice' });
    await seedIdb.freezeForForwardMigration({ partitionId: partShared, migrationId: 'm_fault', nowMs: 10 });
    await seedIdb.confirmForwardMigrationCommitted({
      partitionId: partShared,
      migrationId: 'm_fault',
      newAuthorityEpoch: 2,
      nowMs: 11,
    });

    let failNextLedgerRead = false;
    let failNextBindingRead = false;
    let ledgerReadCount = 0;
    let bindingReadCount = 0;
    const acquired: string[] = [];
    const released: string[] = [];
    const rpcListeners = new Set<(ev: { partitionId: string; revision: number }) => void>();

    const faultyBackend = {
      ...baseBackend,
      async read<T>(fn: Parameters<typeof baseBackend.read>[0]): Promise<T> {
        ledgerReadCount += 1;
        if (failNextLedgerRead) {
          failNextLedgerRead = false;
          throw new Error('IDB_TRANSIENT_READ_ERR');
        }
        return baseBackend.read(fn) as Promise<T>;
      },
    };

    const runtime = assembleExtensionRuntime({
      backend: faultyBackend,
      bindingStore: async id => {
        bindingReadCount += 1;
        if (failNextBindingRead) {
          failNextBindingRead = false;
          throw new Error('BINDING_TRANSIENT_ERR');
        }
        return {
          token: { pairingId: 'pair_rec', partitionId: id, sessionEpoch: 1, authRev: 1 },
        };
      },
      activeTabFn: async () => 5,
      sharedRpc: createStubSharedRpc({
        onPartitionInvalidated(listener) {
          rpcListeners.add(listener);
          return () => rpcListeners.delete(listener);
        },
        async acquirePartitionWatch(auth) {
          acquired.push(auth.partitionId);
          return { ok: true, revision: 12 };
        },
        async releasePartitionWatch(partitionId) {
          released.push(partitionId);
        },
      }),
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const msgHandlers: ((msg: unknown) => void)[] = [];
      const discHandlers: (() => void)[] = [];
      const events: LibraryWatchServerEvent[] = [];
      runtime.attachWatchPort({
        postMessage(msg) {
          events.push(msg);
        },
        disconnect() {},
        onMessage: { addListener: fn => msgHandlers.push(fn) },
        onDisconnect: { addListener: fn => discHandlers.push(fn) },
      });

      // 1. Transient getAuthorityState throw: contained, zero unhandled rejection, zero auto-retry
      failNextLedgerRead = true;
      msgHandlers.forEach(fn =>
        fn({ type: 'watch', viewer: 'alice', partitionId: partShared, sourceTabId: 5 }),
      );
      await new Promise(r => setTimeout(r, 25));
      expect(unhandled).toEqual([]);
      expect(ledgerReadCount).toBe(1);
      expect(bindingReadCount).toBe(0);
      expect(acquired).toEqual([]);

      // 2. Transient bindingStore throw on the SAME port: contained, zero unhandled rejection, zero auto-retry
      failNextBindingRead = true;
      msgHandlers.forEach(fn =>
        fn({ type: 'watch', viewer: 'alice', partitionId: partShared, sourceTabId: 5 }),
      );
      await new Promise(r => setTimeout(r, 25));
      expect(unhandled).toEqual([]);
      expect(ledgerReadCount).toBe(2);
      expect(bindingReadCount).toBe(1);
      expect(acquired).toEqual([]);

      // 3. Subsequent watch on the SAME port succeeds once transient errors clear
      msgHandlers.forEach(fn =>
        fn({ type: 'watch', viewer: 'alice', partitionId: partShared, sourceTabId: 5 }),
      );
      await new Promise(r => setTimeout(r, 25));
      expect(unhandled).toEqual([]);
      expect(acquired).toEqual([partShared]);
      expect(events).toEqual([{ type: 'library.watchReady', partitionId: partShared, revision: 12 }]);

      for (const fn of rpcListeners) {
        fn({ partitionId: partShared, revision: 13 });
      }
      expect(events).toEqual([
        { type: 'library.watchReady', partitionId: partShared, revision: 12 },
        { type: 'library.partitionInvalidated', partitionId: partShared, revision: 13 },
      ]);

      // 4. Disconnect releases watch strictly once even if a prior operation threw or disconnect fires after unwatch
      discHandlers.forEach(fn => fn());
      discHandlers.forEach(fn => fn());
      await new Promise(r => setTimeout(r, 25));
      expect(unhandled).toEqual([]);
      expect(released).toEqual([partShared]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('exposes runtime.insights without ever connecting Native Messaging or touching bindingStore on SHARED_SQLITE partitions (F08)', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partLocal = 'part_alice_local_f08';
    const partShared = 'part_alice_shared_f08';
    const fixedNow = Date.parse('2026-12-28T12:00:00+08:00');

    await extIdb.ensurePartition({ partitionId: partLocal, displayHandle: 'alice', nowMs: fixedNow });
    await extIdb.ensurePartition({ partitionId: partShared, displayHandle: 'alice', nowMs: fixedNow });
    await extIdb.freezeForForwardMigration({ partitionId: partShared, migrationId: 'mig_f08', nowMs: fixedNow });
    await extIdb.confirmForwardMigrationCommitted({
      partitionId: partShared,
      migrationId: 'mig_f08',
      newAuthorityEpoch: 2,
      nowMs: fixedNow,
    });

    let rpcCalls = 0;
    let bindingCalls = 0;
    const runtime = assembleExtensionRuntime({
      backend,
      now: () => fixedNow,
      timeZone: () => 'Asia/Shanghai',
      activeTabFn: async () => 11,
      bindingStore: async () => {
        bindingCalls += 1;
        return undefined;
      },
      sharedRpc: createStubSharedRpc({
        async invokeRaw() {
          rpcCalls += 1;
          return { ok: false, code: 'CORE_UNAVAILABLE', error: 'must not be called' };
        },
        async searchPartition() {
          rpcCalls += 1;
          return { ok: false, code: 'CORE_UNAVAILABLE', error: 'must not be called' };
        },
      }),
    });

    const localRes = await runtime.insights.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partLocal,
      querySeq: 1,
      sourceTabId: 11,
    });
    expect(localRes.ok).toBe(true);
    if (localRes.ok) {
      expect(localRes.summary.totalActiveCount).toBe(0);
      expect(localRes.summary.readingCompletionRate.fractionText).toBe('0/0');
      expect(localRes.summary.readingCompletionRate.percentageText).toBeNull();
    }

    const sharedRes = await runtime.insights.readBookmarkRates({
      type: 'insights.readBookmarkRates',
      viewer: 'alice',
      partitionId: partShared,
      querySeq: 2,
      sourceTabId: 11,
    });
    expect(sharedRes).toEqual({
      ok: false,
      code: 'SHARED_DESKTOP_ONLY',
      message: '请在桌面工作台查看',
      querySeq: 2,
    });
    expect(rpcCalls).toBe(0);
    expect(bindingCalls).toBe(0);

    // Local insights watch port receives intra-extension invalidation on library create without touching sharedRpc
    const pushedEvents: unknown[] = [];
    const discListeners: (() => void)[] = [];
    runtime.attachInsightsWatchPort({
      postMessage(msg) {
        pushedEvents.push(msg);
      },
      disconnect() {},
      onDisconnect: {
        addListener(fn) {
          discListeners.push(fn);
        },
      },
    });
    await runtime.library({ type: 'library', action: 'create', viewer: 'alice', sourceTabId: 11 });
    expect(pushedEvents).toEqual([{ type: 'insights.changed' }]);
    expect(rpcCalls).toBe(0);
    discListeners.forEach(fn => fn());
  });

  it('wires insights.runHistory in assembleExtensionRuntime with local watch invalidation on setEnabled/clear, SHARED_SQLITE blocking, and zero Native Host calls (F08 connect)', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const fixedNow = Date.parse('2026-12-28T15:30:00+08:00');
    const partLocal = 'part_alice_f08_local';
    const partShared = 'part_alice_f08_shared';

    await extIdb.ensurePartition({ partitionId: partLocal, stableAccountId: '10001', displayHandle: 'alice', nowMs: fixedNow });
    await extIdb.ensurePartition({ partitionId: partShared, displayHandle: 'alice', nowMs: fixedNow });
    await extIdb.freezeForForwardMigration({
      partitionId: partShared,
      migrationId: 'mig_f08_hist',
      nowMs: fixedNow + 1,
    });
    await extIdb.confirmForwardMigrationCommitted({
      partitionId: partShared,
      migrationId: 'mig_f08_hist',
      newAuthorityEpoch: 2,
      nowMs: fixedNow + 2,
    });

    let rpcCalls = 0;
    let historyCalls = 0;
    let enabled = true;
    let rev = 1;

    const runtime = assembleExtensionRuntime({
      backend,
      now: () => fixedNow,
      timeZone: () => 'Asia/Shanghai',
      activeTabFn: async () => 11,
      verifyInsightsOwner: async () => '10001',
      runInsightsHistoryFn: async (_db, cmd, ctx) => {
        historyCalls += 1;
        if (cmd.op === 'setEnabled') {
          enabled = cmd.enabled!;
          rev += 1;
        } else if (cmd.op === 'clear') {
          rev += 1;
        }
        return {
          ok: true,
          report: {
            partitionId: cmd.partitionId,
            authorityEpoch: cmd.authorityEpoch,
            querySeq: cmd.querySeq,
            insightsEnabled: enabled,
            insightsRev: rev,
            insightsTimeZone: ctx.timeZone,
            windowDays: cmd.windowDays,
            metrics: {},
            searchZeroResultRate: null,
          },
        };
      },
      sharedRpc: createStubSharedRpc({
        async invokeRaw() {
          rpcCalls += 1;
          return { ok: false, code: 'CORE_UNAVAILABLE', error: 'must not be called' };
        },
      }),
    });

    const watchEvents: unknown[] = [];
    runtime.attachInsightsWatchPort({
      postMessage(msg) {
        watchEvents.push(msg);
      },
      disconnect() {},
      onDisconnect: { addListener() {} },
    });

    const readOut = await runtime.insights.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 11,
      command: {
        partitionId: partLocal,
        authorityEpoch: 1,
        querySeq: 1,
        windowDays: 30,
        op: 'read',
      },
    });
    expect(readOut.ok).toBe(true);
    expect(watchEvents).toHaveLength(0);

    const disableOut = await runtime.insights.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 11,
      command: {
        partitionId: partLocal,
        authorityEpoch: 1,
        querySeq: 2,
        windowDays: 30,
        op: 'setEnabled',
        expectedRev: 1,
        enabled: false,
        mutationId: 'ihm-comp-set',
      },
    });
    expect(disableOut.ok).toBe(true);
    expect(watchEvents).toEqual([{ type: 'insights.changed' }]);

    const clearOut = await runtime.insights.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 11,
      command: {
        partitionId: partLocal,
        authorityEpoch: 1,
        querySeq: 3,
        windowDays: 30,
        op: 'clear',
        expectedRev: 2,
        mutationId: 'ihm-comp-clr',
      },
    });
    expect(clearOut.ok).toBe(true);
    expect(watchEvents).toEqual([{ type: 'insights.changed' }, { type: 'insights.changed' }]);

    const sharedOut = await runtime.insights.runHistory({
      type: 'insights.history',
      viewer: 'alice',
      sourceTabId: 11,
      command: {
        partitionId: partShared,
        authorityEpoch: 2,
        querySeq: 4,
        windowDays: 30,
        op: 'read',
      },
    });
    expect(sharedOut).toEqual({ ok: false, code: 'SHARED_DESKTOP_ONLY' });
    expect(historyCalls).toBe(3);
    expect(rpcCalls).toBe(0);
  });

  it('blocks migration before freezing when recall state lacks recallManagementGranted or peer is incompatible, supports EXT_IDB grantRecall, and leaks zero recall details (F05)', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partMori = 'part_mori_recall_01';
    await extIdb.ensurePartition({
      partitionId: partMori,
      displayHandle: 'mori',
      stableAccountId: '88001',
      nowMs: 100,
    });

    const bindings = new Map<string, Binding>();
    let remoteRecallSupported = false;
    let remoteHasManageSettings = true;
    let remoteRecallGranted = false;
    let serverAuthRev = 1;
    let freezeAttempts = 0;
    const usedAuthRevsOnMigrate: number[] = [];

    const origFreeze = extIdb.freezeForForwardMigration.bind(extIdb);
    const makeRuntime = () =>
      assembleExtensionRuntime({
        backend,
        now: () => Date.UTC(2026, 11, 31, 9, 0, 0),
        timeZone: () => 'Asia/Shanghai',
        bindingStore: async (id, next) => {
          if (next) bindings.set(id, next);
          return bindings.get(id);
        },
        activeTabFn: async () => 9,
        verifyInsightsOwner: async () => '88001',
        sharedRpc: createStubSharedRpc({
          async invokeRaw(op, payload, auth) {
            if (op === 'core.pairProfile') {
              const p = payload as { capabilities?: string[] };
              expect(p.capabilities).toEqual([
                'send_ref_card',
                'read_search',
                'write_bookmarks',
                'manage_settings',
                'import_delete',
              ]);
              expect(p.capabilities).not.toContain('write_footprints');
              return {
                reqId: 'r_pair',
                ok: true,
                data: {
                  grant: {
                    pairingId: 'pair_mori_1',
                    partitionId: partMori,
                    profileLabel: 'Daily Chrome',
                    stableAccountId: '88001',
                    displayHandle: 'mori',
                    sessionEpoch: 1,
                    authRev: serverAuthRev,
                    capabilities: p.capabilities ?? [],
                    recallManagementGranted: false,
                    createdAtMs: 100,
                    revokedAtMs: null,
                  },
                  ledger: (await extIdb.getAuthorityState(partMori))!,
                },
              };
            }
            if (op === 'core.getAuthorityState') {
              if (!auth || auth.authRev !== serverAuthRev) {
                return { reqId: 'r_auth', ok: false, code: 'FORBIDDEN', error: 'stale token' };
              }
              const rawLedger = (await extIdb.getAuthorityState(partMori))!;
              // Redact `ledger.recall` just like real `dispatcher.ts` so preflight CANNOT rely on `ledger.recall`!
              const { recall: _redacted, ...visibleLedger } = rawLedger;
              void _redacted;
              return {
                reqId: 'r_state',
                ok: true,
                data: {
                  ledger: visibleLedger,
                  ...(remoteRecallSupported ? { recallSupported: true, hasRecallState: false } : {}),
                  grant: {
                    capabilities: remoteHasManageSettings
                      ? ['send_ref_card', 'read_search', 'write_bookmarks', 'manage_settings', 'import_delete']
                      : ['send_ref_card', 'read_search', 'write_bookmarks', 'import_delete'],
                    recallManagementGranted: remoteRecallGranted,
                    authRev: serverAuthRev,
                  },
                },
              };
            }
            if (op === 'pairing.grantRecall') {
              if (!auth || auth.authRev !== serverAuthRev || !remoteHasManageSettings) {
                return { reqId: 'r_grant', ok: false, code: 'FORBIDDEN', error: '请在桌面配对管理中检查权限' };
              }
              remoteRecallGranted = true;
              serverAuthRev += 1;
              return {
                reqId: 'r_grant',
                ok: true,
                data: {
                  ok: true,
                  grant: {
                    pairingId: 'pair_mori_1',
                    partitionId: partMori,
                    profileLabel: 'Daily Chrome',
                    stableAccountId: '88001',
                    displayHandle: 'mori',
                    sessionEpoch: 1,
                    authRev: serverAuthRev,
                    capabilities: ['send_ref_card', 'read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
                    recallManagementGranted: true,
                    createdAtMs: 100,
                    revokedAtMs: null,
                  },
                  token: {
                    pairingId: 'pair_mori_1',
                    partitionId: partMori,
                    sessionEpoch: 1,
                    authRev: serverAuthRev,
                  },
                },
              };
            }
            if (op === 'core.migrationStatus') {
              return { reqId: 'r_ms', ok: true, data: { sha: '', received: 0 } };
            }
            if (op === 'core.migrateBatch' || op === 'core.migrateStageForward') {
              if (auth) usedAuthRevsOnMigrate.push(auth.authRev);
              return { reqId: 'r_stage', ok: true, data: { staged: true } };
            }
            if (op === 'core.migrateCommitForward') {
              if (auth) usedAuthRevsOnMigrate.push(auth.authRev);
              freezeAttempts += 1;
              const current = (await extIdb.getAuthorityState(partMori))!;
              return {
                reqId: 'r_commit',
                ok: true,
                data: {
                  ledger: {
                    ...current,
                    mode: 'SHARED_SQLITE',
                    authorityEpoch: current.authorityEpoch + 1,
                    activeMigrationId: null,
                    migrationPhase: 'IDLE',
                  },
                  mergedStats: { bookmarks: 0, validFootprints: 0, activeReminders: 0 },
                },
              };
            }
            return { reqId: 'r_other', ok: false, code: 'CORE_UNAVAILABLE', error: 'offline' };
          },
        }),
      });
    void origFreeze;

    const rt1 = makeRuntime();

    // Import archive & hide post locally in EXT_IDB BEFORE pairing or migrating
    const imp = await rt1.recall.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 1,
      op: 'import',
      ownerAccountId: '88001',
      confirmOwner: true,
      posts: [
        {
          partitionId: partMori,
          postId: 'secret_hidden_post_77',
          authorHandle: 'mori',
          authorName: 'Mori',
          authorAccountId: '88001',
          publishedDate: '2025-12-31',
          publishedMonth: '2025-12',
          publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
          text: '私密隐藏内容',
          isExcerpt: false,
          externalLinks: [],
          source: 'official_archive',
          updatedAtMs: 100,
        },
      ],
    });
    expect(imp.ok).toBe(true);
    const hidden = await rt1.recall.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 2,
      op: 'update',
      action: 'hidePost',
      postId: 'secret_hidden_post_77',
      expectedRev: imp.ok ? imp.recallRev : 1,
      mutationId: 'mut_hide_77',
    });
    expect(hidden.ok).toBe(true);

    // Pair with desktop (stays in EXT_IDB, recallManagementGranted = false)
    const paired = await rt1.library({
      type: 'library',
      action: 'pair',
      viewer: 'mori',
      partitionId: partMori,
      profileLabel: 'Daily Chrome',
      sourceTabId: 9,
    });
    expect(paired.ok).toBe(true);

    // 1. Incompatible old desktop peer (recallSupported omitted/false) rejected BEFORE freezing!
    const oldPeerPreview = await rt1.library({
      type: 'library',
      action: 'previewMigrate',
      viewer: 'mori',
      partitionId: partMori,
      sourceTabId: 9,
    });
    expect(oldPeerPreview.ok).toBe(false);
    expect((await extIdb.getAuthorityState(partMori))?.migrationPhase).toBe('IDLE');
    expect(JSON.stringify(oldPeerPreview)).not.toContain('secret_hidden_post_77');

    // 2. Compatible peer without `recallManagementGranted` rejected BEFORE freezing with `requiresRecallGrant: true` and 0 privacy leaks
    remoteRecallSupported = true;
    const ungrantedPreview = await rt1.library({
      type: 'library',
      action: 'previewMigrate',
      viewer: 'mori',
      partitionId: partMori,
      sourceTabId: 9,
    });
    expect(ungrantedPreview.ok).toBe(false);
    expect(ungrantedPreview.requiresRecallGrant).toBe(true);
    expect((await extIdb.getAuthorityState(partMori))?.migrationPhase).toBe('IDLE');
    expect(JSON.stringify(ungrantedPreview)).not.toContain('secret_hidden_post_77');

    const ungrantedMigrate = await rt1.library({
      type: 'library',
      action: 'migrate',
      viewer: 'mori',
      partitionId: partMori,
      confirmMigration: true,
      sourceTabId: 9,
    });
    expect(ungrantedMigrate.ok).toBe(false);
    expect(ungrantedMigrate.requiresRecallGrant).toBe(true);
    expect((await extIdb.getAuthorityState(partMori))?.migrationPhase).toBe('IDLE');

    // 3a. Legacy pairing lacking `manage_settings` fails closed without escalating
    remoteHasManageSettings = false;
    const legacyDenied = await rt1.library({
      type: 'library',
      action: 'grantRecall',
      viewer: 'mori',
      partitionId: partMori,
      sourceTabId: 9,
    });
    expect(legacyDenied.ok).toBe(false);
    expect(legacyDenied.message).toContain('检查权限');

    // 3b. Grant recall management while STILL in EXT_IDB (`action: 'grantRecall'`) -> breaks deadlock & persists authRev=2!
    remoteHasManageSettings = true;
    const grantReply = await rt1.library({
      type: 'library',
      action: 'grantRecall',
      viewer: 'mori',
      partitionId: partMori,
      sourceTabId: 9,
    });
    expect(grantReply.ok).toBe(true);
    expect(bindings.get(partMori)?.token.authRev).toBe(2);

    // 4. Simulate SW restart (`rt2`) -> reads persisted `authRev=2` for preflight and forward migration!
    const rt2 = makeRuntime();
    const okPreview = await rt2.library({
      type: 'library',
      action: 'previewMigrate',
      viewer: 'mori',
      partitionId: partMori,
      sourceTabId: 9,
    });
    expect(okPreview.ok).toBe(true);
    expect(JSON.stringify(okPreview)).not.toContain('secret_hidden_post_77');

    const migrated = await rt2.library({
      type: 'library',
      action: 'migrate',
      viewer: 'mori',
      partitionId: partMori,
      confirmMigration: true,
      sourceTabId: 9,
    });
    expect(migrated.ok).toBe(true);
    expect(freezeAttempts).toBe(1);
    expect(usedAuthRevsOnMigrate.every(rev => rev === 2)).toBe(true);
    expect((await extIdb.getAuthorityState(partMori))?.mode).toBe('SHARED_SQLITE');
  });

  it('rejects before freezing when local EXT_IDB is default/empty while existing shared target has top-level hasRecallState=true (redacted ledger.recall), when peer omits proof, or when capabilities are missing (F05 integration preflight)', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partTarget = 'part_shared_target_01';
    // Local Profile B partition has ZERO recall state (`ledger.recall` is undefined / default)
    await extIdb.ensurePartition({
      partitionId: partTarget,
      displayHandle: 'alice',
      stableAccountId: '99001',
      nowMs: 100,
    });
    expect((await extIdb.getAuthorityState(partTarget))?.recall).toBeUndefined();

    const bindings = new Map<string, Binding>();
    const calledOps: string[] = [];
    let wireProofMode: 'missing_has_recall_flag' | 'missing_import_delete' | 'remote_has_recall_ungranted' | 'remote_has_recall_granted' =
      'missing_has_recall_flag';
    let serverAuthRev = 1;
    let reverseFreezeCalls = 0;

    let localTransactCount = 0;
    const origTransact = backend.transact.bind(backend);
    const trackedBackend: typeof backend = {
      ...backend,
      async transact(fn, scope) {
        localTransactCount += 1;
        return origTransact(fn, scope);
      },
    };

    const makeRuntime = () =>
      assembleExtensionRuntime({
        backend: trackedBackend,
        now: () => Date.UTC(2026, 11, 31, 9, 0, 0),
        timeZone: () => 'Asia/Shanghai',
        bindingStore: async (id, next) => {
          if (next) bindings.set(id, next);
          return bindings.get(id);
        },
        activeTabFn: async () => 5,
        verifyInsightsOwner: async () => '99001',
        sharedRpc: createStubSharedRpc({
          async invokeRaw(op, _payload, auth) {
            calledOps.push(op);
            if (op === 'core.pairProfile') {
              return {
                reqId: 'r_p',
                ok: true,
                data: {
                  grant: {
                    pairingId: 'pair_profile_b',
                    partitionId: partTarget,
                    profileLabel: 'Profile B',
                    stableAccountId: '99001',
                    displayHandle: 'alice',
                    sessionEpoch: 1,
                    authRev: serverAuthRev,
                    capabilities: ['send_ref_card', 'read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
                    recallManagementGranted: false,
                    createdAtMs: 100,
                    revokedAtMs: null,
                  },
                  ledger: (await extIdb.getAuthorityState(partTarget))!,
                },
              };
            }
            if (op === 'core.getAuthorityState') {
              if (!auth || auth.authRev !== serverAuthRev) {
                return { reqId: 'r_s', ok: false, code: 'FORBIDDEN', error: 'stale authRev' };
              }
              const raw = (await extIdb.getAuthorityState(partTarget))!;
              // Real `dispatcher.ts` ALWAYS strips `ledger.recall`!
              const { recall: _omitted, ...redactedLedger } = raw;
              void _omitted;

              if (wireProofMode === 'missing_has_recall_flag') {
                // Legacy peer omitting top-level `hasRecallState` proof
                return {
                  reqId: 'r_s',
                  ok: true,
                  data: {
                    ledger: redactedLedger,
                    recallSupported: true,
                    grant: {
                      capabilities: ['read_search', 'manage_settings', 'import_delete'],
                      recallManagementGranted: true,
                      authRev: serverAuthRev,
                    },
                  },
                };
              }
              if (wireProofMode === 'missing_import_delete') {
                return {
                  reqId: 'r_s',
                  ok: true,
                  data: {
                    ledger: redactedLedger,
                    recallSupported: true,
                    hasRecallState: false,
                    grant: {
                      capabilities: ['read_search', 'manage_settings'],
                      recallManagementGranted: true,
                      authRev: serverAuthRev,
                    },
                  },
                };
              }
              const granted = wireProofMode === 'remote_has_recall_granted';
              return {
                reqId: 'r_s',
                ok: true,
                data: {
                  ledger: { ...redactedLedger, mode: 'SHARED_SQLITE', authorityEpoch: 2 },
                  recallSupported: true,
                  hasRecallState: true, // Remote active shared target has non-default recall state!
                  grant: {
                    capabilities: ['send_ref_card', 'read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
                    recallManagementGranted: granted,
                    authRev: serverAuthRev,
                  },
                },
              };
            }
            if (op === 'pairing.grantRecall') {
              serverAuthRev += 1;
              wireProofMode = 'remote_has_recall_granted';
              return {
                reqId: 'r_g',
                ok: true,
                data: {
                  ok: true,
                  grant: {
                    pairingId: 'pair_profile_b',
                    partitionId: partTarget,
                    profileLabel: 'Profile B',
                    stableAccountId: '99001',
                    displayHandle: 'alice',
                    sessionEpoch: 1,
                    authRev: serverAuthRev,
                    capabilities: ['send_ref_card', 'read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
                    recallManagementGranted: true,
                    createdAtMs: 100,
                    revokedAtMs: null,
                  },
                  token: {
                    pairingId: 'pair_profile_b',
                    partitionId: partTarget,
                    sessionEpoch: 1,
                    authRev: serverAuthRev,
                  },
                },
              };
            }
            if (op === 'core.migrationStatus') {
              return { reqId: 'r_ms', ok: true, data: { sha: '', received: 0 } };
            }
            if (op === 'core.migrateBatch' || op === 'core.migrateStageForward') {
              return { reqId: 'r_mb', ok: true, data: { staged: true } };
            }
            if (op === 'core.migrateCommitForward') {
              const cur = (await extIdb.getAuthorityState(partTarget))!;
              return {
                reqId: 'r_mc',
                ok: true,
                data: {
                  ledger: {
                    ...cur,
                    mode: 'SHARED_SQLITE',
                    authorityEpoch: 3,
                    activeMigrationId: null,
                    migrationPhase: 'IDLE',
                  },
                  mergedStats: { bookmarks: 0, validFootprints: 0, activeReminders: 0 },
                },
              };
            }
            if (op === 'core.reverseMigrateFreezeAndExport') {
              reverseFreezeCalls += 1;
              return { reqId: 'r_rf', ok: false, code: 'FORBIDDEN', error: 'should not reach freeze' };
            }
            return { reqId: 'r_err', ok: false, code: 'CORE_UNAVAILABLE', error: 'offline' };
          },
        }),
      });

    const rt = makeRuntime();
    await rt.library({
      type: 'library',
      action: 'pair',
      viewer: 'alice',
      partitionId: partTarget,
      profileLabel: 'Profile B',
      sourceTabId: 5,
    });

    // 1. Peer missing top-level `hasRecallState` proof -> rejected BEFORE freezing even when local recall is default!
    const noProofRes = await rt.library({
      type: 'library',
      action: 'migrate',
      viewer: 'alice',
      partitionId: partTarget,
      confirmMigration: true,
      sourceTabId: 5,
    });
    expect(noProofRes.ok).toBe(false);
    expect(localTransactCount).toBe(0);
    expect((await extIdb.getAuthorityState(partTarget))?.migrationPhase).toBe('IDLE');

    // 2. Missing `import_delete` base capability -> rejected BEFORE freezing and zero `core.migrationStatus` probes!
    wireProofMode = 'missing_import_delete';
    const noImportCap = await rt.library({
      type: 'library',
      action: 'migrate',
      viewer: 'alice',
      partitionId: partTarget,
      confirmMigration: true,
      sourceTabId: 5,
    });
    expect(noImportCap.ok).toBe(false);
    expect(localTransactCount).toBe(0);
    expect(calledOps).not.toContain('core.migrationStatus');

    // 3. Existing shared target has top-level `hasRecallState: true` (while `ledger.recall` is redacted and local is empty/default!)
    wireProofMode = 'remote_has_recall_ungranted';
    const previewRemoteRecall = await rt.library({
      type: 'library',
      action: 'previewMigrate',
      viewer: 'alice',
      partitionId: partTarget,
      sourceTabId: 5,
    });
    expect(previewRemoteRecall.ok).toBe(false);
    expect(previewRemoteRecall.requiresRecallGrant).toBe(true);
    expect(localTransactCount).toBe(0);

    const migrateRemoteRecall = await rt.library({
      type: 'library',
      action: 'migrate',
      viewer: 'alice',
      partitionId: partTarget,
      confirmMigration: true,
      sourceTabId: 5,
    });
    expect(migrateRemoteRecall.ok).toBe(false);
    expect(migrateRemoteRecall.requiresRecallGrant).toBe(true);
    expect(localTransactCount).toBe(0);
    expect((await extIdb.getAuthorityState(partTarget))?.migrationPhase).toBe('IDLE');

    // 4. Grant recall management in EXT_IDB, restart runtime, and migrate -> succeeds cleanly!
    const granted = await rt.library({
      type: 'library',
      action: 'grantRecall',
      viewer: 'alice',
      partitionId: partTarget,
      sourceTabId: 5,
    });
    expect(granted.ok).toBe(true);

    const restarted = makeRuntime();
    const migrated = await restarted.library({
      type: 'library',
      action: 'migrate',
      viewer: 'alice',
      partitionId: partTarget,
      confirmMigration: true,
      sourceTabId: 5,
    });
    expect(migrated.ok).toBe(true);
    expect(localTransactCount).toBeGreaterThanOrEqual(3);
    expect((await extIdb.getAuthorityState(partTarget))?.mode).toBe('SHARED_SQLITE');

    // 5. Reverse migration when recall grant is subsequently revoked on Core rejects BEFORE `core.reverseMigrateFreezeAndExport`!
    wireProofMode = 'remote_has_recall_ungranted';
    const blockedReverse = await restarted.library({
      type: 'library',
      action: 'reverse',
      viewer: 'alice',
      partitionId: partTarget,
      sourceTabId: 5,
    });
    expect(blockedReverse.ok).toBe(false);
    expect(blockedReverse.requiresRecallGrant).toBe(true);
    expect(reverseFreezeCalls).toBe(0);
  });

  it('coordinates Native IDB recall schedule across timezone/day rollover, aborted migration, lost-receipt frozen_unknown SW restart, forward handoff, and reverse migration without reviving old schedule (F05 notify)', async () => {
    const idbHarness = installIdbHarness();
    try {
      const backend = createIndexedDbExtensionBackend('xh_comp_recall_migration_idb');
      const extIdb = createExtensionIdbProvider(backend);
      const partMori = 'part_mori_notify_mig_01';
      let nowMs = Date.UTC(2026, 11, 31, 0, 30, 0); // 2026-12-31 08:30 Asia/Shanghai
      let currentTz = 'Asia/Shanghai';
      const notifGranted = true;
      let scheduledAlarmMs: number | null = null;
      const shownTokens: string[] = [];
      const withdrawnTokens: string[] = [];
      const navigations: string[] = [];

      await extIdb.ensurePartition({
        partitionId: partMori,
        displayHandle: 'mori',
        stableAccountId: '88001',
        nowMs: 100,
      });

      const bindings = new Map<string, Binding>();
      let stagedBundle: PartitionMigrationBundle | null = null;
      let stagedSha = '';
      let coreMode: 'EXT_IDB' | 'SHARED_SQLITE' = 'EXT_IDB';
      let coreEpoch = 1;
      let corePhase: 'IDLE' | 'FWD_COPY_VERIFY' | 'REV_FREEZING' = 'IDLE';
      let coreActiveMigId: string | null = null;
      let failUploadTransiently = false;
      let dropForwardCommitReceipt = false;
      let lastCommittedMig: { id: string; epoch: number; direction: 'forward' | 'reverse' } | null = null;

      const makeRuntime = () =>
        assembleExtensionRuntime({
          backend,
          cache: {
            async load() {
              return undefined;
            },
            async save() {},
            async clear() {},
          },
          now: () => nowMs,
          timeZone: () => currentTz,
          recallDeliveryReleaseEnabled: true,
          recallPlatform: {
            permissions: {
              async hasNotificationPermission() {
                return notifGranted;
              },
            },
            alarms: {
              async scheduleAt(whenMs) {
                scheduledAlarmMs = whenMs;
              },
              async clear() {
                scheduledAlarmMs = null;
              },
            },
            notifications: {
              async show(token) {
                shownTokens.push(token);
                return { accepted: true };
              },
              async withdraw(token) {
                withdrawnTokens.push(token);
              },
            },
            navigation: {
              async openWorkbenchRecall(notice) {
                navigations.push(notice ?? 'blank');
              },
            },
          },
          bindingStore: async (id, next) => {
            if (next) bindings.set(id, next);
            return bindings.get(id);
          },
          activeTabFn: async () => 7,
          verifyInsightsOwner: async () => '88001',
          sharedRpc: createStubSharedRpc({
            async getAuthorityState(partitionId) {
              return {
                partitionId,
                displayHandle: 'mori',
                stableAccountId: '88001',
                displayName: 'Mori',
                dailyDigestEnabled: false,
                footprintMutationRev: 0,
                mode: coreMode,
                authorityEpoch: coreEpoch,
                activeMigrationId: coreActiveMigId,
                migrationPhase: corePhase,
                footprintState: 'off',
                clearEpoch: 1,
                updatedAtMs: nowMs,
              };
            },
            async invokeRaw(op, payload) {
              const p = payload as Record<string, unknown>;
              if (op === 'core.pairProfile') {
                return {
                  reqId: 'r_pair',
                  ok: true,
                  data: {
                    grant: {
                      pairingId: 'pair_mori_notify',
                      partitionId: partMori,
                      profileLabel: 'Chrome Notify',
                      stableAccountId: '88001',
                      displayHandle: 'mori',
                      sessionEpoch: 1,
                      authRev: 2,
                      capabilities: [
                        'send_ref_card',
                        'read_search',
                        'write_bookmarks',
                        'manage_settings',
                        'import_delete',
                      ],
                      recallManagementGranted: true,
                      createdAtMs: 100,
                      revokedAtMs: null,
                    },
                    ledger: (await extIdb.getAuthorityState(partMori))!,
                  },
                };
              }
              if (op === 'core.getAuthorityState') {
                return {
                  reqId: 'r_state',
                  ok: true,
                  data: {
                    ledger: {
                      partitionId: partMori,
                      displayHandle: 'mori',
                      stableAccountId: '88001',
                      mode: coreMode,
                      authorityEpoch: coreEpoch,
                      activeMigrationId: coreActiveMigId,
                      migrationPhase: corePhase,
                      footprintState: 'off',
                      clearEpoch: 1,
                      updatedAtMs: nowMs,
                    },
                    recallSupported: true,
                    hasRecallState: true,
                    grant: {
                      capabilities: [
                        'send_ref_card',
                        'read_search',
                        'write_bookmarks',
                        'manage_settings',
                        'import_delete',
                      ],
                      recallManagementGranted: true,
                      authRev: 2,
                    },
                  },
                };
              }
              if (op === 'core.migrationStatus') {
                const migId = String(p.migrationId ?? '');
                if (lastCommittedMig && lastCommittedMig.id === migId) {
                  return {
                    reqId: 'r_ms',
                    ok: true,
                    data: {
                      epoch: lastCommittedMig.epoch,
                      direction: lastCommittedMig.direction,
                    },
                  };
                }
                return { reqId: 'r_ms', ok: true, data: { sha: '', received: 0 } };
              }
              if (op === 'core.migrateBatch') {
                if (failUploadTransiently) {
                  return { reqId: 'r_mb', ok: false, code: 'CORE_UNAVAILABLE', error: 'offline' };
                }
                const decoded = new TextDecoder().decode(
                  Uint8Array.from(atob(String(p.data ?? '')), c => c.charCodeAt(0)),
                );
                stagedBundle = JSON.parse(decoded) as PartitionMigrationBundle;
                return { reqId: 'r_mb', ok: true, data: { received: 1 } };
              }
              if (op === 'core.migrateStageForward') {
                if (failUploadTransiently) {
                  return { reqId: 'r_msf', ok: false, code: 'CORE_UNAVAILABLE', error: 'offline' };
                }
                corePhase = 'FWD_COPY_VERIFY';
                coreActiveMigId = String(p.migrationId ?? '');
                stagedBundle = (p.bundle as PartitionMigrationBundle | undefined) ?? stagedBundle;
                stagedSha = String(p.expectedSha256 ?? '');
                return { reqId: 'r_msf', ok: true, data: { staged: true } };
              }
              if (op === 'core.migrateAbortForward') {
                corePhase = 'IDLE';
                coreActiveMigId = null;
                return { reqId: 'r_maf', ok: true, data: { aborted: true } };
              }
              if (op === 'core.migrateCommitForward') {
                const migId = String(p.migrationId ?? '');
                coreMode = 'SHARED_SQLITE';
                coreEpoch += 1;
                corePhase = 'IDLE';
                coreActiveMigId = null;
                lastCommittedMig = { id: migId, epoch: coreEpoch, direction: 'forward' };
                if (dropForwardCommitReceipt) {
                  return { reqId: 'r_mcf', ok: false, code: 'TIMEOUT_UNCONFIRMED', error: 'lost receipt' };
                }
                return {
                  reqId: 'r_mcf',
                  ok: true,
                  data: {
                    ledger: {
                      partitionId: partMori,
                      displayHandle: 'mori',
                      stableAccountId: '88001',
                      mode: 'SHARED_SQLITE',
                      authorityEpoch: coreEpoch,
                      activeMigrationId: null,
                      migrationPhase: 'IDLE',
                      footprintState: 'off',
                      clearEpoch: 1,
                      updatedAtMs: nowMs,
                    },
                    mergedStats: { bookmarks: 0, validFootprints: 0, activeReminders: 0 },
                  },
                };
              }
              if (op === 'core.reverseMigrateFreezeAndExport') {
                const migId = String(p.migrationId ?? '');
                corePhase = 'REV_FREEZING';
                coreActiveMigId = migId;
                const localSnapshot = await extIdb.getAuthorityState(partMori);
                const baseSettings = stagedBundle?.settings ?? {
                  footprintState: 'off' as const,
                  clearEpoch: 1,
                  dailyDigestEnabled: false,
                  footprintMutationRev: 0,
                };
                const revBundle: PartitionMigrationBundle = {
                  partitionId: partMori,
                  migrationId: migId,
                  fromEpoch: coreEpoch,
                  settings: {
                    ...baseSettings,
                    ...(localSnapshot?.recall ? { recall: localSnapshot.recall } : {}),
                  },
                  receipts: [],
                  bookmarks: [],
                  footprints: [],
                  timelines: stagedBundle?.timelines ?? [],
                  reminders: [],
                  tombstones: [],
                };
                const { sha256 } = await import('../../core/storage/digest');
                const { encode } = await import('../../business/migration/transfer');
                const rawBytes = new TextEncoder().encode(JSON.stringify(revBundle));
                stagedBundle = revBundle;
                stagedSha = await sha256(rawBytes);
                return {
                  reqId: 'r_rev_exp',
                  ok: true,
                  data: {
                    total: 1,
                    sha256: stagedSha,
                    encoded: encode(rawBytes),
                  },
                };
              }
              if (op === 'core.reverseMigrateBatch') {
                const { sha256 } = await import('../../core/storage/digest');
                const { encode } = await import('../../business/migration/transfer');
                const rawBytes = new TextEncoder().encode(JSON.stringify(stagedBundle));
                return {
                  reqId: 'r_rev_batch',
                  ok: true,
                  data: {
                    data: encode(rawBytes),
                    digest: await sha256(rawBytes),
                  },
                };
              }
              if (op === 'core.reverseMigrateCommit') {
                const migId = String(p.migrationId ?? '');
                coreMode = 'EXT_IDB';
                coreEpoch += 1;
                corePhase = 'IDLE';
                coreActiveMigId = null;
                lastCommittedMig = { id: migId, epoch: coreEpoch, direction: 'reverse' };
                return {
                  reqId: 'r_rev_commit',
                  ok: true,
                  data: {
                    ledger: {
                      partitionId: partMori,
                      displayHandle: 'mori',
                      stableAccountId: '88001',
                      mode: 'EXT_IDB',
                      authorityEpoch: coreEpoch,
                      activeMigrationId: null,
                      migrationPhase: 'IDLE',
                      footprintState: 'off',
                      clearEpoch: 1,
                      updatedAtMs: nowMs,
                    },
                  },
                };
              }
              return { reqId: 'r_unknown', ok: false, code: 'CORE_UNAVAILABLE', error: 'unsupported' };
            },
          }),
        });

      const rt1 = makeRuntime();
      await rt1.recall.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: '88001',
        confirmOwner: true,
        posts: [
          {
            partitionId: partMori,
            postId: '1001',
            authorHandle: 'mori',
            authorName: 'Mori',
            authorAccountId: '88001',
            publishedDate: '2025-12-31',
            publishedMonth: '2025-12',
            publishedAtMs: Date.UTC(2025, 11, 31, 1, 0, 0),
            text: '合成回顾正文',
            isExcerpt: false,
            externalLinks: [],
            source: 'official_archive',
            updatedAtMs: 100,
          },
        ],
      });

      const sched = await rt1.recall.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 2,
        op: 'schedule',
        enabled: true,
        time: '09:00',
        planVersion: 0,
      });
      expect(sched.ok).toBe(true);
      expect(scheduledAlarmMs).toBe(Date.UTC(2026, 11, 31, 1, 0, 0));

      // 1. Deliver at 09:00 Asia/Shanghai (2026-12-31T01:00:05Z), then query `op: 'plan'` on Native IDB across timezone shift to Europe/London (still 2026-12-31, zero IDB_READONLY_MUTATION!)
      nowMs = Date.UTC(2026, 11, 31, 1, 0, 5);
      await rt1.delivery.checkDueAndSync('alarm');
      expect(shownTokens).toHaveLength(1);
      const deliveredToken = shownTokens[0]!;

      currentTz = 'Europe/London';
      const planAfterTzShift = await rt1.recall.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 3,
        op: 'plan',
      });
      expect(planAfterTzShift.ok).toBe(true);
      currentTz = 'Asia/Shanghai';
      expect(withdrawnTokens).not.toContain(deliveredToken);

      // 2. Pair -> start migration that stalls in copy phase (`FWD_COPY_VERIFY`): `pauseForMigration` immediately withdraws active OS notification & clears alarm;
      //    cancelling (`cancelMigration`) restores schedule cleanly
      await rt1.library({
        type: 'library',
        action: 'pair',
        viewer: 'mori',
        partitionId: partMori,
        profileLabel: 'Chrome Notify',
        sourceTabId: 7,
      });
      failUploadTransiently = true;
      const stalledMig = await rt1.library({
        type: 'library',
        action: 'migrate',
        viewer: 'mori',
        partitionId: partMori,
        confirmMigration: true,
        sourceTabId: 7,
      });
      expect(stalledMig.ok).toBe(false);
      expect(withdrawnTokens).toContain(deliveredToken);
      expect(scheduledAlarmMs).toBeNull();

      // Clicking the pre-freeze token while frozen returns expired notice
      expect(await rt1.delivery.handleNotificationClick(deliveredToken)).toEqual({
        ok: false,
        notice: 'expired',
      });

      const cancelled = await rt1.library({
        type: 'library',
        action: 'cancelMigration',
        viewer: 'mori',
        partitionId: partMori,
        sourceTabId: 7,
      });
      expect(cancelled.ok).toBe(true);
      expect(scheduledAlarmMs).not.toBeNull();

      // 3. Forward migrate with dropped commit receipt -> SW restarts (`rt2`) -> stays paused & alarm cleared until reconciled to SHARED_SQLITE
      failUploadTransiently = false;
      dropForwardCommitReceipt = true;
      const droppedCommit = await rt1.library({
        type: 'library',
        action: 'migrate',
        viewer: 'mori',
        partitionId: partMori,
        confirmMigration: true,
        sourceTabId: 7,
      });
      expect(droppedCommit.ok).toBe(false);
      expect(scheduledAlarmMs).toBeNull();

      const rt2 = makeRuntime();
      await rt2.delivery.checkDueAndSync('startup');
      expect(scheduledAlarmMs).toBeNull();

      dropForwardCommitReceipt = false;
      const reconciledForward = await rt2.library({
        type: 'library',
        action: 'migrate',
        viewer: 'mori',
        partitionId: partMori,
        confirmMigration: true,
        sourceTabId: 7,
      });
      expect(reconciledForward.ok).toBe(true);
      expect((await extIdb.getAuthorityState(partMori))?.mode).toBe('SHARED_SQLITE');
      expect(scheduledAlarmMs).toBeNull();

      // 4. Reverse migrate back to EXT_IDB (`authorityEpoch = 3`): old epoch-1 schedule MUST stay disabled (`DATA-AND-CONTRACTS.md §4.2.1 #3`)
      const reversed = await rt2.library({
        type: 'library',
        action: 'reverse',
        viewer: 'mori',
        partitionId: partMori,
        sourceTabId: 7,
      });
      expect(reversed.ok).toBe(true);
      const ledgerAfterReverse = await extIdb.getAuthorityState(partMori);
      expect(ledgerAfterReverse?.mode).toBe('EXT_IDB');
      expect(ledgerAfterReverse?.authorityEpoch).toBe(3);
      expect(scheduledAlarmMs).toBeNull();

      const planAfterReverse = await rt2.recall.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 3,
        querySeq: 4,
        op: 'plan',
      });
      expect(planAfterReverse.ok).toBe(true);
      if (planAfterReverse.ok) {
        expect(planAfterReverse.plan?.enabled).toBe(false);
      }
      expect(navigations).toContain('expired');
    } finally {
      idbHarness.uninstall();
    }
  });
});
