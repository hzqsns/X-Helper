import { mkdir, writeFile, access, rename, chmod } from 'node:fs/promises';
import { resolve, join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const name = 'org.xhelper.bridge';
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";

export async function registerHost(directory, userData, extensionId) {
  if (!/^[a-p]{32}$/.test(extensionId) || !isAbsolute(directory) || !isAbsolute(userData)) {
    throw Error('Expected an absolute manifest directory, absolute Electron data directory and trusted extension ID');
  }
  if (process.platform === 'win32') throw Error('Unix socket transport required');
  const entry = resolve('apps/desktop/dist/xh-native-host.cjs');
  await access(entry);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const launcher = join(directory, name + '.sh');
  const script = [
    '#!/bin/sh',
    'export XHELPER_USER_DATA_DIR=' + quote(userData),
    'export XHELPER_ALLOWED_EXT_IDS=' + quote(extensionId),
    'export XHELPER_RUN_NATIVE_HOST_CLI=1',
    'exec ' + quote(process.execPath) + ' ' + quote(entry) + ' "$@"', '',
  ].join('\n');
  const manifest = { name, description: 'X-Helper local bridge', path: launcher, type: 'stdio',
    allowed_origins: ['chrome-extension://' + extensionId + '/'] };
  for (const [file, body, mode] of [[launcher, script, 0o700],
    [join(directory, name + '.json'), JSON.stringify(manifest, null, 2), 0o600]]) {
    const tmp = file + '.' + process.pid;
    await writeFile(tmp, body, { flag: 'wx', mode });
    await chmod(tmp, mode);
    await rename(tmp, file);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , directory, userData, extensionId] = process.argv;
  await registerHost(directory, userData, extensionId);
}
