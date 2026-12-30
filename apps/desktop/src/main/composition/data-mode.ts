import type { PartitionSummary, SyntheticKnowledgeRecord } from '@xh/contracts';

export type DataMode = 'DEMO' | 'READY' | 'UNAVAILABLE';

export function dataMode(failed: boolean, hasShared: boolean, demo: boolean): DataMode {
  if (failed) return 'UNAVAILABLE';
  return !hasShared && demo ? 'DEMO' : 'READY';
}

export function testData(enabled: boolean) {
  if (enabled && process.env.XHELPER_DEMO) {
    return JSON.parse(process.env.XHELPER_DEMO) as {
      PHASE1_SYNTHETIC_PARTITIONS: readonly PartitionSummary[];
      PHASE1_SYNTHETIC_RECORDS: readonly SyntheticKnowledgeRecord[];
    };
  }
  return null;
}
