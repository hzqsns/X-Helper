import { createHash } from 'node:crypto';
import { canonicalizeMigrationBundle } from '@xh/domain';
import type { PartitionMigrationBundle } from '@xh/contracts';

export interface WorkerInitConfig {
  dbPath: string;
  mediaDir: string;
}

export interface MediaStoreInput {
  saveId: string;
  partitionId: string;
  authorityEpoch: number;
  postId: string;
  ext: 'webp' | 'jpg' | 'png' | 'mp4';
  tier: 'snapshot' | 'full';
  bytesBase64: string;
  expectedSha256?: string;
  nowMs?: number;
}

export function isoDateFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function computeBundleSha256(bundle: Omit<PartitionMigrationBundle, 'migrationId'> | PartitionMigrationBundle): string {
  return createHash('sha256').update(canonicalizeMigrationBundle(bundle), 'utf8').digest('hex');
}

export interface WorkerRequestEnvelope {
  id: number;
  method: string;
  params: unknown;
}

export interface WorkerResponseEnvelope {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

