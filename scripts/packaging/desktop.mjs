import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { build as bundle } from 'esbuild';
import builder from 'electron-builder';
import { filename, numeric, pkg, product, targets, version } from './version.mjs';
import { checkProduction, deliver } from './files.mjs';

const mac = process.platform === 'darwin';
const target = (mac ? 'mac' : 'win') + '-' + process.arch;
assert(['darwin', 'win32'].includes(process.platform) && Object.hasOwn(targets, target),
  'Use a native macOS arm64/x64 or Windows x64 runner');
assert(!process.argv[2] || process.argv[2] === process.platform, 'Use a native runner for this platform');
assert.equal(process.versions.node, (await readFile('.nvmrc', 'utf8')).trim());
assert.equal(process.env.XH_TARGET ?? target, target, 'Runner architecture mismatch');
for (const key of Object.keys(process.env)) {
  if (/^(?:WIN_)?CSC_|^APPLE_|^ELECTRON_BUILDER_|^GH_TOKEN$|^GITHUB_TOKEN$/.test(key)) delete process.env[key];
}
process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
process.env.XHELPER_BUILD_MODE = 'production';
execFileSync(process.execPath, ['apps/desktop/build.mjs'], { stdio: 'inherit' });

const require = createRequire(import.meta.url);
require('electron'); // Resolve Electron's lazy platform download before packaging.
assert.equal(require('electron/package.json').version, pkg.devDependencies.electron);
const electronDist = join(dirname(require.resolve('electron')), 'dist');
assert.equal((await readFile(join(electronDist, 'version'), 'utf8')).trim(), pkg.devDependencies.electron);
const dist = resolve('apps/desktop/dist');
const output = join(dist, 'packaged', target);
const temp = await mkdtemp(join(tmpdir(), 'xh-package-'));
const app = join(temp, 'app');
const bridge = join(temp, 'bridge');
const worker = 'core-sqlite-worker.cjs';
const entry = 'xh-native-host.cjs';

async function stage() {
  await mkdir(app);
  await mkdir(bridge);
  for (const file of ['main.cjs', 'preload.cjs', 'renderer.js', 'renderer.css', 'index.html', worker, entry]) {
    await checkProduction(join(dist, file));
    await copyFile(join(dist, file), join(file === entry ? bridge : app, file));
  }
  await writeFile(join(app, 'package.json'), JSON.stringify({
    name: pkg.name, productName: product, version, description: pkg.description, main: 'bootstrap.cjs',
  }));
  await bundle({
    entryPoints: ['scripts/packaging/bootstrap.mjs'], outfile: join(app, 'bootstrap.cjs'),
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], footer: { js: "require('./main.cjs');" },
  });
  await checkProduction(join(app, 'bootstrap.cjs'));

  // Standalone runtime for the stateless bridge. No ELECTRON_RUN_AS_NODE or PATH dependency.
  const bin = dirname(process.execPath);
  const license = [join(bin, 'LICENSE'), join(bin, 'LICENSE.txt'), join(bin, '..', 'LICENSE')];
  const found = (await Promise.all(license.map(async path => (await stat(path).catch(() => null))?.isFile() && path))).find(Boolean);
  assert(found, 'Use the official Node.js distribution including LICENSE');
  assert.match(await readFile(found, 'utf8'), /Node\.js/i);
  await copyFile(found, join(bridge, 'NODE-LICENSE.txt'));
  for (const [source, name] of [[join(electronDist, 'LICENSE'), 'electron.txt'],
    [join(electronDist, 'LICENSES.chromium.html'), 'chromium.html'],
    ['node_modules/react/LICENSE', 'react.txt'], ['node_modules/react-dom/LICENSE', 'react-dom.txt']]) {
    await copyFile(source, join(bridge, name));
  }
  await copyFile(process.execPath, join(bridge, mac ? 'node' : 'node.exe'));
  if (mac) {
    const links = execFileSync('otool', ['-L', process.execPath], { encoding: 'utf8' });
    for (const link of links.trim().split('\n').slice(1)) {
      assert.match(link.trim(), /^\/(System\/Library|usr\/lib)\//, 'Use a standalone Node distribution');
    }
    for (const file of ['host.mjs', 'registration.mjs']) await copyFile(join('scripts/packaging', file), join(bridge, file));
    await writeFile(join(bridge, 'xh-native-host'), [
      '#!/bin/sh', 'unset NODE_OPTIONS NODE_PATH NODE_REPL_EXTERNAL_MODULE',
      'dir=$(/usr/bin/dirname "$0")', 'exec "$dir/node" "$dir/host.mjs" "$@"', '',
    ].join('\n'), { mode: 0o755 });
  }
}

try {
  await stage();
  const { build, Platform, Arch } = builder;
  const artifacts = await build({
    projectDir: app, publish: 'never',
    targets: (mac ? Platform.MAC : Platform.WINDOWS).createTarget([mac ? 'dmg' : 'nsis'], Arch[process.arch]),
    config: {
      appId: 'org.xhelper.desktop', productName: product, buildVersion: mac ? version.split('-')[0] : numeric,
      directories: { output }, electronVersion: pkg.devDependencies.electron,
      electronDist,
      files: ['**/*'], asar: true, asarUnpack: [worker], npmRebuild: false,
      extraResources: [{ from: bridge, to: 'bridge' }], publish: null,
      electronFuses: { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, onlyLoadAppFromAsar: true },
      mac: { identity: '-', hardenedRuntime: false, notarize: false },
      dmg: { sign: false, artifactName: filename(target) },
      win: { signAndEditExecutable: true },
      nsis: { artifactName: filename(target), oneClick: true, perMachine: false,
        deleteAppDataOnUninstall: false, runAfterFinish: false },
    },
  });
  const installer = join(output, filename(target));
  assert(artifacts.includes(installer), 'Installer was not produced in this run');
  if (mac) execFileSync('hdiutil', ['verify', installer], { stdio: 'inherit' });
  else assert.equal((await readFile(installer)).subarray(0, 2).toString(), 'MZ');
  await deliver(installer, target);
} finally {
  await rm(temp, { recursive: true, force: true });
}
