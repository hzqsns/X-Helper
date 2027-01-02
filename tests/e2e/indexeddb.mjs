import { chromium } from 'playwright-core';
import { build } from 'esbuild';
import assert from 'node:assert/strict';

const bundle = await build({ entryPoints: ['tests/fixtures/browser-idb.ts'], tsconfig: 'tsconfig.base.json',
  format: 'iife', globalName: 'idbTest', write: false, bundle: true, platform: 'browser' });
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
  headless: true, args: ['--disable-background-networking', '--use-mock-keychain', '--disable-sync'],
});
try {
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<title>Offline IDB</title>' }));
  await page.goto('https://example.test/');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  assert.equal(await page.evaluate(() => window.idbTest.run()), true);
  console.log('PASS Chrome IndexedDB contract, 20k keyed writes, OPFS GC, v1/v2 upgrades and abort rollback');
} finally { await browser.close(); }
