import type { PartitionMigrationBundle } from '@xh/contracts';

export function canonicalizeMigrationBundle(
  bundle: Omit<PartitionMigrationBundle, 'migrationId'> | PartitionMigrationBundle,
): string {
  return JSON.stringify(bundle);
}
