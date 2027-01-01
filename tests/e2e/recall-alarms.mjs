// Isolated Chrome + real MV3 alarm and IDB. No notification permission in the default build.
// --native and --deny are opt-in, interactive runs. They never change OS settings.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, cp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';

const mode = process.argv[2] ?? '--offline';
assert(['--offline', '--native', '--deny'].includes(mode) && process.argv.length <= 3);
const native = mode !== '--offline';
const dir = await mkdtemp(join(tmpdir(), 'xh-recall-accept-'));
const ext = join(dir, 'test-extension');
const home = join(dir, 'home');
const dist = resolve('.output/chrome-mv3');

async function prepare() {
  const prod = JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8'));
  assert.deepEqual(prod.optional_permissions, ['notifications']);
  assert(!prod.permissions.includes('notifications') && prod.permissions.includes('alarms'));
  await mkdir(home);
  await mkdir(ext);
  await writeFile(join(ext, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'X-Helper • F05 本机验收', version: '0.1.0',
    permissions: ['alarms', 'storage'],
    ...(native ? { optional_permissions: prod.optional_permissions } : {}),
    background: { service_worker: 'worker.js' },
  }));
  for (const folder of ['assets', 'chunks']) {
    await cp(join(dist, folder), join(ext, folder), { recursive: true });
  }
  const html = await readFile(join(dist, 'workbench.html'), 'utf8');
  await writeFile(join(ext, 'workbench.html'), html.replace('</body>', '<script src="view.js"></script></body>'));
  await build({
    entryPoints: { worker: 'tests/fixtures/recall-alarm-worker.mjs', view: 'tests/fixtures/recall-alarm-view.mjs' },
    outdir: ext, bundle: true, platform: 'browser', format: 'iife', tsconfig: 'tsconfig.base.json',
    define: { __XH_TEST__: 'true', NATIVE_PROBE: String(native) },
  });
}

// Await each asynchronous snapshot before evaluating its contents. A pending
// promise must not satisfy the condition before the worker commits its reply.
async function until(label, check, timeout = 12000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 300));
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

async function test(context) {
  await context.route(/^https?:/i, route => route.abort());
  const cdp = await context.browser().newBrowserCDPSession();
  const manager = context.pages()[0];
  await manager.goto('chrome://extensions/');
  const dev = manager.locator('#devMode');
  if (!(await dev.isChecked())) await dev.click();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: ext });
  const page = await context.newPage();
  await manager.close();

  const workbench = 'chrome-extension://' + id + '/workbench.html';
  await page.goto(workbench);
  const read = () => page.evaluate(() => window.probe.snapshot());
  const permission = () => page.evaluate(() => window.probe.permission());
  const granted = () => page.evaluate(() => chrome.permissions.contains({ permissions: ['notifications'] }));
  assert.equal(await granted(), false);
  if (native) {
    assert.equal((await permission()).granted, false);
    console.log('In the temporary X-Helper • F05 window,', mode === '--deny' ? 'deny the request.' : 'allow notifications and click the test notification once.');
    await page.click('#approve-test', { timeout: 7000 });
    await page.waitForFunction(() => !!document.body.dataset.requested, null, { timeout: 120000 });
    if (mode === '--deny') {
      assert.equal(await granted(), false);
      assert.equal((await permission()).granted, false);
      const state = await read();
      assert(!state.alarm && !state.calls && !state.enabled);
      console.log('PASS request returned without an effective grant, no schedule or submission');
      return;
    }
    assert.equal(await granted(), true);
  }
  assert.equal((await permission()).granted, true);
  const alarm = await page.evaluate(() => window.probe.schedule());
  assert(alarm.enabled && alarm.exactTime);
  assert.equal(alarm.retainedAfterAccountSwitch, true);
  console.log('PASS inspecting another account retained the selected reminder alarm');
  console.log('Scheduled at the next UTC minute. System notification adapter:', native ? 'native' : 'simulated');
  const result = await until('alarm settlement', async () => {
    const state = await read();
    return state.alarmFired && ['accepted', 'failed'].includes(state.delivery) && state;
  }, 95000);
  console.log('Alarm result', JSON.stringify(result));
  assert(result.calls === 1 && result.alarmFired && result.redacted && result.accepted);
  assert.equal(result.delivery, 'accepted');
  await page.evaluate(() => Promise.all([window.probe.wake(), window.probe.wake()]));
  if (!native) await page.evaluate(() => chrome.storage.local.set({ testClick: true }));
  await until('notification click', async () => (await read()).clicked, native ? 90000 : 12000);
  const url = workbench + '?section=recall';
  const target = await until('selection gate', () => context.pages().find(p => p.url() === url));
  for (const part of ['part_01mori', 'part_02alice']) {
    await target.locator(`[data-testid="recall-partition"][data-partition-id="${part}"]`).waitFor({ timeout: 8000 });
  }
  assert.equal(await target.getByTestId('recall-partition').count(), 2);
  assert.equal(await target.getByText('PRIVATE_TEST_SENTINEL').count(), 0);
  assert.equal(target.url(), url);
  assert.equal(await target.locator('[data-post-id]').count(), 0);
  const landed = await read();
  assert.equal(landed.seen, false);
  assert.equal(landed.calls, 1);
  await page.evaluate(() => window.probe.revoke());
  await until('revocation', async () => {
    const state = await read();
    return !state.enabled && !state.clickable && !state.alarm;
  });
  assert.equal(await granted(), false);
  assert.equal((await permission()).granted, false);
  assert.equal((await read()).calls, 1);
  console.log('PASS real alarm, single redacted submission, selection gate, unread preserved, revocation. Click and permission:', native ? 'Chrome' : 'simulated');
}

let context;
try {
  await prepare();
  context = await chromium.launchPersistentContext(join(home, 'profile'), {
    executablePath: process.env.CHROMIUM_PATH ??
      (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
    headless: !native, channel: 'chromium', ignoreDefaultArgs: ['--disable-extensions'],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), TZ: 'UTC' },
    args: [
      '--enable-unsafe-extension-debugging', '--use-mock-keychain', '--password-store=basic',
      '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-sync', '--proxy-server=http://127.0.0.1:9', '--disable-quic', '--no-pings',
    ],
  });
  await test(context);
} finally {
  await context?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
