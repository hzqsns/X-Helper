import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const root = await mkdtemp(join(tmpdir(), 'xh-insights-'));
const production = resolve('.output/chrome-mv3');
const experiment = join(root, 'acceptance');
const fixturePrefix = 'xh_f08_acc_v1:';
const localPrefix = 'xh_local_history_v1:';

async function buildIsolatedExperiment() {
  await cp(production, experiment, { recursive: true });
  for (const [file, contents] of [
    ['background.js', "import { startBackground } from './apps/extension/src/main'; startBackground();"],
    ['content-scripts/home.js', "import { startHome } from './apps/extension/src/renderer/content/feed/home'; startHome();"],
    ['history.js', "import './apps/extension/src/entrypoints/workbench/main.tsx';"],
  ]) {
    await build({
      stdin: { contents, resolveDir: process.cwd() },
      outfile: join(experiment, file), tsconfig: 'tsconfig.base.json',
      format: 'iife', bundle: true, platform: 'browser', jsx: 'automatic',
      define: { __XH_TEST__: 'true', 'process.env.NODE_ENV': '"production"' },
    });
  }
  await writeFile(join(experiment, 'workbench.html'),
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="history.css">' +
    '<body><div id="root"></div><script src="history.js"></script></body></html>');
}

// Emulate pre-existing confirmed owners only in this temporary Profile.
// Every operation under test goes through normal background messages.
async function seedOwners(popup, ids) {
  await popup.evaluate(ids => new Promise((ok, fail) => {
    const open = indexedDB.open('xhelper_ext_v1');
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('ledgers', 'readwrite');
      const store = tx.objectStore('ledgers');
      for (const [id, owner] of ids) {
        const request = store.get(id);
        request.onsuccess = () => store.put({ ...request.result, stableAccountId: owner }, id);
      }
      tx.oncomplete = () => { db.close(); ok(); };
      tx.onabort = () => fail(tx.error);
    };
  }), ids);
}

async function keys(popup, prefix) {
  return popup.evaluate(prefix => new Promise((ok, fail) => {
    const open = indexedDB.open('xhelper_ext_v1');
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = db.transaction('recallHost').objectStore('recallHost').getAllKeys();
      request.onsuccess = () => { db.close(); ok(request.result.filter(k => k.startsWith(prefix))); };
      request.onerror = () => fail(request.error);
    };
  }), prefix);
}

