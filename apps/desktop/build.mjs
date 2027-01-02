import { buildWorker } from '../../scripts/architecture/worker-setup.mjs';
import { build } from 'esbuild';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const isDevBuild =
  process.argv.includes('--dev') || process.env.XHELPER_BUILD_MODE === 'development';
const nodeEnv = isDevBuild ? 'development' : 'production';

const testing = process.argv.includes('--test');
const dist = resolve(testing ? 'test-results/desktop' : 'apps/desktop/dist');
const productionGuards = Object.fromEntries([
  'TEST_MODE', 'TEST_APPROVE_PAIRING', 'TEST_NOW_MS', 'TEST_TZ', 'DEMO', 'USER_DATA_DIR',
  'DISABLE_LOCAL_CORE', 'SIMULATE_OCCUPIED_SHORTCUT', 'DISABLE_BLUR_DISMISS', 'PALETTE_IDLE_DESTROY_MS',
].map(key => ['process.env.XHELPER_' + key, 'undefined']));
await mkdir(dist, { recursive: true });

await Promise.all([
  build({
    tsconfig: 'tsconfig.base.json',
    entryPoints: ['apps/desktop/src/main/index.ts'],
    outfile: resolve(dist, 'main.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: isDevBuild ? 'linked' : false,
    minify: !isDevBuild,
    define: {
      ...(testing || isDevBuild ? {} : productionGuards),
      'process.env.NODE_ENV': JSON.stringify(nodeEnv),
    },
    external: ['electron'],
  }),
  buildWorker(dist, isDevBuild),
  build({
    tsconfig: 'tsconfig.base.json',
    entryPoints: ['apps/desktop/src/native-host/index.ts'],
    outfile: resolve(dist, 'xh-native-host.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: isDevBuild ? 'linked' : false,
    minify: !isDevBuild,
    define: {
      'process.env.NODE_ENV': JSON.stringify(nodeEnv),
    },
  }),
  build({
    tsconfig: 'tsconfig.base.json',
    entryPoints: ['apps/desktop/src/preload/index.ts'],
    outfile: resolve(dist, 'preload.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: isDevBuild ? 'linked' : false,
    minify: !isDevBuild,
    define: {
      'process.env.NODE_ENV': JSON.stringify(nodeEnv),
    },
    external: ['electron'],
  }),
  build({
    tsconfig: 'tsconfig.base.json',
    entryPoints: ['apps/desktop/src/renderer/main.tsx'],
    outfile: resolve(dist, 'renderer.js'),
    bundle: true,
    platform: 'browser',
    target: 'chrome156',
    format: 'iife',
    jsx: 'automatic',
    sourcemap: isDevBuild ? 'linked' : false,
    minify: !isDevBuild,
    define: {
      'process.env.NODE_ENV': JSON.stringify(nodeEnv),
    },
  }),
]);

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; form-action 'none'; base-uri 'none';" />
  <title>X-Helper</title>
  <link rel="stylesheet" href="./renderer.css" />
  <style>html,body,#app{margin:0;height:100%;background:transparent}</style>
</head>
<body>
  <div id="app"></div>
  <script src="./renderer.js"></script>
</body>
</html>
`;

await writeFile(resolve(dist, 'index.html'), html, 'utf8');
const rendererSize = (await stat(resolve(dist, 'renderer.js'))).size;
console.log(
  `✔ Built Electron desktop app [mode=${nodeEnv}, renderer.js=${rendererSize} bytes]`,
);
