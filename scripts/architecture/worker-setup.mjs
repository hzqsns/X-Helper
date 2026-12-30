import { build } from 'esbuild';
import { resolve } from 'node:path';

export function buildWorker(dist, isDevBuild = false) {
  const nodeEnv = isDevBuild ? 'development' : 'production';
  return build({
    tsconfig: 'tsconfig.base.json',
    entryPoints: ['packages/data-service/engine/worker-entry.ts'],
    outfile: resolve(dist, 'core-sqlite-worker.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: isDevBuild ? 'linked' : false,
    minify: !isDevBuild,
    define: {
      'process.env.NODE_ENV': JSON.stringify(nodeEnv),
    },
  });
}

// Vitest always compiles the Worker, including a standalone run in a clean checkout.
export default async function setup() {
  await buildWorker(resolve('apps/desktop/dist'));
}
