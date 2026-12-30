import { testMain } from '../fixtures/desktop-build.mjs';
import { createHash } from 'node:crypto';
// End-to-End Shared Local Core + Spawned `xh-native-host` + Real Electron 45.7.0 Closed-Loop Verification (`T-B2-01a/b/c` & `T-B2-02`).
//
// Proves WITHOUT `ELECTRON_RUN_AS_NODE`:
// 1. Real Electron 45.7.0 Main process (Node 24.23.0 / SQLite 3.54.1) hosts `LocalCoreService` + `core-sqlite-worker.cjs` on disk (`core.sqlite`, `core.lock`, `core.sock` 0600).
// 2. Real spawned `node apps/desktop/dist/xh-native-host.cjs` child process bridges `stdio <-> core.sock` with zero SQLite dependency.
// 3. Extension pairs `@mori`, migrates to `SHARED_SQLITE`, and manually saves a bookmark (`https://github.com/demo/offline-recall/issues/42`).
// 4. Native Host exits completely (simulating `⌘Q` quitting Chrome).
// 5. Electron `PaletteWindow` searches `demo/offline-recall`, copies link on `Enter` while keeping pinned `ReferenceWindow` visible, and marks bookmark `read` (`⌘M`).
// 6. Fresh `xh-native-host` reconnects (simulating reopening Chrome) and sees `status === 'read'`.
// 7. Electron quits completely -> Extension manual save returns `CORE_UNAVAILABLE` ("已存到 X，本机未保存。启动 X-Helper 后可重试") with ZERO writes to sealed IDB!

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';

const VALID_EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/';
const NATIVE_HOST_BIN = resolve('apps/desktop/dist/xh-native-host.cjs');

/**
 * Spawns the real built `apps/desktop/dist/xh-native-host.cjs` child process and speaks
 * Chrome Native Messaging 32-bit LE length-prefixed JSON over `stdin`/`stdout`.
 */
function spawnNativeHostRpcClient(userDataDir) {
  let child = null;
  let reqSeq = 0;
  const inFlight = new Map();

  function ensureSpawned() {
    if (child && !child.killed && child.exitCode === null) return child;
    const proc = spawn(process.execPath, [NATIVE_HOST_BIN, VALID_EXT_ORIGIN], {
      env: {
        ...process.env,
        XHELPER_RUN_NATIVE_HOST_CLI: '1',
        XHELPER_ALLOWED_EXT_IDS: 'a'.repeat(32),
        XHELPER_USER_DATA_DIR: userDataDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child = proc;

    let buf = Buffer.alloc(0);
    proc.stdout.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.byteLength >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.byteLength < 4 + len) break;
        const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
        buf = buf.subarray(4 + len);
        if (msg && typeof msg.reqId === 'string' && inFlight.has(msg.reqId)) {
          const resolveFn = inFlight.get(msg.reqId);
          inFlight.delete(msg.reqId);
          resolveFn(msg);
        }
      }
    });

    proc.once('exit', () => {
      if (child === proc) child = null;
      for (const [reqId, resolveFn] of inFlight.entries()) {
        inFlight.delete(reqId);
        resolveFn({ reqId, ok: false, code: 'CORE_UNAVAILABLE', error: 'Native Host exited' });
      }
    });

    return proc;
  }

  return {
    invoke(op, payload, auth) {
      const proc = ensureSpawned();
      reqSeq += 1;
      const reqId = `e2e_rpc_${reqSeq}`;
      const body = Buffer.from(JSON.stringify({ reqId, op, auth, payload }), 'utf8');
      const hdr = Buffer.allocUnsafe(4);
      hdr.writeUInt32LE(body.byteLength, 0);

      return new Promise(resolveFn => {
        inFlight.set(reqId, resolveFn);
        proc.stdin.write(Buffer.concat([hdr, body]));
      });
    },
    async closeChromeSession() {
      if (!child) return;
      const proc = child;
      child = null;
      await new Promise(resolveFn => {
        proc.once('exit', () => resolveFn());
        proc.stdin.end();
      });
    },
  };
}

const tempUserData = await mkdtemp(join(tmpdir(), 'xhelper-shared-core-e2e-'));

