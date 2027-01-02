// Offline only. Use a disposable Chrome context and intercept the fixture before any network traffic.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const path = resolve('.output/chrome-mv3');
const manifest = JSON.parse(await readFile(path + '/manifest.json', 'utf8'));
assert.deepEqual([...manifest.permissions].sort(), ['alarms', 'nativeMessaging', 'storage']);
assert.deepEqual(manifest.optional_permissions, ['notifications']);
assert.deepEqual(manifest.optional_host_permissions ?? [], []);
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
  const editorButton = name => workbench.getByRole('button', { name, exact: true });
  const blocked = workbench.locator('[name=blocked]');
  const save = editorButton('保存设置');
  const apply = editorButton('应用更改');
  await editorButton('批量编辑').click();
  await blocked.fill('@example\n*');
  await apply.click();
  await workbench.getByRole('alert').waitFor();
  await count(0);
  await blocked.fill('@example\n@protected\n@unknown\n@allowed\n@reader');
  await apply.click();
  await editorButton('添加账号').click();
  await workbench.getByLabel('添加用户名').fill('@mori');
  await editorButton('添加').click();
  const search = workbench.getByRole('searchbox');
  await search.fill('MORI');
  await editorButton('从个人过滤移除 @mori').waitFor();
  assert.equal(await editorButton('从个人过滤移除 @example').count(), 0);
  await editorButton('从个人过滤移除 @mori').click();
  await search.fill('');
  await editorButton('从个人过滤移除 @example').waitFor();
  await editorButton('白名单').click();
  await editorButton('导入文本').click();
  await workbench.getByLabel('选择文本文件').setInputFiles({
    name: 'allow.txt', mimeType: 'text/plain', buffer: Buffer.from('@allowed\n@ALLOWED'),
  });
  await workbench.waitForFunction(() => document.querySelector('[name=allowed]')?.value.includes('@allowed'));
  await apply.click();
  assert.equal(await editorButton('从白名单移除 @allowed').count(), 1);
  await editorButton('个人过滤').click();
  await editorButton('从个人过滤移除 @protected').waitFor();
  await save.click();
  await workbench.getByText('已保存 · 首页过滤已开启').waitFor();
  await workbench.setViewportSize({ width: 780, height: 600 });
  for (const title of ['个人过滤', '白名单', '我的收藏', '设置与存储']) {
    const icon = editorButton(title).locator('svg');
    assert.equal(await icon.isVisible(), true, 'compact navigation: ' + title);
  }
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

  // DT-01 standalone unpaired & real Chromium CSS/DOM privacy checks:
  // 1) class-styled display:none / visibility:hidden / opacity:0 / content-visibility:hidden + unmarked nested <article> excluded
  // 2) indeterminate CSS max-height + overflow:hidden truncation rejected before send
  // 3) explicit shield click in unpaired standalone mode prompts pairing cleanly with zero background noise
  await append(`
    <style id="xh-dt01-style">
      .xh-c-none { display: none; }
      .xh-c-vis { visibility: hidden; }
      .xh-c-op { opacity: 0; }
      .xh-c-cv { content-visibility: hidden; }
      .xh-c-clamp { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; overflow: hidden; }
    </style>
    <div data-testid="cellInnerDiv" id="xh-dt01-row72">
      <article data-testid="tweet" tabindex="0" id="post72">
        <div data-testid="User-Name"><a href="/linmo/status/172">@linmo <time datetime="2026-12-28T08:00:00Z">1h</time></a></div>
        <div data-testid="tweetText">shown<span class="xh-c-none"> HIDDEN_NONE <a href="https://example.com/none">none</a></span><span class="xh-c-vis"> HIDDEN_VIS <a href="https://example.com/vis">vis</a></span><span class="xh-c-op"> HIDDEN_OP <a href="https://example.com/op">op</a></span><span class="xh-c-cv"> HIDDEN_CV <a href="https://example.com/cv">cv</a></span> <a href="https://github.com/electron/fuses">electron/fuses</a></div>
        <article>
          <div data-testid="User-Name"><a href="/nested_acc/status/999">@nested_acc <time>2h</time></a></div>
          <div data-testid="tweetText">HIDDEN_NESTED_ART <a href="https://example.com/nested">nested</a></div>
        </article>
      </article>
    </div>
    <div data-testid="cellInnerDiv" id="xh-dt01-row73">
      <article data-testid="tweet" tabindex="0" id="post73">
        <div data-testid="User-Name"><a href="/linmo/status/173">@linmo <time datetime="2026-12-28T08:05:00Z">1h</time></a></div>
        <div data-testid="tweetText" class="xh-c-clamp" style="max-height:18px;overflow:hidden;line-height:20px">第一行可见文字<br>第二行被 CSS max-height 裁切且无法在 DOM 唯一确定截断位置的隐藏溢出文字<br>第三行溢出文字</div>
      </article>
    </div>`);
  assert.equal(await page.locator('#post72 article x-helper-shield').count(), 0);
  const dt01RealBrowserExtract = await popup.evaluate(async () => {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    let xTabId = null;
    for (const t of tabs) {
      if (t.id === undefined) continue;
      const v = await chrome.tabs.sendMessage(t.id, { type: 'filter.viewer' }, { frameId: 0 }).catch(() => null);
      if (v === 'reader') {
        xTabId = t.id;
        break;
      }
    }
    if (xTabId === null) throw new Error('X tab not found');
    const clean72 = await chrome.tabs.sendMessage(
      xTabId,
      { type: 'ref.verifyAndReadPost', viewer: 'reader', postId: '172', authorHandle: 'linmo', routePathname: '/home' },
      { frameId: 0 },
    );
    const truncated73 = await chrome.tabs.sendMessage(
      xTabId,
      { type: 'ref.verifyAndReadPost', viewer: 'reader', postId: '173', authorHandle: 'linmo', routePathname: '/home' },
      { frameId: 0 },
    );
    return { clean72, truncated73 };
  });
  assert.equal(dt01RealBrowserExtract.clean72?.ok, true);
  assert.equal(dt01RealBrowserExtract.clean72?.livePost?.text, 'shown electron/fuses');
  assert.deepEqual(dt01RealBrowserExtract.clean72?.livePost?.externalLinks, [
    { url: 'https://github.com/electron/fuses', label: 'electron/fuses' },
  ]);
  assert.equal(dt01RealBrowserExtract.truncated73?.ok, false);
  assert.equal(dt01RealBrowserExtract.truncated73?.code, 'INVALID_INPUT');

  await page.locator('#post73').scrollIntoViewIfNeeded();
  await page.locator('#post73 x-helper-shield button').click();
  await page.locator('x-helper-overlay [data-action="send-ref-card"]').click();
  await page.locator('x-helper-overlay .toast-msg').filter({ hasText: '无法唯一读取原帖可见内容，未发送' }).waitFor();

  await page.locator('#post72').scrollIntoViewIfNeeded();
  await page.locator('#post72 x-helper-shield button').click();
  await page.locator('x-helper-overlay [data-action="send-ref-card"]').click();
  await page.locator('x-helper-overlay .toast-msg').filter({ hasText: '完成桌面配对' }).waitFor();
  await page.evaluate(() => {
    document.querySelector('#xh-dt01-style')?.remove();
    document.querySelector('#xh-dt01-row72')?.remove();
    document.querySelector('#xh-dt01-row73')?.remove();
    window.scrollTo(0, 0);
  });

  // P1-03: Workbench opened with a closed/invalid sourceTabId MUST NOT expose @reader's personal blocklist
  const staleWb = await ctx.newPage();
  await staleWb.goto('chrome-extension://' + id + '/workbench.html?tabId=999999&viewer=reader&section=rules');
  await staleWb.getByText(/请保持一个已登录的 X 标签页/).waitFor();
  assert.equal(await staleWb.getByRole('searchbox').count(), 0);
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
  // AC-F01-10: ordinary @unknown never masks without evidence. Only the
  // separately confirmed opt-in can change that, including after a page reload.
  const openMute = async () => {
    await page.locator('#post3 x-helper-shield button').click();
    await page.locator('x-helper-overlay [data-action="toggle-mute"]').click();
    await page.locator('x-helper-overlay [data-action="confirm-mute"]').waitFor();
  };
  const confirmMute = async () => {
    await page.locator('x-helper-overlay [data-action="confirm-mute"]').click();
    await page.locator('#post3').waitFor({ state: 'hidden' });
  };
  await page.bringToFront();
  await page.reload();
  await openMute();
  await page.locator('x-helper-overlay [role="dialog"]').screenshot({ path: out + '/timeline-confirm.png' });
  // A synthetic click on the shared DOM must not count as user confirmation.
  await page.locator('x-helper-overlay [data-action="confirm-mute"]').evaluate(el => el.click());
  await page.locator('x-helper-overlay [data-action="confirm-mute"]').waitFor();
  await hidden(0);
  await page.keyboard.press('Escape');
  await hidden(0);
  await openMute();
  await confirmMute();
  await hidden(2);
  await page.locator('x-helper-overlay [data-action="undo"]').click();
  await hidden(0);
  await openMute();
  await confirmMute();
  await hidden(2);
  await page.reload();
  await hidden(2);
  assert.equal(await page.locator('#post3').isVisible(), false);
  // Live X uses a second User-Name inside a focusable quoted card with no quoteTweet test id.
  const quote = '<div role="link" tabindex="0"><div data-testid="User-Name">@unknown<time>1h</time></div></div>';
  await append(post(900, 'unknown', '').replace('</article>', quote + '</article>') +
    post(901, 'other', '').replace('</article>', quote + '</article>'));
  await hidden(3);
  assert.equal(await page.locator('#post900').isVisible(), false);
  assert.equal(await page.locator('#post901').isVisible(), true);
  assert.equal(await page.locator('#post901 [role=link] x-helper-shield').count(), 0);
  await page.locator('#post900, #post901').evaluateAll(nodes => nodes.forEach(node => node.parentElement.remove()));
  await hidden(2);
  await setRecommended(false);
  await hidden(0);
  await setRecommended(true);
  await hidden(2);
  await page.bringToFront();
  await popup.reload();
  await popup.getByText('本页已隐藏 2 条').waitFor();
  await popup.getByRole('button', { name: '临时显示' }).click();
  await hidden(0);
  await popup.getByRole('button', { name: '恢复隐藏' }).click();
  await hidden(2);
  // A user-opened native More menu can supply a positive relationship signal.
  // X renders its menu in #layers outside the tweet, after the click.
  await popup.getByRole('button', { name: '临时显示' }).click();
  await hidden(0);
  await page.locator('#post3').evaluate(el => {
    const layers = document.createElement('div');
    layers.id = 'layers';
    document.body.append(layers);
    const more = document.createElement('button');
    more.setAttribute('data-testid', 'caret');
    more.setAttribute('aria-expanded', 'false');
    more.textContent = '更多';
    more.addEventListener('click', () => {
      more.setAttribute('aria-expanded', 'true');
      requestAnimationFrame(() => {
        layers.innerHTML = '<div role="menu"><div role="menuitem">取消关注 @unknown</div></div>';
      });
    });
    el.append(more);
  });
  await page.locator('#post3 [data-testid="caret"]').click();
  await page.locator('#layers [role="menuitem"]').waitFor();
  await page.locator('#post3 [data-testid="caret"]').evaluate(el => {
    el.setAttribute('aria-expanded', 'false');
    document.getElementById('layers').replaceChildren();
  });
  // A focused row falls back to a compact reveal strip. Leave it before
  // testing the protection decision and make sure neither effect is active.
  await profile.focus();
  await popup.getByRole('button', { name: '恢复隐藏' }).click();
  await hidden(1);
  await count(0);
  assert.equal(await page.locator('#post3').isVisible(), true);
  await profile.evaluate(el => el.href = '/second');
  await hidden(0);
  await profile.evaluate(el => el.href = '/reader');
  await hidden(2);
  // 50 independent targets, 30 protected reposts, 20 non-targets. Synthetic
  // stream only. Verify each row, not just the total number of collapses.
  for (let batch = 0; batch < 5; batch++) {
    const rows = Array.from({ length: 20 }, (_, i) => {
      const seq = 1000 + batch * 20 + i;
      return i < 10 ? post(seq, 'unknown', '') :
        i < 16 ? post(seq, 'unknown', '', '<span data-testid="socialContext">转发</span>') : post(seq, 'safe', '');
    });
    await append(rows.join(''));
    await hidden(2 + 10 * (batch + 1));
    await page.locator('#post' + (1019 + batch * 20)).scrollIntoViewIfNeeded();
  }
  const observed = await page.locator('article').evaluateAll(nodes =>
    nodes.slice(6).map(el => el.getBoundingClientRect().height === 0));
  assert.deepEqual(observed, Array.from({ length: 100 }, (_, i) => i % 20 < 10));
  await append(post(1200, 'unknown', 'unfollow'));
  await hidden(1);
  assert.equal(await page.locator('#post3').isVisible(), true);
  await page.locator('#post1200').evaluate(el => el.closest('[data-testid=cellInnerDiv]').remove());
  await append(post(1201, 'unknown', ''));
  await page.locator('#post1201 x-helper-shield').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#post1201').isVisible(), true);
  await hidden(1);
  await page.reload();
  await hidden(2);
  // G1 must still observe the original ordinary rules, excluding the opt-in.
  await workbench.getByRole('button', { name: '开启诊断' }).click();
  await count(1);
  await hidden(0);
  assert.equal(await page.locator('#post3').isVisible(), true);
  await workbench.getByRole('button', { name: '关闭清空' }).click();
  await hidden(2);
  // Simulate a lost session permission, retaining local data.
  await workbench.evaluate(() => chrome.storage.session.clear());
  await page.reload();
  await hidden(1);
  await workbench.reload();
  await workbench.getByRole('button', { name: '确认本次会话使用 @reader 的名单' }).click();
  await hidden(2);
  const removeMute = workbench.getByRole('button', { name: '移除 @unknown', exact: true });
  await removeMute.waitFor();
  await workbench.getByText('当前关联的推荐流页面已收起 2 条帖子').waitFor();
  await workbench.screenshot({ path: out + '/timeline-workbench.png' });
  await removeMute.click();
  await hidden(1);
  assert.equal(await page.locator('#post3').isVisible(), true);
  await page.reload();
  await hidden(1);
  assert.equal(await page.locator('#post3').isVisible(), true);
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, Array(7).fill('https://x.com/home'));
  console.log('PASS · synthetic opt-in 50/50, protected 0/30, non-target 0/20, same-author and user-opened menu protection, undo, reload, tabs, account, G1, session loss and removal');
  console.log('PASS · offline MV3 For You, on-post shield hide/block/undo, 30-row collapse, temporary display, shared/fixed rows, diagnostics, recycle, account switch, routes, disable');
} finally {
  await ctx.close();
}
