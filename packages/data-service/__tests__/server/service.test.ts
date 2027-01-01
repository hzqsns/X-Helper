import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

    const svc1 = new LocalCoreService({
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
    await svc1.recall(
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
});