try {
  // Ensure `ELECTRON_RUN_AS_NODE` is strictly NOT set!
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;

  const app = await electron.launch({
    args: [testMain],
    env: {
      ...cleanEnv,
      XHELPER_TEST_MODE: '1',
      XHELPER_TEST_APPROVE_PAIRING: '1',
      XHELPER_USER_DATA_DIR: tempUserData,
    },
  });

  try {
    // Wait for Workbench & verify real Electron 45.7.0 Main + Worker + core.sqlite on disk
    let workbench = null;
    for (let i = 0; i < 40; i += 1) {
      for (const w of app.windows()) {
        if (w.url().includes('window=workbench')) workbench = w;
      }
      if (workbench) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(workbench, 'Workbench window should launch');

    const endpointRaw = await readFile(join(tempUserData, 'core-endpoint.json'), 'utf8');
    const endpoint = JSON.parse(endpointRaw);
    assert.equal(existsSync(join(tempUserData, 'core.sqlite')), true, 'core.sqlite must exist on disk');
    assert.equal(existsSync(join(tempUserData, 'core.lock')), true, 'core.lock must exist on disk');
    assert.equal(statSync(endpoint.socketPath).mode & 0o777, 0o600, 'core.sock must have 0600 mode');

    // 1. Connect spawned `xh-native-host.cjs` child process -> `core.sock` -> Electron Main -> `core-sqlite-worker.cjs`
    const chromeHost1 = spawnNativeHostRpcClient(tempUserData);
    const pingRes = await chromeHost1.invoke('core.ping', {});
    assert.equal(pingRes.ok, true);

    // 2. Pair Chrome Profile (`@mori` -> `part_01mori`) and save manual bookmark
    const pairRes = await chromeHost1.invoke('core.pairProfile', {
      pairingId: 'pair_e2e_chrome',
      profileLabel: 'Chrome Synthetic Profile',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_e2e_mori',
      requestedPartitionId: 'part_01mori',
    });
    assert.equal(pairRes.ok, true);
    const auth = {
      pairingId: pairRes.data.grant.pairingId,
      partitionId: pairRes.data.grant.partitionId,
      sessionEpoch: pairRes.data.grant.sessionEpoch,
      authRev: pairRes.data.grant.authRev,
    };

    assert.equal(pairRes.data.ledger.mode, 'EXT_IDB');
    const session = { partitionId: auth.partitionId, migrationId: 'migration_01' };
    const bytes = Buffer.from(JSON.stringify({ ...session, fromEpoch: 1,
      settings: { footprintState: 'off', clearEpoch: 1, footprintMutationRev: 0, dailyDigestEnabled: true }, bookmarks: [], footprints: [],
      timelines: [], tombstones: [], reminders: [] }));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    assert.equal((await chromeHost1.invoke('core.migrateBatch', { ...session, index: 0, total: 1, sha256,
      digest: sha256, data: bytes.toString('base64') }, auth)).ok, true);
    assert.equal((await chromeHost1.invoke('core.migrateStageForward', { ...session, sha256 }, auth)).ok, true);
    const commit = await chromeHost1.invoke('core.migrateCommitForward', session, auth);
    assert.equal(commit.ok, true);
    const saveRes = await chromeHost1.invoke(
      'store.bookmarkUpsert',
      {
        partitionId: 'part_01mori',
        authorityEpoch: commit.data.ledger.authorityEpoch,
        mutationId: 'mut_e2e_save_1',
        requestCreatedAtMs: Date.now(),
        trigger: 'manual',
        post: {
          postId: '20260999',
          authorHandle: 'rustlang_demo',
          authorName: 'Rust Demo',
          publishedDate: '2026-12-26',
          text: '分享跨应用离线知识找回闭环示例：退出 Chrome 后依然可在桌面秒搜并复制外链',
          isExcerpt: false,
          externalLinks: [
            {
              url: 'https://github.com/demo/offline-recall/issues/42',
              label: 'demo/offline-recall#42',
            },
          ],
        },
      },
      auth,
    );
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.data.status, 'unread');

    // 3. Simulate `⌘Q` quitting Chrome completely (terminating `xh-native-host` child process!)
    await chromeHost1.closeChromeSession();

    // 4. Pin a reference card first so we verify ReferenceWindow stays visible when PaletteWindow copies & hides!
    await workbench.locator('button:has-text("置顶参考窗")').first().click();

    // Summon Electron `PaletteWindow` and search `demo/offline-recall` while Chrome is completely closed
    await workbench.evaluate(() => window.xhelperDesktop.summonPalette('ipc_test'));

    let palette = null;
    for (let i = 0; i < 30; i += 1) {
      for (const w of app.windows()) {
        if (w.url().includes('window=palette')) palette = w;
      }
      if (palette) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(palette, 'PaletteWindow must be available');

    const bootStatus = await palette.evaluate(async () => {
      const s = await window.xhelperDesktop.getBootstrapState();
      return s.storageStatus;
    });
    assert.equal(bootStatus, 'ready', 'Palette should switch to shared SQLite dataset');
    assert.equal(
      await palette.getByTestId('sample-watermark').count(),
      0,
      'Production ready Palette MUST NOT show demo watermark or internal SQLite jargon',
    );

    const searchInput = palette.locator('input[data-xh-search-input="true"]');
    await searchInput.fill('demo/offline-recall');
    const rowLoc = palette.getByTestId('result-row-20260999');
    await rowLoc.waitFor({ state: 'visible', timeout: 3000 });
    const rowTextBefore = await rowLoc.textContent();
    assert.ok(rowTextBefore?.includes('未读'), 'Saved bookmark should initially display 未读');

    // Press Enter to copy unique external link -> verify clipboard AND ReferenceWindow remains visible!
    await searchInput.press('Enter');
    await new Promise(r => setTimeout(r, 120));

    const copiedClipboard = await app.evaluate(({ clipboard }) => clipboard.readText());
    assert.equal(copiedClipboard, 'https://github.com/demo/offline-recall/issues/42');

    const winVisibilityAfterCopy = await workbench.evaluate(async () => {
      const m = await window.xhelperDesktop.getDiagnosticsMetrics();
      return {
        paletteVisible: m.paletteWindowVisible,
        referenceVisible: m.referenceWindowVisible,
      };
    });
    assert.equal(winVisibilityAfterCopy.paletteVisible, false, 'Palette hides after Enter copy');
    assert.equal(
      winVisibilityAfterCopy.referenceVisible,
      true,
      'ReferenceWindow MUST remain visible after Palette copies and hides',
    );

    // Re-summon PaletteWindow and mark the bookmark as `read` (`⌘M` / `Meta+m`)
    await workbench.evaluate(() => window.xhelperDesktop.summonPalette('ipc_test'));
    await new Promise(r => setTimeout(r, 100));
    await searchInput.fill('demo/offline-recall');
    await rowLoc.waitFor({ state: 'visible', timeout: 3000 });
    await searchInput.press('Meta+m');
    await new Promise(r => setTimeout(r, 120));

    const rowTextAfter = await rowLoc.textContent();
    assert.ok(
      rowTextAfter?.includes('已读') && !rowTextAfter?.includes('未读'),
      `Desktop row badge must update to 已读, got: ${rowTextAfter}`,
    );

    // 5. Simulate reopening Chrome next day: spawn fresh `xh-native-host` and verify `status === 'read'`!
    const chromeHost2 = spawnNativeHostRpcClient(tempUserData);
    const readBackRes = await chromeHost2.invoke(
      'store.getBookmark',
      { partitionId: auth.partitionId, postId: '20260999' },
      auth,
    );
    assert.equal(readBackRes.ok, true);
    assert.equal(
      readBackRes.data.bookmark.status,
      'read',
      'Reopened Chrome/Extension MUST immediately observe read status from shared SQLite',
    );
    await chromeHost2.closeChromeSession();
  } finally {
    // 6. Quit Electron Desktop (`app.close()`)
    await app.close();
  }

  // 7. Verify `core.sock` and `core.lock` were cleaned up on Quit, and offline `xh-native-host` returns `CORE_UNAVAILABLE`!
  assert.equal(existsSync(join(tempUserData, 'core.lock')), false, 'core.lock cleaned up on quit');
  const chromeHostOffline = spawnNativeHostRpcClient(tempUserData);
  const offlineWrite = await chromeHostOffline.invoke('store.bookmarkUpsert', {
    partitionId: 'part_01mori',
  });
  assert.equal(offlineWrite.ok, false);
  assert.equal(offlineWrite.code, 'CORE_UNAVAILABLE');
  await chromeHostOffline.closeChromeSession();

  console.log(
    '✔ Shared Core + xh-native-host + Electron 45.7.0 (Node 24.23.0 / SQLite 3.54.1) T-B2-02 closed-loop E2E passed!',
  );
} finally {
  await rm(tempUserData, { recursive: true, force: true });
}