async function exercise(enabled) {
  const context = await chromium.launchPersistentContext(join(root, enabled ? 'on' : 'off'), {
    executablePath: process.env.CHROMIUM_PATH ?? (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
    headless: true, channel: 'chromium', ignoreDefaultArgs: ['--disable-extensions'],
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, '.config') },
    args: ['--enable-unsafe-extension-debugging', '--use-mock-keychain', '--password-store=basic',
      '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-sync',
      '--proxy-server=http://127.0.0.1:9', '--disable-quic', '--no-pings'],
  });
  try {
    context.setDefaultTimeout(7500);
    const cdp = await context.browser().newBrowserCDPSession();
    const manager = await context.newPage();
    await manager.goto('chrome://extensions/');
    const dev = manager.locator('#devMode');
    if (!await dev.evaluate(el => el.checked)) await dev.click();
    const { id } = await cdp.send('Extensions.loadUnpacked', { path: enabled ? experiment : production });
    await manager.close();
    const base = 'chrome-extension://' + id + '/';
    const x = context.pages()[0];
    await x.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <a data-testid="AppTabBar_Profile_Link" href="/alice" data-user-id="10001">Alice</a>
      <main data-testid="primaryColumn">
        <article data-testid="tweet">
          <div data-testid="User-Name"><a href="/mori/status/1234"><time datetime="2026-12-26">1h</time></a></div>
          <div data-testid="tweetText">Synthetic reading example</div>
        </article>
      </main>` }));
    await x.goto('https://x.com/mori/status/1234');
    const popup = await context.newPage();
    await x.bringToFront();
    await popup.goto(base + 'popup.html');
    await popup.getByText('@alice', { exact: true }).waitFor();
    const send = (action, partitionId) => popup.evaluate(([action, partitionId]) =>
      chrome.runtime.sendMessage({ type: 'library', action, partitionId, viewer: 'alice' }),
    [action, partitionId]);
    const unbound = (await send('create')).createdPartitionId;
    const b = (await send('create')).createdPartitionId;
    await seedOwners(popup, [[b, '20002']]);
    const save = async pid => {
      const result = await send('save', pid);
      assert.ok(result.ok, result.message);
    };
    assert.equal((await send('save', b)).ok, false);
    const sourceTabId = await popup.evaluate(async () =>
      (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id);
    const wb = await context.newPage();
    await wb.goto(base + 'workbench.html');
    const testId = name => wb.getByTestId('xh-history-' + name);
    const message = pid => ({ type: 'insights.history', viewer: 'alice',
      command: { op: 'read', partitionId: pid, authorityEpoch: 1, windowDays: 30, querySeq: 1 } });
    const history = msg => wb.evaluate(msg => chrome.runtime.sendMessage(msg), msg);
    assert.ok(Number.isSafeInteger(sourceTabId));
    const click = name => wb.getByRole('button', { name, exact: true }).click();
    const goLibrary = () => click('我的收藏');
    const goInsights = async pid => {
      await wb.getByTestId('xh-wb-nav-insights').click();
      await wb.getByTestId('xh-insights-partition-select').selectOption(pid);
    };
    await goLibrary();
    await click('新建已核实的本机资料库');
    await click('确认新建');
    const select = wb.getByLabel('资料库选择');
    await wb.waitForFunction(previous => {
      const next = document.querySelector('[aria-label="资料库选择"]')?.value;
      return next && next !== previous;
    }, unbound);
    const a = await select.inputValue();
    assert.ok(a && b && unbound && a !== b && a !== unbound);
    assert.equal((await history({ type: 'library', action: 'createVerified', sourceTabId, viewer: 'alice' })).ok, false);
    await goInsights(unbound);
    await wb.getByTestId('xh-insights-history-unbound').waitFor();
    assert.equal(await testId('dashboard').count(), 0);
    if (!enabled) {
      await wb.getByTestId('xh-insights-partition-select').selectOption(a);
      await testId('paused-banner').waitFor();
      assert.equal((await history(message(a))).report.insightsEnabled, false);
      assert.deepEqual(await keys(popup, localPrefix), []);
      await testId('manage-btn').click();
      await testId('enabled-switch').click();
      await testId('paused-banner').waitFor({ state: 'hidden' });
      await testId('dashboard').waitFor();
      assert.equal((await history(message(a))).report.insightsEnabled, true);
      console.log('PASS WXT: verified owner, unbound isolation and explicit local history opt-in');
    }
    await save(a);
    await save(a);
    const library = { type: 'library', viewer: 'alice', partitionId: a, sourceTabId };
    const search = () => history({ ...library, action: 'search', query: '' });
    const before = await search();
    assert.equal(before.items?.[0]?.bookmarkStatus, 'unread');
    const mark = { ...library, action: 'markRead', expectedStatus: 'unread', authorityEpoch: 1, postId: '1234',
      saveId: before.items[0].saveId ?? 'missing' };
    await wb.getByRole('button', { name: '我的收藏', exact: true }).click();
    await wb.getByLabel('资料库选择').selectOption(a);
    await wb.getByRole('button', { name: '搜索', exact: true }).click();
    await wb.getByText('未读收藏', { exact: true }).waitFor();
    const digest = wb.getByTestId('xh-library-daily-digest');
    await digest.locator('summary').click();
    await digest.getByRole('button').first().click();
    assert.equal((await search()).items[0].bookmarkStatus, 'unread');
    const button = wb.getByRole('button', { name: '标为已读', exact: true });
    const prefix = enabled ? fixturePrefix : localPrefix;
    assert.deepEqual(await keys(popup, enabled ? localPrefix : fixturePrefix), []);
    const rows = await keys(popup, prefix);
    assert.ok(rows.length && rows.every(k => k.startsWith(prefix + a + ':')));
    const report = await history(message(a));
    assert.ok(report.ok, report.code);
    assert.equal(report.report.metrics.bookmarks_added_count.summary.total, 1);
    assert.equal((await history(message(b))).code, 'FORBIDDEN');
    assert.equal((await history({ ...message(b), verifiedAccountId: '20002' })).code, 'INVALID_INPUT');
    assert.equal(before.authorityEpoch, 1);
    assert.notEqual(mark.saveId, 'missing');
    const reads = async () => (await history(message(a))).report.metrics.rereads_completed_count.summary.total;
    assert.equal((await history({ ...mark, saveId: 'stale' })).ok, false);
    assert.equal((await history({ ...mark, authorityEpoch: 2 })).ok, false);
    assert.equal(await popup.evaluate(mark => chrome.runtime.sendMessage(mark).then(r => r.ok), mark), false);
    const owner = x.getByTestId('AppTabBar_Profile_Link');
    await owner.evaluate(a => a.removeAttribute('data-user-id'));
    assert.equal((await history(message(a))).code, 'FORBIDDEN');
    await owner.evaluate(a => a.setAttribute('data-user-id', '20002'));
    assert.equal((await history(message(a))).code, 'FORBIDDEN');
    assert.equal((await history(mark)).ok, false);
    assert.equal((await search()).ok, false);
    await owner.evaluate(a => a.setAttribute('data-user-id', '10001'));
    assert.equal((await search()).items[0].bookmarkStatus, 'unread');
    assert.equal((await reads()) ?? 0, 0);
    await click('归档');
    await wb.getByText('已归档收藏', { exact: true }).waitFor();
    assert.equal((await history(mark)).ok, false);
    assert.equal((await reads()) ?? 0, 0);
    await click('恢复未读');
    await wb.getByText('未读收藏', { exact: true }).waitFor();
    await button.click();
    await wb.getByText('已读收藏', { exact: true }).waitFor();
    assert.equal(await button.count(), 0);
    assert.equal((await history(mark)).ok, false);
    assert.equal((await search()).items[0].bookmarkStatus, 'read');
    assert.equal(await reads(), 1);
    console.log('PASS workbench: explicit read, no passive count, stale/duplicate/owner checks');
    console.log('PASS real MV3 + IDB: duplicate saves, missing, conflicting and forged owner');
    await wb.getByTestId('xh-wb-nav-insights').click();
    await wb.getByTestId('xh-insights-partition-select').selectOption(a);
    const count = testId('metric-bookmarks_added_count').locator('.xh-insights-metric-value').filter({ hasText: /^1 条$/ });
    await count.waitFor();
    await testId('metric-rereads_completed_count').locator('.xh-insights-metric-value')
      .filter({ hasText: /^1 次$/ }).waitFor();
    assert.equal(await wb.getByTestId('xh-insights-partition-select').locator('option')
      .evaluateAll((options, other) => options.some(o => o.value === other), b), false);
    assert.equal((await history({ type: 'insights.readBookmarkRates', viewer: 'alice', sourceTabId,
      partitionId: b, querySeq: 2 })).code, 'FORBIDDEN');
    await wb.getByTestId('xh-insights-partition-select').selectOption(unbound);
    await wb.getByTestId('xh-insights-history-unbound').waitFor();
    assert.equal(await count.count(), 0);
    await wb.getByTestId('xh-insights-partition-select').selectOption(a);
    await count.waitFor();
    for (const days of [7, 90, 30]) {
      await testId('window-' + days).click();
      await wb.waitForFunction(n => {
        const count = document.querySelectorAll('[data-testid^="xh-history-bar-"]').length;
        return n === 90 ? count >= 13 && count <= 14 : count === n;
      }, days);
    }
    await count.waitFor();
    await testId('dashboard').screenshot({ path: 'test-results/insights-history.png' });
    await testId('manage-btn').click();
    await testId('enabled-switch').click();
    await testId('paused-banner').waitFor();
    assert.equal((await history(message(a))).report.insightsEnabled, false);
    if (!await testId('clear-trigger').isVisible()) await testId('manage-btn').click();
    await testId('clear-trigger').click();
    await testId('clear-confirm').click();
    await testId('clear-dialog').waitFor({ state: 'hidden' });
    await wb.reload();
    await goInsights(a);
    await testId('paused-banner').waitFor();
    const cleared = await history(message(a));
    assert.equal(cleared.report.metrics.bookmarks_added_count.summary.total, null);
    assert.equal(cleared.report.insightsEnabled, false);
    assert.equal(cleared.report.metrics.rereads_completed_count.summary.total, null);
    assert.equal((await search()).items[0].bookmarkStatus, 'read');
    await wb.getByTestId('xh-insights-total-count').locator('.xh-ext-insights-stat-val').filter({ hasText: /^1$/ }).waitFor();
    console.log('PASS workbench: 7/30 days, 90-day weeks, pause and clear');
    await goLibrary();
    await select.selectOption(a);
    await click('搜索');
    await click('删除收藏');
    await click('取消');
    assert.equal((await search()).items.length, 1);
    await click('删除收藏');
    await click('确认删除');
    await wb.getByText('未找到匹配的收藏', { exact: true }).waitFor();
    assert.equal((await search()).items.length, 0);
    await click('保存当前原帖');
    await click('重新保存到本机');
    await wb.getByText('已重新保存到本机', { exact: true }).waitFor();
    assert.notEqual((await search()).items[0].saveId, mark.saveId);
    assert.equal((await history(mark)).ok, false);
    assert.equal((await search()).items[0].bookmarkStatus, 'unread');
    assert.equal((await history(message(a))).report.metrics.bookmarks_added_count.summary.total, null);
    assert.equal((await reads()), null);
    console.log('PASS local delete, tombstone, explicit restoration and no counts while paused');
  } finally {
    await context.close();
  }
}

try {
  await buildIsolatedExperiment();
  await exercise(false);
  await exercise(true);
} finally {
  await rm(root, { recursive: true, force: true });
}
