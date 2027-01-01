import { aliases } from './scripts/architecture/zones.mjs';
import { version, numeric, product, filename } from './scripts/packaging/version.mjs';
import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'apps/extension/src',
  alias: aliases,
  modules: ['@wxt-dev/module-react'],
  imports: false,
  vite: () => ({ define: { __XH_TEST__: 'false' } }),
  zip: { artifactTemplate: filename('chrome-mv3') },
  manifest: {
    name: product,
    version: numeric,
    version_name: version,
    incognito: 'not_allowed',
    permissions: ['storage', 'nativeMessaging', 'alarms'],
    optional_permissions: ['notifications'],
  },
});
