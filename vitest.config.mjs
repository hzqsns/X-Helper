import { defineConfig } from 'vitest/config';
import { aliases, projects } from './scripts/architecture/zones.mjs';

export default defineConfig({
  resolve: { alias: aliases },
  define: { __XH_TEST__: 'true' },
  test: { projects, globalSetup: ['./scripts/architecture/worker-setup.mjs'] },
});
