import { createMemoryExtensionDbBackend } from '../fixtures/memory';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { LocalCoreService } from '@xh/data-service';
import { SqliteCoreEngine } from '../../packages/data-service/engine/database';
import {
  isValidExtensionOriginArg,
  startNativeHostBridge,
  writeNativeFrame,
} from '../../apps/desktop/src/native-host/bridge';
import type { NativeMessagingPortLike } from '../../apps/extension/src/main/core/native-messaging/core-rpc-client';
import { createSharedCoreRpcClient } from '../../apps/extension/src/main/core/native-messaging/core-rpc-client';
import { createExtensionIdbProvider } from '../../apps/extension/src/main/core/storage/repositories';
import { createExtensionStorageRouter } from '../../apps/extension/src/main/composition/router';
import { FOOTPRINT_TTL_MS } from '@xh/contracts';

const WORKER_SCRIPT_PATH = resolve('apps/desktop/dist/core-sqlite-worker.cjs');
const VALID_EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/';

/**
 * Connects an in-process `NativeMessagingPortLike` directly through the real
 * zero-SQLite `startNativeHostBridge` (`stdio <-> core.sock`)!
 */
function createInProcessNativeHostPort(params: {
  userDataDir: string;
  originArg?: string;
  allowedExtensionIds?: readonly string[];
}): NativeMessagingPortLike {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const msgListeners = new Set<(msg: unknown) => void>();
  const discListeners = new Set<() => void>();
  let outBuf = Buffer.alloc(0);
  let disconnected = false;

  const session = startNativeHostBridge({
    stdin,
    stdout,
    originArg: params.originArg ?? VALID_EXT_ORIGIN,
    allowedExtensionIds: params.allowedExtensionIds ?? ['a'.repeat(32)],
    userDataDir: params.userDataDir,
    onExit: () => {
      if (!disconnected) {
        disconnected = true;
        for (const fn of discListeners) fn();
      }
    },
  });

  stdout.on('data', (chunk: Buffer) => {
    outBuf = Buffer.concat([outBuf, chunk]);
    while (outBuf.byteLength >= 4) {
      const len = outBuf.readUInt32LE(0);
      if (outBuf.byteLength < 4 + len) break;
      const body = outBuf.subarray(4, 4 + len).toString('utf8');
      outBuf = outBuf.subarray(4 + len);
      const parsed = JSON.parse(body) as unknown;
      for (const fn of msgListeners) fn(parsed);
    }
  });

  return {
    postMessage(msg: unknown) {
      if (disconnected) throw new Error('PORT_DISCONNECTED');
      writeNativeFrame(stdin, msg);
    },
    disconnect() {
      if (disconnected) return;
      disconnected = true;
      session.close();
      stdin.end();
      for (const fn of discListeners) fn();
    },
    onMessage(listener) {
      msgListeners.add(listener);
    },
    onDisconnect(listener) {
      discListeners.add(listener);
    },
  };
}

