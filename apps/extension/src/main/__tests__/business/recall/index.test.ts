import { describe, expect, it } from 'vitest';
import {
  createExtensionRecallService,
  type ExtensionRecallPlanItem,
} from '../../../business/recall';
import { createMemoryExtensionDbBackend } from '../../../../../../../tests/fixtures/memory';
import { createIndexedDbExtensionBackend } from '../../../core/storage/idb-backend';
import { createExtensionIdbProvider } from '../../../core/storage/repositories';
import { getIdbRecallHost, runIdbRecall } from '../../../core/storage/recall';
import { installIdbHarness } from '../../core/storage/idb-harness';
import type { RecallReply, RecallRequest, StoredTimelineRecord } from '@xh/contracts';
import type { Binding } from '../../../core/storage/bindings';

function createTestBindingStore() {
  const bindings = new Map<string, Binding>();
  return async (partitionId: string, next?: Binding): Promise<Binding> => {
    if (next) bindings.set(partitionId, structuredClone(next));
    return structuredClone(bindings.get(partitionId) ?? {
      token: { pairingId: 'pair_test', partitionId, authRev: 2, sessionEpoch: 1 },
    });
  };
}

function makeArchivePost(overrides: Partial<StoredTimelineRecord> = {}): StoredTimelineRecord {
  return {
    partitionId: 'part_01mori',
    postId: '1001',
    authorHandle: 'mori',
    authorName: 'Mori',
    authorAccountId: '88001',
    publishedDate: '2025-12-31',
    publishedMonth: '2025-12',
    publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
    text: '去年今天在江边看日落的完整档案正文。',
    isExcerpt: false,
    externalLinks: [],
    source: 'official_archive',
    updatedAtMs: 1_767_139_200_000,
    ...overrides,
  };
}

