import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalCoreService } from '@xh/data-service';
import { sameDisplayedRefCardPost } from '@xh/contracts';
import type { ReferenceCardData } from '../../apps/desktop/src/ipc/registry';
import { saveReferenceToOriginPartition } from '../../apps/desktop/src/main/business/bookmarks';
import { createReferenceCardSessionManager } from '../../apps/desktop/src/main/business/reference-card';
import { startNativeHostBridge, writeNativeFrame } from '../../apps/desktop/src/native-host/bridge';
import { createExtensionStorageRouter } from '../../apps/extension/src/main/composition/router';
import {
  createSharedCoreRpcClient,
  type NativeMessagingPortLike,
} from '../../apps/extension/src/main/core/native-messaging/core-rpc-client';
import { createExtensionIdbProvider } from '../../apps/extension/src/main/core/storage/repositories';
import { createMemoryExtensionDbBackend } from '../fixtures/memory';

const WORKER_SCRIPT_PATH = resolve('apps/desktop/dist/core-sqlite-worker.cjs');
const VALID_EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/';

function createInProcessNativeHostPort(userDataDir: string): NativeMessagingPortLike {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const msgListeners = new Set<(msg: unknown) => void>();
  const discListeners = new Set<() => void>();
  let outBuf = Buffer.alloc(0);
  let disconnected = false;

  const session = startNativeHostBridge({
    stdin,
    stdout,
    originArg: VALID_EXT_ORIGIN,
    allowedExtensionIds: ['a'.repeat(32)],
    userDataDir,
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

async function scanDirectoryStrict(dir: string, canaries: readonly string[]): Promise<{ scannedFiles: number; hits: string[] }> {
  const needles = canaries.map(c => ({ canary: c, buf: Buffer.from(c, 'utf8') }));
  let scannedFiles = 0;
  const hits: string[] = [];

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const raw = await readFile(full);
        scannedFiles += 1;
        for (const { canary, buf } of needles) {
          if (raw.includes(buf)) {
            hits.push(`${full}:${canary}`);
          }
        }
      }
    }
  }

  await walk(dir);
  return { scannedFiles, hits };
}

