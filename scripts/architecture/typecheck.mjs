import { spawnSync } from 'node:child_process';

const projects = [
  "packages/contracts/tsconfig.json",
  "packages/domain/tsconfig.json",
  "packages/data-service/tsconfig.json",
  "packages/ui/tsconfig.json",
  "apps/desktop/tsconfig.main.json",
  "apps/desktop/tsconfig.preload.json",
  "apps/desktop/tsconfig.host.json",
  "apps/desktop/tsconfig.renderer.json",
  "apps/extension/tsconfig.main.json",
  "apps/extension/tsconfig.renderer.json",
  "tsconfig.json"
];
for (const project of projects) {
  const result = spawnSync('tsc', ['-p', project], { stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
