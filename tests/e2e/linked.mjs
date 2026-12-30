import { testMain } from '../fixtures/desktop-build.mjs';
import { chromium, _electron as electron } from 'playwright-core';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { registerHost } from '../../scripts/native-host.mjs';

const root = await mkdtemp(join(tmpdir(), 'xh-linked-'));
const userData = join(root, 'desktop');
const home = join(root, 'home');
const chromeDir = join(home, 'Library/Application Support/Google/Chrome');
await mkdir(userData, { recursive: true });
await mkdir(chromeDir, { recursive: true });

async function openChrome(withHost = true) {
  const context = await chromium.launchPersistentContext(chromeDir, {
    executablePath: process.env.CHROMIUM_PATH ?? (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
    headless: true, channel: 'chromium', ignoreDefaultArgs: ['--disable-extensions'],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config') },
    args: ['--enable-unsafe-extension-debugging', '--use-mock-keychain', '--password-store=basic',
      '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-sync',
      '--proxy-server=http://127.0.0.1:9', '--disable-quic', '--no-pings'],
  });
  try {
    context.setDefaultTimeout(6000);
    const cdp = await context.browser().newBrowserCDPSession();
    const manager = await context.newPage();
    await manager.goto('chrome://extensions/');
    const dev = manager.locator('#devMode');
    if (!await dev.evaluate(el => el.checked)) await dev.click();
    const { id } = await cdp.send('Extensions.loadUnpacked', { path: resolve('.output/chrome-mv3') });
    await manager.close();
    if (withHost) await registerHost(join(chromeDir, 'NativeMessagingHosts'), userData, id);
    if (withHost) await registerHost(join(home, '.config/google-chrome/NativeMessagingHosts'), userData, id);
    const page = context.pages()[0];
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <a data-testid="AppTabBar_Profile_Link" href="/alice">Alice</a>
      <main data-testid="primaryColumn"><article data-testid="tweet">
        <div data-testid="User-Name"><a href="/mori/status/1234"><time datetime="2026-12-26">1h</time></a></div>
        <div data-testid="tweetText">Local bridge example repository</div>
      </article></main>` }));
    await page.goto('https://x.com/mori/status/1234');
    const popup = await context.newPage();
    await page.bringToFront();
    await popup.goto('chrome-extension://' + id + '/popup.html');
    await popup.getByText('@alice', { exact: true }).waitFor();
    const send = async (action, partitionId, extra = {}) => popup.evaluate(([action, partitionId, extra]) =>
      chrome.runtime.sendMessage({ type: 'library', viewer: 'alice', action, partitionId,
        profileLabel: 'Synthetic Chrome', query: 'bridge', ...extra }), [action, partitionId, extra]);
    return { context, send, popup, page, extId: id };
  } catch (error) { await context.close(); throw error; }
}

async function snapshot(popup, partitionId) {
  return popup.evaluate(id => new Promise((resolve, reject) => {
    const open = indexedDB.open('xhelper_ext_v1');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(['ledgers', 'bookmarks', 'timelines']);
      const ledger = tx.objectStore('ledgers').get(id);
      const post = tx.objectStore('bookmarks').get(id + ':1234');
      const last = tx.objectStore('timelines').get(id + ':69999');
      const count = tx.objectStore('bookmarks').count();
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => {
        open.result.close();
        resolve({ ledger: ledger.result, post: post.result, last: last.result, count: count.result });
      };
    };
  }), partitionId);
}

let app, chromeSession;
try {
  chromeSession = await openChrome();
  const { send } = chromeSession;
  const firstCreated = await send('create');
  assert.equal(firstCreated.ok, true, firstCreated.message);
  const siblingId = firstCreated.createdPartitionId;
  const created = await send('create');
  assert.equal(created.ok, true, created.message);
  const id = created.createdPartitionId;
  assert.notEqual(id, siblingId);

  // P1-01: Two same-handle (@alice) partitions -> clicking Popup "保存当前原帖" MUST require explicit choice, never write [0]!
  await chromeSession.page.bringToFront();
  await chromeSession.popup.reload();
  await chromeSession.popup.getByRole('button', { name: '保存当前原帖' }).click();
  const popupPartSelect = chromeSession.popup.getByRole('combobox', { name: '选择目标资料库' });
  await popupPartSelect.waitFor();
  assert.equal((await send('search', siblingId)).items.length, 0);
  assert.equal((await send('search', id)).items.length, 0);
  await chromeSession.popup.getByRole('button', { name: '取消' }).click();
  assert.equal(await popupPartSelect.count(), 0);
  await chromeSession.popup.getByRole('button', { name: '保存当前原帖' }).click();
  await popupPartSelect.waitFor();
  await popupPartSelect.selectOption(id);
  await chromeSession.popup.getByRole('button', { name: '确认保存' }).click();
  await chromeSession.popup.getByRole('button', { name: '已保存到本机' }).waitFor();
  assert.equal((await send('search', id)).items[0].postId, '1234');
  assert.equal((await send('search', siblingId)).items.length, 0);
  console.log('PASS Chrome standalone IDB & multi-partition quick-save isolation');

  // Seed 2 valid footprints + 1 expired footprint for P1-05 disclosure & post-commit purge check
  await chromeSession.popup.evaluate(async partitionId => {
    const nowMs = Date.now();
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('xhelper_ext_v1');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const tx = req.result.transaction(['ledgers', 'footprints'], 'readwrite');
        const ledgers = tx.objectStore('ledgers');
        const ledgerGet = ledgers.get(partitionId);
        ledgerGet.onsuccess = () => {
          ledgers.put({ ...ledgerGet.result, footprintState: 'active' }, partitionId);
        };
        const footprints = tx.objectStore('footprints');
        footprints.put({
          partitionId, postId: '88001', authorHandle: 'mori', authorName: 'Mori', publishedDate: '2026-12-26',
          isExcerpt: false, text: '有效足迹 1', externalLinks: [], seenAtMs: nowMs - 1000, expiresAtMs: nowMs + 86400000, clearEpoch: 1,
        }, partitionId + ':88001');
        footprints.put({
          partitionId, postId: '88002', authorHandle: 'mori', authorName: 'Mori', publishedDate: '2026-12-26',
          isExcerpt: false, text: '有效足迹 2', externalLinks: [], seenAtMs: nowMs - 2000, expiresAtMs: nowMs + 86400000, clearEpoch: 1,
        }, partitionId + ':88002');
        footprints.put({
          partitionId, postId: '88003', authorHandle: 'mori', authorName: 'Mori', publishedDate: '2026-12-10',
          isExcerpt: false, text: '过期足迹', externalLinks: [], seenAtMs: 1000, expiresAtMs: 2000, clearEpoch: 1,
        }, partitionId + ':88003');
        tx.oncomplete = () => { req.result.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    });
  }, id);

  app = await electron.launch({ args: [testMain], env: { ...process.env,
    XHELPER_USER_DATA_DIR: userData, XHELPER_TEST_MODE: '1', XHELPER_TEST_APPROVE_PAIRING: '1',
    // Keep the search visible if another window takes focus. desktop-e2e covers real blur dismissal.
    XHELPER_DISABLE_BLUR_DISMISS: '1',
    XHELPER_OPEN_WORKBENCH_ON_START: '1', XHELPER_PREWARM_PALETTE_ON_START: '0' } });
  const workbench = await app.firstWindow();
  await workbench.waitForLoadState('domcontentloaded');
  await workbench.getByText('尚无共享资料').waitFor({ timeout: 5000 });

  // Pair leaves authority in EXT_IDB; unconfirmed migrate is blocked (P1-05)
  const pairReply = await send('pair', id);
  assert.equal(pairReply.ok, true, 'pair ' + pairReply.message);
  assert.equal((await snapshot(chromeSession.popup, id)).ledger.mode, 'EXT_IDB');
  const unconfirmedMigrate = await send('migrate', id);
  assert.equal(unconfirmedMigrate.ok, false);
  assert.equal(unconfirmedMigrate.requiresMigrationConfirm, true);
  assert.equal((await snapshot(chromeSession.popup, id)).ledger.migrationPhase, 'IDLE');

  // P1-05: Actual UI click from Popup -> Extension Workbench -> Settings -> first-migration disclosure -> cancel -> confirm -> reverse back
  await chromeSession.page.bringToFront();
  await chromeSession.popup.reload();
  await chromeSession.popup.getByText('@alice', { exact: true }).waitFor();
  const wbPagePromise = chromeSession.context.waitForEvent('page');
  await chromeSession.popup.getByRole('button', { name: /打开工作台/ }).click();
  const extWb = await wbPagePromise;
  await extWb.getByRole('button', { name: '设置与存储' }).click();
  const wbSelect = extWb.getByRole('combobox', { name: '资料库选择' });
  await wbSelect.waitFor();
  await wbSelect.selectOption(id);
  await extWb.getByRole('button', { name: '切换到桌面共享' }).click();
  const migRegion = extWb.getByRole('region', { name: '首次切换到桌面共享确认' });
  await migRegion.waitFor();
  const migText = await migRegion.innerText();
  assert.match(migText, /收藏\s*1\s*条/);
  assert.match(migText, /有效浏览足迹\s*2\s*条/);
  assert.match(migText, /7 天自动到期/);
  assert.match(migText, /清除旧扩展足迹副本/);
  await migRegion.getByRole('button', { name: '取消' }).click();
  assert.equal((await snapshot(chromeSession.popup, id)).ledger.mode, 'EXT_IDB');
  await extWb.getByRole('button', { name: '切换到桌面共享' }).click();
  await migRegion.waitFor();
  await migRegion.getByRole('button', { name: '确认切换到桌面共享' }).click();
  await extWb.getByText(/已迁移至桌面共享库/).waitFor();

  const oldIdbFootprintsAfterCommit = await chromeSession.popup.evaluate(partitionId => new Promise((resolve, reject) => {
    const req = indexedDB.open('xhelper_ext_v1');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction('footprints');
      const all = tx.objectStore('footprints').getAll();
      tx.oncomplete = () => {
        req.result.close();
        resolve(all.result.filter(f => f.partitionId === partitionId).length);
      };
    };
  }), id);
  assert.equal(oldIdbFootprintsAfterCommit, 0, 'Old IDB footprints must be purged immediately upon forward commit');
  await extWb.getByRole('button', { name: '导回浏览器本地存储' }).click();
  await extWb.getByText(/已回迁至扩展/).waitFor();
  await extWb.close();

  // Fixture setup in the disposable extension origin: 5,000 bookmarks + 20,000 timelines + 390 KB OPFS image
  const hash = await chromeSession.popup.evaluate(async partitionId => {
    const image = new Uint8Array(390000).fill(43);
    image.set([137, 80, 78, 71, 13, 10, 26, 10]);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', image)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('media', { create: true });
    const writer = await (await dir.getFileHandle(hash, { create: true })).createWritable();
    await writer.write(image);
    await writer.close();
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('xhelper_ext_v1');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const tx = req.result.transaction(['bookmarks', 'timelines'], 'readwrite');
        const store = tx.objectStore('bookmarks');
        const key = partitionId + ':1234';
        const timelines = tx.objectStore('timelines');
        for (let i = 0; i < 20000; i++) {
          const postId = String(50000 + i);
          const post = { partitionId, postId, authorHandle: 'alice', authorName: 'Alice', publishedDate: '2026-12-26',
            isExcerpt: false, text: '离线样本 ' + postId, externalLinks: [] };
          // Pure timeline posts (i >= 4999) get updatedAtMs: 10 > savedAtMs: 1 to verify P2-02 no crowding-out!
          timelines.add({ ...post, publishedMonth: '2026-12', source: 'official_archive', updatedAtMs: i >= 4999 ? 10 : 1 }, partitionId + ':' + postId);
          if (i < 4999) store.add({ ...post, saveId: 'save_' + postId, mediaSha256s: [], savedDate: '2026-12-26',
            savedAtMs: 1, status: 'unread', statusUpdatedAtMs: 1, updatedRev: 1, lastMutationId: 'm' + postId }, partitionId + ':' + postId);
        }
        const get = store.get(key);
        get.onsuccess = () => store.put({ ...get.result, mediaSha256s: [hash] }, key);
        tx.oncomplete = () => { req.result.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    });
    return hash;
  }, id);
  const original = await snapshot(chromeSession.popup, id);

  const bulkMigrateReply = await send('migrate', id, { confirmMigration: true });
  assert.equal(bulkMigrateReply.ok, true, 'migrate ' + bulkMigrateReply.message);

  // P1-02: Inject an unconfirmed pendingMutation into xh_pairings -> clicking Popup "保存当前原帖" MUST NOT claim "已保存到本机"!
  await chromeSession.popup.evaluate(partitionId => new Promise((resolve, reject) => {
    const req = indexedDB.open('xh_pairings', 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction('bindings', 'readwrite');
      const store = tx.objectStore('bindings');
      const g = store.get(partitionId);
      g.onsuccess = () => store.put({ ...g.result, pendingMutation: 'mut_unconfirmed_ghost' }, partitionId);
      tx.oncomplete = () => { req.result.close(); resolve(); };
    };
  }), id);
  await chromeSession.page.bringToFront();
  await chromeSession.popup.reload();
  await chromeSession.popup.getByRole('button', { name: '保存当前原帖' }).click();
  await popupPartSelect.waitFor();
  await popupPartSelect.selectOption(id);
  await chromeSession.popup.getByRole('button', { name: '确认保存' }).click();
  await chromeSession.popup.getByText(/尚未保存/).waitFor();
  assert.equal(await chromeSession.popup.getByRole('button', { name: '已保存到本机' }).count(), 0);
  // Second explicit click after reconciliation saves current post cleanly
  await chromeSession.popup.getByRole('button', { name: '保存当前原帖' }).click();
  await popupPartSelect.waitFor();
  await popupPartSelect.selectOption(id);
  await chromeSession.popup.getByRole('button', { name: '确认保存' }).click();
  await chromeSession.popup.getByRole('button', { name: '已保存到本机' }).waitFor();

  // P2-02: Desktop "我的收藏" MUST NOT include pure timeline 69999 even though 15,001 pure timelines have newer updatedAtMs!
  await workbench.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 50, null, { timeout: 5000 });
  await workbench.getByRole('option', { name: /Local bridge example repository/ }).waitFor({ timeout: 5000 });
  const desktopBookmarksText = await workbench.locator('[aria-label="帖子列表"]').innerText();
  assert.equal(desktopBookmarksText.includes('离线样本 69999'), false, 'Pure timeline 69999 must not leak into Desktop My Bookmarks');
  assert.equal(desktopBookmarksText.includes('Local bridge example repository'), true);
  const desktopScopedCheck = await workbench.evaluate(partitionId =>
    window.xhelperDesktop.searchPartition({ partitionId, query: '', querySeq: 99, scope: 'bookmarks' }), id);
  assert.equal(desktopScopedCheck.items.length, 50);
  assert.equal(desktopScopedCheck.items.every(r => r.memoryBadges.bookmarkStatus === 'unread' && (r.postId === '1234' || Number(r.postId) < 54999)), true);
  console.log('PASS Chrome Native Messaging pairing, migration disclosure, reconcile truth, save & Desktop bookmark scoping');
  const progress = await send('media', id);
  assert.equal(progress.pendingMedia, 1, progress.message);
  assert.equal(progress.ok, true, progress.message);
  await chromeSession.context.close();
  chromeSession = undefined;
  const findDesktopWin = async role => {
    for (let attempt = 0; attempt < 40; attempt++) {
      for (const w of app.windows()) {
        if (w.url().includes(`window=${role}`)) return w;
      }
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`Window role=${role} not found`);
  };
  await workbench.evaluate(() => window.xhelperDesktop.summonPalette('ipc_test'));
  const palette = await findDesktopWin('palette');
  await palette.waitForLoadState('domcontentloaded');
  const started = performance.now();
  await palette.locator('input[data-xh-search-input]').fill('bridge');
  try {
    await palette.getByTestId('result-row-1234').waitFor({ timeout: 5000 });
  } catch (err) {
    const debugVal = await palette.locator('input[data-xh-search-input]').inputValue().catch(() => '<no-input>');
    const debugBody = await palette.locator('body').innerText().catch(() => '<no-body>');
    throw new Error(`Palette result-row-1234 timeout (val=${JSON.stringify(debugVal)}, body=${JSON.stringify(debugBody)})`, { cause: err });
  }
  console.log('Palette input to visible result (ms)', Math.round(performance.now() - started));
  const boot = await palette.evaluate(() => window.xhelperDesktop.getBootstrapState());
  assert.deepEqual(boot.records, []);
  console.log('PASS Electron lookup after Chrome quit');
  chromeSession = await openChrome();
  assert.equal((await chromeSession.send('search', id)).items[0].postId, '1234');
  // P2-02: Extension empty-query bookmark search MUST return only real bookmarks, never pure timeline 54999..69999!
  const extEmptyBookmarks = await chromeSession.send('search', id, { query: '' });
  assert.equal(extEmptyBookmarks.ok, true);
  assert.equal(extEmptyBookmarks.items.length, 30);
  assert.equal(extEmptyBookmarks.items.every(item => item.bookmarkStatus === 'unread' && (item.postId === '1234' || Number(item.postId) < 54999)), true);

  const finishMedia = async () => {
    for (let n = 0; n < 4; n++) {
      const step = await chromeSession.send('media', id);
      assert.equal(step.ok, true, step.message);
      assert.equal(step.failedMedia?.length ?? 0, 0);
      if (step.pendingMedia === 0) return;
    }
    assert.fail('media did not finish');
  };
  await finishMedia();

  // P1-06: Pin ReferenceCard for @alice partition, then reverse-migrate sole partition to EXT_IDB -> ReferenceWindow MUST auto-hide!
  await workbench.getByRole('button', { name: '置顶参考窗' }).click();
  const refPage = await findDesktopWin('reference');
  await refPage.getByText('Local bridge example repository').waitFor({ timeout: 5000 });
  const isRefVisible = () => app.evaluate(({ BrowserWindow }) => {
    const refWin = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('window=reference'));
    return { visible: Boolean(refWin?.isVisible()), focused: Boolean(refWin?.isFocused()) };
  });
  assert.deepEqual(await isRefVisible(), { visible: true, focused: false });

  assert.equal((await chromeSession.send('reverse', id)).pendingMedia, 1);
  await workbench.getByText('尚无共享资料').waitFor({ timeout: 5000 });
  const afterReverseState = await workbench.evaluate(() => window.xhelperDesktop.getBootstrapState());
  assert.equal(afterReverseState.selectedPartitionId, null);
  assert.deepEqual(await isRefVisible(), { visible: false, focused: false });

  await finishMedia();
  assert.equal(await chromeSession.popup.evaluate(async hash => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('media');
    const bytes = await (await (await dir.getFileHandle(hash)).getFile()).arrayBuffer();
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      byte => byte.toString(16).padStart(2, '0')).join('');
  }, hash), hash);
  const counts = await chromeSession.popup.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('xhelper_ext_v1');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction(['bookmarks', 'timelines']);
      const bm = tx.objectStore('bookmarks').count();
      const tm = tx.objectStore('timelines').count();
      tx.oncomplete = () => { req.result.close(); resolve([bm.result, tm.result]); };
    };
  }));
  assert.deepEqual(counts, [5000, 20000]);
  const restored = await snapshot(chromeSession.popup, id);
  assert.deepEqual(restored.post.verifiedMedia, [hash]);
  assert.equal(restored.ledger.mode, 'EXT_IDB');
  assert.equal(restored.post.saveId, original.post.saveId);
  assert.equal(restored.post.text, 'Local bridge example repository');
  assert.equal(restored.last.text, '离线样本 69999');
  for (const field of ['footprintState', 'clearEpoch', 'footprintMutationRev', 'dailyDigestEnabled']) {
    assert.equal(restored.ledger[field], original.ledger[field], field);
  }
  console.log('PASS Chrome IDB round trip 5000 saves, 20000 timeline posts');
  assert.equal((await chromeSession.send('migrate', id, { confirmMigration: true })).ok, true);
  await workbench.getByRole('option', { name: /Local bridge example repository/ }).waitFor({ timeout: 5000 });
  // P1-06: Re-migrating partition back to shared Core restores ReferenceWindow via showInactive() without stealing focus!
  assert.deepEqual(await isRefVisible(), { visible: true, focused: false });
  await finishMedia();
  console.log('PASS archived media checkpoint after Chrome restart and reverse OPFS verification');
  const sealed = await snapshot(chromeSession.popup, id);
  assert.equal(sealed.ledger.mode, 'SHARED_SQLITE');
  await app.close();
  app = undefined;
  const offline = await chromeSession.send('save', id);
  assert.equal(offline.ok, false);
  assert.deepEqual(await snapshot(chromeSession.popup, id), sealed);
  assert.match(offline.message, /本机未保存/);
  console.log('PASS restored pairing and explicit offline failure');
  await chromeSession.context.close();
  chromeSession = undefined;
  for (const dir of [join(chromeDir, 'NativeMessagingHosts'), join(home, '.config/google-chrome/NativeMessagingHosts')]) {
    const manifest = join(dir, 'org.xhelper.bridge.json');
    await rename(manifest, manifest + '.disabled');
  }
  chromeSession = await openChrome(false);
  for (let n = 0; n < 2; n++) {
    const missing = await chromeSession.send('save', id);
    assert.equal(missing.ok, false);
    assert.match(missing.message, /本机未保存/);
  }
  assert.deepEqual(await snapshot(chromeSession.popup, id), sealed);
  console.log('PASS absent Native Host, no pending mutation, sealed copy unchanged');
} finally {
  await chromeSession?.context.close();
  await app?.close();
  await rm(root, { recursive: true, force: true });
}
