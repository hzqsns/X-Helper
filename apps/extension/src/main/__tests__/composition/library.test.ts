import { describe, expect, it } from 'vitest';
import { assembleLibrary } from '../../composition/library';
import type { Binding } from '../../core/storage/bindings';
import type { SharedCoreRpcClient } from '../../core/ports';
import { createSharedCoreRpcClient } from '../../core/native-messaging/core-rpc-client';
import { createMemoryExtensionDbBackend } from '../../../../../../tests/fixtures/memory';
import { createExtensionIdbProvider } from '../../core/storage/repositories';
import type { AuthRequestToken } from '@xh/contracts';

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

describe('extension library composition (P1-01 & P1-02)', () => {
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
});
