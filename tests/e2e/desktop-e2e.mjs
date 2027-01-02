import { testMain } from '../fixtures/desktop-build.mjs';
// End-to-end macOS Electron process & 3-window integration test (L4 Sandbox).
// Runs with zero Chrome dependency in an isolated temporary userData directory.
//
// Test-mode behavior transparency:
// - XHELPER_TEST_MODE=1: skips single-instance quit lock (so tests don't collide) and blocks shell.openExternal OS browser launch.
// - Real BrowserWindow 'blur' dismissal is explicitly enabled and verified below.
// - XHELPER_TEST_NOW_MS fixes synthetic clock inside the 7-day window so footprint fixtures never rot by calendar date.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';

const outDir = resolve('test-results');
await mkdir(outDir, { recursive: true });

// Fixed synthetic clock: 2026-12-26T02:00:00Z (1h after SYNTHETIC_BASE_NOW_MS)
const FIXED_TEST_NOW_MS = String(Date.UTC(2026, 11, 26, 2, 0, 0));

async function collectAllFilesBuffer(dir) {
  const results = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectAllFilesBuffer(full)));
    } else if (entry.isFile()) {
      try {
        const buf = await readFile(full);
        results.push({ path: full, text: buf.toString('utf8') });
      } catch {
        /* ignore transient lock sockets */
      }
    }
  }
  return results;
}

const tempUserData = await mkdtemp(join(tmpdir(), 'xhelper-electron-e2e-'));
const uniqueRuntimeCanary = `xh_ephemeral_canary_${randomUUID()}`;

