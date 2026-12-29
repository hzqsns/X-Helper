import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, _electron as electron } from 'playwright-core';
import { filename, pkg, product, version } from './version.mjs';
import { sha256 } from './files.mjs';

const mac = process.platform === 'darwin';
assert(mac || process.platform === 'win32');
const target = (mac ? 'mac' : 'win') + '-' + process.arch;
const release = resolve('release', version, target);
const installer = join(release, filename(target));
assert.equal(await readFile(join(release, 'SHA256SUMS.txt'), 'utf8'),
  await sha256(installer) + '  ' + filename(target) + '\n');
const root = await mkdtemp(join(await realpath(tmpdir()), 'xh-smoke-'));
const home = join(root, 'home');
const support = join(home, 'Library/Application Support');
const data = join(support, product);
const profile = join(support, 'Google/Chrome');
const manifest = join(profile, 'NativeMessagingHosts/org.xhelper.bridge.json');
const env = { ...process.env, HOME: home, CFFIXED_USER_HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
  XHELPER_OPEN_WORKBENCH_ON_START: '1', XHELPER_TEST_MODE: '1', XHELPER_DEMO: 'invalid-in-production' };
delete env.NODE_OPTIONS;
delete env.ELECTRON_RUN_AS_NODE;

let chrome, app, page, uninstall;
const run = (path, args) => execFileSync(path, args, { env, cwd: root, timeout: 120000 });
async function install() {
  if (mac) {
    const volume = join(root, 'mount');
    const path = join(root, product + '.app');
    await mkdir(volume);
    run('hdiutil', ['attach', installer, '-readonly', '-nobrowse', '-mountpoint', volume]);
    try {
      run('ditto', [join(volume, product + '.app'), path]);
    } finally {
      run('hdiutil', ['detach', volume]);
    }
    run('codesign', ['--verify', '--deep', '--strict', path]);
    return path;
  }
  if (process.argv.includes('--install')) {
    assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
      'NSIS installation smoke requires a disposable GitHub-hosted runner');
    const path = join(root, 'installed');
    run(installer, ['/S', '/D=' + path]);
    uninstall = join(path, 'Uninstall ' + product + '.exe');
    return path;
  }
  return resolve('apps/desktop/dist/packaged', target, 'win-unpacked');
}

async function openExtension() {
  chrome = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROMIUM_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    channel: 'chromium', headless: true, ignoreDefaultArgs: ['--disable-extensions'], env,
    args: ['--enable-unsafe-extension-debugging', '--use-mock-keychain', '--password-store=basic',
      '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-sync',
      '--proxy-server=http://127.0.0.1:9', '--disable-quic', '--no-pings'],
  });
  const manager = await chrome.newPage();
  await manager.goto('chrome://extensions/');
  const dev = manager.locator('#devMode');
  if (!await dev.evaluate(el => el.checked)) await dev.click();
  const cdp = await chrome.browser().newBrowserCDPSession();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: resolve('.output/chrome-mv3') });
  await manager.goto('chrome-extension://' + id + '/popup.html');
  return { id, ping: () => manager.evaluate(() => chrome.runtime.sendNativeMessage(
    'org.xhelper.bridge', { op: 'core.ping', reqId: 'smoke' })) };
}

function rejectOrigin(executable, argv) {
  const denied = spawnSync(executable, [...argv, 'chrome-extension://' + 'z'.repeat(32) + '/'], {
    env: { ...env, XHELPER_RUN_NATIVE_HOST_CLI: '1' }, input: '', timeout: 8000, cwd: root,
  });
  assert.equal(denied.status, 1);
  assert.equal(JSON.parse(denied.stdout.subarray(4)).code, 'FORBIDDEN_EXTENSION_ORIGIN');
}

try {
  await mkdir('test-results', { recursive: true });
  await mkdir(data, { recursive: true });
  let path = await install();
  let extension;
  if (mac) {
    extension = await openExtension();
    const old = join(path, 'Contents/Resources/bridge/xh-native-host');
    run(old, ['install', extension.id]);
    assert.equal(JSON.parse(await readFile(manifest)).path, old);
    const moved = join(root, 'New Folder', product + '.app');
    await mkdir(join(root, 'New Folder'));
    await rename(path, moved);
    path = moved;
  }
  const resources = join(path, mac ? 'Contents/Resources' : 'resources');
  const executablePath = join(path, mac ? 'Contents/MacOS/' + product : product + '.exe');
  const bridge = join(resources, 'bridge');
  const launcher = join(bridge, 'xh-native-host');
  for (const file of ['app.asar', 'app.asar.unpacked/core-sqlite-worker.cjs', 'bridge/xh-native-host.cjs']) {
    await access(join(resources, file));
  }
  app = await electron.launch({ executablePath, cwd: root, env, timeout: 30000,
    args: ['--user-data-dir=' + data, '--use-mock-keychain', '--password-store=basic'] });
  page = await app.firstWindow({ timeout: 20000 });
  await page.waitForSelector('#app > *', { state: 'attached', timeout: 15000 });
  const info = await app.evaluate(({ app, BrowserWindow }) => ({
    name: app.getName(), packaged: app.isPackaged, version: app.getVersion(), runtime: process.versions.electron,
    data: app.getPath('userData'),
    isolated: BrowserWindow.getAllWindows().every(win => {
      const prefs = win.webContents.getLastWebPreferences();
      return prefs.sandbox && prefs.contextIsolation && !prefs.nodeIntegration;
    }),
  }));
  assert.deepEqual(info, { name: product, packaged: true, version, runtime: pkg.devDependencies.electron, data, isolated: true });
  assert.match(page.url(), /app\.asar\/index\.html/);
  const state = await page.evaluate(async () => {
    if (window.require || !document.styleSheets.length) throw Error('Invalid renderer');
    return window.xhelperDesktop.getBootstrapState();
  });
  assert.equal(state.partitions.length + state.records.length, 0);
  if (mac) {
    assert.equal(state.storageStatus, 'ready');
    assert((await stat(join(data, 'core.sqlite'))).size > 0);
    assert.equal(JSON.parse(await readFile(manifest)).path, launcher);
    rejectOrigin(launcher, []);
    assert.deepEqual(await extension.ping(), { reqId: 'smoke', ok: true, data: { coreReady: true } });
    await app.close();
    app = null;
    assert.equal((await extension.ping()).code, 'CORE_UNAVAILABLE');
    run(launcher, ['remove']);
    await assert.rejects(access(manifest), { code: 'ENOENT' });
    console.log('DMG → relocated app → ASAR / IPC / Worker / Chrome bridge and shutdown verified');
  } else {
    rejectOrigin(join(bridge, 'node.exe'), [join(bridge, 'xh-native-host.cjs')]);
    assert.equal(state.storageStatus, 'core_unavailable', 'Revisit Windows transport acceptance criteria');
    console.log('Windows UI preview only. No shared library or Windows host registration.');
  }
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: 'test-results/packaged-failure.png' }).catch(() => {});
  throw error;
} finally {
  try {
    await Promise.all([chrome?.close(), app?.close()]);
    if (uninstall) {
      run(uninstall, ['/S', '_?=' + join(root, 'installed')]);
      await assert.rejects(access(join(root, 'installed', product + '.exe')), { code: 'ENOENT' });
      await access(data);
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
