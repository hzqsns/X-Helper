import { CHUNK_BYTES } from '@xh/contracts';
import { sha256 } from './digest';

async function archive() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('media', { create: true });
}

export async function sourcePart(hash: string, index: number) {
  const file = await (await (await archive()).getFileHandle(hash)).getFile();
  const bytes = new Uint8Array(await file.slice(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES).arrayBuffer());
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const ext = head[0] === 0x89 ? 'png' : head[0] === 0xff ? 'jpg' : head[4] === 0x66 ? 'mp4' : 'webp';
  return { bytes, ext, total: Math.ceil(file.size / CHUNK_BYTES) };
}

// Persist one received chunk before advancing the checkpoint. The final file is published by close().
export async function persistPart(hash: string, index: number, total: number, bytes: Uint8Array<ArrayBuffer>) {
  const dir = await archive();
  const temp = await dir.getFileHandle(hash + '.partial', { create: true });
  const dest = await temp.createWritable({ keepExistingData: index !== 0 });
  await dest.write({ type: 'write', position: index * CHUNK_BYTES, data: bytes });
  await dest.close();
  if (index !== total - 1) return;
  const file = await temp.getFile();
  if (await sha256(new Uint8Array(await file.arrayBuffer())) !== hash) throw Error('INVALID_MEDIA');
  const target = await dir.getFileHandle(hash, { create: true });
  const output = await target.createWritable();
  await output.write(file);
  await output.close();
  if (await sha256(new Uint8Array(await (await target.getFile()).arrayBuffer())) !== hash) throw Error('INVALID_MEDIA');
  await dir.removeEntry(hash + '.partial');
}

// Serialize media publication/deletion across extension contexts without holding an IDB transaction over file I/O.
export async function withArchiveLock<T>(task: () => Promise<T>): Promise<T> {
  if (!globalThis.navigator?.locks) return task();
  return navigator.locks.request('xh-archive', task);
}

export async function verifiedHashes(hashes: readonly string[]) {
  const verified: string[] = [];
  for (const hash of new Set(hashes)) {
    if (!/^[a-f0-9]{64}$/.test(hash)) continue;
    try {
      const file = await (await (await archive()).getFileHandle(hash)).getFile();
      if (file.size && await sha256(new Uint8Array(await file.arrayBuffer())) === hash) verified.push(hash);
    } catch { /* Missing bytes never produce a ready badge. */ }
  }
  return verified;
}

export async function removeArchivedFile(hash: string) {
  if (/^[a-f0-9]{64}$/.test(hash)) await (await archive()).removeEntry(hash);
}