describe('DT-01 cross-app Native Messaging + LocalCoreService + ReferenceCardSessionManager integration', () => {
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

  it('delivers over Native Messaging bridge with honest render wait, cardId rotation across origins/snapshots, minimal send_ref_card guard, and zero unsaved disk residue', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-dt01-integ-'));
    cleanupDirs.push(dir);

    const guiReady = true;
    let activeCard: ReferenceCardData | null = null;
    let cardSeq = 0;
    let renderGate: (() => Promise<void>) | null = null;

    const refSession = createReferenceCardSessionManager({
      guiReady: () => guiReady,
      getActiveCard: () => activeCard,
      pinCard: card => {
        const reuse =
          activeCard !== null &&
          activeCard.sourcePartitionId === card.sourcePartitionId &&
          activeCard.sourceDisplayHandle === card.sourceDisplayHandle &&
          (activeCard.originPairingId ?? undefined) === (card.originPairingId ?? undefined) &&
          sameDisplayedRefCardPost(activeCard.row, card.row);
        const cardId = reuse && activeCard ? activeCard.cardId : `ref_${++cardSeq}`;
        activeCard = { ...card, cardId };
        return activeCard;
      },
      releaseFailedCard: cardId => {
        if (activeCard?.cardId === cardId) {
          activeCard = null;
        }
      },
      waitUntilWindowReady: async () => {
        if (renderGate) {
          await renderGate();
        }
      },
    });

    const svc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      approvePairing: async () => true,
      guiReady: () => guiReady,
      openRefCard: ctx => refSession.openFromExtension(ctx),
    });
    await svc.start();
    activeServices.push(svc);

    const rpc = createSharedCoreRpcClient({
      connectNative: () => createInProcessNativeHostPort(dir),
    });

    try {
      const unsavedCanaryA = 'dt01_integ_unsaved_alpha_771122';
      const unsavedCanaryB = 'dt01_integ_unsaved_beta_883344';
      const savedText = 'dt01_integ_explicitly_saved_bookmark_995566';

      const postA = {
        postId: '701',
        authorHandle: 'linmo_dev',
        authorName: '林默',
        publishedDate: '2026-12-29',
        text: `第一来源临时参考正文 ${unsavedCanaryA}`,
        isExcerpt: false,
        externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'electron/fuses' }],
      };

      // 1. Minimal `send_ref_card`-only grant delivers card in EXT_IDB mode, shares in-flight render wait, and blocks saveActiveCard
      const minPair = await svc.pairProfile({
        profileLabel: 'Minimal Sender Profile',
        incomingHandle: '@mori',
        incomingStableAccountId: 'acct_mori',
        requestedPartitionId: 'part_01mori',
        capabilities: ['send_ref_card'],
      });
      expect(minPair.ok).toBe(true);
      if (!minPair.ok) return;
      const minAuth = {
        pairingId: minPair.grant.pairingId,
        partitionId: minPair.grant.partitionId,
        sessionEpoch: minPair.grant.sessionEpoch,
        authRev: minPair.grant.authRev,
      };

      // First attempt fails window render -> must NOT return uiReady:true, must release activeCard, and retry must succeed!
      renderGate = async () => {
        throw new Error('RENDER_FAILED');
      };
      const failedDeliver = await rpc.openRefCard(minAuth, {
        partitionId: 'part_01mori',
        reqId: 'req_retryable_1',
        sourceViewer: 'mori',
        displayedPost: postA,
      });
      expect(failedDeliver).toEqual({
        ok: false,
        code: 'DESKTOP_GUI_OFFLINE',
        error: '桌面参考窗未运行，未发送',
      });
      expect(activeCard).toBeNull();

      // Concurrent duplicate reqId waits on real render completion instead of resolving early
      let releaseRender!: () => void;
      let resolvedCount = 0;
      renderGate = () =>
        new Promise<void>(r => {
          releaseRender = r;
        });

      const p1 = rpc
        .openRefCard(minAuth, {
          partitionId: 'part_01mori',
          reqId: 'req_retryable_1',
          sourceViewer: 'mori',
          displayedPost: postA,
        })
        .then(res => {
          resolvedCount += 1;
          return res;
        });
      const p2 = rpc
        .openRefCard(minAuth, {
          partitionId: 'part_01mori',
          reqId: 'req_retryable_1',
          sourceViewer: 'mori',
          displayedPost: postA,
        })
        .then(res => {
          resolvedCount += 1;
          return res;
        });

      await new Promise(r => setTimeout(r, 30));
      expect(resolvedCount).toBe(0);
      releaseRender();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual({
        ok: true,
        reqId: 'req_retryable_1',
        cardId: 'ref_2',
        uiReady: true,
        deduplicated: false,
      });
      expect(r2).toEqual({
        ok: true,
        reqId: 'req_retryable_1',
        cardId: 'ref_2',
        uiReady: true,
        deduplicated: true,
      });
      renderGate = null;

      // Attempting Desktop save on a card from `send_ref_card`-only grant is rejected with FORBIDDEN
      const illegalSave = await refSession.saveActiveCard({
        cardId: 'ref_2',
        getCurrentSelectedPartitionId: () => 'part_01mori',
        createMutationId: () => 'mut_denied',
        nowMs: 2000,
        isCoreReady: () => svc.isReady(),
        listPairings: () => svc.listPairings(),
        persistToOriginPartition: req => saveReferenceToOriginPartition(req, svc),
      });
      expect(illegalSave).toMatchObject({ ok: false, code: 'FORBIDDEN' });

      // 2. Second pairing for same partition (`part_01mori`) with full capabilities -> sending same postId with new snapshot mints a NEW cardId (`ref_3`)!
      const fullPair = await svc.pairProfile({
        profileLabel: 'Full Paired Profile',
        incomingHandle: '@mori',
        incomingStableAccountId: 'acct_mori',
        requestedPartitionId: 'part_01mori',
        capabilities: ['read_search', 'write_bookmarks', 'send_ref_card', 'import_delete'],
      });
      expect(fullPair.ok).toBe(true);
      if (!fullPair.ok) return;
      const fullAuth = {
        pairingId: fullPair.grant.pairingId,
        partitionId: fullPair.grant.partitionId,
        sessionEpoch: fullPair.grant.sessionEpoch,
        authRev: fullPair.grant.authRev,
      };

      const secondSourceRes = await rpc.openRefCard(fullAuth, {
        partitionId: 'part_01mori',
        reqId: 'req_second_origin',
        sourceViewer: 'mori',
        displayedPost: {
          ...postA,
          text: `第二来源不同快照临时正文 ${unsavedCanaryB}`,
        },
      });
      expect(secondSourceRes).toEqual({
        ok: true,
        reqId: 'req_second_origin',
        cardId: 'ref_3',
        uiReady: true,
        deduplicated: false,
      });

      // Dismiss unsaved card before migrating and sending a third card to save explicitly
      activeCard = null;
      refSession.clearAll();

      // Migrate `part_01mori` to `SHARED_SQLITE` through real ExtensionStorageRouter over Native Messaging
      const extIdb = createExtensionIdbProvider(createMemoryExtensionDbBackend());
      await extIdb.ensurePartition({ partitionId: 'part_01mori', displayHandle: 'mori' });
      const router = createExtensionStorageRouter({ extIdb, sharedRpc: rpc });
      router.setPairingAuth(fullAuth);
      const migRes = await router.migratePartitionToSharedCore({
        partitionId: 'part_01mori',
        migrationId: 'mig_dt01_integ',
      });
      expect(migRes.ok).toBe(true);

      // Set up a second isolated shared partition (`part_02other`) and watch both partitions on separate Native Messaging clients
      await svc.ensurePartition({
        partitionId: 'part_02other',
        displayHandle: 'alice',
        mode: 'SHARED_SQLITE',
        authorityEpoch: 2,
      });
      const otherPair = await svc.pairProfile({
        profileLabel: 'Other Partition Watcher',
        incomingHandle: '@alice',
        incomingStableAccountId: 'acct_alice',
        requestedPartitionId: 'part_02other',
        explicitConfirmPartitionId: 'part_02other',
        confirmedMode: 'SHARED_SQLITE',
        capabilities: ['read_search', 'write_bookmarks'],
      });
      expect(otherPair.ok).toBe(true);
      if (!otherPair.ok) return;
      const otherAuth = {
        pairingId: otherPair.grant.pairingId,
        partitionId: otherPair.grant.partitionId,
        sessionEpoch: otherPair.grant.sessionEpoch,
        authRev: otherPair.grant.authRev,
      };

      const rpcOther = createSharedCoreRpcClient({
        connectNative: () => createInProcessNativeHostPort(dir),
      });
      const moriInvalidations: { partitionId: string; revision: number }[] = [];
      const otherInvalidations: { partitionId: string; revision: number }[] = [];
      const unsubMori = rpc.onPartitionInvalidated(ev => moriInvalidations.push(ev));
      const unsubOther = rpcOther.onPartitionInvalidated(ev => otherInvalidations.push(ev));

      try {
        // `send_ref_card`-only auth CANNOT subscribe to `store.watchPartition`!
        expect(await rpc.acquirePartitionWatch(minAuth)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
        expect(await rpc.acquirePartitionWatch(fullAuth)).toMatchObject({ ok: true });
        expect(await rpcOther.acquirePartitionWatch(otherAuth)).toMatchObject({ ok: true });

        const thirdRes = await rpc.openRefCard(fullAuth, {
          partitionId: 'part_01mori',
          reqId: 'req_to_save',
          sourceViewer: 'mori',
          displayedPost: {
            ...postA,
            postId: '702',
            text: savedText,
          },
        });
        expect(thirdRes).toEqual({
          ok: true,
          reqId: 'req_to_save',
          cardId: 'ref_4',
          uiReady: true,
          deduplicated: false,
        });

        // Cross-partition confirmation required when Desktop is viewing `part_02other`, then explicit confirm writes ONLY to `part_01mori`
        const needConfirm = await refSession.saveActiveCard({
          cardId: 'ref_4',
          confirmCrossPartition: false,
          getCurrentSelectedPartitionId: () => 'part_02other',
          createMutationId: () => 'mut_save_702',
          nowMs: 4000,
          isCoreReady: () => svc.isReady(),
          listPairings: () => svc.listPairings(),
          persistToOriginPartition: req => saveReferenceToOriginPartition(req, svc),
        });
        expect(needConfirm).toMatchObject({ ok: false, requiresConfirm: true, savedHandle: 'mori' });
        expect(moriInvalidations).toEqual([]);
        expect(otherInvalidations).toEqual([]);

        const savedOk = await refSession.saveActiveCard({
          cardId: 'ref_4',
          confirmCrossPartition: true,
          getCurrentSelectedPartitionId: () => 'part_02other',
          createMutationId: () => 'mut_save_702',
          nowMs: 4001,
          isCoreReady: () => svc.isReady(),
          listPairings: () => svc.listPairings(),
          persistToOriginPartition: req => saveReferenceToOriginPartition(req, svc),
        });
        expect(savedOk).toEqual({ ok: true, savedHandle: 'mori' });

        await new Promise(r => setTimeout(r, 30));
        expect(moriInvalidations).toHaveLength(1);
        expect(moriInvalidations[0]?.partitionId).toBe('part_01mori');
        expect(otherInvalidations).toEqual([]);

        // Revoking pairing immediately stops any further invalidation events to that socket watch
        await svc.revokePairing(fullPair.grant.pairingId, 4002);
        await svc.bookmarkUpdateState({
          saveId: (await svc.getBookmark('part_01mori', '702'))!.saveId,
          partitionId: 'part_01mori',
          authorityEpoch: (await svc.getAuthorityState('part_01mori'))!.authorityEpoch,
          mutationId: 'mut_read_after_revoke',
          requestCreatedAtMs: 4003,
          postId: '702',
          status: 'read',
        });
        await new Promise(r => setTimeout(r, 30));
        expect(moriInvalidations).toHaveLength(1);

        // Reverse-migrating `part_02other` back to EXT_IDB emits the final transition invalidation,
        // clears `part_02other` from `peerWatches`, and stops any subsequent pushes!
        const revFreeze = await svc.freezeAndExportForReverseMigration({
          partitionId: 'part_02other',
          migrationId: 'mig_rev_other',
          nowMs: 4010,
        });
        expect(revFreeze.ok).toBe(true);
        const revCommit = await svc.commitReverseMigration('part_02other', 'mig_rev_other', 4011);
        expect(revCommit.ok).toBe(true);
        await new Promise(r => setTimeout(r, 30));
        expect(otherInvalidations).toHaveLength(1);
        expect(otherInvalidations[0]?.partitionId).toBe('part_02other');

        svc.notifyPartitionInvalidated('part_02other');
        await new Promise(r => setTimeout(r, 30));
        expect(otherInvalidations).toHaveLength(1);
        expect(await rpcOther.acquirePartitionWatch(otherAuth)).toMatchObject({
          ok: false,
          code: 'EPOCH_MISMATCH',
        });
      } finally {
        unsubMori();
        unsubOther();
        rpcOther.disconnectNow();
      }

      const bm = await svc.getBookmark('part_01mori', '702');
      expect(bm?.text).toBe(savedText);

      // Flush & close service, then audit every file on disk without swallowing any fs errors
      rpc.disconnectNow();
      await svc.stop();
      activeServices.pop();

      const unsavedAudit = await scanDirectoryStrict(dir, [unsavedCanaryA, unsavedCanaryB]);
      expect(unsavedAudit.scannedFiles).toBeGreaterThan(0);
      expect(unsavedAudit.hits).toEqual([]);

      const savedAudit = await scanDirectoryStrict(dir, [savedText]);
      expect(savedAudit.hits.length).toBeGreaterThan(0);
    } finally {
      rpc.disconnectNow();
    }
  });
});