describe('ExtensionRecallService (F05 business orchestration, routing & passive timeline ingestion)', () => {
  it('routes EXT_IDB to local storage with trusted timeZone/now injection, strips page token, and blocks internal delivery ops', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partMori = 'part_01mori';
    await extIdb.ensurePartition({
      partitionId: partMori,
      displayHandle: 'mori',
      stableAccountId: '88001',
      nowMs: 1000,
    });

    // Fixed timestamp: 2026-12-31T20:30:00Z -> in Asia/Shanghai (+08:00) it is 2027-01-01! In UTC it is 2026-12-31!
    let nowMs = Date.UTC(2026, 11, 31, 10, 0, 0);
    let currentTz = 'Asia/Shanghai';
    let notificationPerm = false;
    const mutated: string[] = [];

    const svc = createExtensionRecallService({
      bindingStore: createTestBindingStore(),
      listLocalPartitions: () => extIdb.listPartitions(),
      getLocalLedger: id => extIdb.getAuthorityState(id),
      runLocalRecall: (req, ctx) => runIdbRecall(backend, req, ctx),
      runSharedRecall: async () => ({ ok: false, error: 'MUST_NOT_CALL_SHARED' }),
      inspectPairingAccess: async () => ({
        paired: false,
        reachable: false,
        recallSupported: false,
        canRead: false,
        canImport: false,
        hasManageSettings: false,
        recallManagementGranted: false,
        authRev: 0,
      }),
      requestPairingRecallGrant: async () => ({ ok: false, code: 'UNPAIRED', error: 'unpaired' }),
      reconcileSharedRecallMutation: async () => ({ ok: true, recall: null }),
      hasNotificationPermission: async () => notificationPerm,
      queryTabViewer: async () => 'mori',
      verifyOwner: async () => '88001',
      onStateMutated: id => mutated.push(id),
      now: () => nowMs,
      timeZone: () => currentTz,
    });

    const parts = await svc.listPartitions();
    expect(parts).toEqual([
      {
        partitionId: partMori,
        authorityEpoch: 1,
        displayHandle: 'mori',
        stableAccountId: '88001',
        mode: 'EXT_IDB',
        canManage: true,
        canImport: true,
        canNotify: true,
      },
    ]);

    // Internal host delivery ops from workbench page must fail closed with FORBIDDEN
    for (const op of ['tick', 'verify', 'settle', 'click'] as const) {
      const blocked = await svc.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 1,
        op,
        token: 'page_spoofed_token',
      });
      expect(blocked).toMatchObject({ ok: false, error: 'FORBIDDEN' });
    }

    // Import archive post and query summary under Asia/Shanghai civil date 2026-12-31
    const imp = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 2,
      op: 'import',
      ownerAccountId: '88001',
      confirmOwner: true,
      posts: [makeArchivePost()],
    });
    expect(imp.ok).toBe(true);
    expect(mutated).toContain(partMori);

    const summary = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 3,
      op: 'summary',
    });
    expect(summary.ok).toBe(true);
    if (summary.ok) {
      expect(summary.localDate).toBe('2026-12-31');
      expect(summary.totalCount).toBe(1);
    }

    // Advance UTC clock to 2026-12-31T16:30:00Z -> Asia/Shanghai rolls to 2027-01-01 while America/Los_Angeles is still 2026-12-31
    nowMs = Date.UTC(2026, 11, 31, 16, 30, 0);
    const shanghaiSummary = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 4,
      op: 'summary',
    });
    expect(shanghaiSummary.ok && shanghaiSummary.localDate).toBe('2027-01-01');

    currentTz = 'America/Los_Angeles';
    const pacificSummary = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 5,
      op: 'summary',
    });
    expect(pacificSummary.ok && pacificSummary.localDate).toBe('2026-12-31');

    // Enabling schedule without notification permission fails closed
    const planRes = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 6,
      op: 'plan',
    });
    expect(planRes.ok).toBe(true);
    const planVersion = planRes.ok ? (planRes.plan?.version ?? 0) : 0;

    const deniedSched = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 7,
      op: 'schedule',
      enabled: true,
      time: '09:00',
      planVersion,
    });
    expect(deniedSched.ok).toBe(false);

    notificationPerm = true;
    const allowedSched = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 8,
      op: 'schedule',
      enabled: true,
      time: '09:00',
      planVersion,
    });
    expect(allowedSched.ok).toBe(true);
  });

  it('never falls back to sealed IDB in SHARED_SQLITE mode, blocks shared delivery ops, and reconciles TIMEOUT_UNCONFIRMED read-only', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partShared = 'part_shared_alice';
    await extIdb.ensurePartition({ partitionId: partShared, displayHandle: 'alice', nowMs: 10 });
    await extIdb.freezeForForwardMigration({ partitionId: partShared, migrationId: 'm_1', nowMs: 20 });
    await extIdb.confirmForwardMigrationCommitted({
      partitionId: partShared,
      migrationId: 'm_1',
      newAuthorityEpoch: 2,
      nowMs: 30,
    });

    let localRecallCalls = 0;
    const bindingStore = createTestBindingStore();
    const writes: string[] = [];
    let sharedOffline = true;
    let passiveGrant = true;
    let sharedEpoch = 2;
    let nextSharedReply: RecallReply = { ok: false, error: 'CORE_UNAVAILABLE', code: 'CORE_UNAVAILABLE' };
    let reconcileResult: {
      ok: boolean;
      recall?: { mutationId: string; recallRev: number; superseded?: boolean } | null;
    } = { ok: false };

    const busyPartitions = new Set<string>();
    let storageUnavailable = false;
    const createService = () => createExtensionRecallService({
      busyPartitions,
      bindingStore: async (id, value) => {
        if (storageUnavailable && value) throw Error('IDB_WRITE_FAILED');
        return bindingStore(id, value);
      },
      listLocalPartitions: () => extIdb.listPartitions(),
      getLocalLedger: id => extIdb.getAuthorityState(id),
      runLocalRecall: async () => {
        localRecallCalls += 1;
        return { ok: false, error: 'FROZEN_SEALED_BACKUP' };
      },
      runSharedRecall: async (req: RecallRequest) => {
        if (req.op === 'update' || req.op === 'import') {
          expect((await bindingStore(partShared)).pendingRecall?.mutationId).toBe(req.mutationId);
          writes.push(req.op);
        }
        if (sharedOffline) {
          return nextSharedReply;
        }
        return {
          ok: true,
          partitionId: req.partitionId,
          authorityEpoch: 2,
          querySeq: req.querySeq,
          ...(req.op === 'import' ? { imported: req.posts?.length ?? 0 } : {}),
          recallRev: 4,
          localDate: '2026-12-31',
          enabled: true,
          timelineEnabled: true,
          passiveEnabled: true,
          ownerAccountId: '99001',
          seen: true,
          dismissed: false,
          muted: false,
          hasHistory: true,
          yearCount: 1,
          totalCount: 1,
          years: [{ year: 2025, count: 1 }],
          items: [],
        };
      },
      inspectPairingAccess: async () => ({
        paired: true,
        reachable: !sharedOffline,
        recallSupported: true,
        canRead: true,
        canImport: passiveGrant,
        hasManageSettings: true,
        recallManagementGranted: true,
        authRev: 2,
        remoteAuthorityEpoch: sharedEpoch,
      }),
      requestPairingRecallGrant: async () => ({ ok: true }),
      reconcileSharedRecallMutation: async () => reconcileResult,
      hasNotificationPermission: async () => true,
      queryTabViewer: async () => 'alice',
      verifyOwner: async () => '99001',
      now: () => Date.UTC(2026, 11, 31, 9, 0, 0),
      timeZone: () => 'Asia/Shanghai',
    });

    let svc = createService();
    expect(await svc.readPassivePermission(7, 'alice')).toBeNull();
    const parts = await svc.listPartitions();
    expect(parts[0]).toMatchObject({
      partitionId: partShared,
      mode: 'SHARED_SQLITE',
      canManage: true,
      canImport: true,
      canNotify: false,
    });

    // Delivery ops on SHARED_SQLITE are rejected before RPC
    const planOnShared = await svc.runWorkbenchCommand({
      partitionId: partShared,
      authorityEpoch: 2,
      querySeq: 1,
      op: 'plan',
    });
    expect(planOnShared).toMatchObject({ ok: false, error: 'FORBIDDEN' });

    // Offline Core returns CORE_UNAVAILABLE honestly with 0 local IDB calls
    const offlineRead = await svc.runWorkbenchCommand({
      partitionId: partShared,
      authorityEpoch: 2,
      querySeq: 2,
      op: 'summary',
    });
    expect(offlineRead).toMatchObject({ ok: false, error: 'CORE_UNAVAILABLE' });
    expect(localRecallCalls).toBe(0);

    // Write times out -> TIMEOUT_UNCONFIRMED -> locks subsequent conflicting write until reconciled
    nextSharedReply = { ok: false, error: 'TIMEOUT_UNCONFIRMED', code: 'TIMEOUT_UNCONFIRMED' };
    const timedOut = await svc.runWorkbenchCommand({
      partitionId: partShared,
      authorityEpoch: 2,
      querySeq: 3,
      op: 'update',
      action: 'seen',
      localDate: '2026-12-31',
      expectedRev: 3,
      mutationId: 'mut_seen_1',
    });
    expect(timedOut).toMatchObject({ ok: false, error: 'TIMEOUT_UNCONFIRMED' });

    svc = createService(); // A newly woken MV3 worker has no in-memory pending state.
    const batch = {
      partitionId: partShared, authorityEpoch: 2, querySeq: 6, op: 'import', expectedRev: 4,
      localDate: '2026-12-31', mutationId: 'mut_import_1', confirmOwner: true, ownerAccountId: '99001',
      posts: [makeArchivePost({ partitionId: partShared, authorAccountId: '99001' })],
    };
    expect(await svc.runWorkbenchCommand(batch)).toMatchObject({ code: 'TIMEOUT_UNCONFIRMED' });
    expect(writes).toEqual(['update']);
    // Migration reconciliation gate blocks while pending recall mutation is unreconciled
    expect((await svc.reconcilePendingSharedRecall(partShared)).ok).toBe(false);

    // Another write while reconcile fails stays locked at TIMEOUT_UNCONFIRMED
    const whileLocked = await svc.runWorkbenchCommand({
      partitionId: partShared,
      authorityEpoch: 2,
      querySeq: 4,
      op: 'update',
      action: 'dismiss',
      localDate: '2026-12-31',
      expectedRev: 3,
      mutationId: 'mut_dismiss_2',
    });
    expect(whileLocked).toMatchObject({ ok: false, error: 'TIMEOUT_UNCONFIRMED' });

    // Core comes back online and read-only reconcile confirms `mut_seen_1` applied at rev 4
    sharedOffline = false;
    reconcileResult = {
      ok: true,
      recall: { mutationId: 'mut_seen_1', recallRev: 4, superseded: false },
    };
    const reconciled = await svc.runWorkbenchCommand({
      partitionId: partShared,
      authorityEpoch: 2,
      querySeq: 5,
      op: 'update',
      action: 'seen',
      localDate: '2026-12-31',
      expectedRev: 3,
      mutationId: 'mut_seen_1',
    });
    expect(reconciled.ok).toBe(true);
    if (reconciled.ok) {
      expect(reconciled.recallRev).toBe(4);
    }
    expect((await svc.reconcilePendingSharedRecall(partShared)).ok).toBe(true);
    expect(writes).toEqual(['update']);
    sharedOffline = true;
    expect(await svc.runWorkbenchCommand(batch)).toMatchObject({ code: 'TIMEOUT_UNCONFIRMED' });
    const pending = await bindingStore(partShared);
    expect(pending.pendingRecall).toEqual({
      pairingId: 'pair_test', authorityEpoch: 2, mutationId: 'mut_import_1', op: 'import', requiresImport: true,
      requestDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    svc = createService();
    sharedOffline = false;
    expect(await svc.runWorkbenchCommand({ ...batch, posts: [{ ...batch.posts[0], text: 'different' }] }))
      .toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    // Neither an unrelated receipt nor a replacement pairing can settle the old import.
    expect((await svc.reconcilePendingSharedRecall(partShared)).ok).toBe(false);
    reconcileResult = { ok: true, recall: { mutationId: batch.mutationId, recallRev: 5 } };
    await bindingStore(partShared, { ...pending, token: { ...pending.token, pairingId: 'pair_other' } });
    expect((await svc.reconcilePendingSharedRecall(partShared)).ok).toBe(false);
    await bindingStore(partShared, pending);
    reconcileResult = { ok: true };
    expect((await svc.reconcilePendingSharedRecall(partShared)).ok).toBe(false);
    reconcileResult = { ok: true, recall: null };
    passiveGrant = false;
    expect((await svc.reconcilePendingSharedRecall(partShared)).ok).toBe(false);
    passiveGrant = true;
    sharedEpoch = 3;
    expect((await svc.reconcilePendingSharedRecall(partShared)).ok).toBe(false);
    sharedEpoch = 2;
    expect((await bindingStore(partShared)).pendingRecall).toEqual(pending.pendingRecall);
    expect((await svc.reconcilePendingSharedRecall(partShared)).ok).toBe(true);
    busyPartitions.add(partShared);
    expect(await svc.runWorkbenchCommand(batch)).toMatchObject({ ok: false });
    expect(busyPartitions.has(partShared)).toBe(true);
    busyPartitions.delete(partShared);
    await bindingStore(partShared, pending);
    reconcileResult = { ok: true, recall: { mutationId: batch.mutationId, recallRev: 5, superseded: true } };
    expect(await svc.runWorkbenchCommand(batch)).toMatchObject({ ok: true, imported: 0, superseded: true });
    storageUnavailable = true;
    expect(await svc.runWorkbenchCommand(batch)).toMatchObject({ ok: false });
    storageUnavailable = false;
    expect((await bindingStore(partShared)).pendingRecall).toBeUndefined();
    expect(writes).toEqual(['update', 'import']);
    passiveGrant = false;
    expect(await svc.readPassivePermission(7, 'alice')).toBeNull();
    passiveGrant = true;
    sharedEpoch = 3;
    expect(await svc.readPassivePermission(7, 'alice')).toBeNull();
    sharedEpoch = 2;
    expect(await svc.readPassivePermission(7, 'alice')).toBe('99001');
    expect(await svc.ingestPassiveTimeline(7, [
      makeArchivePost({ authorHandle: 'alice', authorAccountId: '99001', source: 'web_passive' }),
    ])).toEqual({ ok: true, accepted: 1 });
    expect(writes).toEqual(['update', 'import', 'import']);
    expect((await bindingStore(partShared)).pendingRecall).toBeUndefined();
    expect(localRecallCalls).toBe(0);
  });

  it('validates passive web timeline strictly against live tab viewer, bound ownerAccountId, passive switch, and excerpt non-downgrade', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partMori = 'part_01mori';
    await extIdb.ensurePartition({
      partitionId: partMori,
      displayHandle: 'mori',
      stableAccountId: '88001',
      nowMs: 100,
    });

    let liveTabViewer: string | null = 'mori';
    let liveOwner: string | null = '88001';
    let identityProbes = 0;
    let changed = 0;
    let responsePatch: Partial<Extract<RecallReply, { ok: true }>> = {};
    const svc = createExtensionRecallService({
      bindingStore: createTestBindingStore(),
      listLocalPartitions: () => extIdb.listPartitions(),
      getLocalLedger: id => extIdb.getAuthorityState(id),
      onStateMutated: () => { changed++; },
      runLocalRecall: async (req, ctx) => {
        const reply = await runIdbRecall(backend, req, ctx);
        return req.op === 'import' && reply.ok ? { ...reply, ...responsePatch } : reply;
      },
      runSharedRecall: async () => ({ ok: false, error: 'UNEXPECTED' }),
      inspectPairingAccess: async () => ({
        paired: false,
        reachable: false,
        recallSupported: false,
        canRead: false,
        canImport: false,
        hasManageSettings: false,
        recallManagementGranted: false,
        authRev: 0,
      }),
      requestPairingRecallGrant: async () => ({ ok: false, code: 'UNPAIRED', error: 'unpaired' }),
      reconcileSharedRecallMutation: async () => ({ ok: true, recall: null }),
      hasNotificationPermission: async () => false,
      queryTabViewer: async () => liveTabViewer,
      verifyOwner: async (viewer, tabId) => {
        identityProbes++;
        return viewer === liveTabViewer && tabId === 7 ? liveOwner : null;
      },
      now: () => Date.UTC(2026, 11, 31, 9, 0, 0),
      timeZone: () => 'Asia/Shanghai',
    });

    // Seed full archive post 1001 so ownerAccountId 88001 is bound
    await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 1,
      op: 'import',
      ownerAccountId: '88001',
      confirmOwner: true,
      posts: [makeArchivePost({ postId: '1001', text: '这是一段完整的官方导出长文内容，绝不可被折叠短节选降级覆盖。', isExcerpt: false })],
    });

    expect(await svc.readPassivePermission(7, 'mori')).toBe('88001');
    expect(await svc.readPassivePermission(7, 'bob')).toBeNull();
    expect(await svc.readPassivePermission(8, 'mori')).toBeNull();
    liveOwner = null;
    expect(await svc.readPassivePermission(7, 'mori')).toBeNull();
    liveOwner = '88002';
    expect(await svc.readPassivePermission(7, 'mori')).toBeNull();
    // Reused handle after a grant cannot import into the original owner's partition.
    expect((await svc.ingestPassiveTimeline(7, [
      makeArchivePost({ postId: '2010', source: 'web_passive' }),
    ])).accepted).toBe(0);
    liveOwner = '88001';

    // 1. Spoofed handle or mismatched authorAccountId or repost/reply-to-other are dropped, while verified self-original + self-thread + excerpt on 1001 are processed
    const ingestRes = await svc.ingestPassiveTimeline(7, [
      // Valid new self-original (with untrusted placeholder partitionId that SW must rewrite)
      makeArchivePost({
        partitionId: 'part_web_passive_untrusted',
        postId: '2001',
        authorHandle: 'mori',
        authorAccountId: '88001',
        publishedDate: '2024-12-31',
        publishedMonth: '2024-12',
        text: '网页新收录本人原帖',
        source: 'web_passive',
      }),
      // Valid self-thread child replying to 2001 in same batch
      makeArchivePost({
        partitionId: 'part_web_passive_untrusted',
        postId: '2002',
        authorHandle: 'mori',
        authorAccountId: '88001',
        publishedDate: '2024-12-31',
        publishedMonth: '2024-12',
        text: '本人连续自串推第二条',
        isReply: true,
        inReplyToPostId: '2001',
        inReplyToAccountId: '88001',
        source: 'web_passive',
      }),
      // Foreign authorAccountId pretending to have handle 'mori' -> MUST BE DROPPED
      makeArchivePost({
        partitionId: 'part_web_passive_untrusted',
        postId: '9991',
        authorHandle: 'mori',
        authorAccountId: '77777',
        publishedDate: '2024-12-31',
        publishedMonth: '2024-12',
        text: '冒充账号 ID 的伪造帖',
        source: 'web_passive',
      }),
      // Pure repost -> MUST BE DROPPED
      makeArchivePost({
        partitionId: 'part_web_passive_untrusted',
        postId: '9992',
        authorHandle: 'mori',
        authorAccountId: '88001',
        publishedDate: '2024-12-31',
        publishedMonth: '2024-12',
        text: '纯转发帖',
        isRepost: true,
        source: 'web_passive',
      }),
      // Reply to another user -> MUST BE DROPPED
      makeArchivePost({
        partitionId: 'part_web_passive_untrusted',
        postId: '9993',
        authorHandle: 'mori',
        authorAccountId: '88001',
        publishedDate: '2024-12-31',
        publishedMonth: '2024-12',
        text: '回复他人评论',
        isReply: true,
        inReplyToPostId: '5555',
        inReplyToAccountId: '66666',
        source: 'web_passive',
      }),
      // Short excerpt of existing full post 1001 -> MUST NOT downgrade existing full archive text!
      makeArchivePost({
        partitionId: 'part_web_passive_untrusted',
        postId: '1001',
        authorHandle: 'mori',
        authorAccountId: '88001',
        text: '短节选…',
        isExcerpt: true,
        source: 'web_passive',
      }),
    ]);
    expect(ingestRes).toEqual({ ok: true, accepted: 3 });
    // An already saved post is an acknowledged no-op even if a prior response was lost.
    const retry = makeArchivePost({
      postId: '2001', publishedDate: '2024-12-31', publishedMonth: '2024-12',
      text: '网页新收录本人原帖', source: 'web_passive',
    });
    const changedBeforeRetry = changed;
    expect(await svc.ingestPassiveTimeline(7, [retry])).toEqual({ ok: true, accepted: 1 });
    expect(changed).toBe(changedBeforeRetry);
    for (responsePatch of [
      { accepted: 2 }, { accepted: 0.5 }, { imported: 1, accepted: 0 }, { superseded: true },
      { partitionId: 'part_other' }, { authorityEpoch: 2 }, { querySeq: 2 },
    ]) {
      expect(await svc.ingestPassiveTimeline(7, [retry])).toEqual({ ok: false, accepted: 0 });
    }
    responsePatch = {};
    expect(changed).toBe(changedBeforeRetry);

    const list = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 2,
      op: 'list',
    });
    expect(list.ok).toBe(true);
    if (list.ok) {
      expect(list.items.map(i => i.postId)).toEqual(['1001', '2001', '2002']);
      const post1001 = list.items.find(i => i.postId === '1001')!;
      expect(post1001.text).toBe('这是一段完整的官方导出长文内容，绝不可被折叠短节选降级覆盖。');
      expect(post1001.isExcerpt).toBe(false);
      expect(post1001.source).toBe('official_archive');
      const post2001 = list.items.find(i => i.postId === '2001')!;
      expect(post2001.partitionId).toBe(partMori);
      expect(post2001.source).toBe('web_passive');
    }

    // 2. Disabling passive collection stops new passive writes while keeping existing posts readable
    const summaryBeforeDisable = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 3,
      op: 'summary',
    });
    const rev = summaryBeforeDisable.ok ? summaryBeforeDisable.recallRev : 0;
    const disabledPassive = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 4,
      op: 'update',
      action: 'disablePassive',
      expectedRev: rev,
      mutationId: 'mut_disable_passive',
    });
    expect(disabledPassive.ok).toBe(true);

    const probesBefore = identityProbes;
    expect(await svc.readPassivePermission(7, 'mori')).toBeNull();
    expect(identityProbes).toBe(probesBefore);
    const skippedWhileDisabled = await svc.ingestPassiveTimeline(7, [
      makeArchivePost({
        partitionId: 'part_web_passive_untrusted',
        postId: '3001',
        authorHandle: 'mori',
        authorAccountId: '88001',
        publishedDate: '2023-12-31',
        publishedMonth: '2023-12',
        text: '关闭被动采集后的新帖不入库',
        source: 'web_passive',
      }),
    ]);
    expect(skippedWhileDisabled).toEqual({ ok: true, accepted: 0 });

    // 3. Tab account mismatch (content claims mori while tab is logged in as bob) is rejected with 0 writes
    liveTabViewer = 'bob';
    const mismatchedViewer = await svc.ingestPassiveTimeline(7, [
      makeArchivePost({
        partitionId: 'part_web_passive_untrusted',
        postId: '3002',
        authorHandle: 'mori',
        authorAccountId: '88001',
        publishedDate: '2023-12-31',
        publishedMonth: '2023-12',
        text: '切号后的迟到消息',
        source: 'web_passive',
      }),
    ]);
    expect(mismatchedViewer.accepted).toBe(0);

    const listAfter = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 5,
      op: 'list',
    });
    expect(listAfter.ok && listAfter.items.map(i => i.postId)).toEqual(['1001', '2001', '2002']);
  });

  it('enforces closed formal delivery release gate (canNotify=false, schedule rejected) while keeping Phase 4 manual recall & passive import active', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partMori = 'part_01mori';
    await extIdb.ensurePartition({
      partitionId: partMori,
      displayHandle: 'mori',
      stableAccountId: '88001',
      nowMs: 100,
    });

    const svc = createExtensionRecallService({
      bindingStore: createTestBindingStore(),
      listLocalPartitions: () => extIdb.listPartitions(),
      getLocalLedger: id => extIdb.getAuthorityState(id),
      runLocalRecall: (req, ctx) => runIdbRecall(backend, req, ctx),
      runSharedRecall: async () => ({ ok: false, error: 'UNEXPECTED' }),
      inspectPairingAccess: async () => ({
        paired: false,
        reachable: false,
        recallSupported: false,
        canRead: false,
        canImport: false,
        hasManageSettings: false,
        recallManagementGranted: false,
        authRev: 0,
      }),
      requestPairingRecallGrant: async () => ({ ok: false, code: 'UNPAIRED', error: 'unpaired' }),
      reconcileSharedRecallMutation: async () => ({ ok: true, recall: null }),
      hasNotificationPermission: async () => true,
      isDeliveryReleaseEnabled: () => false,
      queryTabViewer: async () => 'mori',
      verifyOwner: async () => '88001',
      now: () => Date.UTC(2026, 11, 31, 9, 0, 0),
      timeZone: () => 'Asia/Shanghai',
    });

    const parts = await svc.listPartitions();
    expect(parts[0]?.canNotify).toBe(false);
    expect(parts[0]?.canManage).toBe(true);
    expect(parts[0]?.canImport).toBe(true);

    // Formal schedule & plan ops fail closed and never report enabled: true
    const blockedSchedule = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 1,
      op: 'schedule',
      enabled: true,
      time: '09:00',
      planVersion: 0,
    });
    expect(blockedSchedule).toMatchObject({ ok: false, error: 'FORBIDDEN' });

    const blockedPlan = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 2,
      op: 'plan',
    });
    expect(blockedPlan).toMatchObject({ ok: false, error: 'FORBIDDEN' });

    // Phase 4 manual import, summary, list, and hide still work 100%
    const imp = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 3,
      op: 'import',
      ownerAccountId: '88001',
      confirmOwner: true,
      posts: [makeArchivePost()],
    });
    expect(imp.ok).toBe(true);
    const list = await svc.runWorkbenchCommand({
      partitionId: partMori,
      authorityEpoch: 1,
      querySeq: 4,
      op: 'list',
    });
    expect(list.ok && list.items).toHaveLength(1);
  });

  it('populates pairing grant UI hints for legacy vs 5-capability pairings without waking Native Host on unpaired EXT_IDB partitions', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);

    const partUnpairedExt = 'part_unpaired_ext';
    const partLegacyExt = 'part_legacy_ext';
    const partFiveCapExt = 'part_fivecap_ext';
    const partLegacyShared = 'part_legacy_shared';
    const partFiveCapShared = 'part_fivecap_shared';

    await extIdb.ensurePartition({ partitionId: partUnpairedExt, displayHandle: 'mori', nowMs: 10 });
    await extIdb.ensurePartition({ partitionId: partLegacyExt, displayHandle: 'alice', nowMs: 20 });
    await extIdb.ensurePartition({ partitionId: partFiveCapExt, displayHandle: 'bob', nowMs: 30 });
    await extIdb.ensurePartition({ partitionId: partLegacyShared, displayHandle: 'example', nowMs: 40 });
    await extIdb.freezeForForwardMigration({ partitionId: partLegacyShared, migrationId: 'm_leg', nowMs: 45 });
    await extIdb.confirmForwardMigrationCommitted({
      partitionId: partLegacyShared,
      migrationId: 'm_leg',
      newAuthorityEpoch: 2,
      nowMs: 50,
    });
    await extIdb.ensurePartition({ partitionId: partFiveCapShared, displayHandle: 'mori', nowMs: 60 });
    await extIdb.freezeForForwardMigration({ partitionId: partFiveCapShared, migrationId: 'm_five', nowMs: 65 });
    await extIdb.confirmForwardMigrationCommitted({
      partitionId: partFiveCapShared,
      migrationId: 'm_five',
      newAuthorityEpoch: 2,
      nowMs: 70,
    });

    const inspectedIds: string[] = [];
    const pairedSet = new Set([partLegacyExt, partFiveCapExt, partLegacyShared, partFiveCapShared]);

    const svc = createExtensionRecallService({
      bindingStore: createTestBindingStore(),
      listLocalPartitions: () => extIdb.listPartitions(),
      getLocalLedger: id => extIdb.getAuthorityState(id),
      hasLocalPairing: async id => pairedSet.has(id),
      runLocalRecall: (req, ctx) => runIdbRecall(backend, req, ctx),
      runSharedRecall: async () => ({ ok: false, error: 'UNUSED' }),
      inspectPairingAccess: async id => {
        inspectedIds.push(id);
        const isLegacy = id === partLegacyExt || id === partLegacyShared;
        return {
          paired: true,
          reachable: true,
          recallSupported: true,
          canRead: true,
          canImport: true,
          hasManageSettings: !isLegacy,
          recallManagementGranted: false,
          authRev: 1,
          remoteAuthorityEpoch: id.includes('shared') ? 2 : 1,
        };
      },
      requestPairingRecallGrant: async () => ({ ok: false, code: 'FORBIDDEN', error: 'denied' }),
      reconcileSharedRecallMutation: async () => ({ ok: true, recall: null }),
      hasNotificationPermission: async () => false,
      isDeliveryReleaseEnabled: () => false,
      queryTabViewer: async () => null,
      verifyOwner: async () => null,
      now: () => Date.UTC(2026, 11, 31, 9, 0, 0),
      timeZone: () => 'Asia/Shanghai',
    });

    const parts = await svc.listPartitions();
    const byId = new Map(parts.map(p => [p.partitionId, p]));

    // 1. Unpaired EXT_IDB NEVER calls inspectPairingAccess (zero Native Host wake-up)
    expect(inspectedIds).not.toContain(partUnpairedExt);
    expect(byId.get(partUnpairedExt)).toEqual({
      partitionId: partUnpairedExt,
      authorityEpoch: 1,
      displayHandle: 'mori',
      stableAccountId: null,
      mode: 'EXT_IDB',
      canManage: true,
      canImport: true,
      canNotify: false,
    });

    // 2. Legacy 4-cap pairing on EXT_IDB marks hasManageSettings=false & canRequestRecallGrant=false
    expect(byId.get(partLegacyExt)).toMatchObject({
      mode: 'EXT_IDB',
      canManage: true,
      canNotify: false,
      paired: true,
      hasManageSettings: false,
      recallManagementGranted: false,
      canRequestRecallGrant: false,
    });

    // 3. New 5-cap pairing on EXT_IDB marks hasManageSettings=true & canRequestRecallGrant=true
    expect(byId.get(partFiveCapExt)).toMatchObject({
      mode: 'EXT_IDB',
      canManage: true,
      canNotify: false,
      paired: true,
      hasManageSettings: true,
      recallManagementGranted: false,
      canRequestRecallGrant: true,
    });

    // 4. Legacy 4-cap pairing on SHARED_SQLITE stays read-only with hasManageSettings=false & canRequestRecallGrant=false
    expect(byId.get(partLegacyShared)).toMatchObject({
      mode: 'SHARED_SQLITE',
      canManage: false,
      canNotify: false,
      paired: true,
      hasManageSettings: false,
      recallManagementGranted: false,
      canRequestRecallGrant: false,
    });

    // 5. New 5-cap pairing on SHARED_SQLITE stays read-only until sub-scope granted, with canRequestRecallGrant=true
    expect(byId.get(partFiveCapShared)).toMatchObject({
      mode: 'SHARED_SQLITE',
      canManage: false,
      canNotify: false,
      paired: true,
      hasManageSettings: true,
      recallManagementGranted: false,
      canRequestRecallGrant: true,
    });
  });

  it('prevents IDB_READONLY_MUTATION on Native IDB plan queries after silent permission revocation and surfaces AC-F05-16 unconfirmed delivery state until seen', async () => {
    const idbHarness = installIdbHarness();
    try {
      const backend = createIndexedDbExtensionBackend('xh_recall_service_native_idb_test');
      const extIdb = createExtensionIdbProvider(backend);
      const partMori = 'part_01mori';
      await extIdb.ensurePartition({
        partitionId: partMori,
        displayHandle: 'mori',
        stableAccountId: '88001',
        nowMs: 100,
      });

      let nowMs = Date.UTC(2026, 11, 31, 0, 30, 0); // 08:30 Asia/Shanghai
      const tz = 'Asia/Shanghai';
      let notificationPerm = true;

      const svc = createExtensionRecallService({
        bindingStore: createTestBindingStore(),
        listLocalPartitions: () => extIdb.listPartitions(),
        getLocalLedger: id => extIdb.getAuthorityState(id),
        runLocalRecall: (req, ctx) => runIdbRecall(backend, req, ctx),
        getLocalRecallHost: () => getIdbRecallHost(backend),
        runSharedRecall: async () => ({ ok: false, error: 'UNEXPECTED' }),
        inspectPairingAccess: async () => ({
          paired: false,
          reachable: false,
          recallSupported: false,
          canRead: false,
          canImport: false,
          hasManageSettings: false,
          recallManagementGranted: false,
          authRev: 0,
        }),
        requestPairingRecallGrant: async () => ({ ok: false, code: 'UNPAIRED', error: 'unpaired' }),
        reconcileSharedRecallMutation: async () => ({ ok: true, recall: null }),
        hasNotificationPermission: async () => notificationPerm,
        isDeliveryReleaseEnabled: () => true,
        queryTabViewer: async () => 'mori',
        verifyOwner: async () => '88001',
        now: () => nowMs,
        timeZone: () => tz,
      });

      await svc.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 1,
        op: 'import',
        ownerAccountId: '88001',
        confirmOwner: true,
        posts: [makeArchivePost()],
      });

      const sched = await svc.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 2,
        op: 'schedule',
        enabled: true,
        time: '09:00',
        planVersion: 0,
      });
      expect(sched.ok).toBe(true);

      // 1. Simulate silent OS notification revocation (`notificationPerm = false`) and query `op: 'plan'` on Native IDB:
      //    Must NOT fail with `IDB_READONLY_MUTATION` and must durably retire `recallHost.enabled = false` in Native IDB!
      notificationPerm = false;
      const revokedPlan = await svc.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 3,
        op: 'plan',
      });
      expect(revokedPlan.ok).toBe(true);
      if (revokedPlan.ok) {
        expect(revokedPlan.plan?.enabled).toBe(false);
      }
      expect((await getIdbRecallHost(backend))?.enabled).toBe(false);

      // Re-granting OS permission later (e.g. for F06) MUST NOT resurrect the retired F05 schedule!
      notificationPerm = true;
      const afterRegrantPlan = await svc.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 4,
        op: 'plan',
      });
      expect(afterRegrantPlan.ok && afterRegrantPlan.plan?.enabled).toBe(false);

      // 2. Re-enable schedule, then simulate SW crash after `tick` occupies quota (`delivering`) before `settle` (`AC-F05-16`)
      const currentPlanVer = afterRegrantPlan.ok ? (afterRegrantPlan.plan?.version ?? 2) : 2;
      const resched = await svc.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 5,
        op: 'schedule',
        enabled: true,
        time: '09:00',
        planVersion: currentPlanVer,
      });
      expect(resched.ok).toBe(true);

      nowMs = Date.UTC(2026, 11, 31, 1, 0, 5); // 09:00:05 Asia/Shanghai
      const tickOnly = await runIdbRecall(
        backend,
        { partitionId: partMori, authorityEpoch: 1, querySeq: 6, op: 'tick' },
        {
          nowMs,
          timeZone: tz,
          canManage: true,
          canImport: true,
          canNotify: true,
          permissionGranted: true,
          actorId: 'ext-scheduler',
          authRev: 1,
          token: 'rcn_crash_in_flight',
        },
      );
      expect(tickOnly.ok && tickOnly.notifyToken).toBe('rcn_crash_in_flight');

      // Querying `op: 'plan'` in workbench exposes `deliveryState: 'delivering'` & `deliveryUnconfirmed: true`
      const unconfirmedPlanReply = await svc.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 7,
        op: 'plan',
      });
      expect(unconfirmedPlanReply.ok).toBe(true);
      if (unconfirmedPlanReply.ok) {
        const planItem = unconfirmedPlanReply.plan as ExtensionRecallPlanItem | undefined;
        expect(planItem?.deliveryState).toBe('delivering');
        expect(planItem?.deliveryUnconfirmed).toBe(true);
        expect(planItem?.unconfirmed).toBe(true);
      }

      // User manually views recall list in workbench (`action: 'seen'`) -> drains in-flight delivery token & clears unconfirmed banner
      const currentRev = unconfirmedPlanReply.ok ? unconfirmedPlanReply.recallRev : 0;
      const seenReply = await svc.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 8,
        op: 'update',
        action: 'seen',
        localDate: '2026-12-31',
        expectedRev: currentRev,
        mutationId: 'mut_seen_after_crash',
      });
      expect(seenReply.ok).toBe(true);

      const clearedPlanReply = await svc.runWorkbenchCommand({
        partitionId: partMori,
        authorityEpoch: 1,
        querySeq: 9,
        op: 'plan',
      });
      expect(clearedPlanReply.ok).toBe(true);
      if (clearedPlanReply.ok) {
        const planItem = clearedPlanReply.plan as ExtensionRecallPlanItem | undefined;
        expect(planItem?.deliveryUnconfirmed).toBeUndefined();
        expect(planItem?.deliveryState).toBeUndefined();
      }
    } finally {
      idbHarness.uninstall();
    }
  });
});
