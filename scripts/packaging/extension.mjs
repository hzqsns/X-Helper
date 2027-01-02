import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filename, numeric, product, version } from './version.mjs';
import { checkProduction, deliver, sha256 } from './files.mjs';

const target = 'chrome-mv3';
const root = join('.output', target);
const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
const { description, ...settings } = manifest;
assert(description?.trim());
assert.deepEqual(settings, {
  manifest_version: 3, name: product, version: numeric, version_name: version,
  permissions: ['storage', 'nativeMessaging', 'alarms'],
  optional_permissions: ['notifications'],
  incognito: 'not_allowed',
  background: { service_worker: 'background.js' },
  action: { default_title: product, default_popup: 'popup.html' },
  content_scripts: [{
    matches: ['https://x.com/*'], run_at: 'document_idle',
    css: ['content-scripts/home.css'], js: ['content-scripts/home.js'],
  }],
}, 'Review changes to MV3 permissions, entries and production settings');

async function inventory(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    assert(entry.isFile());
    const path = join(entry.parentPath, entry.name);
    const name = path.slice(dir.length + 1).replaceAll('\\', '/');
    assert.match(name, /^(manifest\.json|background\.js|(?:popup|workbench)\.html|(?:assets|chunks|content-scripts)\/[\w.-]+\.(?:js|css))$/);
    await checkProduction(path);
    files.push(name);
  }
  return files.sort();
}

const files = await inventory(root);
for (const entry of ['background.js', 'content-scripts/home.js', 'content-scripts/home.css']) {
  assert(files.includes(entry), entry);
}
for (const html of ['popup.html', 'workbench.html']) {
  const source = await readFile(join(root, html), 'utf8');
  const links = [...source.matchAll(/(?:src|href)="([^"]+)"/g)].map(m => m[1].replace(/^\/|^\.\//, ''));
  assert(links.some(file => file.endsWith('.js')) && links.some(file => file.endsWith('.css')));
  for (const file of links) assert(files.includes(file), 'Missing or external resource ' + file);
}
if (process.argv.includes('--zip')) {
  const zip = join('.output', filename(target));
  const temp = await mkdtemp(join(tmpdir(), 'xh-zip-'));
  const windows = process.platform === 'win32';
  try {
    const list = (windows ? execFileSync('tar.exe', ['-tf', zip]) : execFileSync('unzip', ['-Z1', zip]))
      .toString().trim().split(/\r?\n/);
    assert.deepEqual(list.filter(s => !['assets/', 'chunks/', 'content-scripts/'].includes(s)).sort(), files);
    if (windows) execFileSync('tar.exe', ['-xf', zip, '-C', temp]);
    else execFileSync('unzip', ['-q', zip, '-d', temp]);
    assert.deepEqual(await inventory(temp), files);
    for (const file of files) assert.equal(await sha256(join(root, file)), await sha256(join(temp, file)));
    await deliver(zip, target);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
console.log('MV3 verified:', version, numeric, files.length, 'files');
