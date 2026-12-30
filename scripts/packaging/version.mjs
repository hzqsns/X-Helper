import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
export const product = 'X-Helper';

export function versions(input) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.([1-9]\d{0,3}))?$/.exec(input);
  assert(match, 'Expected X.Y.Z or X.Y.Z-{alpha,beta,rc}.N (1..9999)');
  const parts = match.slice(1, 4).map(Number);
  assert(parts.every(n => n <= 65535), 'Version component exceeds 65535');
  const channel = match[4] ?? 'stable';
  // Chrome and Windows file versions must increase even within one SemVer triplet.
  parts.push({ alpha: 0, beta: 10000, rc: 20000, stable: 30000 }[channel] + Number(match[5] ?? 0));
  return { version: input, numeric: parts.join('.'), channel };
}

export const { version, numeric, channel } = versions(pkg.version);
export const targets = {
  'chrome-mv3': 'ubuntu-24.04',
  'mac-arm64': 'macos-15',
  'mac-x64': 'macos-15-intel',
  'win-x64': 'windows-2025',
};

export function filename(target) {
  assert(Object.hasOwn(targets, target), 'Unsupported target ' + target);
  const suffix = target === 'chrome-mv3' ? '.zip' : target === 'win-x64' ? '-setup.exe' : '.dmg';
  return [product, version, target].join('-') + suffix;
}
