export const CHUNK_BYTES = 160 * 1024;
export interface Batch {
  partitionId: string;
  migrationId: string;
  index: number;
  data: string;
  digest: string;
  total: number;
  sha256: string;
}

export function validBatch(batch: Batch) {
  return Number.isSafeInteger(batch.index) && batch.index >= 0 && batch.index < batch.total &&
    Number.isSafeInteger(batch.total) && batch.total > 0 && batch.total <= 4096 &&
    typeof batch.data === 'string' && batch.data.length <= Math.ceil(CHUNK_BYTES / 3) * 4 &&
    /^[0-9a-f]{64}$/.test(batch.digest) && /^[0-9a-f]{64}$/.test(batch.sha256);
}
