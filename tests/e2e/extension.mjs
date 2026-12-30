// Offline only. Use a disposable Chrome context and intercept the fixture before any network traffic.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const path = resolve('.output/chrome-mv3');
const manifest = JSON.parse(await readFile(path + '/manifest.json', 'utf8'));
assert.deepEqual([...manifest.permissions].sort(), ['nativeMessaging', 'storage']);
assert.deepEqual(manifest.content_scripts[0].matches, ['https://x.com/*']);
assert(!manifest.host_permissions);
const out = resolve('test-results');
await mkdir(out, { recursive: true });

const post = (i, author, evidence, context = '') => `
  <div data-testid="cellInnerDiv">${context}
    <article data-testid="tweet" tabindex="0" id="post${i}">
      <div data-testid="User-Name"><a href="/${author}/status/${100 + i}">@${author} <time>2h</time></a></div>
      <div>模拟帖子 ${i}</div>${evidence ? `<button data-testid="${i}-${evidence}" aria-label="${evidence === 'follow' ? 'Follow' : 'Unfollow'} @${author}">关注状态</button>` : ''}
    </article>
  </div>`;
const html = `<!doctype html><meta charset="utf-8"><title>X-Helper offline</title>
<style>body{margin:auto;width:540px;font:16px system-ui}article{padding:24px;height:94px;border-bottom:1px solid #ddd} article div{margin-bottom:10px}</style>
<a href="/reader" data-testid="AppTabBar_Profile_Link">个人主页</a>
<main data-testid="primaryColumn">
<nav role="tablist"><button role="tab" aria-selected="true">为你推荐</button>
  <button role="tab" aria-selected="false">正在关注</button></nav>
${post(1, 'example', 'follow')}
${post(2, 'protected', 'unfollow')}
${post(3, 'unknown', '')}
${post(4, 'allowed', 'follow')}
${post(5, 'example', 'follow', '<span data-testid="socialContext">转发</span>')}
${post(6, 'reader', 'follow')}
</main>`;