try {
  const app = await electron.launch({
    args: [testMain],
    env: {
      ...process.env,
      XHELPER_TEST_MODE: '1',
      XHELPER_DISABLE_BLUR_DISMISS: '0',
      XHELPER_DEMO: JSON.stringify(await import('../../test-results/demo.mjs')),
      XHELPER_ENABLE_DIAGNOSTICS: '1',
      XHELPER_TEST_NOW_MS: FIXED_TEST_NOW_MS,
      XHELPER_PALETTE_IDLE_DESTROY_MS: '650',
      XHELPER_USER_DATA_DIR: tempUserData,
      XHELPER_SIMULATE_OCCUPIED_SHORTCUT: 'Alt+Shift+Space,Control+Alt+Space',
    },
  });

  try {
    // Verify Electron 45.7.0 embedded runtime versions directly inside the running Main process!
    const runtimeInfo = await app.evaluate(() => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
      const db = new DatabaseSync(':memory:');
      const sqliteVersion = db.prepare('SELECT sqlite_version() AS v').get().v;
      db.close();
      return {
        electron: process.versions.electron,
        node: process.versions.node,
        chrome: process.versions.chrome,
        sqlite: sqliteVersion,
      };
    });
    assert.equal(runtimeInfo.electron, '45.7.0');
    assert.equal(runtimeInfo.node, '24.23.0');
    assert.equal(runtimeInfo.sqlite, '3.54.1');

    const findWin = async role => {
      for (let attempt = 0; attempt < 35; attempt++) {
        for (const w of app.windows()) {
          if (w.url().includes(`window=${role}`)) return w;
        }
        await new Promise(r => setTimeout(r, 80));
      }
      throw new Error(`Window role=${role} not found`);
    };

    const workbench = await findWin('workbench');
    let palette = await findWin('palette');

    // 1. Verify renderer sandbox isolation & that hidden pre-warmed PaletteWindow did NOT false-report focus!
    const sandboxCheck = await workbench.evaluate(() => ({
      hasBridge: typeof window.xhelperDesktop === 'object',
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
    }));
    assert.deepEqual(sandboxCheck, { hasBridge: true, hasRequire: false, hasProcess: false });

    const preSummonMetrics = await workbench.evaluate(() =>
      window.xhelperDesktop.getDiagnosticsMetrics(),
    );
    assert.equal(
      preSummonMetrics.byKind.cold_first.succeeded,
      0,
      'Hidden pre-warmed PaletteWindow MUST NOT false-report activeElement focus!',
    );

    // 2. Verify malicious protocol interception (`file:` and `javascript:`)
    const protoChecks = await workbench.evaluate(async () => ({
      fileRes: await window.xhelperDesktop.openExternalHttps('file:///etc/passwd'),
      jsRes: await window.xhelperDesktop.openExternalHttps('javascript:alert(1)'),
      httpsRes: await window.xhelperDesktop.openExternalHttps('https://github.com/electron/fuses'),
    }));
    assert.equal(protoChecks.fileRes.ok, false);
    assert.equal(protoChecks.jsRes.ok, false);
    assert.equal(protoChecks.httpsRes.ok, true);

    // 3. Verify initial occupied shortcut alert + transactional shortcut rebind & rollback preservation!
    await workbench.getByRole('alert').waitFor();
    assert((await workbench.getByRole('alert').textContent()).includes('Alt+Shift+Space'));

    // Bind a valid free shortcut (`CommandOrControl+Shift+K`) -> succeeds!
    const bindGood = await workbench.evaluate(() =>
      window.xhelperDesktop.setShortcut('CommandOrControl+Shift+K'),
    );
    assert.equal(bindGood.ok, true);
    assert.equal(bindGood.activeShortcut, 'CommandOrControl+Shift+K');

    // Now try rebinding to an occupied shortcut (`Control+Alt+Space`) and an invalid shortcut (`Bad++Key`)
    // -> MUST preserve `CommandOrControl+Shift+K` active in globalShortcut & preferences!
    const bindOccupied = await workbench.evaluate(() =>
      window.xhelperDesktop.setShortcut('Control+Alt+Space'),
    );
    assert.equal(bindOccupied.ok, false);
    assert.equal(bindOccupied.rolledBack, true);
    assert.equal(bindOccupied.activeShortcut, 'CommandOrControl+Shift+K');

    const bindInvalid = await workbench.evaluate(() =>
      window.xhelperDesktop.setShortcut('Bad++Key'),
    );
    assert.equal(bindInvalid.ok, false);
    assert.equal(bindInvalid.rolledBack, true);
    assert.equal(bindInvalid.activeShortcut, 'CommandOrControl+Shift+K');

    const isStillRegisteredInMain = await app.evaluate(({ globalShortcut }) =>
      globalShortcut.isRegistered('CommandOrControl+Shift+K'),
    );
    assert.equal(
      isStillRegisteredInMain,
      true,
      'Failed rebind MUST NOT unregister previous working shortcut!',
    );

    await workbench.screenshot({ path: join(outDir, 'desktop-workbench-light.png') });
    for (let n = 0; n < 2; n++) {
      await palette.evaluate(() => window.xhelperDesktop.openWorkbenchSection('settings'));
      await workbench.getByRole('heading', { name: '设置', exact: true }).waitFor({ timeout: 3000 });
      await workbench.getByRole('button', { name: '我的收藏', exact: true }).click();
      await workbench.getByRole('heading', { name: '我的收藏', exact: true }).waitFor({ timeout: 3000 });
    }

    // The explicit demo may display sample bookmarks, but cannot acknowledge a status write.
    assert.equal(await workbench.getByRole('button', { name: '归档', exact: true }).count(), 0);
    const demoChange = await workbench.evaluate(() => window.xhelperDesktop.updateBookmarkStatus({
      partitionId: 'part_01mori', postId: '900101', authorityEpoch: 1, saveId: 'sample', status: 'archived', expectedStatus: 'unread',
    }));
    assert.equal(demoChange.ok, false);
    assert.equal(demoChange.state.storageStatus, 'unmigrated_sample');

    // 4. Pin Reference Card with unique runtime canary -> verify strict window content isolation & non-focusable click!
    const canaryPinState = await workbench.evaluate(async canary => {
      return await window.xhelperDesktop.pinReferenceCard({
        partitionId: 'part_01mori',
        postId: '999001',
        postUrl: 'https://x.com/linmo_dev/status/999001',
        authorHandle: 'linmo_dev',
        authorName: '林默',
        publishedDate: '2026-12-26',
        text: `临时参考卡零落盘金丝雀正文 ${canary}`,
        isExcerpt: false,
        codeSnippet: `const token = "${canary}";`,
        externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'github.com/electron/fuses' }],
        matchedRepoKeys: ['electron/fuses'],
        memoryBadges: {},
        isSyntheticSample: true,
      });
    }, uniqueRuntimeCanary);

    assert.equal(
      canaryPinState.activeReferenceCard,
      null,
      'Workbench IPC return value MUST NOT receive temporary ReferenceCard body!',
    );
    assert.equal(canaryPinState.activeReferenceSummary?.sourceDisplayHandle, 'mori');

    const paletteStateLeakCheck = await palette.evaluate(() =>
      window.xhelperDesktop.getBootstrapState(),
    );
    assert.equal(
      paletteStateLeakCheck.activeReferenceCard,
      null,
      'PaletteWindow MUST NOT receive temporary ReferenceCard body!',
    );

    const reference = await findWin('reference');
    await reference.getByText(`临时参考卡零落盘金丝雀正文 ${uniqueRuntimeCanary}`).waitFor();
    await reference.screenshot({ path: join(outDir, 'desktop-reference-card.png') });

    // Verify ReferenceWindow has focusable: false, never steals focus, yet copy button click works!
    const refFocusCheckBeforeClick = await app.evaluate(({ BrowserWindow }) => {
      const refWin = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('window=reference'));
      return { isFocusable: refWin?.isFocusable(), isFocused: refWin?.isFocused() };
    });
    assert.deepEqual(refFocusCheckBeforeClick, { isFocusable: false, isFocused: false });
    assert.deepEqual(await reference.evaluate(() => Object.keys(window.xhelperDesktop).sort()),
      ['closeReferenceCard', 'copyText', 'getBootstrapState', 'onStateUpdate', 'saveReferenceCard']);
    assert.equal(await palette.evaluate(() => 'setShortcut' in window.xhelperDesktop), false);
    assert.equal(await workbench.evaluate(() => 'dismissPalette' in window.xhelperDesktop), false);

    // Switching desktop account default-hides other accounts' ReferenceWindow & requires secondary confirmation for cross-account save!
    await workbench.evaluate(() => window.xhelperDesktop.selectPartition('part_02work'));
    const metricsCrossHidden = await workbench.evaluate(() =>
      window.xhelperDesktop.getDiagnosticsMetrics(),
    );
    assert.equal(
      metricsCrossHidden.referenceWindowVisible,
      false,
      'ReferenceWindow from @mori MUST default-hide when desktop switches to @work!',
    );
    const crossSaveGate = await reference.evaluate(async () => {
      const s = await window.xhelperDesktop.getBootstrapState();
      return await window.xhelperDesktop.saveReferenceCard({
        cardId: s.activeReferenceCard.cardId,
        confirmCrossPartition: false,
      });
    });
    assert.equal(crossSaveGate.ok, false);
    assert.equal(crossSaveGate.requiresConfirm, true);

    await workbench.evaluate(() => window.xhelperDesktop.selectPartition('part_01mori'));
    const metricsRestored = await workbench.evaluate(() =>
      window.xhelperDesktop.getDiagnosticsMetrics(),
    );
    assert.equal(metricsRestored.referenceWindowVisible, true);
    await reference.getByRole('button', { name: '复制代码片段' }).click();
    await reference.getByText(/已复制代码片段/).waitFor();
    const copiedCanary = await app.evaluate(({ clipboard }) => clipboard.readText());
    assert.equal(copiedCanary, `const token = "${uniqueRuntimeCanary}";`);
    // Scrub canary from system clipboard immediately so test leaves host clipboard clean
    await app.evaluate(({ clipboard }) => clipboard.writeText(''));

    // P2-01: Save Card A (999001), then pin Card B (999002) directly without closing ReferenceWindow -> MUST NOT inherit saved state!
    await reference.getByRole('button', { name: '保存收藏' }).click();
    await reference.locator('footer button').nth(1).filter({ hasText: '已保存到 @mori' }).waitFor();
    await workbench.evaluate(async () => {
      await window.xhelperDesktop.pinReferenceCard({
        partitionId: 'part_01mori',
        postId: '999002',
        postUrl: 'https://x.com/linmo_dev/status/999002',
        authorHandle: 'linmo_dev',
        authorName: '林默',
        publishedDate: '2026-12-26',
        text: 'Fixture 999002 未保存新卡验证',
        isExcerpt: false,
        externalLinks: [],
        matchedRepoKeys: [],
        memoryBadges: {},
        isSyntheticSample: true,
      });
    });
    await reference.getByText('Fixture 999002 未保存新卡验证').waitFor();
    await reference.getByRole('button', { name: '保存收藏' }).waitFor();
    assert.equal(await reference.getByText('已保存到 @mori').count(), 0);

    // 5. Summon Quick Palette while Workbench + ReferenceWindow are both visible
    await workbench.evaluate(() => window.xhelperDesktop.summonPalette('ipc_test'));
    await palette.getByTestId('sample-watermark').waitFor();
    const searchInput = palette.getByRole('textbox', { name: '搜索当前账号的资料或输入命令' });
    await searchInput.fill('https://github.com/oven-sh/bun/issues/42');
    await palette.getByText('仓库: oven-sh/bun').waitFor();
    await palette.screenshot({ path: join(outDir, 'desktop-palette-light.png') });

    // Press Enter -> copies external link & dismisses Palette WITHOUT hiding ReferenceWindow!
    await searchInput.press('Enter');
    await new Promise(r => setTimeout(r, 150));

    const metricsAfterCopy = await workbench.evaluate(() =>
      window.xhelperDesktop.getDiagnosticsMetrics(),
    );
    assert.equal(metricsAfterCopy.paletteWindowVisible, false);
    assert.equal(metricsAfterCopy.referenceWindowVisible, true);
    assert.equal(metricsAfterCopy.workbenchRendererAlive, true);
    assert.equal(metricsAfterCopy.byKind.cold_first.attempts, 1);

    // 6. Test REAL BrowserWindow 'blur' auto-dismiss path (focusing Workbench dismisses open Palette while keeping Reference visible!)
    await workbench.evaluate(() => window.xhelperDesktop.setTheme('dark'));
    await new Promise(r => setTimeout(r, 80));
    await workbench.screenshot({ path: join(outDir, 'desktop-workbench-dark.png') });
    await workbench.evaluate(() => window.xhelperDesktop.summonPalette('workbench_ui'));
    // A slow workbench screenshot can outlast the hidden palette's 650 ms idle timer.
    palette = await findWin('palette');
    await palette.waitForFunction(
      () => document.hasFocus() && document.activeElement?.matches('[data-xh-search-input]'),
      null, { timeout: 3000 },
    );
    await palette.screenshot({ path: join(outDir, 'desktop-palette-dark.png') });
    const beforeBlur = await workbench.evaluate(() => window.xhelperDesktop.getDiagnosticsMetrics());
    assert.equal(beforeBlur.paletteWindowVisible, true);

    // Wait for the real native event. A webContents focus check alone cannot verify
    // that the OS has switched the key window, especially with a macOS panel.
    await app.evaluate(async ({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows();
      const wb = windows.find(w => w.webContents.getURL().includes('window=workbench'));
      const panel = windows.find(w => w.webContents.getURL().includes('window=palette'));
      if (!wb || !panel) throw Error('Expected workbench and palette windows');
      const describe = () => windows.map(w => w.isDestroyed() ? 'closed' :
        [w.id, w.isVisible(), w.isFocused(), w.isFocusable(), w.isMinimized()]);
      const before = describe();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Native blur not observed: ' +
          JSON.stringify({ before, after: describe() }))), 3000);
        panel.once('blur', () => { clearTimeout(timer); resolve(); });
        wb.show();
        wb.focus();
      });
    });
    const metricsAfterRealBlur = await workbench.evaluate(() =>
      window.xhelperDesktop.getDiagnosticsMetrics(),
    );
    assert.equal(
      metricsAfterRealBlur.paletteWindowVisible,
      false,
      'Real BrowserWindow blur MUST auto-dismiss PaletteWindow!',
    );
    assert.equal(
      metricsAfterRealBlur.referenceWindowVisible,
      true,
      'Real blur dismiss MUST keep ReferenceWindow visible!',
    );

    // 7. Check exactly one idle eviction of the window that just lost focus.
    if (!palette.isClosed()) await palette.waitForEvent('close', { timeout: 3000 });
    const metricsAfterEvict = await workbench.evaluate(() =>
      window.xhelperDesktop.getDiagnosticsMetrics(),
    );
    assert.equal(metricsAfterEvict.paletteRendererAlive, false, 'Idle PaletteWindow renderer must be evicted');
    assert.equal(metricsAfterEvict.idleEvictionCount, beforeBlur.idleEvictionCount + 1);

    // Summon after destroy -> creates new PaletteWindow instanceId & preserves early keystroke typed during load!
    await app.evaluate(({ app: electronApp }) => {
      electronApp.once('browser-window-created', (_ev, newWin) => {
        newWin.once('show', () => {
          // Inject keystroke at the exact moment window shows on screen, BEFORE HTML/React finishes loading!
          newWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'b' });
          newWin.webContents.sendInputEvent({ type: 'char', keyCode: 'b' });
          newWin.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'b' });
        });
      });
    });
    await workbench.evaluate(() => window.xhelperDesktop.summonPalette('ipc_test'));
    palette = await findWin('palette');
    await palette.getByTestId('sample-watermark').waitFor();
    const rebuiltInput = palette.getByRole('textbox', { name: '搜索当前账号的资料或输入命令' });
    const rebuiltVal = await rebuiltInput.inputValue();
    assert.equal(
      rebuiltVal,
      'b',
      `First keystroke during post-eviction rebuild MUST NOT be lost or duplicated (got ${JSON.stringify(rebuiltVal)})`,
    );
    // Clear query with first Esc, then dismiss Palette with second Esc (verifies progressive Esc!)
    await rebuiltInput.press('Escape');
    assert.equal(await rebuiltInput.inputValue(), '');
    await rebuiltInput.press('Escape');
    await new Promise(r => setTimeout(r, 120));

    // 8. Close Reference Card (`×`) -> destroys ReferenceWindow Renderer (not merely hide!)
    assert.deepEqual(await reference.evaluate(() => Object.keys(window.xhelperDesktop).sort()),
      ['closeReferenceCard', 'copyText', 'getBootstrapState', 'onStateUpdate', 'saveReferenceCard']);
    assert.equal(await palette.evaluate(() => 'setShortcut' in window.xhelperDesktop), false);
    assert.equal(await workbench.evaluate(() => 'dismissPalette' in window.xhelperDesktop), false);
    await reference.getByRole('button', { name: '关闭并销毁参考卡' }).click();
    await new Promise(r => setTimeout(r, 150));
    const metricsBeforeWbClose = await workbench.evaluate(() =>
      window.xhelperDesktop.getDiagnosticsMetrics(),
    );
    assert.equal(metricsBeforeWbClose.referenceWindowVisible, false);
    assert.equal(
      metricsBeforeWbClose.referenceRendererAlive,
      false,
      'ReferenceWindow Renderer MUST be destroyed on card close!',
    );
    console.log('RUNTIME · Electron Embedded Versions:', JSON.stringify(runtimeInfo));
    console.log('METRICS · Electron Desktop Hardened:', JSON.stringify(metricsBeforeWbClose));

    // Re-open Reference Card after destroy -> works cleanly, then close again
    await workbench.getByRole('button', { name: '置顶参考窗' }).first().click();
    const referenceReopened = await findWin('reference');
    await referenceReopened.getByText('来自 @mori').waitFor();
    await referenceReopened.getByRole('button', { name: '关闭并销毁参考卡' }).click();
    await new Promise(r => setTimeout(r, 150));

    // 9. Close Workbench Window -> wait for idle eviction -> 0 BrowserWindows / 0 Renderers while menu-bar app stays resident!
    await workbench.evaluate(() => window.close());
    await new Promise(r => setTimeout(r, 750));
    const zeroWindowMenuBarCheck = await app.evaluate(({ BrowserWindow, globalShortcut }) => ({
      openWindowCount: BrowserWindow.getAllWindows().length,
      shortcutStillAlive: globalShortcut.isRegistered('CommandOrControl+Shift+K'),
    }));
    assert.deepEqual(zeroWindowMenuBarCheck, {
      openWindowCount: 0,
      shortcutStillAlive: true,
    });
  } finally {
    await app.close();
  }

  // Exercise failure both before taking ownership and after the SQLite Worker starts.
  for (const scenario of ['disabled', 'lock-conflict', 'damaged-database']) {
    const dir = join(tempUserData, scenario);
    await mkdir(dir);
    const lock = join(dir, 'core.lock');
    const database = join(dir, 'core.sqlite');
    const owner = JSON.stringify({ pid: process.pid, token: randomUUID() });
    const damaged = 'synthetic invalid database header'.repeat(16);
    if (scenario === 'lock-conflict') await writeFile(lock, owner, { flag: 'wx' });
    if (scenario === 'damaged-database') await writeFile(database, damaged, { flag: 'wx' });
    const failed = await electron.launch({ args: [testMain], env: { ...process.env,
      XHELPER_TEST_MODE: '1', XHELPER_DISABLE_LOCAL_CORE: scenario === 'disabled' ? '1' : '0',
      XHELPER_USER_DATA_DIR: dir, XHELPER_DEMO: JSON.stringify(await import('../../test-results/demo.mjs')),
      XHELPER_PREWARM_PALETTE_ON_START: '0', XHELPER_OPEN_WORKBENCH_ON_START: '1',
    } });
    try {
      const win = await failed.firstWindow({ timeout: 10000 });
      await win.getByText('本地数据服务暂时不可读，无法执行检索', { exact: true }).first().waitFor({ timeout: 5000 });
      const state = await win.evaluate(() => window.xhelperDesktop.getBootstrapState());
      assert.equal(state.storageStatus, 'core_unavailable');
      assert.deepEqual(state.records, []);
      assert.deepEqual(state.partitions, []);
      assert.equal(state.selectedPartitionId, null);
      await assert.rejects(readFile(join(dir, 'core-endpoint.json')), { code: 'ENOENT' });
      if (scenario === 'lock-conflict') {
        assert.equal(await readFile(lock, 'utf8'), owner);
        await assert.rejects(readFile(database), { code: 'ENOENT' });
      } else {
        await assert.rejects(readFile(lock), { code: 'ENOENT' });
      }
      if (scenario === 'damaged-database') assert.equal(await readFile(database, 'utf8'), damaged);
      console.log('PASS unavailable Core has no fixture fallback:', scenario);
    } finally { await failed.close(); }
  }

  // 10. Disk zero-residue audit across ALL files in userData (including Session/Cache/Preferences) for runtime canary!
  const prefsRaw = JSON.parse(await readFile(join(tempUserData, 'preferences.json'), 'utf8'));
  assert.equal(prefsRaw.theme, 'dark');
  assert.equal(
    prefsRaw.shortcut,
    'CommandOrControl+Shift+K',
    'Persisted shortcut MUST match last successfully registered shortcut after failed rebinds!',
  );

  const allFiles = await collectAllFilesBuffer(tempUserData);
  for (const f of allFiles) {
    assert(
      !f.text.includes(uniqueRuntimeCanary) &&
        !f.text.includes('flipFuses(electronBinaryPath'),
      `Temporary reference card canary MUST NOT leak to disk (${allFiles.length} files scanned): ${f.path}`,
    );
  }

  console.log(
    `PASS · Electron L4 sandbox, Node 24.23/SQLite 3.54.1 check, false-focus block, shortcut rollback, body isolation, real blur, idle eviction/rebuild, reference destroy, 0-byte canary residue (${allFiles.length} files audited)`,
  );
} finally {
  await rm(tempUserData, { recursive: true, force: true });
}
