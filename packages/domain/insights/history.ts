import type { InsightsPartitionHistoryQueryReport } from './aggregation';
import type { InsightsWindowDays } from './calendar';

/** Local workbench operations. Dates and counts are computed by the authority. */
export interface HistoryCommand {
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly querySeq: number;
  readonly windowDays: InsightsWindowDays;
  readonly op: 'read' | 'setEnabled' | 'clear';
  readonly expectedRev?: number;
  readonly enabled?: boolean;
  readonly mutationId?: string;
}

/** An explicit allowlist keeps internal retention data out of workbench responses. */
export type HistoryReport = Pick<
  InsightsPartitionHistoryQueryReport,
  | 'partitionId'
  | 'authorityEpoch'
  | 'querySeq'
  | 'insightsEnabled'
  | 'insightsRev'
  | 'insightsTimeZone'
  | 'windowDays'
  | 'metrics'
  | 'searchZeroResultRate'
>;

export type HistoryReply =
  | { readonly ok: true; readonly report: HistoryReport }
  | { readonly ok: false; readonly code: string };
