import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHUNK_BYTES,
  createDefaultRecallState,
  RECALL_DELIVERY_OPS,
  type AuthRequestToken,
  type PartitionMigrationBundle,
} from '@xh/contracts';
import { canonicalizeMigrationBundle } from '@xh/domain';
import { LocalCoreService, type RecallGrantProposal } from '@xh/data-service';
import { dispatchSocketRpc } from '../../server/dispatcher';

const WORKER_SCRIPT_PATH = resolve('apps/desktop/dist/core-sqlite-worker.cjs');

describe('LocalCoreService and Socket RPC F05 recall integration', () => {
  const cleanupDirs: string[] = [];
  const activeServices: LocalCoreService[] = [];

  afterEach(async () => {
    for (const svc of activeServices.splice(0)) {
      await svc.stop().catch(() => {});
    }
    for (const dir of cleanupDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('persists LocalCoreService recall, listRecallPartitions, and host state across full Worker restarts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-core-recall-svc-'));
    cleanupDirs.push(dir);
    let clockNow = Date.UTC(2026, 11, 31, 8, 0, 0);

    const onDataChanged = vi.fn();
    const svc1 = new LocalCoreService({
      onDataChanged,
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      clock: () => clockNow,
      timeZone: () => 'UTC',
    });
    await svc1.start();
    activeServices.push(svc1);

    await svc1.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      nowMs: clockNow,
    });
    await svc1.ensurePartition({
      partitionId: 'part_02ext',
      displayHandle: 'alice',
      stableAccountId: 'acct_alice_202',
      mode: 'EXT_IDB',
      authorityEpoch: 1,
      nowMs: clockNow,
    });

    const parts = await svc1.listRecallPartitions();
    expect(parts).toEqual([
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        displayHandle: 'mori',
        stableAccountId: 'acct_mori_101',
        mode: 'SHARED_SQLITE',
        canManage: true,
        canImport: true,
        canNotify: true,
      },
      {
        partitionId: 'part_02ext',
        authorityEpoch: 1,
        displayHandle: 'alice',
        stableAccountId: 'acct_alice_202',
        mode: 'EXT_IDB',
        canManage: false,
        canImport: false,
        canNotify: false,
      },
    ]);

    const ctx = {
      nowMs: clockNow,
      timeZone: 'UTC',
      canManage: true,
      canImport: true,
      canNotify: true,
      permissionGranted: true,
      actorId: 'desktop',
      authRev: 1,
    };

    const plan0 = await svc1.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 1, op: 'plan' },
      ctx,
    );
    expect(plan0.ok).toBe(true);
    onDataChanged.mockClear();
    const scheduled = await svc1.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 2,
        op: 'schedule',
        enabled: true,
        time: '09:15',
        planVersion: plan0.ok ? (plan0.plan?.version ?? 0) : 0,
      },
      ctx,
    );

    expect(scheduled.ok).toBe(true);
    const tick = await svc1.recall({
      partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 3, op: 'tick', token: 'tick_test_123456',
    }, ctx);
    expect(tick.ok).toBe(true);
    // A scheduler echo would retrigger notifyAuthorityChanged and another tick.
    expect(onDataChanged).not.toHaveBeenCalled();

    await svc1.stop();
    activeServices.pop();

    // Restart a fresh LocalCoreService on the same `userDataDir` -> host schedule persists!
    clockNow += 60_000;
    const svc2 = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      clock: () => clockNow,
      timeZone: () => 'UTC',
    });
    await svc2.start();
    activeServices.push(svc2);

    expect(await svc2.getRecallHost()).toMatchObject({
      planPartitionId: 'part_01mori',
      planEpoch: 2,
      enabled: true,
      time: '09:15',
    });
  });

  it('enforces per-op socket auth, blocks delivery ops, confirms pairing.grantRecall on desktop, invalidates old tokens, and reconciles mutations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-core-recall-auth-'));
    cleanupDirs.push(dir);
    const nowMs = Date.UTC(2026, 11, 31, 10, 0, 0);

    let approveGrantDecision = false;
    const receivedProposals: RecallGrantProposal[] = [];
    const approveRecallGrant = vi.fn(async (proposal: RecallGrantProposal) => {
      receivedProposals.push(proposal);
      return approveGrantDecision;
    });

    const svc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      clock: () => nowMs,
      timeZone: () => 'UTC',
      approvePairing: async () => true,
      approveRecallGrant,
    });
    await svc.start();
    activeServices.push(svc);

    await svc.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      nowMs,
    });

    // Control group (`QUALITY-AND-RELEASE.md §5.1`):
    // Profile A: full capabilities (`read_search`, `manage_settings`, `import_delete`), bumped to high `authRev = 5`, WITHOUT `recallManagementGranted`
    // Profile B: `authRev = 1`, WITH `recallManagementGranted: true`
    const pairA = await svc.pairProfile({
      profileLabel: 'Legacy High AuthRev Profile',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_101',
      requestedPartitionId: 'part_01mori',
      explicitConfirmPartitionId: 'part_01mori',
      confirmedMode: 'SHARED_SQLITE',
      capabilities: ['read_search', 'manage_settings', 'import_delete'],
      nowMs,
    });
    const pairB = await svc.pairProfile({
      profileLabel: 'Granted Low AuthRev Profile',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_101',
      requestedPartitionId: 'part_01mori',
      explicitConfirmPartitionId: 'part_01mori',
      confirmedMode: 'SHARED_SQLITE',
      capabilities: ['read_search', 'manage_settings', 'import_delete'],
      recallManagementGranted: true,
      nowMs,
    });
    const pairReadOnly = await svc.pairProfile({
      profileLabel: 'ReadOnly Profile',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_101',
      requestedPartitionId: 'part_01mori',
      explicitConfirmPartitionId: 'part_01mori',
      confirmedMode: 'SHARED_SQLITE',
      capabilities: ['read_search'],
      nowMs,
    });
    expect(pairA.ok && pairB.ok && pairReadOnly.ok).toBe(true);
    if (!pairA.ok || !pairB.ok || !pairReadOnly.ok) return;

    // Bump Profile A's `authRev` without granting recall (grant then revoke x2 -> authRev = 5, recallManagementGranted = false)
    await svc.grantRecallManagement(pairA.grant.pairingId);
    await svc.revokeRecallManagement(pairA.grant.pairingId);
    await svc.grantRecallManagement(pairA.grant.pairingId);
    const revokedA = await svc.revokeRecallManagement(pairA.grant.pairingId);
    expect(revokedA).toMatchObject({
      ok: true,
      grant: { authRev: 5, recallManagementGranted: false },
    });
    if (!revokedA.ok) return;

    const tokenA: AuthRequestToken = {
      pairingId: revokedA.grant.pairingId,
      partitionId: 'part_01mori',
      sessionEpoch: revokedA.grant.sessionEpoch,
      authRev: 5,
    };
    const tokenB: AuthRequestToken = {
      pairingId: pairB.grant.pairingId,
      partitionId: 'part_01mori',
      sessionEpoch: pairB.grant.sessionEpoch,
      authRev: 1,
    };
    const tokenRO: AuthRequestToken = {
      pairingId: pairReadOnly.grant.pairingId,
      partitionId: 'part_01mori',
      sessionEpoch: pairReadOnly.grant.sessionEpoch,
      authRev: 1,
    };

    // 1. Profile A CAN import (holds `read_search` + `import_delete`) and read `summary`/`list`,
    //    even without `recallManagementGranted`
    const remoteRefresh = vi.spyOn(svc, 'notifyChange');
    const impRes = await dispatchSocketRpc(svc, {
      reqId: 'r_imp',
      op: 'store.recall',
      auth: tokenA,
      payload: {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 1,
        op: 'import',
        ownerAccountId: 'acct_mori_101',
        posts: [
          {
            partitionId: 'part_01mori',
            postId: 'p_2025',
            authorHandle: 'mori',
            authorName: 'Mori',
            authorAccountId: 'acct_mori_101',
            publishedDate: '2025-12-31',
            publishedMonth: '2025-12',
            publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
            text: 'Socket imported memory',
            isExcerpt: false,
            externalLinks: [],
            source: 'official_archive',
            updatedAtMs: nowMs,
          },
        ],
      },
    });
    expect(impRes).toMatchObject({ ok: true, data: { ok: true, totalCount: 1 } });

    expect(remoteRefresh).toHaveBeenCalledTimes(1);
    remoteRefresh.mockClear();

    // ReadOnly profile CANNOT import
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'r_ro_imp',
        op: 'store.recall',
        auth: tokenRO,
        payload: {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 1,
          op: 'import',
          posts: [],
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 2. Profile A (high authRev=5, recallManagementGranted=false) CANNOT call `hidden` or `update`!
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'r_a_hidden',
        op: 'store.recall',
        auth: tokenA,
        payload: { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 2, op: 'hidden' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'r_a_seen',
        op: 'store.recall',
        auth: tokenA,
        payload: {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 3,
          op: 'update',
          action: 'seen',
          localDate: '2026-12-31',
          expectedRev: 1,
          mutationId: 'm_denied_a',
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 3. Profile B (low authRev=1, recallManagementGranted=true) CAN update & view hidden,
    //    while ALL host-local delivery ops are STILL strictly FORBIDDEN over socket!
    for (const deliveryOp of RECALL_DELIVERY_OPS) {
      expect(
        await dispatchSocketRpc(svc, {
          reqId: `r_b_${deliveryOp}`,
          op: 'store.recall',
          auth: tokenB,
          payload: {
            partitionId: 'part_01mori',
            authorityEpoch: 2,
            querySeq: 4,
            op: deliveryOp,
          },
        }),
      ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    }

    expect(remoteRefresh).not.toHaveBeenCalled();
    const bHide = await dispatchSocketRpc(svc, {
      reqId: 'r_b_hide',
      op: 'store.recall',
      auth: tokenB,
      payload: {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 5,
        op: 'update',
        action: 'hidePost',
        postId: 'p_2025',
        expectedRev: 1,
        mutationId: 'm_b_hide_1',
      },
    });
    expect(remoteRefresh).toHaveBeenCalledTimes(1);
    expect(bHide).toMatchObject({ ok: true, data: { ok: true, recallRev: 2, totalCount: 0 } });

    // `core.getAuthorityState` redacts `ledger.recall` details for Profile A while reporting `hasRecallState: true`
    const stateForA = await dispatchSocketRpc(svc, {
      reqId: 'r_state_a',
      op: 'core.getAuthorityState',
      auth: tokenA,
      payload: { partitionId: 'part_01mori' },
    });
    expect(stateForA).toMatchObject({
      ok: true,
      data: {
        recallSupported: true,
        hasRecallState: true,
        grant: { recallManagementGranted: false, authRev: 5 },
      },
    });
    expect(
      (stateForA.data as { ledger: { recall?: unknown } }).ledger.recall,
    ).toBeUndefined();

    // `store.reconcileMutation` returns recall receipt ONLY to Profile B (`actorId` & `canManage`), NOT to Profile A!
    const reconcileA = await dispatchSocketRpc(svc, {
      reqId: 'r_rec_a',
      op: 'store.reconcileMutation',
      auth: tokenA,
      payload: { partitionId: 'part_01mori', mutationId: 'm_b_hide_1' },
    });
    expect(reconcileA).toMatchObject({ ok: true, data: { applied: null, recall: null } });

    const reconcileB = await dispatchSocketRpc(svc, {
      reqId: 'r_rec_b',
      op: 'store.reconcileMutation',
      auth: tokenB,
      payload: { partitionId: 'part_01mori', mutationId: 'm_b_hide_1' },
    });
    expect(reconcileB).toMatchObject({
      ok: true,
      data: {
        applied: null,
        recall: { mutationId: 'm_b_hide_1', recallRev: 2, superseded: false },
      },
    });

    // 4. `pairing.grantRecall`:
    // - ReadOnly profile (missing `manage_settings`) rejected WITHOUT triggering desktop dialog
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'g_ro',
        op: 'pairing.grantRecall',
        auth: tokenRO,
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(approveRecallGrant).not.toHaveBeenCalled();

    // - Desktop rejects Profile A -> remains read-only for recall management
    approveGrantDecision = false;
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'g_a_deny',
        op: 'pairing.grantRecall',
        auth: tokenA,
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(approveRecallGrant).toHaveBeenCalledTimes(1);

    // - Desktop approves Profile A -> increments `authRev` to 6, invalidates old `tokenA` (authRev=5)!
    approveGrantDecision = true;
    const grantedA = await dispatchSocketRpc(svc, {
      reqId: 'g_a_ok',
      op: 'pairing.grantRecall',
      auth: tokenA,
      payload: { partitionId: 'part_01mori' },
    });
    expect(grantedA).toMatchObject({
      ok: true,
      data: {
        ok: true,
        grant: { authRev: 6, recallManagementGranted: true },
        token: { pairingId: tokenA.pairingId, authRev: 6 },
      },
    });
    const newTokenA = (grantedA.data as { token: AuthRequestToken }).token;

    // Old tokenA (`authRev = 5`) is immediately rejected on normal RPCs!
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'r_old_tok',
        op: 'store.recall',
        auth: tokenA,
        payload: { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 6, op: 'summary' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Lost-receipt test: old `tokenA` CANNOT silently claim new credentials when desktop denies!
    approveGrantDecision = false;
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'g_reissue_deny',
        op: 'pairing.grantRecall',
        auth: tokenA,
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(receivedProposals.at(-1)?.isReissue).toBe(true);

    // New `newTokenA` (`authRev = 6`) CAN now read `hidden` and `showPost`!
    const showRes = await dispatchSocketRpc(svc, {
      reqId: 'r_a_show',
      op: 'store.recall',
      auth: newTokenA,
      payload: {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 7,
        op: 'update',
        action: 'showPost',
        postId: 'p_2025',
        expectedRev: 2,
        mutationId: 'm_a_show_1',
      },
    });
    expect(showRes).toMatchObject({ ok: true, data: { ok: true, recallRev: 3, totalCount: 1 } });

    // Even for privileged `newTokenA`, `core.getAuthorityState` and `core.pairProfile` MUST NEVER return raw `ledger.recall`!
    const stateForGrantedA = await dispatchSocketRpc(svc, {
      reqId: 'r_state_granted_a',
      op: 'core.getAuthorityState',
      auth: newTokenA,
      payload: { partitionId: 'part_01mori' },
    });
    expect(stateForGrantedA).toMatchObject({
      ok: true,
      data: {
        recallSupported: true,
        hasRecallState: true,
        grant: { recallManagementGranted: true, authRev: 6 },
      },
    });
    expect(
      (stateForGrantedA.data as { ledger: { recall?: unknown } }).ledger.recall,
    ).toBeUndefined();

    const freshPairRpc = await dispatchSocketRpc(svc, {
      reqId: 'r_pair_redact',
      op: 'core.pairProfile',
      payload: {
        profileLabel: 'Fresh Profile C',
        incomingHandle: '@mori',
        incomingStableAccountId: 'acct_mori_101',
        requestedPartitionId: 'part_01mori',
        capabilities: ['read_search', 'manage_settings', 'import_delete'],
      },
    });
    expect(freshPairRpc.ok).toBe(true);
    expect(
      (freshPairRpc.data as { ledger: { recall?: unknown } }).ledger.recall,
    ).toBeUndefined();
  });

  it('enforces authRev CAS when recall sub-permission is revoked while desktop confirmation dialog is open, and enforces single-writer lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-core-cas-lock-'));
    cleanupDirs.push(dir);
    const nowMs = Date.UTC(2026, 11, 31, 10, 0, 0);

    let resolveDialog!: (decision: boolean) => void;
    let dialogOpened!: () => void;
    const dialogOpenedPromise = new Promise<void>(r => {
      dialogOpened = r;
    });

    const svc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      clock: () => nowMs,
      timeZone: () => 'UTC',
      approvePairing: async () => true,
      approveRecallGrant: () => {
        dialogOpened();
        return new Promise<boolean>(resolve => {
          resolveDialog = resolve;
        });
      },
    });
    await svc.start();
    activeServices.push(svc);

    // Second LocalCoreService on the same `userDataDir` MUST fail immediately with `CORE_LOCK_CONFLICT`
    const contender = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
    });
    await expect(contender.start()).rejects.toThrow('CORE_LOCK_CONFLICT');

    // Pair with `recallManagementGranted: true` (`authRev = 1`), then simulate lost-receipt reissue (`authRev = 1`)
    // while Desktop concurrently revokes recall management (`authRev` becomes `2`) during the open dialog!
    const paired = await svc.pairProfile({
      profileLabel: 'CAS Race Profile',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_101',
      requestedPartitionId: 'part_01mori',
      capabilities: ['read_search', 'manage_settings', 'import_delete'],
      recallManagementGranted: true,
      nowMs,
    });
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;

    const initialToken: AuthRequestToken = {
      pairingId: paired.grant.pairingId,
      partitionId: 'part_01mori',
      sessionEpoch: paired.grant.sessionEpoch,
      authRev: 1,
    };

    const pendingGrantRpc = dispatchSocketRpc(svc, {
      reqId: 'g_cas_race',
      op: 'pairing.grantRecall',
      auth: initialToken,
      payload: { partitionId: 'part_01mori' },
    });
    await dialogOpenedPromise;

    // Concurrent second confirmation request while dialog is open -> BUSY
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'g_busy',
        op: 'pairing.grantRecall',
        auth: initialToken,
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({ ok: false, code: 'BUSY' });

    // Revoke recall sub-permission while dialog is still awaiting click -> bumps `authRev` from 1 to 2 and clears flag
    const revokedMidFlight = await svc.revokeRecallManagement(paired.grant.pairingId);
    expect(revokedMidFlight).toMatchObject({
      ok: true,
      grant: { authRev: 2, recallManagementGranted: false },
    });

    // Stale dialog resolves `true` -> Worker CAS (`expectedAuthRev = 1 !== 2`) MUST reject with `FORBIDDEN`!
    resolveDialog(true);
    expect(await pendingGrantRpc).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    const finalGrant = (await svc.listPairings()).find(g => g.pairingId === paired.grant.pairingId);
    expect(finalGrant?.recallManagementGranted).toBe(false);
    expect(finalGrant?.authRev).toBe(2);
  });

  it('blocks forward and reverse migrations carrying non-default recall state before freezing when pairing lacks recallManagementGranted, while allowing empty-recall migrations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-core-mig-auth-'));
    cleanupDirs.push(dir);
    const nowMs = Date.UTC(2026, 11, 31, 10, 0, 0);

    const svc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      clock: () => nowMs,
      timeZone: () => 'UTC',
      approvePairing: async () => true,
      approveRecallGrant: async () => true,
    });
    await svc.start();
    activeServices.push(svc);

    // Pair Profile without `recallManagementGranted` (still in `EXT_IDB` mode)
    const pair = await svc.pairProfile({
      profileLabel: 'Standard Profile',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_101',
      requestedPartitionId: 'part_01mori',
      capabilities: ['read_search', 'manage_settings', 'import_delete'],
      nowMs,
    });
    expect(pair.ok).toBe(true);
    if (!pair.ok) return;
    let auth: AuthRequestToken = {
      pairingId: pair.grant.pairingId,
      partitionId: 'part_01mori',
      sessionEpoch: pair.grant.sessionEpoch,
      authRev: pair.grant.authRev,
    };

    const sendMigrationBundle = async (bundle: PartitionMigrationBundle, token: AuthRequestToken) => {
      const sha256 = createHash('sha256')
        .update(canonicalizeMigrationBundle(bundle), 'utf8')
        .digest('hex');
      const raw = Buffer.from(JSON.stringify(bundle), 'utf8');
      const total = Math.max(1, Math.ceil(raw.length / CHUNK_BYTES));
      for (let index = 0; index < total; index += 1) {
        const slice = raw.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
        const digest = createHash('sha256').update(slice).digest('hex');
        const batchRes = await dispatchSocketRpc(svc, {
          reqId: `b_${bundle.migrationId}_${index}`,
          op: 'core.migrateBatch',
          auth: token,
          payload: {
            partitionId: bundle.partitionId,
            migrationId: bundle.migrationId,
            index,
            total,
            sha256,
            digest,
            data: slice.toString('base64'),
          },
        });
        if (!batchRes.ok) return batchRes;
      }
      return dispatchSocketRpc(svc, {
        reqId: `s_${bundle.migrationId}`,
        op: 'core.migrateStageForward',
        auth: token,
        payload: {
          partitionId: bundle.partitionId,
          migrationId: bundle.migrationId,
          sha256,
        },
      });
    };

    // 1. Incoming bundle WITH hidden posts -> rejected with `FORBIDDEN` and does NOT freeze Core ledger!
    const nonDefaultBundle: PartitionMigrationBundle = {
      partitionId: 'part_01mori',
      migrationId: 'mig_blocked_1',
      fromEpoch: 1,
      settings: {
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 1,
        footprintMutationRev: 0,
        recall: {
          ...createDefaultRecallState('acct_mori_101'),
          recallRev: 1,
          hiddenPostIds: ['p_secret'],
        },
      },
      bookmarks: [],
      footprints: [],
      timelines: [],
      reminders: [],
      tombstones: [],
    };
    expect(await sendMigrationBundle(nonDefaultBundle, auth)).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect((await svc.getAuthorityState('part_01mori'))?.migrationPhase).toBe('IDLE');

    // 2. Normal migration WITHOUT non-default recall state -> succeeds WITHOUT needing `recallManagementGranted`!
    const plainBundle: PartitionMigrationBundle = {
      ...nonDefaultBundle,
      migrationId: 'mig_plain_2',
      settings: {
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 1,
        footprintMutationRev: 0,
      },
    };
    expect(await sendMigrationBundle(plainBundle, auth)).toMatchObject({ ok: true });
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'c_plain_2',
        op: 'core.migrateCommitForward',
        auth,
        payload: { partitionId: 'part_01mori', migrationId: 'mig_plain_2' },
      }),
    ).toMatchObject({ ok: true });

    // 3. Desktop user mutes a date locally on Core (`hasRecallState === true`).
    //    Unprivileged Profile trying `core.reverseMigrateFreezeAndExport` is rejected BEFORE freezing (`IDLE`)!
    await svc.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 1,
        op: 'update',
        action: 'muteDate',
        monthDay: '12-31',
        expectedRev: 0,
        mutationId: 'm_desk_mute',
      },
      {
        nowMs,
        timeZone: 'UTC',
        canManage: true,
        canImport: true,
        canNotify: true,
        actorId: 'desktop',
        authRev: 1,
      },
    );
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rev_blocked',
        op: 'core.reverseMigrateFreezeAndExport',
        auth,
        payload: { partitionId: 'part_01mori', migrationId: 'rev_mig_1' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect((await svc.getAuthorityState('part_01mori'))?.migrationPhase).toBe('IDLE');

    // 4. After Desktop confirms `pairing.grantRecall`, reverse migration succeeds!
    const granted = await dispatchSocketRpc(svc, {
      reqId: 'grant_for_rev',
      op: 'pairing.grantRecall',
      auth,
      payload: { partitionId: 'part_01mori' },
    });
    expect(granted.ok).toBe(true);
    auth = (granted.data as { token: AuthRequestToken }).token;

    const revExport = await dispatchSocketRpc(svc, {
      reqId: 'rev_allowed',
      op: 'core.reverseMigrateFreezeAndExport',
      auth,
      payload: { partitionId: 'part_01mori', migrationId: 'rev_mig_2' },
    });
    expect(revExport).toMatchObject({ ok: true });
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rev_abort_clean',
        op: 'core.reverseMigrateAbort',
        auth,
        payload: { partitionId: 'part_01mori', migrationId: 'rev_mig_2' },
      }),
    ).toMatchObject({ ok: true });

    // 5. Socket RPC rejects conflicting `ownerAccountId` / `authorAccountId` on `store.recall(import)` and `core.migrateStageForward`
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'imp_conflict_acct',
        op: 'store.recall',
        auth,
        payload: {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 9,
          op: 'import',
          ownerAccountId: 'acct_impostor_999',
          posts: [],
        },
      }),
    ).toMatchObject({ ok: false, code: 'ACCOUNT_MISMATCH' });

    const conflictAcctBundle: PartitionMigrationBundle = {
      partitionId: 'part_01mori',
      migrationId: 'mig_acct_conflict',
      fromEpoch: 2,
      settings: {
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 1,
        footprintMutationRev: 0,
        recall: createDefaultRecallState('acct_impostor_999'),
      },
      bookmarks: [],
      footprints: [],
      timelines: [],
      reminders: [],
      tombstones: [],
    };
    expect(await sendMigrationBundle(conflictAcctBundle, auth)).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect((await svc.getAuthorityState('part_01mori'))?.migrationPhase).toBe('IDLE');
  });

  it('filters raw ledger.recall from getAuthorityState, pairProfile, listPartitions, and normal migration receipts, prevents silent escalation on pairings without manage_settings, and rejects old tokens after migration or auth changes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-core-redact-tokens-'));
    cleanupDirs.push(dir);
    let clockNow = Date.UTC(2026, 11, 31, 8, 0, 0);
    const approveRecallGrant = vi.fn(async () => true);

    let svc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      clock: () => clockNow,
      timeZone: () => 'UTC',
      approvePairing: async () => true,
      approveRecallGrant,
    });
    await svc.start();
    activeServices.push(svc);

    await svc.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      nowMs: clockNow,
    });

    // Seed recall posts (`p_2024`, `p_2025`), hide `p_secret_2025`, mute `06-15`, and deliver a Desktop notification token
    const deskCtx = {
      nowMs: clockNow,
      timeZone: 'UTC',
      canManage: true,
      canImport: true,
      canNotify: true,
      permissionGranted: true,
      actorId: 'desktop',
      authRev: 1,
    };
    await svc.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 1,
        op: 'import',
        ownerAccountId: 'acct_mori_101',
        confirmOwner: true,
        expectedRev: 0,
        mutationId: 'm_secret_imp_1',
        posts: [
          {
            partitionId: 'part_01mori',
            postId: 'p_2023_a',
            authorHandle: 'mori',
            authorName: 'Mori',
            publishedDate: '2023-12-31',
            publishedMonth: '2023-12',
            publishedAtMs: Date.UTC(2023, 11, 31, 6, 0, 0),
            text: 'Visible post A',
            isExcerpt: false,
            externalLinks: [],
            source: 'official_archive',
            updatedAtMs: clockNow,
            authorAccountId: 'acct_mori_101',
          },
          {
            partitionId: 'part_01mori',
            postId: 'p_2024_b',
            authorHandle: 'mori',
            authorName: 'Mori',
            publishedDate: '2024-12-31',
            publishedMonth: '2024-12',
            publishedAtMs: Date.UTC(2024, 11, 31, 7, 0, 0),
            text: 'Visible post B',
            isExcerpt: false,
            externalLinks: [],
            source: 'official_archive',
            updatedAtMs: clockNow,
            authorAccountId: 'acct_mori_101',
          },
          {
            partitionId: 'part_01mori',
            postId: 'p_secret_2025',
            authorHandle: 'mori',
            authorName: 'Mori',
            publishedDate: '2025-12-31',
            publishedMonth: '2025-12',
            publishedAtMs: Date.UTC(2025, 11, 31, 8, 0, 0),
            text: 'Hidden post C',
            isExcerpt: false,
            externalLinks: [],
            source: 'official_archive',
            updatedAtMs: clockNow,
            authorAccountId: 'acct_mori_101',
          },
        ],
      },
      deskCtx,
    );
    await svc.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 2,
        op: 'update',
        action: 'hidePost',
        postId: 'p_secret_2025',
        expectedRev: 1,
        mutationId: 'm_secret_hide_2025',
      },
      deskCtx,
    );
    await svc.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 3,
        op: 'update',
        action: 'muteDate',
        monthDay: '06-15',
        expectedRev: 2,
        mutationId: 'm_secret_mute_0615',
      },
      deskCtx,
    );

    const plan0 = await svc.recall(
      { partitionId: 'part_01mori', authorityEpoch: 2, querySeq: 4, op: 'plan' },
      deskCtx,
    );
    expect(plan0.ok).toBe(true);
    if (!plan0.ok) return;
    await svc.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 5,
        op: 'schedule',
        enabled: true,
        time: '09:00',
        planVersion: plan0.plan?.version ?? 0,
      },
      deskCtx,
    );
    clockNow = Date.UTC(2026, 11, 31, 9, 5, 0);
    const tickRes = await svc.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 6,
        op: 'tick',
        token: 'tok_pre_mig_notify',
      },
      { ...deskCtx, nowMs: clockNow, token: 'tok_pre_mig_notify' },
    );
    expect(tickRes).toMatchObject({ ok: true, notifyToken: 'tok_pre_mig_notify' });
    await svc.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 7,
        op: 'verify',
        token: 'tok_pre_mig_notify',
      },
      { ...deskCtx, nowMs: clockNow },
    );
    await svc.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 8,
        op: 'settle',
        token: 'tok_pre_mig_notify',
        outcome: 'accepted',
      },
      { ...deskCtx, nowMs: clockNow },
    );

    const assertNoRecallLeak = (label: string, value: unknown) => {
      const json = JSON.stringify(value);
      expect(json, `${label}: hidden postId leaked`).not.toContain('p_secret_2025');
      expect(json, `${label}: muted monthDay leaked`).not.toContain('06-15');
      expect(json, `${label}: mutation receipt leaked`).not.toContain('m_secret_hide_2025');
      expect(json, `${label}: mutation receipt leaked`).not.toContain('m_secret_mute_0615');
    };

    // 1. Node-local `getAuthorityState`, `listPartitions`, `ensurePartition`, `pairProfile` filter raw `ledger.recall`
    const nodeState = await svc.getAuthorityState('part_01mori');
    expect(nodeState?.recall).toBeUndefined();
    assertNoRecallLeak('svc.getAuthorityState', nodeState);

    const nodePartitions = await svc.listPartitions();
    expect(nodePartitions.every(p => p.recall === undefined)).toBe(true);
    assertNoRecallLeak('svc.listPartitions', nodePartitions);

    const nodeEnsured = await svc.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
    });
    expect(nodeEnsured.recall).toBeUndefined();
    assertNoRecallLeak('svc.ensurePartition', nodeEnsured);

    const nodePaired = await svc.pairProfile({
      profileLabel: 'Node Pair Profile',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_101',
      requestedPartitionId: 'part_01mori',
      capabilities: ['read_search', 'manage_settings', 'import_delete'],
      recallManagementGranted: true,
      nowMs: clockNow,
    });
    expect(nodePaired.ok).toBe(true);
    if (!nodePaired.ok) return;
    expect(nodePaired.ledger.recall).toBeUndefined();
    assertNoRecallLeak('svc.pairProfile', nodePaired);

    // 2. Legacy pairing without `manage_settings` (`core.pairProfile` default capabilities + spoofed `recallManagementGranted: true` in payload)
    //    MUST NEVER silently escalate to `manage_settings` or `recallManagementGranted: true`!
    const legacyPairRpc = await dispatchSocketRpc(svc, {
      reqId: 'pair_legacy_no_manage',
      op: 'core.pairProfile',
      payload: {
        profileLabel: 'Legacy Chrome Profile',
        incomingHandle: '@mori',
        incomingStableAccountId: 'acct_mori_101',
        requestedPartitionId: 'part_01mori',
        recallManagementGranted: true,
      },
    });
    expect(legacyPairRpc.ok).toBe(true);
    assertNoRecallLeak('core.pairProfile', legacyPairRpc);
    const legacyGrant = (
      legacyPairRpc.data as {
        grant: {
          pairingId: string;
          partitionId: string;
          sessionEpoch: number;
          authRev: number;
          capabilities: string[];
          recallManagementGranted?: boolean;
        };
        ledger: { recall?: unknown };
      }
    ).grant;
    expect(legacyGrant.capabilities).toEqual([
      'send_ref_card',
      'read_search',
      'write_bookmarks',
      'import_delete',
    ]);
    expect(legacyGrant.capabilities).not.toContain('manage_settings');
    expect(legacyGrant.recallManagementGranted).toBe(false);

    const legacyToken: AuthRequestToken = {
      pairingId: legacyGrant.pairingId,
      partitionId: legacyGrant.partitionId,
      sessionEpoch: legacyGrant.sessionEpoch,
      authRev: legacyGrant.authRev,
    };

    const legacyStateRpc = await dispatchSocketRpc(svc, {
      reqId: 'state_legacy',
      op: 'core.getAuthorityState',
      auth: legacyToken,
      payload: { partitionId: 'part_01mori' },
    });
    expect(legacyStateRpc).toMatchObject({
      ok: true,
      data: {
        recallSupported: true,
        hasRecallState: true,
        grant: {
          capabilities: ['send_ref_card', 'read_search', 'write_bookmarks', 'import_delete'],
          recallManagementGranted: false,
          authRev: 1,
        },
      },
    });
    assertNoRecallLeak('core.getAuthorityState (legacy)', legacyStateRpc);

    // `pairing.grantRecall` & `svc.grantRecallManagement` reject without prompting Desktop and never mutate capabilities
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'grant_legacy_denied',
        op: 'pairing.grantRecall',
        auth: legacyToken,
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(approveRecallGrant).not.toHaveBeenCalled();
    expect(await svc.grantRecallManagement(legacyGrant.pairingId)).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
    });
    const legacyAfterAttempt = (await svc.listPairings()).find(
      g => g.pairingId === legacyGrant.pairingId,
    );
    expect(legacyAfterAttempt?.capabilities).not.toContain('manage_settings');
    expect(legacyAfterAttempt?.recallManagementGranted).toBe(false);
    expect(legacyAfterAttempt?.authRev).toBe(1);

    // Even if SQLite `recall_management_granted` column were tampered to `1` without `manage_settings`,
    // `listPairings`, `core.getAuthorityState`, and `store.recall(hidden)` STILL treat `recallManagementGranted` as `false`!
    await svc.stop();
    activeServices.pop();
    const rawDb = new DatabaseSync(join(dir, 'core.sqlite'));
    rawDb
      .prepare('UPDATE pairings SET recall_management_granted = 1 WHERE pairing_id = ?')
      .run(legacyGrant.pairingId);
    rawDb.close();

    svc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      clock: () => clockNow,
      timeZone: () => 'UTC',
      approvePairing: async () => true,
      approveRecallGrant,
    });
    await svc.start();
    activeServices.push(svc);

    const legacyTamperedCheck = (await svc.listPairings()).find(
      g => g.pairingId === legacyGrant.pairingId,
    );
    expect(legacyTamperedCheck?.recallManagementGranted).toBe(false);
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'state_legacy_tampered',
        op: 'core.getAuthorityState',
        auth: legacyToken,
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({
      ok: true,
      data: { grant: { recallManagementGranted: false } },
    });
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'hidden_legacy_tampered',
        op: 'store.recall',
        auth: legacyToken,
        payload: {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 10,
          op: 'hidden',
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 3. Pagination cursor & host notification token before migration + migration receipt redaction + old token rejection after migration!
    let privilegedToken: AuthRequestToken = {
      pairingId: nodePaired.grant.pairingId,
      partitionId: 'part_01mori',
      sessionEpoch: nodePaired.grant.sessionEpoch,
      authRev: nodePaired.grant.authRev,
    };
    const listPageBeforeMig = await dispatchSocketRpc(svc, {
      reqId: 'list_before_mig',
      op: 'store.recall',
      auth: privilegedToken,
      payload: {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 11,
        op: 'list',
        limit: 1,
      },
    });
    expect(listPageBeforeMig.ok).toBe(true);
    const oldCursor = (listPageBeforeMig.data as { nextCursor?: string }).nextCursor;
    expect(typeof oldCursor).toBe('string');

    // Stage, abort, re-stage, and commit forward merge (`epoch 2 -> 3`): all ordinary migration receipts strip `ledger.recall`!
    const mergeBundle: PartitionMigrationBundle = {
      partitionId: 'part_01mori',
      migrationId: 'mig_redact_check_1',
      fromEpoch: 2,
      settings: {
        footprintState: 'off',
        dailyDigestEnabled: true,
        clearEpoch: 1,
        footprintMutationRev: 0,
      },
      bookmarks: [],
      footprints: [],
      timelines: [],
      reminders: [],
      tombstones: [],
    };
    const mergeSha = createHash('sha256')
      .update(canonicalizeMigrationBundle(mergeBundle), 'utf8')
      .digest('hex');

    const staged1 = await svc.stageForwardMigration({
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      bundle: mergeBundle,
      expectedSha256: mergeSha,
      canManageRecall: true,
      nowMs: clockNow,
    });
    expect(staged1.ok).toBe(true);
    if (!staged1.ok) return;
    expect(staged1.ledger.recall).toBeUndefined();
    assertNoRecallLeak('svc.stageForwardMigration', staged1);

    // Even during `FWD_COPY_VERIFY` staging, pre-migration click token `tok_pre_mig_notify` is already invalidated!
    const aborted1 = await svc.abortForwardMigration('part_01mori', 'mig_redact_check_1', clockNow);
    expect(aborted1.ledger?.recall).toBeUndefined();
    assertNoRecallLeak('svc.abortForwardMigration', aborted1);
    expect(
      await svc.recall(
        {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 12,
          op: 'click',
          token: 'tok_pre_mig_notify',
        },
        { ...deskCtx, nowMs: clockNow },
      ),
    ).toMatchObject({ ok: false, error: '这条提醒已过期' });

    const mergeBundle2: PartitionMigrationBundle = {
      ...mergeBundle,
      migrationId: 'mig_redact_check_2',
    };
    const mergeSha2 = createHash('sha256')
      .update(canonicalizeMigrationBundle(mergeBundle2), 'utf8')
      .digest('hex');
    await svc.stageForwardMigration({
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      bundle: mergeBundle2,
      expectedSha256: mergeSha2,
      canManageRecall: true,
      nowMs: clockNow,
    });
    const committedFwd = await svc.commitForwardMigration({
      partitionId: 'part_01mori',
      migrationId: 'mig_redact_check_2',
      canManageRecall: true,
      callerStableAccountId: 'acct_mori_101',
      nowMs: clockNow,
    });
    expect(committedFwd.ok).toBe(true);
    if (!committedFwd.ok) return;
    expect(committedFwd.ledger.authorityEpoch).toBe(3);
    expect(committedFwd.ledger.recall).toBeUndefined();
    assertNoRecallLeak('svc.commitForwardMigration', committedFwd);

    // Reverse freeze/abort/commit receipts strip `ledger.recall`, while `freezeAndExportForReverseMigration.bundle` keeps authorized snapshot!
    const revFrozen = await svc.freezeAndExportForReverseMigration({
      partitionId: 'part_01mori',
      migrationId: 'rev_redact_check_1',
      canManageRecall: true,
      callerStableAccountId: 'acct_mori_101',
      nowMs: clockNow,
    });
    expect(revFrozen.ok).toBe(true);
    if (!revFrozen.ok) return;
    expect(revFrozen.ledger.recall).toBeUndefined();
    assertNoRecallLeak('svc.freezeAndExportForReverseMigration.ledger', revFrozen.ledger);
    expect(revFrozen.bundle.settings.recall?.hiddenPostIds).toEqual(['p_secret_2025']);

    const revAborted = await svc.abortReverseMigration('part_01mori', 'rev_redact_check_1', clockNow);
    expect(revAborted.ok).toBe(true);
    if (!revAborted.ok) return;
    expect(revAborted.ledger.recall).toBeUndefined();
    assertNoRecallLeak('svc.abortReverseMigration', revAborted);

    // After migration (`authorityEpoch: 2 -> 3`), old `authorityEpoch` and old pagination `cursor` are rejected!
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'stale_epoch_after_mig',
        op: 'store.recall',
        auth: privilegedToken,
        payload: {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          querySeq: 13,
          op: 'summary',
        },
      }),
    ).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });

    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'stale_cursor_after_mig',
        op: 'store.recall',
        auth: privilegedToken,
        payload: {
          partitionId: 'part_01mori',
          authorityEpoch: 3,
          querySeq: 14,
          op: 'list',
          limit: 1,
          cursor: oldCursor,
        },
      }),
    ).toMatchObject({ ok: false, code: 'STALE_CURSOR' });

    // Issue a fresh cursor at `epoch = 3, authRev = 1`, then revoke & re-grant recall management:
    // EVERY old `AuthRequestToken` and old `cursor` bound to old `authRev` MUST be rejected!
    const pageAtEpoch3 = await dispatchSocketRpc(svc, {
      reqId: 'list_epoch3',
      op: 'store.recall',
      auth: privilegedToken,
      payload: {
        partitionId: 'part_01mori',
        authorityEpoch: 3,
        querySeq: 15,
        op: 'list',
        limit: 1,
      },
    });
    expect(pageAtEpoch3.ok).toBe(true);
    const cursorAuthRev1 = (pageAtEpoch3.data as { nextCursor?: string }).nextCursor;
    expect(typeof cursorAuthRev1).toBe('string');

    const oldTokenRev1 = privilegedToken;
    const revokedSubScope = await svc.revokeRecallManagement(oldTokenRev1.pairingId);
    expect(revokedSubScope).toMatchObject({
      ok: true,
      grant: { authRev: 2, recallManagementGranted: false },
    });

    // Old token (`authRev = 1`) is rejected everywhere (including `core.getAuthorityState`, `store.recall`, and `pairing.grantRecall`)
    for (const op of ['core.getAuthorityState', 'store.recall', 'pairing.grantRecall']) {
      expect(
        await dispatchSocketRpc(svc, {
          reqId: `old_tok_${op}`,
          op,
          auth: oldTokenRev1,
          payload:
            op === 'store.recall'
              ? { partitionId: 'part_01mori', authorityEpoch: 3, querySeq: 16, op: 'summary' }
              : { partitionId: 'part_01mori' },
        }),
        op,
      ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    }

    const tokenRev2: AuthRequestToken = { ...oldTokenRev1, authRev: 2 };
    // Old cursor minted under `authRev = 1` is rejected even when caller presents `tokenRev2` (`authRev = 2`)!
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'stale_cursor_after_auth_change',
        op: 'store.recall',
        auth: tokenRev2,
        payload: {
          partitionId: 'part_01mori',
          authorityEpoch: 3,
          querySeq: 17,
          op: 'list',
          limit: 1,
          cursor: cursorAuthRev1,
        },
      }),
    ).toMatchObject({ ok: false, code: 'STALE_CURSOR' });

    const regranted = await svc.grantRecallManagement(tokenRev2.pairingId, {
      expectedPartitionId: 'part_01mori',
      expectedSessionEpoch: tokenRev2.sessionEpoch,
      expectedAuthRev: 2,
    });
    expect(regranted).toMatchObject({ ok: true, token: { authRev: 3 } });
    if (!regranted.ok) return;
    privilegedToken = regranted.token;

    // `tokenRev2` (`authRev = 2`) is immediately rejected after `grantRecallManagement` bumped `authRev` to `3`!
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'old_tok_rev2_rejected',
        op: 'core.getAuthorityState',
        auth: tokenRev2,
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'new_tok_rev3_ok',
        op: 'core.getAuthorityState',
        auth: privilegedToken,
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({ ok: true, data: { grant: { authRev: 3, recallManagementGranted: true } } });
  });

  it('verifies recall sub-scope and session ownership on every reverseMigrateBatch chunk, blocks post-freeze revocation, and never falsely rejects ordinary non-recall migrations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-core-rev-batch-guard-'));
    cleanupDirs.push(dir);
    const nowMs = Date.UTC(2026, 11, 31, 11, 0, 0);

    const svc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      clock: () => nowMs,
      timeZone: () => 'UTC',
      approvePairing: async () => true,
      approveRecallGrant: async () => true,
    });
    await svc.start();
    activeServices.push(svc);

    const seedLargeBookmarks = async (partitionId: string, epoch: number, count: number) => {
      const filler = 'Detailed architectural note for multi-chunk reverse export verification. '.repeat(8);
      for (let i = 0; i < count; i += 1) {
        const res = await svc.bookmarkUpsert({
          partitionId,
          authorityEpoch: epoch,
          mutationId: `seed_${partitionId}_${i}`,
          requestCreatedAtMs: nowMs + i,
          trigger: 'manual',
          post: {
            postId: String(810000 + i),
            authorHandle: 'mori',
            authorName: 'Mori',
            publishedDate: '2026-12-29',
            text: `Note #${i} ${filler}`,
            externalLinks: [],
          },
          nowMs: nowMs + i,
        });
        expect(res.ok).toBe(true);
      }
    };

    // --- Part A: Recall-bearing partition (`part_01mori`, >256 KiB -> multi-chunk) ---
    await svc.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_101',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      nowMs,
    });
    await seedLargeBookmarks('part_01mori', 2, 380);
    await svc.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 1,
        op: 'update',
        action: 'muteDate',
        monthDay: '12-31',
        expectedRev: 0,
        mutationId: 'm_rev_chunk_mute',
      },
      {
        nowMs,
        timeZone: 'UTC',
        canManage: true,
        canImport: true,
        canNotify: true,
        actorId: 'desktop',
        authRev: 1,
      },
    );

    const ownerPair = await svc.pairProfile({
      profileLabel: 'Owner Chrome Profile',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_101',
      requestedPartitionId: 'part_01mori',
      capabilities: ['read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
      recallManagementGranted: true,
      nowMs,
    });
    const peerPair = await svc.pairProfile({
      profileLabel: 'Second Chrome Profile Same Partition',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_101',
      requestedPartitionId: 'part_01mori',
      capabilities: ['read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
      recallManagementGranted: true,
      nowMs,
    });
    expect(ownerPair.ok && peerPair.ok).toBe(true);
    if (!ownerPair.ok || !peerPair.ok) return;

    const ownerTokenRev1: AuthRequestToken = {
      pairingId: ownerPair.grant.pairingId,
      partitionId: 'part_01mori',
      sessionEpoch: ownerPair.grant.sessionEpoch,
      authRev: ownerPair.grant.authRev,
    };
    const peerToken: AuthRequestToken = {
      pairingId: peerPair.grant.pairingId,
      partitionId: 'part_01mori',
      sessionEpoch: peerPair.grant.sessionEpoch,
      authRev: peerPair.grant.authRev,
    };

    const freezeRecallRes = await dispatchSocketRpc(svc, {
      reqId: 'rev_freeze_recall',
      op: 'core.reverseMigrateFreezeAndExport',
      auth: ownerTokenRev1,
      payload: { partitionId: 'part_01mori', migrationId: 'rev_recall_session_1' },
    });
    expect(freezeRecallRes.ok).toBe(true);
    const totalRecallChunks = (freezeRecallRes.data as { total: number }).total;
    expect(totalRecallChunks).toBeGreaterThanOrEqual(2);

    // Owner reads chunk 0 -> ok
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rev_chunk_0_owner',
        op: 'core.reverseMigrateBatch',
        auth: ownerTokenRev1,
        payload: { partitionId: 'part_01mori', migrationId: 'rev_recall_session_1', index: 0 },
      }),
    ).toMatchObject({ ok: true });

    // Peer pairing (even on same partition with full recall grant!) cannot read owner's migration session chunks!
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rev_chunk_1_peer_hijack',
        op: 'core.reverseMigrateBatch',
        auth: peerToken,
        payload: { partitionId: 'part_01mori', migrationId: 'rev_recall_session_1', index: 1 },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Revoke owner's recall sub-scope while partition is frozen in `REV_FREEZING`!
    const revokedOwner = await svc.revokeRecallManagement(ownerPair.grant.pairingId);
    expect(revokedOwner).toMatchObject({
      ok: true,
      grant: { authRev: 2, recallManagementGranted: false },
    });

    // Old token (`authRev = 1`) is rejected on chunk 1
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rev_chunk_1_old_token',
        op: 'core.reverseMigrateBatch',
        auth: ownerTokenRev1,
        payload: { partitionId: 'part_01mori', migrationId: 'rev_recall_session_1', index: 1 },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // EVEN with updated token (`authRev = 2`, `import_delete: true`, `recallManagementGranted: false`),
    // continuing to read chunk 1 or committing MUST be rejected with `FORBIDDEN`!
    const ownerTokenRev2: AuthRequestToken = { ...ownerTokenRev1, authRev: 2 };
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rev_chunk_1_revoked_subscope',
        op: 'core.reverseMigrateBatch',
        auth: ownerTokenRev2,
        payload: { partitionId: 'part_01mori', migrationId: 'rev_recall_session_1', index: 1 },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rev_commit_revoked_subscope',
        op: 'core.reverseMigrateCommit',
        auth: ownerTokenRev2,
        payload: { partitionId: 'part_01mori', migrationId: 'rev_recall_session_1' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Owner can still abort cleanly to unfreeze the partition back to `SHARED_SQLITE` / `IDLE`
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rev_abort_after_revoke',
        op: 'core.reverseMigrateAbort',
        auth: ownerTokenRev2,
        payload: { partitionId: 'part_01mori', migrationId: 'rev_recall_session_1' },
      }),
    ).toMatchObject({ ok: true });
    expect(await svc.getAuthorityState('part_01mori')).toMatchObject({
      mode: 'SHARED_SQLITE',
      migrationPhase: 'IDLE',
    });

    // --- Part B: Ordinary non-recall partition (`part_02plain`, >256 KiB -> multi-chunk) MUST NOT be falsely rejected! ---
    await svc.ensurePartition({
      partitionId: 'part_02plain',
      displayHandle: 'alice',
      stableAccountId: 'acct_alice_202',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
      nowMs,
    });
    await seedLargeBookmarks('part_02plain', 2, 380);

    // 1) Legacy pairing WITHOUT `manage_settings` completes multi-chunk reverse export without false rejection
    const legacyPlainPair = await svc.pairProfile({
      profileLabel: 'Legacy Plain Profile',
      incomingHandle: '@alice',
      incomingStableAccountId: 'acct_alice_202',
      requestedPartitionId: 'part_02plain',
      capabilities: ['send_ref_card', 'read_search', 'write_bookmarks', 'import_delete'],
      recallManagementGranted: false,
      nowMs,
    });
    expect(legacyPlainPair.ok).toBe(true);
    if (!legacyPlainPair.ok) return;
    const legacyPlainToken: AuthRequestToken = {
      pairingId: legacyPlainPair.grant.pairingId,
      partitionId: 'part_02plain',
      sessionEpoch: legacyPlainPair.grant.sessionEpoch,
      authRev: legacyPlainPair.grant.authRev,
    };

    const plainFreeze1 = await dispatchSocketRpc(svc, {
      reqId: 'plain_freeze_legacy',
      op: 'core.reverseMigrateFreezeAndExport',
      auth: legacyPlainToken,
      payload: { partitionId: 'part_02plain', migrationId: 'rev_plain_legacy_1' },
    });
    expect(plainFreeze1.ok).toBe(true);
    const plainChunks1 = (plainFreeze1.data as { total: number }).total;
    expect(plainChunks1).toBeGreaterThanOrEqual(2);
    for (let index = 0; index < plainChunks1; index += 1) {
      expect(
        await dispatchSocketRpc(svc, {
          reqId: `plain_legacy_chunk_${index}`,
          op: 'core.reverseMigrateBatch',
          auth: legacyPlainToken,
          payload: { partitionId: 'part_02plain', migrationId: 'rev_plain_legacy_1', index },
        }),
      ).toMatchObject({ ok: true });
    }
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'plain_legacy_abort',
        op: 'core.reverseMigrateAbort',
        auth: legacyPlainToken,
        payload: { partitionId: 'part_02plain', migrationId: 'rev_plain_legacy_1' },
      }),
    ).toMatchObject({ ok: true });

    // 2) Pairing whose `recallManagementGranted` is revoked mid-freeze on a non-recall partition:
    //    old `authRev` token is rejected, while updated `authRev` token (`import_delete: true`) completes all remaining chunks & commit!
    const plainGrantedPair = await svc.pairProfile({
      profileLabel: 'Plain Granted Profile',
      incomingHandle: '@alice',
      incomingStableAccountId: 'acct_alice_202',
      requestedPartitionId: 'part_02plain',
      capabilities: ['read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
      recallManagementGranted: true,
      nowMs,
    });
    expect(plainGrantedPair.ok).toBe(true);
    if (!plainGrantedPair.ok) return;
    const plainTokenRev1: AuthRequestToken = {
      pairingId: plainGrantedPair.grant.pairingId,
      partitionId: 'part_02plain',
      sessionEpoch: plainGrantedPair.grant.sessionEpoch,
      authRev: plainGrantedPair.grant.authRev,
    };

    const plainFreeze2 = await dispatchSocketRpc(svc, {
      reqId: 'plain_freeze_2',
      op: 'core.reverseMigrateFreezeAndExport',
      auth: plainTokenRev1,
      payload: { partitionId: 'part_02plain', migrationId: 'rev_plain_midrevoke_2' },
    });
    expect(plainFreeze2.ok).toBe(true);
    const plainChunks2 = (plainFreeze2.data as { total: number }).total;
    expect(plainChunks2).toBeGreaterThanOrEqual(2);

    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'plain_2_chunk_0',
        op: 'core.reverseMigrateBatch',
        auth: plainTokenRev1,
        payload: { partitionId: 'part_02plain', migrationId: 'rev_plain_midrevoke_2', index: 0 },
      }),
    ).toMatchObject({ ok: true });

    await svc.revokeRecallManagement(plainGrantedPair.grant.pairingId);

    // Old token (`authRev = 1`) rejected
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'plain_2_chunk_1_old_tok',
        op: 'core.reverseMigrateBatch',
        auth: plainTokenRev1,
        payload: { partitionId: 'part_02plain', migrationId: 'rev_plain_midrevoke_2', index: 1 },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Current token (`authRev = 2`, `recallManagementGranted = false`) succeeds on remaining chunks & commit without false rejection!
    const plainTokenRev2: AuthRequestToken = { ...plainTokenRev1, authRev: 2 };
    for (let index = 1; index < plainChunks2; index += 1) {
      expect(
        await dispatchSocketRpc(svc, {
          reqId: `plain_2_chunk_${index}_new_tok`,
          op: 'core.reverseMigrateBatch',
          auth: plainTokenRev2,
          payload: { partitionId: 'part_02plain', migrationId: 'rev_plain_midrevoke_2', index },
        }),
      ).toMatchObject({ ok: true });
    }
    const plainCommitted = await dispatchSocketRpc(svc, {
      reqId: 'plain_2_commit',
      op: 'core.reverseMigrateCommit',
      auth: plainTokenRev2,
      payload: { partitionId: 'part_02plain', migrationId: 'rev_plain_midrevoke_2' },
    });
    expect(plainCommitted).toMatchObject({
      ok: true,
      data: { ledger: { mode: 'EXT_IDB', authorityEpoch: 3, migrationPhase: 'IDLE' } },
    });
  });
});
