import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const paths = JSON.parse(readFileSync('tsconfig.base.json', 'utf8')).compilerOptions.paths;
export const aliases = Object.fromEntries(Object.entries(paths).sort(([a], [b]) => b.length - a.length).map(([name, [path]]) =>
  [name.replace('/*', ''), resolve(path.replace('/*', ''))]));
export const zones = [
  ['desktop-main', 'apps/desktop/src/main'],
  ['ipc', 'apps/desktop/src/ipc'],
  ['preload', 'apps/desktop/src/preload'],
  ['messaging', 'apps/extension/src/messaging'],
  ['entrypoints', 'apps/extension/src/entrypoints'],
  ['desktop-renderer', 'apps/desktop/src/renderer'],
  ['native-host', 'apps/desktop/src/native-host'],
  ['extension-main', 'apps/extension/src/main'],
  ['extension-renderer', 'apps/extension/src/renderer'],
  ...['contracts', 'domain', 'data-service', 'ui'].map(name => [name, 'packages/' + name]),
];
export const projects = [
  ...zones.filter(([name]) => !['ipc', 'preload', 'messaging', 'entrypoints'].includes(name)).map(([name, root]) => [name, root + '/__tests__']),
  ['integration', 'tests/integration'], ['provider-contracts', 'tests/contracts'],
].map(([name, root]) => ({
  extends: true,
  test: {
    name, environment: name.endsWith('-renderer') ? 'happy-dom' : 'node',
    include: [root + '/**/' + '*.test.{ts,tsx}'],
  },
}));
