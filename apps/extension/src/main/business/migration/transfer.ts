import { CHUNK_BYTES, type AuthRequestToken, type PartitionMigrationBundle } from '@xh/contracts';
import type { SharedCoreRpcClient, DownloadCache } from '../../core/ports';
import { sha256 } from '../../core/storage/digest';

export function encode(bytes: Uint8Array) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export async function upload(rpc: SharedCoreRpcClient, auth: AuthRequestToken,
  bundle: PartitionMigrationBundle, expected: string, nowMs: number) {
  const bytes = new TextEncoder().encode(JSON.stringify(bundle));
  const { partitionId, migrationId } = bundle;
  const total = Math.ceil(bytes.length / CHUNK_BYTES);
  const hash = await sha256(bytes);
  const session = { partitionId, migrationId };
  const state = await rpc.invokeRaw('core.migrationStatus', session, auth);
  const progress = state.data as { sha: string; received: number } | undefined;
  const start = state.ok && progress?.sha === hash && Number.isSafeInteger(progress.received) ? progress.received : 0;
  for (let index = start; index < total; index++) {
    const slice = bytes.slice(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
    const payload = { ...session, total, index, sha256: hash, digest: await sha256(slice), data: encode(slice) };
    const response = await rpc.invokeRaw('core.migrateBatch', payload, auth);
    if (!response.ok) return response;
  }
  return rpc.invokeRaw('core.migrateStageForward', { ...session, sha256: expected, nowMs }, auth);
}

export async function download(rpc: SharedCoreRpcClient, auth: AuthRequestToken,
  migrationId: string, header: { total: number; sha256: string }, cache?: DownloadCache) {
  if (!Number.isSafeInteger(header.total) || header.total <= 0 || header.total > 4096) return null;
  const id = [auth.partitionId, auth.pairingId, migrationId, header.sha256].join(':');
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let index = 0; index < header.total; index++) {
    const cached = await cache?.load(id, index);
    if (cached && cached.bytes.length <= CHUNK_BYTES && await sha256(cached.bytes) === cached.digest) {
      parts.push(cached.bytes);
      continue;
    }
    const response = await rpc.invokeRaw('core.reverseMigrateBatch', {
      partitionId: auth.partitionId, migrationId, index,
    }, auth);
    if (!response.ok) return null;
    const part = response.data as { data: string; digest: string };
    const bytes = Uint8Array.from(atob(part.data), c => c.charCodeAt(0));
    if (bytes.length > CHUNK_BYTES || await sha256(bytes) !== part.digest) return null;
    await cache?.save(id, index, bytes, part.digest);
    parts.push(bytes);
  }
  const buffer = new Uint8Array(await new Blob(parts).arrayBuffer());
  await cache?.clear(id);
  if (await sha256(buffer) !== header.sha256) return null;
  const bundle: PartitionMigrationBundle = JSON.parse(new TextDecoder().decode(buffer));
  if (bundle.partitionId !== auth.partitionId || bundle.migrationId !== migrationId) return null;
  return bundle;
}
