import { canonicalizeMigrationBundle } from '@xh/domain/migration';
import type { PartitionMigrationBundle } from '@xh/contracts';

export async function computeBundleSha256Async(
  bundle: Omit<PartitionMigrationBundle, 'migrationId'> | PartitionMigrationBundle,
): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizeMigrationBundle(bundle));
  return sha256(bytes);
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