const ctx = await chromium.launchPersistentContext('', {
  executablePath: process.env.CHROMIUM_PATH ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
  headless: true, channel: 'chromium', ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--enable-unsafe-extension-debugging', '--use-mock-keychain', '--password-store=basic',
    '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-sync',
    '--proxy-server=http://127.0.0.1:9', '--disable-quic', '--no-pings'],
});
try {
  ctx.setDefaultTimeout(5000);
  const errors = [], requests = [];
  ctx.on('weberror', event => errors.push(event.error().message));
  await ctx.route(/^https?:/i, route => {
    const request = route.request();
    requests.push(request.url());
    if (request.isNavigationRequest() && request.url() === 'https://x.com/home') {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    }
    return route.abort();
  });
  const cdp = await ctx.browser().newBrowserCDPSession();
  const manager = await ctx.newPage();
  await manager.goto('chrome://extensions/');
  const mode = manager.locator('#devMode');
  if (!await mode.evaluate(el => el.checked)) await mode.click();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path });
  await manager.close();
  const page = ctx.pages()[0];
  await page.goto('https://x.com/home');
  const popup = await ctx.newPage();
  await page.bringToFront();
  await popup.goto('chrome-extension://' + id + '/popup.html');
  const count = async n => page.waitForFunction(expected => document.querySelectorAll('x-helper-cover').length === expected, n);
  const height = () => page.evaluate(() => Array.from(document.querySelectorAll('article'), el => {
    const { y, height } = el.getBoundingClientRect();
    return [y, height];
  }));
  const before = await height();
  await count(0);
  await popup.getByText('@reader', { exact: true }).waitFor();
  const wbPromise = ctx.waitForEvent('page');
  await popup.getByRole('button', { name: /打开工作台/ }).click();
  const workbench = await wbPromise;
  await workbench.getByText('首页过滤与个人名单').waitFor();
  await workbench.getByRole('switch').check();
  const blocked = workbench.locator('[name=blocked]');
  const save = workbench.getByRole('button', { name: '保存设置' });
  await blocked.fill('@example\n*');
  await save.click();
  await workbench.getByRole('alert').waitFor();
  await count(0);
  await blocked.fill('@example\n@protected\n@unknown\n@allowed\n@reader');
  await workbench.getByText('白名单 · 始终显示', { exact: true }).click();
  await workbench.locator('[name=allowed]').fill('@allowed');
  await save.click();
  await workbench.getByText('已保存 · 首页过滤已开启').waitFor();
  await workbench.setViewportSize({ width: 1080, height: 700 });
  await workbench.screenshot({ path: out + '/extension-workbench.png' });
  await page.bringToFront();
  const hidden = n => page.waitForFunction(expected =>
    [...document.querySelectorAll('[data-testid=cellInnerDiv]')].filter(el => el.style.display === 'none').length === expected, n);
  const setRecommended = value => page.evaluate(recommended => {
    const [first, second] = document.querySelectorAll('[role=tab]');
    first.setAttribute('aria-selected', String(recommended));
    second.setAttribute('aria-selected', String(!recommended));
  }, value);
  await hidden(1);
  await count(0);
  const collapsed = await height();
  assert.equal(collapsed[0][1], 0);
  assert.equal(collapsed[1][0], before[0][0]);
  // AC-F01-01: following (#2), unknown (#3), whitelist (#4), repost (#5), and self (#6) MUST all remain visible!
  assert.ok([collapsed[1], collapsed[2], collapsed[3], collapsed[4], collapsed[5]].every(([, h]) => h > 0));
  await page.bringToFront();
  await popup.reload();
  await popup.getByText('本页已隐藏 1 条').waitFor();
  await popup.locator('main').screenshot({ path: out + '/popup.png' });
  await popup.getByRole('button', { name: '临时显示' }).click();
  await hidden(0);
  assert.deepEqual(await height(), before);
  await popup.getByRole('button', { name: '恢复隐藏' }).click();
  await hidden(1);

  // Manual on-post shield: hide followed (@protected) & unknown (@unknown) posts instantly, undo via 5s toast, restore via popup!
  await page.locator('#post2 x-helper-shield button').click();
  await page.locator('x-helper-overlay [data-action="hide-post"]').click();
  await hidden(2);
  await page.locator('x-helper-overlay [data-action="undo"]').click();
  await hidden(1);
  await page.locator('#post3 x-helper-shield button').click();
  await page.locator('x-helper-overlay [data-action="hide-post"]').click();
  await hidden(2);
  await popup.reload();
  await popup.getByText('本页已隐藏 2 条').waitFor();
  await popup.getByRole('button', { name: '恢复手动' }).click();
  await hidden(1);

  await page.reload();
  await hidden(1);
  assert.deepEqual(await height(), collapsed);
  await setRecommended(false);
  await hidden(0);
  assert.deepEqual(await height(), before);
  await page.locator('#post1 [data-testid="1-follow"]').focus();
  await setRecommended(true);
  await count(1);
  await hidden(0);
  assert.equal(await page.evaluate(() => document.activeElement.shadowRoot?.activeElement?.textContent), '展开这条');
  await page.locator('#post1').getByText('展开这条').click();
  await count(0);
  await hidden(0);
  await page.locator('#post2').focus();
  await setRecommended(false);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
  await setRecommended(true);
  await hidden(1);
  const profile = page.locator('[data-testid=AppTabBar_Profile_Link]');
  await profile.evaluate(el => el.href = '/second');
  await hidden(0);
  await profile.evaluate(el => el.href = '/reader');
  await hidden(1);
  await page.evaluate(() => history.pushState({}, '', '/explore'));
  await hidden(0);
  await page.evaluate(() => history.pushState({}, '', '/home'));
  await hidden(1);

  const dense = Array.from({ length: 30 }, (_, i) => post(10 + i, 'example', 'follow')).join('');
  const append = html => page.locator('main').evaluate((column, extra) => column.insertAdjacentHTML('beforeend', extra), html);
  await append(dense + post(40, 'safe', 'follow'));
  await hidden(31);
  const gap = () => page.evaluate(() =>
    document.querySelector('#post40').getBoundingClientRect().top - document.querySelector('#post6').getBoundingClientRect().bottom);
  assert.equal(await gap(), 0);
  await page.locator('#post10').evaluate(el => {
    el.parentElement.innerHTML = '<article data-testid="tweet" id="recycled">新帖</article>';
  });
  await hidden(30);
  await page.locator('#recycled').waitFor({ state: 'visible' });
  await page.locator('main').evaluate(column => {
    while (column.lastElementChild.querySelector('#post6') === null) column.lastElementChild.remove();
  });
  await hidden(1);

  // The target must not take the adjacent reply with it.
  await page.locator('#post1').evaluate(el => {
    el.insertAdjacentHTML('afterend', '<article data-testid="tweet" id="reply">正常回复</article>');
  });
  await hidden(0);
  await count(1);
  assert.equal((await height())[0][1], 32);
  await page.locator('#reply').waitFor({ state: 'visible' });
  await page.locator('#reply').evaluate(el => el.remove());
  await hidden(1);

  // Exercise both a virtual list that remeasures its rows and one that keeps stale offsets.
  const addVirtualList = remeasure => page.locator('main').evaluate((column, { rows, remeasure }) => {
    const section = document.createElement('section');
    section.id = 'virtual';
    section.style.cssText = 'position:relative;height:429px';
    section.innerHTML = rows;
    [...section.children].forEach((el, i) => {
      el.style.position = 'absolute';
      el.style.width = '100%';
      el.style.transform = 'translateY(' + (143 * i) + 'px)';
    });
    column.append(section);
    if (remeasure) {
      const resize = new ResizeObserver(() => {
        let top = 0;
        for (const row of section.children) {
          row.style.transform = 'translateY(' + top + 'px)';
          top += row.offsetHeight;
        }
        section.style.height = top + 'px';
        if (!section.isConnected) resize.disconnect();
      });
      for (const row of section.children) resize.observe(row);
    }
  }, { remeasure, rows: post(51, 'safe', 'follow') + post(52, 'example', 'follow') + post(53, 'safe', 'follow') });
  await addVirtualList(true);
  const reflow = await page.locator('#virtual').evaluate(async section => {
    const samples = [];
    for (let i = 0; i < 5; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      samples.push([...section.children].map(row => {
        const { y, height } = row.getBoundingClientRect();
        return { y, height, offset: row.style.transform };
      }));
    }
    return samples;
  });
  const [top, middle, bottom] = reflow.at(-1);
  assert.equal(middle.height, 0, JSON.stringify(reflow));
  assert.equal(bottom.y, top.y + top.height, JSON.stringify(reflow));
  await hidden(2);
  await count(0);
  // Out-of-order recycled virtualized DOM siblings must still sort by translateY with 0 false fallback
  await page.locator('#virtual').evaluate(section => {
    section.prepend(section.lastElementChild);
  });
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => r())))));
  await hidden(2);
  await count(0);
  await page.locator('#virtual').evaluate(el => el.remove());
  await addVirtualList(false);
  await page.locator('#post52 x-helper-cover:not([compact])').waitFor();
  assert.equal((await height()).at(-2)[1], 143);
  await page.locator('#virtual').evaluate(el => el.remove());
  await count(0);

  // AC-F01-07 (P1-04): On-Post Shield -> "过滤此作者" on an unknown-relation card saves rule while keeping card visible & explaining protection
  await append(post(70, 'freshunknown', ''));
  await hidden(1);
  await page.locator('#post70').scrollIntoViewIfNeeded();
  await page.locator('#post70 x-helper-shield button').click();
  await page.locator('x-helper-overlay [data-action="toggle-block"]').click();
  await page.locator('x-helper-overlay .toast-msg').filter({ hasText: '关注关系未确认' }).waitFor();
  await hidden(1);
  await page.locator('x-helper-overlay [data-action="undo"]').click();
  await page.locator('#post70').evaluate(el => el.closest('[data-testid="cellInnerDiv"]').remove());

  // Confirmed not-following card -> "过滤此作者" hides immediately + 5s Toast "撤销" restores
  await append(post(71, 'freshspam', 'follow'));
  await hidden(1);
  await page.locator('#post71').scrollIntoViewIfNeeded();
  await page.locator('#post71 x-helper-shield button').click();
  await page.locator('x-helper-overlay [data-action="toggle-block"]').click();
  await hidden(2);
  await page.locator('x-helper-overlay [data-action="undo"]').click();
  await hidden(1);
  await page.locator('#post71').evaluate(el => el.closest('[data-testid="cellInnerDiv"]').remove());
  await page.evaluate(() => window.scrollTo(0, 0));

  // P1-03: Workbench opened with a closed/invalid sourceTabId MUST NOT expose @reader's personal blocklist
  const staleWb = await ctx.newPage();
  await staleWb.goto('chrome-extension://' + id + '/workbench.html?tabId=999999&viewer=reader&section=rules');
  await staleWb.getByText(/请保持一个已登录的 X 标签页/).waitFor();
  assert.equal(await staleWb.locator('textarea[name="blocked"]').count(), 0);
  assert.equal((await staleWb.locator('body').innerText()).includes('@example'), false);
  await staleWb.close();

  // Diagnostic mode retains the equal-height G1 control, including offscreen rows.
  await workbench.getByRole('button', { name: '设置与存储' }).click();
  await workbench.getByText('高级与临时验收诊断').click();
  await workbench.getByRole('button', { name: '开启诊断' }).click();
  await page.bringToFront();
  await count(1);
  await hidden(0);
  assert.deepEqual(await height(), before);
  await page.locator('#post1').getByText('展开这条').click();
  await count(0);
  await page.locator('#post1 a').evaluate(el => el.href = '/example/status/999');
  await count(1);
  const layout = await page.locator('main').evaluate((column, extra) => {
    column.insertAdjacentHTML('beforeend', extra);
    return [document.documentElement.scrollHeight, scrollY];
  }, dense);
  await count(31);
  const stableLayout = () => page.evaluate(() => [document.documentElement.scrollHeight, scrollY]);
  assert.deepEqual(await stableLayout(), layout);
  await page.locator('#post1').evaluate(article => {
    article.insertAdjacentHTML('beforebegin', '<span data-testid="socialContext">转发</span>');
  });
  await count(30);
  await page.locator('#post1').evaluate(article => article.previousElementSibling.remove());
  await count(31);
  await workbench.getByRole('button', { name: '关闭清空' }).click();
  await hidden(31);
  await page.bringToFront();
  await popup.reload();
  // During hydration the disabled switch is unchecked, so uncheck() would do nothing.
  await popup.getByRole('switch', { name: '首页过滤', checked: true }).waitFor();
  await popup.getByRole('switch', { name: '首页过滤' }).uncheck();
  await popup.getByText('首页过滤已关闭').waitFor();
  await count(0);
  await hidden(0);
  assert.deepEqual(await stableLayout(), layout);
  assert.deepEqual((await height()).slice(0, 6), before);
  assert.equal(await page.locator('[inert]').count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, ['https://x.com/home', 'https://x.com/home']);
  console.log('PASS · offline MV3 For You, on-post shield hide/block/undo, 30-row collapse, temporary display, shared/fixed rows, diagnostics, recycle, account switch, routes, disable');
} finally {
  await ctx.close();
}
