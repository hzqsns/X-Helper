import { testMain } from '../fixtures/desktop-build.mjs';
import { chromium, _electron as electron } from 'playwright-core';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { registerHost } from '../../scripts/native-host.mjs';

const dt01UnsavedCanary = `dt01_unsaved_canary_${randomUUID()}`;
const dt01HiddenCanary = `dt01_hidden_canary_${randomUUID()}`;
const dt01CssNoneCanary = `dt01_css_none_${randomUUID()}`;
const dt01CssVisCanary = `dt01_css_vis_${randomUUID()}`;
const dt01CssOpCanary = `dt01_css_op_${randomUUID()}`;
const dt01CssCvCanary = `dt01_css_cv_${randomUUID()}`;
const dt01NestedArticleCanary = `dt01_nested_article_${randomUUID()}`;
const dt01QuoteCanary = `dt01_quote_canary_${randomUUID()}`;

async function collectFilesStrict(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectFilesStrict(full)));
    } else if (entry.isFile()) {
      const bytes = await readFile(full);
      out.push({ path: full, bytes });
    }
  }
  return out;
}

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
    await page.route('**/*', route => {
      if (route.request().url() === 'https://x.com/home') {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
          <style>
            .cls-none { display: none; }
            .cls-vis { visibility: hidden; }
            .cls-op { opacity: 0; }
            .cls-cv { content-visibility: hidden; }
          </style>
          <a data-testid="AppTabBar_Profile_Link" href="/alice" data-user-id="10001">Alice</a>
          <main data-testid="primaryColumn">
            <nav role="tablist">
              <button role="tab" aria-selected="true">为你推荐</button>
              <button role="tab" aria-selected="false">正在关注</button>
            </nav>
            <div data-testid="cellInnerDiv">
              <article data-testid="tweet" id="dt01-canary">
                <div data-testid="User-Name"><span>林默</span><a href="/linmo_dev/status/77001">@linmo_dev <time datetime="2026-12-26T09:00:00Z">2h</time></a></div>
                <div data-testid="tweetText">未保存即关即焚金丝雀 ${dt01UnsavedCanary}<span hidden> ${dt01HiddenCanary}</span><span class="cls-none"> ${dt01CssNoneCanary} <a href="https://example.com/cls-none">cls-none-link</a></span><span class="cls-vis"> ${dt01CssVisCanary} <a href="https://example.com/cls-vis">cls-vis-link</a></span><span class="cls-op"> ${dt01CssOpCanary} <a href="https://example.com/cls-op">cls-op-link</a></span><span class="cls-cv"> ${dt01CssCvCanary} <a href="https://example.com/cls-cv">cls-cv-link</a></span> <a href="https://github.com/electron/fuses">github.com/electron/fuses</a></div>
                <button data-testid="tweet-text-show-more-link" type="button">显示更多</button>
                <article>
                  <div data-testid="User-Name"><a href="/nested_acc/status/88">@nested_acc <time>4h</time></a></div>
                  <div data-testid="tweetText">${dt01NestedArticleCanary} <a href="https://example.com/nested-art">nested-art-link</a></div>
                </article>
                <div data-testid="quoteTweet">
                  <div data-testid="User-Name"><a href="/quoted_acc/status/99">@quoted_acc <time>5h</time></a></div>
                  <div data-testid="tweetText">${dt01QuoteCanary}</div>
                </div>
              </article>
            </div>
            <div data-testid="cellInnerDiv">
              <article data-testid="tweet" id="dt01-save">
                <div data-testid="User-Name"><span>林默</span><a href="/linmo_dev/status/77002">@linmo_dev <time datetime="2026-12-26T10:00:00Z">1h</time></a></div>
                <div data-testid="tweetText">网页盾牌直发桌面并主动保存收藏闭环 77002 <a href="https://github.com/oven-sh/bun">github.com/oven-sh/bun</a></div>
              </article>
            </div>
            <div data-testid="cellInnerDiv">
              <article data-testid="tweet" id="dt01-short">
                <div data-testid="User-Name"><span>林默</span><a href="/linmo_dev/status/77003">@linmo_dev <time datetime="2026-12-26T11:00:00Z">30m</time></a></div>
                <div data-testid="card.wrapper"><a href="https://t.co/xh_dt01_short">t.co/xh_dt01_short</a></div>
              </article>
            </div>
          </main>` });
      }
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <a data-testid="AppTabBar_Profile_Link" href="/alice" data-user-id="10001">Alice</a>
      <main data-testid="primaryColumn">
        <article data-testid="tweet" id="focal-1234">
          <div data-testid="User-Name"><a href="/mori/status/1234"><time datetime="2026-12-26">1h</time></a></div>
          <div data-testid="tweetText">Local bridge example repository</div>
        </article>
        <article data-testid="tweet" id="reply-9876">
          <div data-testid="User-Name"><a href="/bob_reply/status/9876">@bob_reply <time datetime="2026-12-26">30m</time></a></div>
          <div data-testid="tweetText">评论回复不得在详情页作为主帖发送</div>
        </article>
      </main>` });
    });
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
  // Keep an unbound same-handle sibling and exercise verified ownership on the shared partition.
  const sourceTabId = await chromeSession.popup.evaluate(async () =>
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id);
  assert.ok(Number.isSafeInteger(sourceTabId));
  const setupWb = await chromeSession.context.newPage();
  await setupWb.goto('chrome-extension://' + chromeSession.extId + '/workbench.html');
  const created = await setupWb.evaluate(sourceTabId => chrome.runtime.sendMessage({
    type: 'library', action: 'createVerified', sourceTabId, viewer: 'alice',
  }), sourceTabId);
  assert.equal(created.ok, true, created.message);
  const id = created.createdPartitionId;
  assert.notEqual(id, siblingId);
  const initialLedger = (await snapshot(chromeSession.popup, id)).ledger;
  assert.equal(initialLedger.stableAccountId, '10001');
  const readHistory = async (wb, authorityEpoch) => {
    const result = await wb.evaluate(message => chrome.runtime.sendMessage(message), {
      type: 'insights.history', viewer: 'alice', sourceTabId,
      command: { op: 'read', partitionId: id, authorityEpoch, windowDays: 30, querySeq: 1 },
    });
    assert.equal(result.ok, true, result.code);
    return result.report;
  };
  const enableFreshHistory = async (wb, authorityEpoch) => {
    await wb.getByTestId('xh-wb-nav-insights').click();
    await wb.getByTestId('xh-insights-partition-select').selectOption(id);
    await wb.getByTestId('xh-history-paused-banner').waitFor();
    const paused = await readHistory(wb, authorityEpoch);
    assert.equal(paused.insightsEnabled, false);
    assert.equal(paused.metrics.bookmarks_added_count.summary.total, null);
    await wb.getByTestId('xh-history-manage-btn').click();
    await wb.getByTestId('xh-history-enabled-switch').click();
    await wb.getByTestId('xh-history-paused-banner').waitFor({ state: 'hidden' });
    await wb.getByTestId('xh-history-dashboard').waitFor();
    const enabled = await readHistory(wb, authorityEpoch);
    assert.equal(enabled.insightsEnabled, true);
    assert.equal(enabled.metrics.bookmarks_added_count.summary.total ?? 0, 0);
  };
  await enableFreshHistory(setupWb, initialLedger.authorityEpoch);
  await setupWb.close();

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

  // Detail page focal-only guard: unique focal post gets shield, reply below it NEVER gets shield and is rejected by verifyAndReadPost!
  await chromeSession.page.locator('#focal-1234 x-helper-shield').waitFor();
  assert.equal(await chromeSession.page.locator('#focal-1234 x-helper-shield').count(), 1);
  assert.equal(await chromeSession.page.locator('#reply-9876 x-helper-shield').count(), 0);
  const replyVerifyCheck = await chromeSession.popup.evaluate(async () => {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    for (const t of tabs) {
      if (t.id === undefined) continue;
      const v = await chrome.tabs.sendMessage(t.id, { type: 'filter.viewer' }, { frameId: 0 }).catch(() => null);
      if (v === 'alice') {
        return chrome.tabs.sendMessage(
          t.id,
          { type: 'ref.verifyAndReadPost', viewer: 'alice', postId: '9876', authorHandle: 'bob_reply', routePathname: '/mori/status/1234' },
          { frameId: 0 },
        );
      }
    }
    throw new Error('X tab not found');
  });
  assert.deepEqual(replyVerifyCheck, { ok: false, code: 'STALE_CONTEXT' });

  // DT-01 pre-migration verification (AC-DT01-01 & AC-DT01-04):
  // Real on-post shield UI -> multi-partition choice -> unpaired sibling rejected -> paired EXT_IDB partition delivers
  // non-focusably with outer-only visible fields & [节选], blocks unmigrated save, and destroys unsaved canary with 0 disk residue!
  await chromeSession.page.goto('https://x.com/home');
  await chromeSession.page.locator('#dt01-canary x-helper-shield button').click();
  await chromeSession.page.locator('x-helper-overlay [data-action="send-ref-card"]').click();
  await chromeSession.page.locator('x-helper-overlay [aria-label="选择目标资料库"]').waitFor();
  await chromeSession.page.locator(`x-helper-overlay [data-partition-id="${siblingId}"]`).click();
  await chromeSession.page.locator('x-helper-overlay .toast-msg').filter({ hasText: '尚未完成桌面配对' }).waitFor();
  assert.equal(app.windows().some(w => w.url().includes('window=reference')), false);

  await chromeSession.page.locator('#dt01-canary x-helper-shield button').click();
  await chromeSession.page.locator('x-helper-overlay [data-action="send-ref-card"]').click();
  await chromeSession.page.locator(`x-helper-overlay [data-partition-id="${id}"]`).waitFor();
  // T-B2-03: Measure send -> uiReady confirmation using the exact same monotonic clock inside the sender tab
  const dt01SameClockPromise = chromeSession.page.evaluate(targetPartitionId => new Promise((resolve, reject) => {
    const overlay = document.querySelector('x-helper-overlay');
    const shadow = overlay?.shadowRoot;
    const btn = shadow?.querySelector(`[data-partition-id="${targetPartitionId}"]`);
    if (!shadow || !(btn instanceof HTMLElement)) {
      reject(new Error('Partition picker button missing'));
      return;
    }
    let t0 = 0;
    btn.addEventListener('click', () => {
      t0 = performance.now();
    }, { capture: true, once: true });
    const timer = setTimeout(() => {
      obs.disconnect();
      reject(new Error('Timed out waiting for DT-01 uiReady toast'));
    }, 5000);
    const checkDone = () => {
      if (t0 <= 0) return;
      const msg = shadow.querySelector('.toast-msg')?.textContent ?? '';
      if (msg.includes('已发送到桌面参考窗')) {
        const elapsed = performance.now() - t0;
        clearTimeout(timer);
        obs.disconnect();
        resolve(elapsed);
      }
    };
    const obs = new MutationObserver(checkDone);
    obs.observe(shadow, { childList: true, subtree: true, characterData: true });
  }), id);
  await chromeSession.page.locator(`x-helper-overlay [data-partition-id="${id}"]`).click();
  const dt01SameClockMs = await dt01SameClockPromise;
  console.log('DT-01 sender same-clock send->uiReady (ms)', Math.round(dt01SameClockMs));
  assert.equal(dt01SameClockMs > 0 && dt01SameClockMs < 1500, true, `Expected DT-01 send->uiReady < 1500ms, got ${dt01SameClockMs}ms`);

  const preMigRefWin = app.windows().find(w => w.url().includes('window=reference')) ?? null;
  assert.ok(preMigRefWin, 'ReferenceWindow must ALREADY be open & rendered when uiReady receipt arrives');
  assert.equal(await preMigRefWin.locator('[data-xh-card-id]').count(), 1, 'ReferenceCard DOM must already be rendered on uiReady');
  await preMigRefWin.getByText(new RegExp(dt01UnsavedCanary)).waitFor({ timeout: 5000 });
  await preMigRefWin.getByText('来自 @alice').waitFor();
  await preMigRefWin.getByText('[节选]').waitFor();
  const refBodyText = await preMigRefWin.locator('body').innerText();
  for (const forbidden of [
    dt01HiddenCanary,
    dt01CssNoneCanary,
    dt01CssVisCanary,
    dt01CssOpCanary,
    dt01CssCvCanary,
    dt01NestedArticleCanary,
    dt01QuoteCanary,
    'cls-none-link',
    'cls-vis-link',
    'cls-op-link',
    'cls-cv-link',
    'nested-art-link',
  ]) {
    assert.equal(refBodyText.includes(forbidden), false, `Forbidden hidden/nested/quote content leaked: ${forbidden}`);
  }
  assert.deepEqual(
    await app.evaluate(({ BrowserWindow }) => {
      const rw = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('window=reference'));
      return { focusable: rw?.isFocusable(), focused: rw?.isFocused() };
    }),
    { focusable: false, focused: false },
  );
  assert.equal((await workbench.evaluate(() => window.xhelperDesktop.getBootstrapState())).activeReferenceCard, null);

  // Unmigrated EXT_IDB card save attempt MUST be rejected honestly (never falling back!)
  await preMigRefWin.getByRole('button', { name: '保存收藏' }).click();
  await preMigRefWin.getByText(/尚未启用桌面本地共享存储/).waitFor();

  // Short-link-only card (#dt01-short) must also deliver & render readably with [短链] badge and rotating cardId!
  const firstCardId = await preMigRefWin.locator('[data-xh-card-id]').getAttribute('data-xh-card-id');
  await chromeSession.page.locator('#dt01-short x-helper-shield button').click();
  await chromeSession.page.locator('x-helper-overlay [data-action="send-ref-card"]').click();
  await chromeSession.page.locator(`x-helper-overlay [data-partition-id="${id}"]`).click();
  await chromeSession.page.locator('x-helper-overlay .toast-msg').filter({ hasText: '已发送到桌面参考窗' }).waitFor();
  await preMigRefWin.getByText('[短链]').waitFor();
  await preMigRefWin.getByText('t.co/xh_dt01_short').waitFor();
  const secondCardId = await preMigRefWin.locator('[data-xh-card-id]').getAttribute('data-xh-card-id');
  assert.notEqual(secondCardId, firstCardId, 'Updating ReferenceWindow with different post must rotate cardId');

  await preMigRefWin.getByRole('button', { name: '关闭并销毁参考卡' }).click();
  await new Promise(r => setTimeout(r, 150));
  assert.equal(app.windows().some(w => w.url().includes('window=reference')), false);
  await chromeSession.page.goto('https://x.com/mori/status/1234');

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
  await extWb.getByTestId('xh-wb-nav-insights').click();
  const extInsSelect = extWb.getByTestId('xh-insights-partition-select');
  await extWb.getByTestId('xh-insights-select-prompt').waitFor();
  assert.equal(await extInsSelect.inputValue(), '');
  assert.equal(await extInsSelect.locator('option').count(), 3);
  assert.equal(await extWb.getByTestId('xh-insights-card').count(), 0);
  await extInsSelect.selectOption(siblingId);
  await extWb.getByTestId('xh-insights-empty-sample').waitFor();
  assert.equal(await extWb.getByTestId('xh-insights-total-count').locator('.xh-ext-insights-stat-val').innerText(), '0');
  assert.match(await extWb.getByTestId('xh-insights-reading-rate').innerText(), /暂无样本[\s\S]*0\/0/);
  await extInsSelect.selectOption(id);
  await extWb.getByTestId('xh-insights-total-count').locator('.xh-ext-insights-stat-val').filter({ hasText: /^1$/ }).waitFor();
  assert.equal(await extWb.getByTestId('xh-insights-card').count(), 1);
  assert.equal(await extWb.getByTestId('xh-insights-unread-count').locator('.xh-ext-insights-stat-val').innerText(), '1');
  assert.equal(await extWb.getByTestId('xh-insights-read-count').locator('.xh-ext-insights-stat-val').innerText(), '0');
  const beforeMigration = await readHistory(extWb, initialLedger.authorityEpoch);
  assert.equal(beforeMigration.insightsEnabled, true);
  assert.equal(beforeMigration.metrics.bookmarks_added_count.summary.total, 1);
  await extWb.getByRole('button', { name: '设置与存储' }).click();
  const wbSelect = extWb.getByRole('combobox', { name: '资料库选择' });
  await wbSelect.waitFor();
  await extWb.waitForFunction(() => {
    const sel = document.querySelector('select[aria-label="资料库选择"]');
    return Boolean(sel && !sel.disabled && sel.options.length === 3);
  });
  assert.equal(await wbSelect.inputValue(), '');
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
  const localAgain = (await snapshot(chromeSession.popup, id)).ledger;
  assert.equal(localAgain.mode, 'EXT_IDB');
  assert.ok(localAgain.authorityEpoch > initialLedger.authorityEpoch);
  await enableFreshHistory(extWb, localAgain.authorityEpoch);
  console.log('PASS F08 migration clears local counts, reverse starts paused and allows fresh opt-in');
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
  await workbench.getByTestId('workbench-nav-insights').click();
  await workbench.getByTestId('insights-live-bookmark-section').waitFor({ timeout: 5000 });
  assert.match(await workbench.getByTestId('insights-total-active').innerText(), /^1\s*条$/);
  assert.equal(await workbench.getByTestId('insights-count-unread').locator('b').innerText(), '1');
  assert.equal(await workbench.getByTestId('insights-count-read').locator('b').innerText(), '0');
  assert.equal(await workbench.getByTestId('insights-count-archived').locator('b').innerText(), '0');
  assert.match(await workbench.getByTestId('insights-reading-completion-rate').innerText(), /0\.0%[\s\S]*0\/1/);
  const siblingInsights = await workbench.evaluate(sid =>
    window.xhelperDesktop.getBookmarkLiveInsights({ partitionId: sid, querySeq: 99 }), siblingId);
  assert.deepEqual({ ok: siblingInsights.ok, code: siblingInsights.code }, { ok: false, code: 'STALE_CONTEXT' });
  await workbench.getByRole('button', { name: '我的收藏' }).click();
  await workbench.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 50, null, { timeout: 5000 });
  await workbench.locator('[role="option"][aria-selected="true"]').filter({ hasText: 'Local bridge example repository' }).waitFor({ timeout: 5000 });
  await workbench.getByRole('button', { name: '置顶参考窗' }).waitFor({ timeout: 5000 });
  console.log('PASS F08 live bookmark usage insights across Extension & Desktop');
  const sharedBookmark = desktopScopedCheck.items.find(row => row.postId === '1234');
  assert.equal(sharedBookmark.saveId, original.post.saveId);
  const assertExtensionStatus = async status => {
    const result = await send('search', id, { query: 'bridge' });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.items.find(row => row.postId === '1234')?.bookmarkStatus, status);
  };
  const changeDesktopStatus = async (action, badge, status) => {
    await workbench.getByRole('button', { name: action, exact: true }).click();
    await workbench.getByTestId('desktop-bookmark-status').filter({ hasText: badge }).waitFor({ timeout: 5000 });
    await assertExtensionStatus(status);
  };
  await changeDesktopStatus('归档', '已归档', 'archived');
  // An earlier view of the same save and epoch must not overwrite a newer status.
  const staleWrite = await workbench.evaluate(change => window.xhelperDesktop.updateBookmarkStatus(change), {
    partitionId: id, postId: sharedBookmark.postId, saveId: sharedBookmark.saveId,
    authorityEpoch: desktopScopedCheck.sourceEpochSnapshot.authorityEpoch, expectedStatus: 'unread', status: 'read',
  });
  assert.equal(staleWrite.ok, false);
  assert.match(staleWrite.error, /收藏状态已变化/);
  await assertExtensionStatus('archived');
  await changeDesktopStatus('标为已读', '已读', 'read');
  await changeDesktopStatus('恢复未读', '未读', 'unread');
  console.log('PASS F06 desktop archive, stale update rejection, read and unread via shared Core and Chrome');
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
  assert.equal(restored.ledger.stableAccountId, '10001');
  assert.equal(restored.post.status, 'unread');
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

  // DT-01 post-migration closed-loop (AC-DT01-04):
  // 1) Send #dt01-save (77002) via real shield to Desktop ReferenceWindow
  // 2) Open Extension Workbench on "我的收藏" FIRST, search '77002' on target partition `id`, and observe empty result ("未找到匹配的收藏")
  // 3) Click "保存收藏" on Desktop ReferenceWindow WITHOUT re-submitting search in Extension Workbench or Desktop Workbench
  // 4) Both already-open Extension Workbench and Desktop Workbench automatically display 77002 while sibling partition stays untouched!
  await chromeSession.page.goto('https://x.com/home');
  await chromeSession.page.locator('#dt01-save x-helper-shield button').click();
  await chromeSession.page.locator('x-helper-overlay [data-action="send-ref-card"]').click();
  await chromeSession.page.locator(`x-helper-overlay [data-partition-id="${id}"]`).click();
  await chromeSession.page.locator('x-helper-overlay .toast-msg').filter({ hasText: '已发送到桌面参考窗' }).waitFor();
  const sharedRefWin = await findDesktopWin('reference');
  await sharedRefWin.getByText('网页盾牌直发桌面并主动保存收藏闭环 77002').waitFor({ timeout: 5000 });

  await chromeSession.page.bringToFront();
  await chromeSession.popup.reload();
  await chromeSession.popup.getByText('@alice', { exact: true }).waitFor();
  const liveExtWbPromise = chromeSession.context.waitForEvent('page');
  await chromeSession.popup.getByRole('button', { name: '我的收藏' }).click();
  const liveExtWb = await liveExtWbPromise;
  await liveExtWb.bringToFront();
  const liveExtPartSelect = liveExtWb.getByRole('combobox', { name: '资料库选择' });
  await liveExtPartSelect.waitFor();
  await liveExtPartSelect.selectOption(id);
  await liveExtWb.getByRole('textbox', { name: '搜索本地收藏' }).fill('77002');
  await liveExtWb.getByRole('button', { name: '搜索' }).click();
  await liveExtWb.getByText('未找到匹配的收藏').waitFor({ timeout: 5000 });

  await sharedRefWin.getByRole('button', { name: '保存收藏' }).click();
  await sharedRefWin.locator('footer button').nth(1).filter({ hasText: '已保存到 @alice' }).waitFor({ timeout: 5000 });

  // Already-open Extension Workbench AND Desktop Workbench BOTH auto-refresh without manual re-query!
  await liveExtWb.getByRole('button', { name: /网页盾牌直发桌面并主动保存收藏闭环 77002/ }).waitFor({ timeout: 5000 });
  assert.equal(await liveExtWb.getByText('未找到匹配的收藏').count(), 0);
  await liveExtWb.close();
  await chromeSession.page.bringToFront();

  await workbench.getByRole('option', { name: /网页盾牌直发桌面并主动保存收藏闭环 77002/ }).waitFor({ timeout: 5000 });
  const desktopSaved77002 = await workbench.evaluate(partitionId =>
    window.xhelperDesktop.searchPartition({ partitionId, query: '77002', querySeq: 201, scope: 'bookmarks' }), id);
  assert.equal(desktopSaved77002.items.length, 1);
  assert.equal(desktopSaved77002.items[0].postId, '77002');
  assert.equal((await chromeSession.send('search', siblingId, { query: '77002' })).items.length, 0);
  const extSaved77002 = await chromeSession.send('search', id, { query: '77002' });
  assert.equal(extSaved77002.ok, true);
  assert.equal(extSaved77002.items.length, 1);
  assert.equal(extSaved77002.items[0].postId, '77002');

  const selected77002 = workbench.getByRole('option', { name: /网页盾牌直发桌面并主动保存收藏闭环 77002/ });
  await selected77002.click();
  await workbench.getByRole('button', { name: '删除收藏', exact: true }).click();
  const confirmDelete = workbench.getByRole('group', { name: '确认删除收藏' });
  await confirmDelete.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal((await chromeSession.send('search', id, { query: '77002' })).items.length, 1);
  await workbench.getByRole('button', { name: '删除收藏', exact: true }).click();
  await confirmDelete.getByRole('button', { name: '确认删除', exact: true }).click();
  await selected77002.waitFor({ state: 'hidden' });
  assert.equal((await chromeSession.send('search', id, { query: '77002' })).items.length, 0);

  // The reference card is also a recovery path for libraries without an extension owner binding.
  await sharedRefWin.locator('footer button').nth(1).click();
  const restoreConfirm = sharedRefWin.getByRole('group', { name: '确认重新收藏' });
  await restoreConfirm.getByRole('button', { name: '重新保存到本机' }).click();
  await selected77002.waitFor();
  const restored77002 = await workbench.evaluate(partitionId =>
    window.xhelperDesktop.searchPartition({ partitionId, query: '77002', querySeq: 203, scope: 'bookmarks' }), id);
  assert.equal(restored77002.items[0]?.postId, '77002');
  assert.notEqual(restored77002.items[0].saveId, desktopSaved77002.items[0].saveId);

  // Exercise shared deletion from the other client and restore only after revisiting the exact post.
  await chromeSession.page.goto('https://x.com/mori/status/1234');
  const restoreWb = await chromeSession.context.newPage();
  await restoreWb.goto('chrome-extension://' + chromeSession.extId + '/workbench.html');
  const button = name => restoreWb.getByRole('button', { name, exact: true });
  await button('我的收藏').click();
  await restoreWb.getByLabel('资料库选择').selectOption(id);
  await restoreWb.getByLabel('搜索本地收藏').fill('bridge');
  await button('搜索').click();
  await button('删除收藏').click();
  await restoreWb.getByText(/浏览器和桌面端都会移除此收藏/).waitFor();
  await button('确认删除').click();
  await restoreWb.getByText('未找到匹配的收藏', { exact: true }).waitFor();
  const inspectBridge = () => workbench.evaluate(partitionId =>
    window.xhelperDesktop.searchPartition({ partitionId, query: 'bridge', querySeq: 202, scope: 'bookmarks' }), id);
  assert.equal((await inspectBridge()).items.length, 0);
  await button('保存当前原帖').click();
  await button('重新保存到本机').click();
  await restoreWb.getByText('已重新保存到本机', { exact: true }).waitFor();
  const fresh = (await inspectBridge()).items.find(row => row.postId === '1234');
  assert.ok(fresh?.saveId && fresh.saveId !== sharedBookmark.saveId);
  assert.equal(fresh.memoryBadges.bookmarkStatus, 'unread');
  await restoreWb.close();
  await chromeSession.page.goto('https://x.com/home');
  console.log('PASS F06 shared desktop and extension delete, cancel and explicit new-generation restoration');
  const sealed = await snapshot(chromeSession.popup, id);
  assert.equal(sealed.ledger.mode, 'SHARED_SQLITE');
  await app.close();
  app = undefined;

  // AC-DT01-02: After Electron completely quits, clicking "发到桌面参考" prompts "桌面参考窗未运行，未发送" with zero queuing!
  await chromeSession.page.locator('#dt01-canary x-helper-shield button').click();
  await chromeSession.page.locator('x-helper-overlay [data-action="send-ref-card"]').click();
  await chromeSession.page.locator(`x-helper-overlay [data-partition-id="${id}"]`).click();
  await chromeSession.page.locator('x-helper-overlay .toast-msg').filter({ hasText: '桌面参考窗未运行，未发送' }).waitFor();
  await chromeSession.page.goto('https://x.com/mori/status/1234');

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

  // Strictly audit all desktop userData files on disk without swallowing any fs errors:
  // unsaved/hidden/nested/quote DT-01 canaries MUST leave 0-byte residue!
  const desktopDiskFiles = await collectFilesStrict(userData);
  assert.equal(desktopDiskFiles.length > 0, true, 'Desktop userData directory audit must read real files');
  const forbiddenCanaries = [
    dt01UnsavedCanary,
    dt01HiddenCanary,
    dt01CssNoneCanary,
    dt01CssVisCanary,
    dt01CssOpCanary,
    dt01CssCvCanary,
    dt01NestedArticleCanary,
    dt01QuoteCanary,
  ];
  for (const f of desktopDiskFiles) {
    for (const canary of forbiddenCanaries) {
      assert.equal(f.bytes.includes(Buffer.from(canary, 'utf8')), false, `Canary ${canary} leaked to ${f.path}`);
    }
  }
  console.log(`PASS DT-01 web->desktop reference card closed-loop & 0-byte unsaved residue (${desktopDiskFiles.length} desktop files audited)`);
} finally {
  await chromeSession?.context.close();
  await app?.close();
  await rm(root, { recursive: true, force: true });
}
