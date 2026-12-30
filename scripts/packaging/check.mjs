import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { filename, pkg, targets, version, versions } from './version.mjs';

assert.equal(process.versions.node, readFileSync('.nvmrc', 'utf8').trim());
const pnpm = process.env.npm_config_user_agent?.split(' ')[0];
if (pnpm) assert.equal(pnpm.replace('/', '@'), pkg.packageManager);

for (const input of ['1.2', '01.2.3', '0.0.0-alpha.0', '1.0.0-rc.01', '1.0.0-rc.10000',
  '1.0.0-dev.2', '1.0.0+test', '65536.0.0', '1.0.0-rc.2/extra']) {
  assert.throws(() => versions(input));
}
const ordered = ['0.2.0-alpha.1', '0.2.0-alpha.9999', '0.2.0-beta.1', '0.2.0-beta.9999',
  '0.2.0-rc.1', '0.2.0-rc.9999', '0.2.0', '0.2.1-alpha.1'];
assert.deepEqual(ordered.map(input => versions(input).numeric), ['0.2.0.1', '0.2.0.9999', '0.2.0.10001',
  '0.2.0.19999', '0.2.0.20001', '0.2.0.29999', '0.2.0.30000', '0.2.1.1']);

const [command, arg] = process.argv.slice(2);
if (command === 'tag') {
  assert.equal(arg, 'v' + version, 'Tag must exactly match package.json');
} else if (command === 'matrix') {
  const include = Object.entries(targets).filter(([target]) => arg === 'all' || target === arg)
    .map(([target, runner]) => ({ target, runner, file: filename(target) }));
  assert(include.length);
  const result = 'matrix=' + JSON.stringify({ include }) + '\nversion=' + version + '\n';
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, result);
  else console.log(result);
} else assert(!command);
console.log('Release version checks passed', version);