describe('T-B2-01a/b/c: Local Core, Thin Native Host, 60s Idle Port & Symmetric Migration', () => {
  const cleanupDirs: string[] = [];
  const activeServices: LocalCoreService[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const svc of activeServices.splice(0)) {
      await svc.stop().catch(() => {});
    }
    for (const d of cleanupDirs.splice(0)) {
      await rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function bootTempCore(options: Partial<ConstructorParameters<typeof LocalCoreService>[0]> = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'xh-core-vitest-'));
    cleanupDirs.push(dir);
    const svc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      approvePairing: async () => true,
      ...options,
    });
    await svc.start();
    activeServices.push(svc);
    return { dir, svc };
  }

  async function connected(partitionId: string, backend = createMemoryExtensionDbBackend()) {
    const { dir, svc } = await bootTempCore();
    const extIdb = createExtensionIdbProvider(backend);
    if (!await extIdb.getAuthorityState(partitionId)) {
      await extIdb.ensurePartition({ partitionId, displayHandle: 'mori', footprintState: 'active', dailyDigestEnabled: false });
    }
    const rpc = createSharedCoreRpcClient({ connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }) });
    const router = createExtensionStorageRouter({ extIdb, sharedRpc: rpc });
    const grant = await router.pairWithSharedCore({ requestedPartitionId: partitionId, incomingHandle: 'mori', profileLabel: 'Test' });
    if (!grant.ok) throw Error(grant.code);
    return { svc, extIdb, rpc, router, token: grant.token };
  }

  const post = { postId: '777', authorHandle: 'mori', authorName: 'Mori',
    text: 'privacy', externalLinks: [], publishedDate: '2026-12-22' };

  test('keeps disabled footprints private and restores the new clear epoch and digest on reverse', async () => {
    const partitionId = 'part_privacy';
    const { extIdb, svc, router, rpc } = await connected(partitionId);
    const query = { partitionId, querySeq: 1, query: 'privacy' };
    await extIdb.footprintRecord({ partitionId, post, authorityEpoch: 1, clearEpoch: 1 });
    await extIdb.footprintControl({ partitionId, authorityEpoch: 1, action: 'disable' });
    expect(await router.migratePartitionToSharedCore({ partitionId, migrationId: 'privacy_fw' })).toMatchObject({ ok: true });
    expect(await svc.getAuthorityState(partitionId)).toMatchObject({ footprintState: 'off', dailyDigestEnabled: false });
    expect(await svc.searchPartition(query)).toMatchObject({ ok: true, items: [] });
    await svc.footprintControl({ partitionId, authorityEpoch: 2, action: 'resume' });
    await svc.footprintControl({ partitionId, authorityEpoch: 2, action: 'clear_partition' });
    await svc.footprintRecord({ partitionId, authorityEpoch: 2, clearEpoch: 2, post: { ...post, postId: '778' } });
    const before = await svc.getAuthorityState(partitionId);
    expect(await router.reverseMigratePartitionToExtensionIdb({ partitionId, migrationId: 'privacy_rev' })).toMatchObject({ ok: true });
    expect(await extIdb.getAuthorityState(partitionId)).toMatchObject({
      clearEpoch: 2, footprintMutationRev: before?.footprintMutationRev, dailyDigestEnabled: false });
    expect(await extIdb.searchPartition(query)).toMatchObject({ items: [{ postId: '778' }] });
    rpc.disconnectNow();
  });

  test.each([false, true])('replaces sealed rows on second forward, new Core = %s', async fresh => {
    const partitionId = 'part_return';
    const backend = createMemoryExtensionDbBackend();
    const first = await connected(partitionId, backend);
    await first.router.bookmarkUpsert({ partitionId, authorityEpoch: 1, mutationId: 'first', post,
      trigger: 'manual', requestCreatedAtMs: 1 });
    expect(await first.router.migratePartitionToSharedCore({ partitionId, migrationId: 'first_fw' })).toMatchObject({ ok: true });
    expect(await first.router.reverseMigratePartitionToExtensionIdb({ partitionId, migrationId: 'return' })).toMatchObject({ ok: true });
    await backend.transact(state => state.bookmarks.clear());
    const next = fresh ? await connected(partitionId, backend) : first;
    expect(await next.router.migratePartitionToSharedCore({ partitionId, migrationId: 'second_fw' })).toMatchObject({ ok: true });
    expect(await next.svc.getAuthorityState(partitionId)).toMatchObject({ authorityEpoch: 4 });
    expect(await next.svc.getBookmark(partitionId, post.postId)).toBeFalsy();
    first.rpc.disconnectNow();
    next.rpc.disconnectNow();
  });

  test('revocation releases staged forward and desktop can cancel an abandoned reverse only before commit', async () => {
    const partitionId = 'part_abandon';
    const { svc, router, rpc, token, extIdb } = await connected(partitionId);
    const invoke = rpc.invokeRaw;
    rpc.invokeRaw = async (op, payload, auth) => op === 'core.migrateCommitForward'
      ? { ok: false, code: 'TIMEOUT_UNCONFIRMED' } : invoke(op, payload, auth);
    const session = { partitionId, migrationId: 'staged_only' };
    await router.migratePartitionToSharedCore(session);
    expect(await svc.getAuthorityState(partitionId)).toMatchObject({ migrationPhase: 'FWD_COPY_VERIFY' });
    expect((await extIdb.abortForwardMigration(session)).ok).toBe(false);
    await svc.revokePairing(token.pairingId);
    expect(await svc.getAuthorityState(partitionId)).toMatchObject({ migrationPhase: 'IDLE', activeMigrationId: null });
    rpc.disconnectNow();

    const next = await connected('part_abandon_rev');
    const target = { partitionId: 'part_abandon_rev', migrationId: 'completed' };
    await next.router.migratePartitionToSharedCore(target);
    expect(await next.svc.cancelUncommitted(target.partitionId, target.migrationId)).toBe(false);
    const rev = { ...target, migrationId: 'abandoned_rev' };
    expect(await next.rpc.invokeRaw('core.reverseMigrateFreezeAndExport', rev, next.token)).toMatchObject({ ok: true });
    expect(await next.svc.cancelUncommitted(rev.partitionId, rev.migrationId)).toBe(true);
    expect(await next.svc.getAuthorityState(rev.partitionId)).toMatchObject({ migrationPhase: 'IDLE', mode: 'SHARED_SQLITE' });
    next.rpc.disconnectNow();
  });

  test('offline preflight leaves the source writable and only the matching frozen copy can be cancelled', async () => {
    const partitionId = 'part_offline';
    const { router, rpc, svc, extIdb } = await connected(partitionId);
    await svc.stop();
    const session = { partitionId, migrationId: 'cancel_copy' };
    expect((await router.migratePartitionToSharedCore(session)).ok).toBe(false);
    expect(await extIdb.getAuthorityState(partitionId)).toMatchObject({
      mode: 'EXT_IDB', migrationPhase: 'IDLE', activeMigrationId: null,
    });
    // Simulate a separate attempt that lost contact after the local freeze.
    expect((await extIdb.freezeForForwardMigration(session)).ok).toBe(true);
    expect((await extIdb.abortForwardMigration({ partitionId, migrationId: 'other' })).ok).toBe(false);
    expect(await extIdb.getAuthorityState(partitionId)).toMatchObject({ activeMigrationId: session.migrationId });
    expect((await extIdb.abortForwardMigration(session)).ok).toBe(true);
    expect(await extIdb.getAuthorityState(partitionId)).toMatchObject({ migrationPhase: 'IDLE', mode: 'EXT_IDB' });
    rpc.disconnectNow();
  });

  test('rejects account conflicts before approval and limits concurrent socket approvals', async () => {
    let finish!: (allowed: boolean) => void;
    const approvePairing = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const { dir, svc } = await bootTempCore({ approvePairing });
    const rpc = createSharedCoreRpcClient({ connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }) });
    const partitionId = 'part_identity';
    await svc.ensurePartition({ partitionId, displayHandle: 'bob', stableAccountId: 'id_bob' });
    const request = { requestedPartitionId: partitionId, incomingHandle: 'bob', profileLabel: 'Test', incomingStableAccountId: 'id_bob' };
    for (const mismatch of [{ incomingHandle: 'alice' }, { incomingStableAccountId: 'id_alice' }]) {
      expect(await rpc.invokeRaw('core.pairProfile', { ...request, ...mismatch })).toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(approvePairing).not.toHaveBeenCalled();
    const first = rpc.invokeRaw('core.pairProfile', request);
    await vi.waitFor(() => expect(approvePairing).toHaveBeenCalledTimes(1));
    const other = createSharedCoreRpcClient({ connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }) });
    expect(await other.invokeRaw('core.pairProfile', request)).toMatchObject({ code: 'BUSY' });
    finish(true);
    expect(await first).toMatchObject({ ok: true, data: { grant: { stableAccountId: 'id_bob' } } });
    other.disconnectNow();
    rpc.disconnectNow();
  });

  test('renames only after explicit desktop approval and a stable identity match, preserving the authority', async () => {
    const approvePairing = vi.fn(async () => true);
    const { dir, svc } = await bootTempCore({ approvePairing });
    const partitionId = 'part_renamed';
    const rpc = createSharedCoreRpcClient({ connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }) });
    await svc.ensurePartition({ partitionId, displayHandle: 'alice', stableAccountId: '10001',
      mode: 'SHARED_SQLITE', authorityEpoch: 4 });
    const request = { requestedPartitionId: partitionId, incomingHandle: 'alice_new',
      profileLabel: 'Test', confirmVerifiedRename: true };
    for (const incomingStableAccountId of [null, '20002']) {
      expect(await rpc.invokeRaw('core.pairProfile', { ...request, incomingStableAccountId }))
        .toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(approvePairing).not.toHaveBeenCalled();
    const rename = { ...request, incomingStableAccountId: '10001' };
    approvePairing.mockResolvedValueOnce(false);
    expect(await rpc.invokeRaw('core.pairProfile', rename)).toMatchObject({ code: 'FORBIDDEN' });
    expect((await svc.getAuthorityState(partitionId))?.displayHandle).toBe('alice');
    expect(await rpc.invokeRaw('core.pairProfile', rename)).toMatchObject({ ok: true });
    expect(await svc.getAuthorityState(partitionId)).toMatchObject({ partitionId, authorityEpoch: 4,
      displayHandle: 'alice_new', stableAccountId: '10001', mode: 'SHARED_SQLITE' });
    rpc.disconnectNow();
  });

  test('requires both read and migration grants before claiming a reverse session and stops on revocation', async () => {
    const partitionId = 'part_reverse_access';
    const { rpc, router, svc } = await connected(partitionId);
    try {
      expect(await router.migratePartitionToSharedCore({ partitionId, migrationId: 'access_forward' }))
        .toMatchObject({ ok: true });
      const session = { partitionId, migrationId: 'access_reverse' };
      const pair = async (capabilities: ('read_search' | 'import_delete')[]) => {
        const result = await router.pairWithSharedCore({ requestedPartitionId: partitionId, incomingHandle: 'mori',
          profileLabel: 'Transfer test', capabilities });
        if (!result.ok) throw Error(result.error);
        return result.token;
      };
      for (const single of [await pair(['import_delete']), await pair(['read_search'])]) {
        expect(await rpc.invokeRaw('core.reverseMigrateFreezeAndExport', session, single))
          .toMatchObject({ ok: false, code: 'FORBIDDEN' });
        expect(await svc.migrationStatus(single, session.migrationId)).toBeNull();
        expect(await svc.getAuthorityState(partitionId)).toMatchObject({ migrationPhase: 'IDLE' });
      }
      const owner = await pair(['read_search', 'import_delete']);
      expect(await rpc.invokeRaw('core.reverseMigrateFreezeAndExport', session, owner)).toMatchObject({ ok: true });
      const read = () => rpc.invokeRaw('core.reverseMigrateBatch', { ...session, index: 0 }, owner);
      expect(await read()).toMatchObject({ ok: true });
      expect(await svc.revokePairing(owner.pairingId)).toMatchObject({ ok: true });
      expect(await read()).toMatchObject({ ok: false, code: 'UNPAIRED' });
      expect(await svc.getAuthorityState(partitionId)).toMatchObject({ migrationPhase: 'IDLE', mode: 'SHARED_SQLITE' });
    } finally {
      rpc.disconnectNow();
    }
  });

  test('requires import_delete to delete a shared bookmark even for an authorized writer', async () => {
    const partitionId = 'part_delete_permission';
    const { rpc, router, token, svc } = await connected(partitionId);
    expect(await router.migratePartitionToSharedCore({ partitionId, migrationId: 'permission_fwd' }))
      .toMatchObject({ ok: true });
    const base = { partitionId, authorityEpoch: 2 };
    const writer = await router.pairWithSharedCore({ requestedPartitionId: partitionId, incomingHandle: 'mori',
      profileLabel: 'Status only', capabilities: ['write_bookmarks'] });
    if (!writer.ok) throw Error(writer.error);
    const saved = await rpc.bookmarkUpsert(writer.token, { ...base, post, trigger: 'manual',
      mutationId: 'writer-save', requestCreatedAtMs: Date.now() });
    if (!saved.ok) throw Error(saved.error);
    const remove = { ...base, postId: post.postId, saveId: saved.saveId, mutationId: 'permission-delete' };
    expect(await rpc.bookmarkDelete(writer.token, remove)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect((await svc.getBookmark(partitionId, post.postId))?.saveId).toBe(saved.saveId);
    expect(await rpc.bookmarkDelete(token, remove)).toMatchObject({ ok: true, deletedSaveId: saved.saveId });
    rpc.disconnectNow();
  });

  test('reconciles shared deletion receipts through the Worker before and after explicit restoration', async () => {
    const partitionId = 'part_receipts';
    const { rpc, router, token } = await connected(partitionId);
    await router.migratePartitionToSharedCore({ partitionId, migrationId: 'receipt_fwd' });
    const base = { partitionId, authorityEpoch: 2 };
    const initial = { ...base, trigger: 'manual', post, mutationId: 'receipt_save', requestCreatedAtMs: Date.now() } as const;
    const saved = await rpc.bookmarkUpsert(token, initial);
    if (!saved.ok) throw Error(saved.error);
    const target = { ...base, postId: post.postId, saveId: saved.saveId };
    const del = { ...target, mutationId: 'receipt_delete', expectedStatus: 'unread' } as const;
    expect(await rpc.invokeRaw('store.bookmarkDelete', { ...del, expectedStatus: 'invalid' }, token))
      .toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    const removed = await rpc.bookmarkDelete(token, del);
    if (!removed.ok) throw Error(removed.error);
    const receipt = { operation: 'delete', saveId: saved.saveId, postId: post.postId };
    expect(await rpc.reconcileMutation(token, del.mutationId)).toMatchObject({ ok: true, applied: {
      ...receipt, superseded: false } });
    const suppressed = await rpc.bookmarkUpsert(token, { ...initial, mutationId: 'blocked' });
    expect(suppressed).toMatchObject({ ok: false, code: 'TOMBSTONE_SUPPRESSED', deletedSaveId: saved.saveId });
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(removed.deletedAtMs));
    const restored = await rpc.bookmarkUpsert(token, { ...initial, mutationId: 'receipt_restore',
      requestCreatedAtMs: Date.now(), clearTombstone: true, deletedSaveId: saved.saveId });
    expect(restored.ok).toBe(true);
    expect(await rpc.reconcileMutation(token, del.mutationId)).toMatchObject({ ok: true, applied: {
      ...receipt, superseded: true } });
    expect(await rpc.bookmarkDelete(token, del)).toMatchObject({ ok: true, superseded: true });
    rpc.disconnectNow();
  });

  test('socket uses the authoritative clock and rejects invalid state, stale reminder and spoofed self', async () => {
    const now = 2 * FOOTPRINT_TTL_MS;
    const { dir, svc } = await bootTempCore({ clock: () => now });
    const partitionId = 'part_clock';
    const base = { partitionId, authorityEpoch: 2 };
    await svc.ensurePartition({ ...base, displayHandle: 'mori', footprintState: 'active' });
    await svc.footprintRecord({ ...base, clearEpoch: 1, post, nowMs: 1 });
    const rpc = createSharedCoreRpcClient({ connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }) });
    const extIdb = createExtensionIdbProvider(createMemoryExtensionDbBackend());
    const router = createExtensionStorageRouter({ extIdb, sharedRpc: rpc });
    const grant = await router.pairWithSharedCore({ requestedPartitionId: partitionId, incomingHandle: 'mori', profileLabel: 'Test' });
    if (!grant.ok) throw Error(grant.code);
    const call = (op: string, args: object) => rpc.invokeRaw('store.' + op, { ...base, ...args }, grant.token);
    expect(await call('searchPartition', { nowMs: 0, query: 'privacy', querySeq: 1 })).toMatchObject({ ok: true, data: { items: [] } });
    const future = { nowMs: now * 10, requestCreatedAtMs: now * 10 };
    await call('bookmarkUpsert', { ...future, trigger: 'manual', post, mutationId: 'clock' });
    const saved = await svc.getBookmark(partitionId, post.postId);
    if (!saved) throw Error('save');
    const target = { postId: post.postId, saveId: saved.saveId };
    expect(await call('bookmarkUpdateState', { ...target, ...future, mutationId: 'bad', status: 'bad' })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(await call('bookmarkUpdateState', { ...target, ...future, mutationId: 'read', status: 'read' })).toMatchObject({ ok: true });
    expect((await svc.getBookmark(partitionId, post.postId))?.statusUpdatedAtMs).toBe(now);
    expect(await call('timelineImportBatch', { posts: [{ ...post, authorHandle: 'bob', source: 'official_archive' }],
      expectedSelfHandle: 'bob' })).toMatchObject({ data: { added: 0 } });
    expect(await svc.addReminder({ ...target, partitionId, authorityEpoch: 1, state: 'due', reminderId: 'late',
      reminderRev: 1, dueAtMs: 1, updatedAtMs: 1 })).toMatchObject({ code: 'EPOCH_MISMATCH' });
    rpc.disconnectNow();
  });

  test.each([['Specified native messaging host not found.', 'CORE_UNAVAILABLE'],
    ['Failed to start native messaging host.', 'CORE_UNAVAILABLE'], ['Native host has exited.', 'TIMEOUT_UNCONFIRMED']])(
    'classifies disconnect %s before a response', async (message, code) => {
      let stop!: (reason?: string) => void;
      const rpc = createSharedCoreRpcClient({ connectNative: () => ({
        postMessage: () => queueMicrotask(() => stop(message)), disconnect() {}, onMessage() {}, onDisconnect(fn) { stop = fn; },
      }) });
      expect(await rpc.invokeRaw('store.bookmarkUpsert', {})).toMatchObject({ ok: false, code });
    });

  test('recovers twice under one lock, times out a stalled Worker, and stops retrying', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-restart-'));
    cleanupDirs.push(dir);
    const workerScriptPath = join(dir, 'failure.cjs');
    await writeFile(workerScriptPath, `
      const { parentPort } = require('node:worker_threads');
      parentPort.on('message', ({ method }) => {
        if (method !== 'listPartitions') process.exit(1);
      });
      parentPort.postMessage({ type: 'ready' });
    `);
    const onUnavailable = vi.fn();
    const svc = new LocalCoreService({ userDataDir: dir, workerScriptPath, onUnavailable, workerCallTimeoutMs: 80 });
    activeServices.push(svc);
    await svc.start();
    for (let n = 1; n <= 3; n++) {
      await expect(n === 1 ? svc.listPartitions() : svc.getAuthorityState('part_test')).rejects.toThrow('TIMEOUT_UNCONFIRMED');
      await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledTimes(n));
      expect(existsSync(svc.lockPath)).toBe(true);
      if (n < 3) await vi.waitFor(() => expect(svc.isReady()).toBe(true), { timeout: 3000 });
    }
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(svc.isReady()).toBe(false);
    await svc.start();
    expect(svc.isReady()).toBe(true);
    await Promise.all([svc.stop(), svc.stop()]);
    expect(existsSync(svc.lockPath)).toBe(false);
  }, 15000);

  test('reverse replaces a different sealed digest setting with the active Core policy', async () => {
    const partitionId = 'part_policy';
    const { dir, svc } = await bootTempCore();
    await svc.ensurePartition({ partitionId, displayHandle: 'mori', mode: 'SHARED_SQLITE', authorityEpoch: 2,
      footprintState: 'off', dailyDigestEnabled: false });
    const extIdb = createExtensionIdbProvider(createMemoryExtensionDbBackend());
    await extIdb.ensurePartition({ partitionId, displayHandle: 'mori', footprintState: 'active', dailyDigestEnabled: true });
    const rpc = createSharedCoreRpcClient({ connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }) });
    const router = createExtensionStorageRouter({ extIdb, sharedRpc: rpc });
    try {
      expect(await router.pairWithSharedCore({ requestedPartitionId: partitionId, incomingHandle: 'mori',
        profileLabel: 'Test' })).toMatchObject({ ok: true });
      await extIdb.footprintRecord({ partitionId, post, authorityEpoch: 1, clearEpoch: 1 });
      expect(await router.migratePartitionToSharedCore({ partitionId, migrationId: 'policy_fw' })).toMatchObject({ ok: true });
      expect(await extIdb.getAuthorityState(partitionId)).toMatchObject({ dailyDigestEnabled: true });
      expect(await svc.getAuthorityState(partitionId)).toMatchObject({ footprintState: 'off', dailyDigestEnabled: false });
      expect(await router.reverseMigratePartitionToExtensionIdb({ partitionId, migrationId: 'policy_rev' })).toMatchObject({ ok: true });
      expect(await extIdb.getAuthorityState(partitionId)).toMatchObject({ footprintState: 'off', dailyDigestEnabled: false });
    } finally { rpc.disconnectNow(); }
  });

  test('recovers when the service worker suspends immediately before each commit', async () => {
    const { dir } = await bootTempCore();
    const partitionId = 'part_suspend';
    const extIdb = createExtensionIdbProvider(createMemoryExtensionDbBackend());
    await extIdb.ensurePartition({ partitionId, displayHandle: 'mori' });
    const rpc = createSharedCoreRpcClient({ connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }) });
    const router = createExtensionStorageRouter({ extIdb, sharedRpc: rpc });
    const grant = await router.pairWithSharedCore({ requestedPartitionId: partitionId, incomingHandle: 'mori', profileLabel: 'Test' });
    if (!grant.ok) throw Error(grant.code);
    const original = { partitionId, authorityEpoch: 1, requestCreatedAtMs: 1, mutationId: 'carry',
      trigger: 'manual' as const, post: { postId: '777', authorHandle: 'mori', authorName: 'Mori',
        text: 'receipt', externalLinks: [], publishedDate: '2026-12-22' } };
    const saved = await router.bookmarkUpsert(original);
    if (!saved.ok) throw Error(saved.code);
    await router.bookmarkDelete({ partitionId, authorityEpoch: 1, mutationId: 'remove', saveId: saved.saveId, postId: '777' });
    const send = rpc.invokeRaw;
    for (const reverse of [false, true]) {
      const commit = reverse ? 'core.reverseMigrateCommit' : 'core.migrateCommitForward';
      rpc.invokeRaw = async (op, payload, token) => op === commit
        ? { ok: false, code: 'TIMEOUT_UNCONFIRMED' } : send(op, payload, token);
      const migrate = reverse ? router.reverseMigratePartitionToExtensionIdb : router.migratePartitionToSharedCore;
      expect(await migrate({ partitionId, migrationId: 'suspend_' + reverse })).toMatchObject({ ok: false });
      if (reverse) {
        expect((await extIdb.abortReverseMigration({ partitionId, migrationId: 'suspend_true' })).ok).toBe(false);
      }
      rpc.invokeRaw = send;
      const restart = createExtensionStorageRouter({ extIdb, sharedRpc: rpc });
      restart.setPairingAuth(grant.token);
      expect(await restart.reconcilePendingMigration(partitionId)).toMatchObject({
        ok: true, reconciledMode: reverse ? 'EXT_IDB' : 'SHARED_SQLITE', authorityEpoch: reverse ? 3 : 2,
      });
      expect(await restart.bookmarkUpsert({ ...original, authorityEpoch: reverse ? 3 : 2 }))
        .toMatchObject({ ok: true, superseded: true, saveId: saved.saveId });
    }
    rpc.disconnectNow();
  });

  test('repairs invalid links and aged temporary files without deleting text or fresh files', async () => {
    const { dir, svc } = await bootTempCore();
    const partitionId = 'part_recovery';
    await svc.ensurePartition({ partitionId, displayHandle: 'mori', mode: 'SHARED_SQLITE', authorityEpoch: 1 });
    const postId = '900';
    await svc.bookmarkUpsert({ partitionId, authorityEpoch: 1, mutationId: 'test', requestCreatedAtMs: 1,
      trigger: 'manual', post: { postId, authorHandle: 'mori', authorName: 'Mori', publishedDate: '2026-12-20',
        text: 'keep this text', externalLinks: [] } });
    const saveId = (await svc.getBookmark(partitionId, postId))!.saveId;
    const input = { partitionId, postId, authorityEpoch: 1, saveId, ext: 'png' as const, tier: 'full' as const,
      bytesBase64: Buffer.from('synthetic').toString('base64') };
    const stored = await svc.storeMediaAsset(input);
    if (!stored.ok) throw Error(stored.code);
    await svc.stop();
    const old = join(svc.mediaDir, '.tmp', 'a'.repeat(36) + '.png');
    const fresh = join(svc.mediaDir, '.tmp', 'b'.repeat(36) + '.png');
    await writeFile(old, 'partial');
    await writeFile(fresh, 'recent');
    await utimes(old, 1, 1);
    await writeFile(stored.filePath, 'invalid');
    const recovered = new LocalCoreService({ userDataDir: dir, workerScriptPath: WORKER_SCRIPT_PATH });
    activeServices.push(recovered);
    await recovered.start();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    const out = await recovered.searchPartition({ partitionId, query: 'keep', querySeq: 1 });
    expect(out.ok && out.items[0]?.memoryBadges.hasImageSnapshot).toBe(false);
    expect((await recovered.getBookmark(partitionId, postId))?.text).toBe('keep this text');
    expect(await recovered.storeMediaAsset(input)).toMatchObject({ ok: true, refCount: 1 });
  });

  test('round trips 5000 saves and 20000 timeline posts through bounded native frames after a host disconnect', async () => {
    const { dir, svc } = await bootTempCore();
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partitionId = 'part_large';
    await extIdb.ensurePartition({ partitionId, displayHandle: 'mori' });
    await backend.transact(state => {
      for (let i = 0; i < 20000; i++) {
        const postId = String(i + 1000);
        const post = { partitionId, postId, authorHandle: 'mori', authorName: 'Mori', publishedDate: '2026-12-26',
          isExcerpt: false, text: '合成迁移测试 ' + postId, externalLinks: [] };
        state.timelines.set(partitionId + ':' + postId, { ...post, publishedMonth: '2026-12', source: 'official_archive', updatedAtMs: 1 });
        if (i < 5000) state.bookmarks.set(partitionId + ':' + postId, { ...post, saveId: 'save_' + postId, mediaSha256s: [],
          savedDate: '2026-12-26', savedAtMs: 1, status: 'unread', statusUpdatedAtMs: 1, updatedRev: 1, lastMutationId: 'm' + postId });
      }
    });
    const connectNative = () => createInProcessNativeHostPort({ userDataDir: dir });
    const first = createSharedCoreRpcClient({ connectNative });
    const router = createExtensionStorageRouter({ extIdb, sharedRpc: first });
    const grant = await router.pairWithSharedCore({ requestedPartitionId: partitionId, incomingHandle: 'mori', profileLabel: 'Test' });
    if (!grant.ok) throw Error(grant.code);
    expect(grant.ledger.mode).toBe('EXT_IDB');
    expect(await svc.bookmarkDelete({ partitionId, postId: '1000', authorityEpoch: 1, mutationId: 'early', saveId: 'save_1000' }))
      .toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });
    let largest = 0;
    const invoke = first.invokeRaw;
    first.invokeRaw = async (op, payload, auth) => {
      largest = Math.max(largest, Buffer.byteLength(JSON.stringify({ op, payload, auth })));
      if (op === 'core.migrateBatch' && (payload as { index: number }).index === 3) {
        first.disconnectNow();
        return { ok: false, code: 'TIMEOUT_UNCONFIRMED' };
      }
      return invoke(op, payload, auth);
    };
    const session = { partitionId, migrationId: 'big_forward' };
    expect(await router.migratePartitionToSharedCore(session)).toMatchObject({ ok: false, code: 'TIMEOUT_UNCONFIRMED' });
    expect(largest).toBeLessThan(256 * 1024);
    expect((await extIdb.getAuthorityState(partitionId))?.migrationPhase).toBe('FWD_COPY_VERIFY');
    const rpc = createSharedCoreRpcClient({ connectNative });
    const restarted = createExtensionStorageRouter({ extIdb: createExtensionIdbProvider(backend), sharedRpc: rpc });
    restarted.setPairingAuth(grant.token);
    const calls = vi.spyOn(rpc, 'invokeRaw');
    expect(await restarted.migratePartitionToSharedCore(session)).toMatchObject({ ok: true, mergedStats: { bookmarks: 5000 } });
    const start = performance.now();
    for (const query of ['', '', '', '测试 1234']) {
      const result = await svc.searchPartition({ partitionId, query, querySeq: 1 });
      if (!result.ok) throw Error(result.code);
      expect(result.items).toHaveLength(query ? 11 : 50);
      expect(result.dailyDigest).toHaveLength(3);
    }
    const elapsed = performance.now() - start;
    console.info('25k rows, four serial Worker searches (ms)', Math.round(elapsed));
    expect(elapsed).toBeLessThan(2000);
    expect(calls.mock.calls.find(([op]) => op === 'core.migrateBatch')?.[1]).toMatchObject({ index: 3 });
    expect(await restarted.reverseMigratePartitionToExtensionIdb({ partitionId, migrationId: 'big_reverse' }))
      .toMatchObject({ ok: true, restoredBookmarks: 5000 });
    expect(await backend.read(s => s.timelines.size)).toBe(20000);
    expect((await extIdb.getBookmark(partitionId, '1000'))?.saveId).toBe('save_1000');
    rpc.disconnectNow();
  }, 60000);

  test('requires authorization even when reading an authority ledger', async () => {
    const { dir } = await bootTempCore();
    const rpc = createSharedCoreRpcClient({ connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }) });
    try {
      expect(await rpc.invokeRaw('core.getAuthorityState', { partitionId: 'part_01mori' }))
        .toMatchObject({ ok: false, code: 'UNPAIRED' });
    } finally { rpc.disconnectNow(); }
  });

  test('thin xh-native-host validates origin, caps 1 MiB frames, and returns immediate CORE_UNAVAILABLE offline', async () => {
    expect(isValidExtensionOriginArg(VALID_EXT_ORIGIN, ['a'.repeat(32)])).toBe(true);
    expect(isValidExtensionOriginArg('chrome-extension://not32chars/')).toBe(false);
    expect(isValidExtensionOriginArg('https://evil.example/')).toBe(false);
    expect(
      isValidExtensionOriginArg(VALID_EXT_ORIGIN, ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']),
    ).toBe(false);

    const offlineDir = await mkdtemp(join(tmpdir(), 'xh-offline-host-'));
    cleanupDirs.push(offlineDir);

    // Unauthorized extension ID rejected at handshake
    const badPort = createInProcessNativeHostPort({
      userDataDir: offlineDir,
      allowedExtensionIds: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
    });
    const badFrames: unknown[] = [];
    badPort.onMessage(m => badFrames.push(m));
    await new Promise(r => setTimeout(r, 20));
    expect(badFrames[0]).toMatchObject({ ok: false, code: 'FORBIDDEN_EXTENSION_ORIGIN' });

    // Oversized > 1 MiB frame rejected without crashing
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const frames: Record<string, unknown>[] = [];
    stdout.on('data', (c: Buffer) => {
      const len = c.readUInt32LE(0);
      frames.push(JSON.parse(c.subarray(4, 4 + len).toString('utf8')) as Record<string, unknown>);
    });
    startNativeHostBridge({
      stdin,
      stdout,
      originArg: VALID_EXT_ORIGIN,
      allowedExtensionIds: ['a'.repeat(32)],
      userDataDir: offlineDir,
    });
    const fakeHugeHeader = Buffer.allocUnsafe(4);
    fakeHugeHeader.writeUInt32LE(1024 * 1024 + 50, 0);
    stdin.write(fakeHugeHeader);
    const oversized = Buffer.alloc(fakeHugeHeader.readUInt32LE());
    oversized.write('{"reqId":"too_big",');
    stdin.write(oversized.subarray(0, 90));
    stdin.write(oversized.subarray(90));
    writeNativeFrame(stdin, { reqId: 'next', op: 'core.ping' });
    await new Promise(r => setTimeout(r, 20));
    expect(frames[0]).toMatchObject({ reqId: 'too_big', ok: false, code: 'FRAME_TOO_LARGE' });
    expect(frames[1]).toMatchObject({ reqId: 'next', code: 'CORE_UNAVAILABLE' });

    // Offline Core -> immediate CORE_UNAVAILABLE (zero hang, zero local SQLite inside Host)
    const rpc = createSharedCoreRpcClient({
      connectNative: () => createInProcessNativeHostPort({ userDataDir: offlineDir }),
    });
    const offlinePing = await rpc.invokeRaw('core.ping', {});
    expect(offlinePing).toMatchObject({ ok: false, code: 'CORE_UNAVAILABLE' });
  });

  test('does not take a live lock while the other worker is starting before listen()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-core-starting-'));
    cleanupDirs.push(dir);
    const lock = join(dir, 'core.lock');
    await writeFile(lock, JSON.stringify({ pid: process.pid, token: 'starting' }));
    const other = new LocalCoreService({ userDataDir: dir, workerScriptPath: WORKER_SCRIPT_PATH });
    activeServices.push(other);
    await expect(other.start()).rejects.toThrow('CORE_LOCK_CONFLICT');
    await other.stop();
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(other.dbPath)).toBe(false);
    const stale = new Date(Date.now() - 31000);
    await utimes(lock, stale, stale);
    await other.start();
    expect(other.isReady()).toBe(true);
  });

  test('exclusive core.lock + SQLite EXCLUSIVE lock reject 2nd writer immediately & socket is 0600', async () => {
    const { dir, svc } = await bootTempCore();

    // Verify core.sock permissions are strictly owner-only (0600)
    const sockMode = statSync(svc.socketPath).mode & 0o777;
    expect(sockMode).toBe(0o600);

    // 2nd LocalCoreService against same userDataDir fails immediately with CORE_LOCK_CONFLICT
    const contenderSvc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      approvePairing: async () => true,
    });
    await expect(contenderSvc.start()).rejects.toThrow(/CORE_LOCK_CONFLICT/);

    // Direct 2nd SqliteCoreEngine against the locked core.sqlite also fails immediately with CORE_LOCK_CONFLICT
    expect(
      () =>
        new SqliteCoreEngine({
          dbPath: svc.dbPath,
          mediaDir: svc.mediaDir,
        }),
    ).toThrow(/CORE_LOCK_CONFLICT/);

    // Original service remains 100% healthy
    expect(svc.isReady()).toBe(true);
  });

  test('dual-Profile 6-action auth, anti-@handle-auto-merge on rename, and single-Profile revocation', async () => {
    const { dir, svc } = await bootTempCore();

    const rpcA = createSharedCoreRpcClient({
      connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }),
    });
    const rpcB = createSharedCoreRpcClient({
      connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }),
    });

    // Profile A pairs @mori (verified stableAccountId = acct_101)
    const pairA = await svc.pairProfile({
      pairingId: 'pair_prof_a',
      profileLabel: 'Chrome Profile 1',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_101',
      requestedPartitionId: 'part_01mori',
    });
    expect(pairA.ok).toBe(true);
    if (!pairA.ok) return;

    await svc.ensurePartition({ partitionId: 'part_02work', displayHandle: 'mori_work', stableAccountId: 'acct_202' });
    // Profile B pairs @mori_work (verified stableAccountId = acct_202)
    const pairB = await svc.pairProfile({
      pairingId: 'pair_prof_b',
      profileLabel: 'Chrome Profile 2',
      incomingHandle: '@mori_work',
      incomingStableAccountId: 'acct_202',
      requestedPartitionId: 'part_02work',
    });
    expect(pairB.ok).toBe(true);
    if (!pairB.ok) return;

    // Unverified Profile C claiming @mori WITHOUT stableAccountId MUST NOT auto-merge!
    const unverifiedSameHandle = await svc.pairProfile({
      profileLabel: 'Chrome Profile 3',
      incomingHandle: '@mori',
    });
    expect(unverifiedSameHandle).toMatchObject({
      ok: false,
      code: 'CONFIRMATION_REQUIRED',
      candidatePartitionId: 'part_01mori',
    });

    // Someone else registers old @mori handle after rename (different stableAccountId = acct_999) -> brand-new partitionId!
    const recycledHandlePair = await svc.pairProfile({
      profileLabel: 'Chrome Profile 4',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_999',
    });
    expect(recycledHandlePair.ok).toBe(true);
    if (recycledHandlePair.ok) {
      expect(recycledHandlePair.ledger.partitionId).not.toBe('part_01mori');
    }

    const tokenA = {
      pairingId: pairA.grant.pairingId,
      partitionId: pairA.grant.partitionId,
      sessionEpoch: pairA.grant.sessionEpoch,
      authRev: pairA.grant.authRev,
    };
    const tokenB = {
      pairingId: pairB.grant.pairingId,
      partitionId: pairB.grant.partitionId,
      sessionEpoch: pairB.grant.sessionEpoch,
      authRev: pairB.grant.authRev,
    };

    for (const op of ['core.getAuthorityState', 'core.migrateStageForward', 'core.migrateAbortForward',
      'core.mediaBatch', 'core.migrateCommitForward', 'core.reverseMigrateFreezeAndExport', 'core.reverseMigrateAbort',
      'core.reverseMigrateCommit', 'core.migrationStatus', 'store.getBookmark', 'store.reconcileMutation',
      'store.bookmarkDelete', 'store.bookmarkUpdateState', 'store.footprintControl', 'store.timelineImportBatch',
      'store.storeMediaAsset', 'store.footprintRecord', 'store.bookmarkUpsert']) {
      expect(await rpcA.invokeRaw(op, { partitionId: tokenB.partitionId, migrationId: 'foreign' }, tokenA), op)
        .toMatchObject({ ok: false, code: 'FORBIDDEN' });
    }
    // Cross-partition access attempt (Profile A trying to read Profile B's partition) -> FORBIDDEN
    const crossRead = await rpcA.searchPartition(tokenA, {
      partitionId: 'part_02work',
      querySeq: 1,
      query: '',
    });
    expect(crossRead).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Capability enforcement: read-only pairing cannot write bookmarks
    const readOnlyPair = await svc.pairProfile({
      pairingId: 'pair_readonly',
      profileLabel: 'ReadOnly Companion',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_101',
      capabilities: ['read_search'],
    });
    expect(readOnlyPair.ok).toBe(true);
    if (readOnlyPair.ok) {
      const deniedWrite = await rpcA.bookmarkUpsert(
        {
          pairingId: readOnlyPair.grant.pairingId,
          partitionId: readOnlyPair.grant.partitionId,
          sessionEpoch: readOnlyPair.grant.sessionEpoch,
          authRev: readOnlyPair.grant.authRev,
        },
        {
          partitionId: 'part_01mori',
          authorityEpoch: 2,
          mutationId: 'mut_denied',
          requestCreatedAtMs: 1000,
          trigger: 'manual',
          post: {
            postId: '101',
            authorHandle: 'alice',
            authorName: 'Alice',
            publishedDate: '2026-12-26',
            text: 'Denied write',
            externalLinks: [],
          },
        },
      );
      expect(deniedWrite).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    }

    // Revoking Profile A invalidates ONLY Profile A while Profile B continues working!
    await svc.revokePairing(tokenA.pairingId);
    const afterRevokeA = await rpcA.searchPartition(tokenA, {
      partitionId: 'part_01mori',
      querySeq: 2,
      query: '',
    });
    expect(afterRevokeA).toMatchObject({ ok: false, code: 'UNPAIRED' });

    const stillAliveB = await rpcB.bookmarkUpsert(tokenB, {
      partitionId: 'part_02work',
      authorityEpoch: 2,
      mutationId: 'mut_b_ok',
      requestCreatedAtMs: 2000,
      trigger: 'manual',
      post: {
        postId: '202',
        authorHandle: 'bob',
        authorName: 'Bob',
        publishedDate: '2026-12-26',
        text: 'Profile B still authorized',
        externalLinks: [],
      },
    });
    expect(stillAliveB.ok).toBe(true);

    rpcA.disconnectNow();
    rpcB.disconnectNow();
  });

  test('reuses single Native Messaging port within session and auto-disconnects at 60s idle (61st second asleep)', async () => {
    const { dir } = await bootTempCore();
    vi.useFakeTimers();

    let connectCount = 0;
    const rpc = createSharedCoreRpcClient({
      idleDisconnectMs: 60_000,
      connectNative: () => {
        connectCount += 1;
        return createInProcessNativeHostPort({ userDataDir: dir });
      },
    });

    // 4 consecutive calls reuse the exact same Native Messaging port (connectCount === 1)
    for (let i = 0; i < 4; i += 1) {
      const p = rpc.invokeRaw('core.ping', {});
      await vi.advanceTimersByTimeAsync(15);
      const res = await p;
      expect(res.ok).toBe(true);
    }
    expect(connectCount).toBe(1);
    expect(rpc.isPortActive()).toBe(true);

    // At 59s idle, port is still open
    await vi.advanceTimersByTimeAsync(59_000);
    expect(rpc.isPortActive()).toBe(true);

    // At 61st second of idle, port has proactively called port.disconnect() so MV3 SW can sleep!
    await vi.advanceTimersByTimeAsync(2_000);
    expect(rpc.isPortActive()).toBe(false);

    // Next operation seamlessly establishes session #2
    const p2 = rpc.invokeRaw('core.ping', {});
    await vi.advanceTimersByTimeAsync(15);
    expect((await p2).ok).toBe(true);
    expect(connectCount).toBe(2);
    rpc.disconnectNow();
  });

  test('serialized media ref_count GC via .trash and 2,000-post batch timeline import without deadlock', async () => {
    const { svc } = await bootTempCore();
    await svc.ensurePartition({
      partitionId: 'part_media',
      displayHandle: 'mori',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
    });

    for (const postId of ['bm_img_1', 'bm_img_2']) {
      const r = await svc.bookmarkUpsert({
        partitionId: 'part_media',
        authorityEpoch: 2,
        mutationId: `m_${postId}`,
        requestCreatedAtMs: 1000,
        trigger: 'manual',
        post: {
          postId,
          authorHandle: 'mori',
          authorName: 'Mori',
          publishedDate: '2026-12-20',
          text: `Post ${postId}`,
          externalLinks: [],
        },
      });
      expect(r.ok).toBe(true);
    }

    const firstId = (await svc.getBookmark('part_media', 'bm_img_1'))!.saveId;
    const secondId = (await svc.getBookmark('part_media', 'bm_img_2'))!.saveId;
    const fakeImageBytes = Buffer.from('synthetic-webp-binary-payload-for-gc-test').toString('base64');
    const media1 = await svc.storeMediaAsset({
      partitionId: 'part_media',
      authorityEpoch: 2,
      postId: 'bm_img_1',
      saveId: firstId,
      ext: 'webp',
      tier: 'snapshot',
      bytesBase64: fakeImageBytes,
    });
    const media2 = await svc.storeMediaAsset({
      partitionId: 'part_media',
      authorityEpoch: 2,
      postId: 'bm_img_2',
      saveId: secondId,
      ext: 'webp',
      tier: 'snapshot',
      bytesBase64: fakeImageBytes,
    });
    expect(media1.ok && media2.ok).toBe(true);
    if (!media1.ok || !media2.ok) return;
    expect(media2.refCount).toBe(2);
    expect(existsSync(media1.filePath)).toBe(true);

    // Deleting bm_img_1 decrements ref_count to 1 -> file MUST remain on disk!
    await svc.bookmarkDelete({
      partitionId: 'part_media',
      authorityEpoch: 2,
      mutationId: 'del_1',
      postId: 'bm_img_1',
      saveId: firstId,
    });
    expect(existsSync(media1.filePath)).toBe(true);

    // Late media upload targeting already-deleted bm_img_1 is rejected (TOMBSTONE_SUPPRESSED)
    const zombieMedia = await svc.storeMediaAsset({
      partitionId: 'part_media',
      authorityEpoch: 2,
      postId: 'bm_img_1',
      saveId: firstId,
      ext: 'webp',
      tier: 'snapshot',
      bytesBase64: fakeImageBytes,
    });
    expect(zombieMedia).toMatchObject({ ok: false, code: 'TOMBSTONE_SUPPRESSED' });

    // Deleting bm_img_2 drops ref_count to 0 -> moved to .trash and physically unlinked!
    await svc.bookmarkDelete({
      partitionId: 'part_media',
      authorityEpoch: 2,
      mutationId: 'del_2',
      postId: 'bm_img_2',
      saveId: secondId,
    });
    expect(existsSync(media1.filePath)).toBe(false);

    // 2,000-post archive import in 10 batches of 200 concurrent with searchPartition queries
    let totalAdded = 0;
    const importTasks: Promise<void>[] = [];
    for (let batch = 0; batch < 10; batch += 1) {
      const posts = Array.from({ length: 200 }, (_, idx) => {
        const n = batch * 200 + idx + 1;
        return {
          postId: `tm_${n}`,
          authorHandle: 'mori',
          authorName: 'Mori',
          publishedDate: '2025-06-15',
          text: `Archive timeline engineering note #${n} on rust sqlite worker`,
          externalLinks: [],
          source: 'official_archive' as const,
        };
      });
      importTasks.push(
        svc
          .timelineImportBatch({
            partitionId: 'part_media',
            authorityEpoch: 2,
            posts,
          })
          .then(res => {
            expect(res.ok).toBe(true);
            if (res.ok) totalAdded += res.added;
          }),
      );
      importTasks.push(
        svc
          .searchPartition({
            partitionId: 'part_media',
            querySeq: batch + 1,
            query: '去年6月',
            currentYear: 2026,
          })
          .then(res => {
            expect(res.ok).toBe(true);
          }),
      );
    }
    await Promise.all(importTasks);
    expect(totalAdded).toBe(2000);
  });

  test('covers ARCHITECTURE §4.2 deterministic merge (15+4-1=18 bookmarks, 102 footprints, 1 reminder) + all 9 symmetric fault injections', async () => {
    const baseNowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
    const { dir, svc } = await bootTempCore({ clock: () => baseNowMs });

    // 1. Seed standalone ExtensionIdbProvider (`part_01mori`, epoch 1):
    //    - 15 bookmarks (postId 9001..9015; 9001 marked `read` at baseNowMs - 1_000)
    //    - 2 due reminders (rem_9001 on 9001, rem_9002 on unread 9002)
    //    - 120 footprints (102 valid + 18 expired!)
    const extIdb = createExtensionIdbProvider(createMemoryExtensionDbBackend());
    await extIdb.ensurePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: 'acct_mori_01',
      footprintState: 'active',
      nowMs: baseNowMs - 10 * 86_400_000,
    });

    for (let i = 1; i <= 15; i += 1) {
      const postId = String(9000 + i);
      await extIdb.bookmarkUpsert({
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        mutationId: `ext_bm_${postId}`,
        requestCreatedAtMs: baseNowMs - 50_000,
        trigger: 'manual',
        post: {
          postId,
          authorHandle: 'author_ext',
          authorName: 'Ext Author',
          publishedDate: '2026-12-20',
          text: `Full extension bookmark text for post ${postId} with complete context`,
          isExcerpt: false,
          externalLinks: [{ url: `https://github.com/org/repo-${postId}`, label: `org/repo-${postId}` }],
        },
        nowMs: baseNowMs - 50_000,
      });
    }
    // Add 2 due reminders BEFORE marking 9001 read, then mark 9001 read at newer timestamp (baseNowMs - 1_000)
    await extIdb.addReminder({
      authorityEpoch: 1,
      reminderId: 'rem_9001',
      partitionId: 'part_01mori',
      postId: '9001',
      saveId: (await extIdb.getBookmark('part_01mori', '9001'))!.saveId,
      dueAtMs: baseNowMs + 86_400_000,
      state: 'due',
      reminderRev: 1,
      updatedAtMs: baseNowMs - 40_000,
    });
    await extIdb.addReminder({
      authorityEpoch: 1,
      reminderId: 'rem_9002',
      partitionId: 'part_01mori',
      postId: '9002',
      saveId: (await extIdb.getBookmark('part_01mori', '9002'))!.saveId,
      dueAtMs: baseNowMs + 86_400_000,
      state: 'due',
      reminderRev: 1,
      updatedAtMs: baseNowMs - 40_000,
    });
    await extIdb.bookmarkUpdateState({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      mutationId: 'ext_read_9001',
      requestCreatedAtMs: baseNowMs - 1_000,
      postId: '9001',
      saveId: (await extIdb.getBookmark('part_01mori', '9001'))!.saveId,
      status: 'read',
      nowMs: baseNowMs - 1_000,
    });

    // Insert 18 footprints 8 days ago (so they expire 1 day before baseNowMs), then 102 footprints within last 2 days
    // Note: footprintRecord purges expired on write, so write the 18 at t = baseNowMs - 8d, and the 102 at t = baseNowMs - 8d + 1s .. baseNowMs - 2d?
    // Wait: if we write at baseNowMs - 2d, the 8d ones would be purged during write! To have 18 expired rows physically sitting in IDB at migration time `baseNowMs`,
    // write 18 at `t1 = baseNowMs - 7d - 10_000` (expires at `baseNowMs - 10_000`) and 102 at `t2 = baseNowMs - 6d` (at `t2`, `t1` has NOT expired yet! Both 18 and 102 sit in IDB until `baseNowMs`!).
    const tEarly = baseNowMs - FOOTPRINT_TTL_MS - 10_000;
    for (let i = 1; i <= 18; i += 1) {
      await extIdb.footprintRecord({
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        clearEpoch: 1,
        post: {
          postId: `fp_exp_${i}`,
          authorHandle: 'seen_old',
          authorName: 'Old Seen',
          publishedDate: '2026-12-18',
          text: `Expired footprint #${i}`,
          externalLinks: [],
        },
        nowMs: tEarly,
      });
    }
    const tRecent = baseNowMs - 2 * 86_400_000; // Wait: at baseNowMs - 2d, tEarly + 7d = baseNowMs - 10s > baseNowMs - 2d (NOT expired yet!)
    for (let i = 1; i <= 102; i += 1) {
      await extIdb.footprintRecord({
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        clearEpoch: 1,
        post: {
          postId: `fp_valid_${i}`,
          authorHandle: 'seen_fresh',
          authorName: 'Fresh Seen',
          publishedDate: '2026-12-24',
          text: `Valid footprint #${i}`,
          externalLinks: [],
        },
        nowMs: tRecent + i,
      });
    }
    expect(await extIdb.countRawFootprintsInStore('part_01mori')).toBe(120);

    // 2. Pre-seed Desktop `core.sqlite` with 4 bookmarks in `part_01mori`:
    //    - Overlapping `9001` (`unread` at older `baseNowMs - 20_000`, short excerpt, plus extra link `https://docs.rs/tokio`)
    //    - Plus 3 unique desktop bookmarks `9101`, `9102`, `9103`!
    const rpc = createSharedCoreRpcClient({
      connectNative: () => createInProcessNativeHostPort({ userDataDir: dir }),
    });
    const router = createExtensionStorageRouter({ extIdb, sharedRpc: rpc });

    await svc.ensurePartition({ partitionId: 'part_01mori', displayHandle: 'mori', stableAccountId: 'acct_mori_01' });
    const paired = await router.pairWithSharedCore({
      pairingId: 'pair_mori_main',
      profileLabel: 'Profile Main',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_01',
      requestedPartitionId: 'part_01mori',
      nowMs: baseNowMs - 30_000,
    });
    expect(paired.ok).toBe(true);

    for (const [idx, postId] of ['9001', '9101', '9102', '9103'].entries()) {
      const r = await svc.bookmarkUpsert({
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        mutationId: `desk_seed_${idx}`,
        requestCreatedAtMs: baseNowMs - 25_000,
        trigger: 'manual',
        post: {
          postId,
          authorHandle: 'author_ext',
          authorName: 'Ext Author',
          publishedDate: '2026-12-20',
          text: postId === '9001' ? 'Short excerpt...' : `Desktop pre-existing bookmark ${postId}`,
          isExcerpt: postId === '9001',
          externalLinks: [{ url: `https://docs.rs/crate-${postId}`, label: `docs.rs/crate-${postId}` }],
        },
        nowMs: baseNowMs - 25_000,
      });
      expect(r.ok).toBe(true);
    }
    // Also place a stale `due` reminder on 9001 in Core to verify migration cancels it when 9001 resolves to `read`!
    await svc.addReminder({
      authorityEpoch: 2,
      reminderId: 'rem_core_9001',
      partitionId: 'part_01mori',
      postId: '9001',
      saveId: (await svc.getBookmark('part_01mori', '9001'))!.saveId,
      dueAtMs: baseNowMs + 3600_000,
      state: 'due',
      reminderRev: 1,
      updatedAtMs: baseNowMs - 20_000,
    });

    // --- FAULT ①: Forward interrupt right after source freeze ---
    const fault1 = await router.migratePartitionToSharedCore({
      partitionId: 'part_01mori',
      migrationId: 'mig_fwd_f1',
      nowMs: baseNowMs,
      faultStep: 'after_source_freeze',
    });
    expect(fault1.ok).toBe(false);
    expect((await extIdb.getAuthorityState('part_01mori'))?.mode).toBe('EXT_IDB');
    expect((await extIdb.getAuthorityState('part_01mori'))?.migrationPhase).toBe('IDLE');

    // --- FAULT ②: Forward SHA-256 mismatch & pre-commit abort ---
    const fault2a = await router.migratePartitionToSharedCore({
      partitionId: 'part_01mori',
      migrationId: 'mig_fwd_f2a',
      nowMs: baseNowMs,
      faultStep: 'corrupt_sha256',
    });
    expect(fault2a.ok).toBe(false);
    const fault2b = await router.migratePartitionToSharedCore({
      partitionId: 'part_01mori',
      migrationId: 'mig_fwd_f2b',
      nowMs: baseNowMs,
      faultStep: 'before_core_commit',
    });
    expect(fault2b.ok).toBe(false);
    expect((await extIdb.getAuthorityState('part_01mori'))?.mode).toBe('EXT_IDB');
    expect(await extIdb.countRawFootprintsInStore('part_01mori')).toBe(120);

    // --- FAULT ④: Write attempt during Forward Freeze (`FWD_COPY_VERIFY`) is blocked (`MIGRATION_FROZEN`) ---
    await extIdb.freezeForForwardMigration({
      partitionId: 'part_01mori',
      migrationId: 'mig_manual_freeze_check',
      nowMs: baseNowMs,
    });
    const blockedDuringFwd = await extIdb.bookmarkUpsert({
      partitionId: 'part_01mori',
      authorityEpoch: 1,
      mutationId: 'blocked_fwd_write',
      requestCreatedAtMs: baseNowMs,
      trigger: 'manual',
      post: {
        postId: '9999',
        authorHandle: 'x',
        authorName: 'X',
        publishedDate: '2026-12-26',
        text: 'Must be blocked during freeze',
        externalLinks: [],
      },
    });
    expect(blockedDuringFwd).toMatchObject({ ok: false, code: 'MIGRATION_FROZEN' });
    await extIdb.abortForwardMigration({
      partitionId: 'part_01mori',
      migrationId: 'mig_manual_freeze_check',
      nowMs: baseNowMs,
    });

    // --- FAULT ③: Forward commit succeeds in Core, but commit receipt is lost (`drop_commit_receipt`)! ---
    const fault3 = await router.migratePartitionToSharedCore({
      partitionId: 'part_01mori',
      migrationId: 'mig_fwd_commit_real',
      nowMs: baseNowMs,
      faultStep: 'drop_commit_receipt',
    });
    expect(fault3).toMatchObject({ ok: false, code: 'TIMEOUT_UNCONFIRMED' });
    // Extension MUST remain frozen in `FWD_COMMITTING` (zero split-brain unlock!)
    const stuckLocal = await extIdb.getAuthorityState('part_01mori');
    expect(stuckLocal?.migrationPhase).toBe('FWD_COMMITTING');
    // Reconnect reconciliation finishes the forward commit and purges all 120 raw footprints from old IDB!
    const reconciledFwd = await router.reconcilePendingMigration('part_01mori', baseNowMs);
    expect(reconciledFwd).toMatchObject({
      ok: true,
      reconciledMode: 'SHARED_SQLITE',
      authorityEpoch: 3,
      purgedFootprintCount: 120,
    });

    // Verify immediate & Day-8 old IDB footprint count is 0, and sealed IDB blocks direct writes!
    expect(await extIdb.countRawFootprintsInStore('part_01mori')).toBe(0);
    const sealedWrite = await extIdb.bookmarkUpsert({
      partitionId: 'part_01mori',
      authorityEpoch: 3,
      mutationId: 'illegal_sealed_write',
      requestCreatedAtMs: baseNowMs,
      trigger: 'manual',
      post: {
        postId: '8888',
        authorHandle: 'x',
        authorName: 'X',
        publishedDate: '2026-12-26',
        text: 'Sealed backup must reject',
        externalLinks: [],
      },
    });
    expect(sealedWrite).toMatchObject({ ok: false, code: 'FROZEN_SEALED_BACKUP' });

    expect(await extIdb.updatePartitionDisplayHandle({ partitionId: 'part_01mori', newDisplayHandle: 'bob' }))
      .toMatchObject({ ok: false, code: 'FROZEN_SEALED_BACKUP' });
    // Verify deterministic §4.2 merge outcomes in SQLite:
    // - 15 + 4 - 1 = 18 bookmarks
    // - 102 valid footprints (18 expired stripped)
    // - 9001 has status='read', full non-excerpt text, and BOTH external links (union)
    // - Only 1 active `due` reminder (`rem_9002`)
    const searchMerged = await router.searchPartition({
      partitionId: 'part_01mori',
      querySeq: 10,
      query: '',
      nowMs: baseNowMs,
    });
    expect(searchMerged.ok).toBe(true);
    const bm9001 = await router.getBookmark('part_01mori', '9001');
    expect(bm9001?.status).toBe('read');
    expect(bm9001?.isExcerpt).toBe(false);
    expect(bm9001?.externalLinks.map(l => l.url).sort()).toEqual([
      'https://docs.rs/crate-9001',
      'https://github.com/org/repo-9001',
    ]);
    const coreReminders = await svc.listReminders('part_01mori');
    expect(coreReminders.filter(r => r.state === 'due').map(r => r.reminderId)).toEqual(['rem_9002']);

    // --- FAULT ⑤: Reverse Migration (`SHARED_SQLITE -> EXT_IDB`) SHA-256 mismatch aborts cleanly ---
    const fault5 = await router.reverseMigratePartitionToExtensionIdb({
      partitionId: 'part_01mori',
      migrationId: 'mig_rev_f5',
      nowMs: baseNowMs + 1_000,
      faultStep: 'corrupt_sha256',
    });
    expect(fault5.ok).toBe(false);
    expect((await svc.getAuthorityState('part_01mori'))?.mode).toBe('SHARED_SQLITE');
    expect((await svc.getAuthorityState('part_01mori'))?.migrationPhase).toBe('IDLE');

    // --- FAULT ⑥ & ⑦: Reverse Migration blocks concurrent 19th desktop write (`MIGRATION_FROZEN`),
    //     survives lost commit receipt, reconciles to `EXT_IDB (epoch 3)` with all 18 bookmarks + 102 footprints! ---
    let blocked19thCode = '';
    const fault7 = await router.reverseMigratePartitionToExtensionIdb({
      partitionId: 'part_01mori',
      migrationId: 'mig_rev_real',
      nowMs: baseNowMs + 2_000,
      faultStep: 'drop_commit_receipt',
      onDuringSourceFreeze: async () => {
        const res19 = await svc.bookmarkUpsert({
          partitionId: 'part_01mori',
          authorityEpoch: 3,
          mutationId: 'desk_19th_during_rev_freeze',
          requestCreatedAtMs: baseNowMs + 2_000,
          trigger: 'manual',
          post: {
            postId: '9199',
            authorHandle: 'late',
            authorName: 'Late',
            publishedDate: '2026-12-26',
            text: '19th bookmark during REV_FREEZING',
            externalLinks: [],
          },
        });
        if (!res19.ok) blocked19thCode = res19.code;
      },
    });
    expect(blocked19thCode).toBe('MIGRATION_FROZEN');
    expect(fault7).toMatchObject({ ok: false, code: 'TIMEOUT_UNCONFIRMED' });

    const reconciledRev = await router.reconcilePendingMigration('part_01mori', baseNowMs + 3_000);
    expect(reconciledRev).toMatchObject({
      ok: true,
      reconciledMode: 'EXT_IDB',
      authorityEpoch: 4,
    });
    expect(await extIdb.countRawFootprintsInStore('part_01mori')).toBe(102);
    const extSearchAfterRev = await router.searchPartition({
      partitionId: 'part_01mori',
      querySeq: 20,
      query: 'crate-9103',
      nowMs: baseNowMs + 3_000,
    });
    expect(extSearchAfterRev.ok && extSearchAfterRev.items.length).toBe(1);

    // Migrate forward once more (`epoch 4 -> 5`) to test Faults ⑧ (Core quit) & ⑨ (trashed core.sqlite recovery)
    const fwdAgain = await router.migratePartitionToSharedCore({
      partitionId: 'part_01mori',
      migrationId: 'mig_fwd_again',
      nowMs: baseNowMs + 4_000,
    });
    expect(fwdAgain).toMatchObject({
      ok: true,
      authorityEpoch: 5,
      mergedStats: { bookmarks: 18, validFootprints: 102, activeReminders: 1 },
    });
    // Day 8 check on sealed old IDB: still 0 raw footprints!
    expect(await extIdb.countRawFootprintsInStore('part_01mori')).toBe(0);

    // --- FAULT ⑧: Desktop quits (`svc.stop()`) -> router returns `CORE_UNAVAILABLE` with honest prompt & 0 writes to sealed IDB! ---
    await svc.stop();
    rpc.disconnectNow();

    const offlineSave = await router.bookmarkUpsert({
      partitionId: 'part_01mori',
      authorityEpoch: 5,
      mutationId: 'offline_mut_1',
      requestCreatedAtMs: baseNowMs + 5_000,
      trigger: 'manual',
      post: {
        postId: '9876',
        authorHandle: 'offline',
        authorName: 'Offline',
        publishedDate: '2026-12-26',
        text: 'Saved while desktop is closed',
        externalLinks: [],
      },
    });
    expect(offlineSave).toMatchObject({
      ok: false,
      code: 'CORE_UNAVAILABLE',
      userMessage: '已存到 X，本机未保存。启动 X-Helper 后可重试',
    });
    expect(await extIdb.getBookmark('part_01mori', '9876')).toBeNull();

    // --- FAULT ⑨: Trashed `core.sqlite` disaster recovery requires explicit warning ack & mints a brand-new `partitionId`! ---
    const unacked = await extIdb.recoverFromSealedBackupToNewPartition({
      sealedPartitionId: 'part_01mori',
      newPartitionId: 'part_01mori_recovered',
      acknowledgePointInTimeLossWarning: false,
    });
    expect(unacked).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    const recovered = await extIdb.recoverFromSealedBackupToNewPartition({
      sealedPartitionId: 'part_01mori',
      newPartitionId: 'part_01mori_recovered',
      acknowledgePointInTimeLossWarning: true,
      nowMs: baseNowMs + 10_000,
    });
    expect(recovered).toMatchObject({
      ok: true,
      recoveredBookmarks: 18,
      recoveredFootprints: 0,
    });
    if (recovered.ok) {
      expect(recovered.newLedger.partitionId).toBe('part_01mori_recovered');
      expect(recovered.newLedger.mode).toBe('EXT_IDB');
    }
  });
});
