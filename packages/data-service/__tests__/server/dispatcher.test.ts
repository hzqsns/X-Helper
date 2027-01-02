import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalCoreService, type VerifiedOpenRefCardContext } from '@xh/data-service';
import { dispatchSocketRpc } from '../../server/dispatcher';

const WORKER_SCRIPT_PATH = resolve('apps/desktop/dist/core-sqlite-worker.cjs');

async function scanDirectoryStrict(dir: string, canary: string): Promise<{ scannedFiles: number; hits: string[] }> {
  const needle = Buffer.from(canary, 'utf8');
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
        if (raw.includes(needle)) {
          hits.push(full);
        }
      }
    }
  }

  await walk(dir);
  return { scannedFiles, hits };
}

describe('dispatchSocketRpc for desk.pingRefReady and desk.openRefCard', () => {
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

  it('enforces pairing, partition, sourceViewer, send_ref_card capability, payload bounds, guiReady, and zero SQLite disk residue', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-ref-dispatch-'));
    cleanupDirs.push(dir);

    let guiReady = true;
    const delivered: VerifiedOpenRefCardContext[] = [];
    const openRefCard = vi.fn(async (ctx: VerifiedOpenRefCardContext) => {
      delivered.push(ctx);
      return {
        ok: true as const,
        reqId: ctx.reqId,
        cardId: `ref_${delivered.length}`,
        uiReady: true as const,
        deduplicated: false,
      };
    });

    const svc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      approvePairing: async () => true,
      guiReady: () => guiReady,
      openRefCard,
    });
    await svc.start();
    activeServices.push(svc);

    const canary = 'unsaved_ephemeral_canary_zero_disk_991122';
    const validPost = {
      postId: '880011',
      authorHandle: 'linmo_dev',
      authorName: '林默',
      publishedDate: '2026-12-28',
      text: `测试不落盘临时正文 ${canary}`,
      isExcerpt: false,
      externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'electron/fuses' }],
    };

    // 1. Unpaired call rejected
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rpc_1',
        op: 'desk.openRefCard',
        payload: {
          partitionId: 'part_01mori',
          reqId: 'r_unpaired',
          sourceViewer: 'mori',
          displayedPost: validPost,
        },
      }),
    ).toMatchObject({ ok: false, code: 'UNPAIRED' });

    // 2. Pairing WITHOUT `send_ref_card` (only `read_search` + `write_bookmarks`) -> FORBIDDEN
    const noRefPair = await svc.pairProfile({
      profileLabel: 'Bookmarks Only',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori',
      requestedPartitionId: 'part_01mori',
      capabilities: ['read_search', 'write_bookmarks'],
    });
    expect(noRefPair.ok).toBe(true);
    if (!noRefPair.ok) return;
    const noRefAuth = {
      pairingId: noRefPair.grant.pairingId,
      partitionId: noRefPair.grant.partitionId,
      sessionEpoch: noRefPair.grant.sessionEpoch,
      authRev: noRefPair.grant.authRev,
    };

    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rpc_2',
        op: 'desk.openRefCard',
        auth: noRefAuth,
        payload: {
          partitionId: 'part_01mori',
          reqId: 'r_denied_cap',
          sourceViewer: 'mori',
          displayedPost: validPost,
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(openRefCard).not.toHaveBeenCalled();

    // 3. Minimal pairing WITH ONLY `send_ref_card` (no `write_bookmarks`, still in EXT_IDB mode)
    const refOnlyPair = await svc.pairProfile({
      profileLabel: 'Minimal Ref Sender',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori',
      requestedPartitionId: 'part_01mori',
      capabilities: ['send_ref_card'],
    });
    expect(refOnlyPair.ok).toBe(true);
    if (!refOnlyPair.ok) return;
    const refOnlyAuth = {
      pairingId: refOnlyPair.grant.pairingId,
      partitionId: refOnlyPair.grant.partitionId,
      sessionEpoch: refOnlyPair.grant.sessionEpoch,
      authRev: refOnlyPair.grant.authRev,
    };

    // `desk.pingRefReady` checks readiness without invoking `openRefCard`
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rpc_3',
        op: 'desk.pingRefReady',
        auth: refOnlyAuth,
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({
      ok: true,
      data: { guiReady: true },
    });
    expect(openRefCard).not.toHaveBeenCalled();

    // Wrong partition or mismatched sourceViewer -> FORBIDDEN
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rpc_4',
        op: 'desk.openRefCard',
        auth: refOnlyAuth,
        payload: {
          partitionId: 'part_02work',
          reqId: 'r_wrong_part',
          sourceViewer: 'mori',
          displayedPost: validPost,
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rpc_5',
        op: 'desk.openRefCard',
        auth: refOnlyAuth,
        payload: {
          partitionId: 'part_01mori',
          reqId: 'r_wrong_viewer',
          sourceViewer: 'alice',
          displayedPost: validPost,
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Invalid payload (non-HTTPS link) -> INVALID_INPUT
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rpc_6',
        op: 'desk.openRefCard',
        auth: refOnlyAuth,
        payload: {
          partitionId: 'part_01mori',
          reqId: 'r_bad_url',
          sourceViewer: 'mori',
          displayedPost: {
            ...validPost,
            externalLinks: [{ url: 'javascript:alert(1)', label: 'xss' }],
          },
        },
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

    // GUI offline -> DESKTOP_GUI_OFFLINE, host callback NOT called
    guiReady = false;
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'rpc_7',
        op: 'desk.openRefCard',
        auth: refOnlyAuth,
        payload: {
          partitionId: 'part_01mori',
          reqId: 'r_gui_off',
          sourceViewer: 'mori',
          displayedPost: validPost,
        },
      }),
    ).toEqual({
      reqId: 'rpc_7',
      ok: false,
      code: 'DESKTOP_GUI_OFFLINE',
      error: '桌面参考窗未运行，未发送',
    });
    expect(openRefCard).not.toHaveBeenCalled();

    // GUI online -> delivered to host callback, while `send_ref_card` still CANNOT write bookmarks
    guiReady = true;
    const okRes = await dispatchSocketRpc(svc, {
      reqId: 'rpc_8',
      op: 'desk.openRefCard',
      auth: refOnlyAuth,
      payload: {
        partitionId: 'part_01mori',
        reqId: 'r_deliver_1',
        sourceViewer: 'mori',
        displayedPost: validPost,
      },
    });
    expect(okRes).toEqual({
      reqId: 'rpc_8',
      ok: true,
      data: {
        ok: true,
        reqId: 'r_deliver_1',
        cardId: 'ref_1',
        uiReady: true,
        deduplicated: false,
      },
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.pairingId).toBe(refOnlyPair.grant.pairingId);
    expect(delivered[0]?.grantCapabilities).toEqual(['send_ref_card']);

    const illegalWrite = await dispatchSocketRpc(svc, {
      reqId: 'rpc_9',
      op: 'store.bookmarkUpsert',
      auth: refOnlyAuth,
      payload: {
        partitionId: 'part_01mori',
        authorityEpoch: 1,
        mutationId: 'm_illegal',
        requestCreatedAtMs: 1000,
        trigger: 'manual',
        post: validPost,
      },
    });
    expect(illegalWrite).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Stop service (flushes SQLite WAL) and strictly audit every file on disk without swallowing read errors
    await svc.stop();
    activeServices.pop();

    const scan = await scanDirectoryStrict(dir, canary);
    expect(scan.scannedFiles).toBeGreaterThan(0);
    expect(scan.hits).toEqual([]);
  });

  it('enforces read_search capability, partition match, and SHARED_SQLITE mode on store.watchPartition / store.unwatchPartition', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-watch-dispatch-'));
    cleanupDirs.push(dir);

    const svc = new LocalCoreService({
      userDataDir: dir,
      workerScriptPath: WORKER_SCRIPT_PATH,
      approvePairing: async () => true,
    });
    await svc.start();
    activeServices.push(svc);

    // 1. Unpaired rejected
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'w_1',
        op: 'store.watchPartition',
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({ ok: false, code: 'UNPAIRED' });

    // 2. `send_ref_card`-only grant lacks `read_search` -> FORBIDDEN
    const refOnly = await svc.pairProfile({
      profileLabel: 'Ref Only',
      incomingHandle: '@mori',
      requestedPartitionId: 'part_01mori',
      capabilities: ['send_ref_card'],
    });
    expect(refOnly.ok).toBe(true);
    if (!refOnly.ok) return;
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'w_2',
        op: 'store.watchPartition',
        auth: {
          pairingId: refOnly.grant.pairingId,
          partitionId: refOnly.grant.partitionId,
          sessionEpoch: refOnly.grant.sessionEpoch,
          authRev: refOnly.grant.authRev,
        },
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 3. `read_search` grant while partition is still EXT_IDB -> EPOCH_MISMATCH
    const readerPair = await svc.pairProfile({
      profileLabel: 'Reader',
      incomingHandle: '@mori',
      requestedPartitionId: 'part_01mori',
      explicitConfirmPartitionId: 'part_01mori',
      confirmedMode: 'EXT_IDB',
      capabilities: ['read_search'],
    });
    expect(readerPair.ok).toBe(true);
    if (!readerPair.ok) return;
    const readerAuth = {
      pairingId: readerPair.grant.pairingId,
      partitionId: readerPair.grant.partitionId,
      sessionEpoch: readerPair.grant.sessionEpoch,
      authRev: readerPair.grant.authRev,
    };

    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'w_3',
        op: 'store.watchPartition',
        auth: readerAuth,
        payload: { partitionId: 'part_01mori' },
      }),
    ).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });

    // Wrong partition -> FORBIDDEN
    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'w_4',
        op: 'store.watchPartition',
        auth: readerAuth,
        payload: { partitionId: 'part_02other' },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 4. Shared SHARED_SQLITE partition allows watch & unwatch and searchPartition includes partitionRevision
    await svc.ensurePartition({
      partitionId: 'part_03shared',
      displayHandle: 'mori',
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
    });
    const sharedPair = await svc.pairProfile({
      profileLabel: 'Shared Reader',
      incomingHandle: '@mori',
      requestedPartitionId: 'part_03shared',
      explicitConfirmPartitionId: 'part_03shared',
      confirmedMode: 'SHARED_SQLITE',
      capabilities: ['read_search'],
    });
    expect(sharedPair.ok).toBe(true);
    if (!sharedPair.ok) return;
    const sharedAuth = {
      pairingId: sharedPair.grant.pairingId,
      partitionId: sharedPair.grant.partitionId,
      sessionEpoch: sharedPair.grant.sessionEpoch,
      authRev: sharedPair.grant.authRev,
    };

    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'w_5',
        op: 'store.watchPartition',
        auth: sharedAuth,
        payload: { partitionId: 'part_03shared' },
      }),
    ).toEqual({
      reqId: 'w_5',
      ok: true,
      data: { watching: true, partitionId: 'part_03shared', revision: 0 },
    });

    const searched = await dispatchSocketRpc(svc, {
      reqId: 'w_6',
      op: 'store.searchPartition',
      auth: sharedAuth,
      payload: { partitionId: 'part_03shared', querySeq: 1, query: '', scope: 'bookmarks' },
    });
    expect(searched).toMatchObject({
      ok: true,
      data: { partitionRevision: 0, items: [] },
    });

    expect(
      await dispatchSocketRpc(svc, {
        reqId: 'w_7',
        op: 'store.unwatchPartition',
        auth: sharedAuth,
        payload: { partitionId: 'part_03shared' },
      }),
    ).toEqual({
      reqId: 'w_7',
      ok: true,
      data: { watching: false, partitionId: 'part_03shared' },
    });
  });
});
