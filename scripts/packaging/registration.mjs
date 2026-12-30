import { homedir } from 'node:os';
import { join } from 'node:path';
import { accessSync, constants, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const support = join(homedir(), 'Library/Application Support');
export const userData = join(support, 'X-Helper');
const directory = join(support, 'Google/Chrome/NativeMessagingHosts');
const name = 'org.xhelper.bridge';
const description = 'X-Helper Desktop packaged bridge';
const file = join(directory, name + '.json');

// Never take ownership of a dev launcher or a manifest created by another installer.
function current() {
  let record;
  try {
    record = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const id = /^chrome-extension:\/\/([a-p]{32})\/$/.exec(record.allowed_origins?.[0])?.[1];
  assert(record.name === name && record.description === description && record.type === 'stdio' &&
    record.allowed_origins.length === 1 && id && record.path.endsWith('/Contents/Resources/bridge/xh-native-host'),
  'Existing Chrome manifest is not managed by X-Helper Desktop');
  return { id, path: record.path };
}

export function registration(bridge, action, id) {
  assert.equal(process.platform, 'darwin', 'Only Chrome on macOS is supported');
  const previous = current();
  const path = join(bridge, 'xh-native-host');
  if (action === 'remove') {
    if (previous) unlinkSync(file);
    return;
  }
  if (action === 'verify') {
    assert.equal(previous?.path, path);
    return previous.id;
  }
  if (action === 'refresh') {
    if (!previous || previous.path === path) return;
    id = previous.id;
  } else {
    assert.equal(action, 'install', 'Use install <extension-id> or remove');
    assert(!previous || previous.id === id, 'Remove the previous registration before changing extension ID');
  }
  assert.match(id ?? '', /^[a-p]{32}$/);
  const [, root, volume] = path.split('/');
  assert(!(root === 'Volumes' && volume.startsWith('X-Helper')) && !path.includes('/AppTranslocation/'),
    'Copy the app to a stable local directory first');
  accessSync(path, constants.X_OK);
  const manifest = { name, description, path, type: 'stdio', allowed_origins: ['chrome-extension://' + id + '/'] };
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = file + '.' + process.pid;
  writeFileSync(temp, JSON.stringify(manifest, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
}
