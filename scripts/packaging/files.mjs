import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { filename, version } from './version.mjs';

export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const block of createReadStream(file)) hash.update(block);
  return hash.digest('hex');
}

export async function deliver(file, target) {
  const dir = join('release', version, target);
  const name = filename(target);
  await mkdir(dir, { recursive: true });
  const out = join(dir, name);
  await copyFile(file, out);
  const sum = await sha256(out);
  assert.equal(sum, await sha256(file));
  await writeFile(join(dir, 'SHA256SUMS.txt'), sum + '  ' + name + '\n');
  console.log('Internal test only / no distribution signature:', out, sum);
}

export async function checkProduction(file) {
  const text = await readFile(file, 'utf8');
  assert(text.length > 0, 'Empty resource ' + file);
  assert(!/sourceMappingURL=|XHELPER_(?:DEMO|TEST_MODE|TEST_APPROVE_PAIRING)|part_01mori|part_02work|__XH_TEST__|\/(?:Users|Volumes)\/|[A-Za-z]:\\+Users\\+|-----BEGIN [\w ]*PRIVATE KEY-----|github_pat_\w{20,}|gh[pousr]_\w{30,}/.test(text),
    'Debug or private content in ' + file);
}
