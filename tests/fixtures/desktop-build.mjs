import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// Keep all test-only overrides out of the release executables.
execFileSync(process.execPath, ['apps/desktop/build.mjs', '--test'], { stdio: 'inherit' });
export const testMain = resolve('test-results/desktop/main.cjs');
