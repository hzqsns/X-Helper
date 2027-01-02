import type {
  HistoryCommand,
  HistoryReply,
  InsightsCoverageState,
  InsightsWindowDays,
} from '@xh/domain';

export interface HistoryDashboardProps {
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly canManage: boolean;
  readonly run: (command: HistoryCommand) => Promise<HistoryReply>;
}

export type ConnectedHistoryMetricCode =
  | 'bookmarks_added_count'
  | 'rereads_completed_count';

export interface ConnectedMetricMeta {
  readonly code: ConnectedHistoryMetricCode;
  readonly label: string;
  readonly unit: '条' | '次';
  readonly description: string;
}

export type TrendBarVisualState =
  | 'observed'
  | 'observed-zero'
  | 'partial'
  | 'partial-gap'
  | 'unobserved';

export interface ProjectedTrendItem {
  readonly key: string;
  readonly index: number;
  readonly granularity: 'day' | 'week';
  readonly startDate: string;
  readonly endDate: string;
  readonly periodLabel: string;
  readonly axisLabel: string;
  readonly showAxisTick: boolean;
  readonly coverage: InsightsCoverageState;
  readonly value: number | null;
  readonly barState: TrendBarVisualState;
  /** `0..100` for numeric values, `null` when unobserved or partial without known count. */
  readonly heightPct: number | null;
  readonly valueText: string;
  readonly coverageText: string;
  readonly detailNote: string;
  readonly includesToday: boolean;
  readonly isTruncated: boolean;
  readonly ariaLabel: string;
}

export interface MetricSummaryDisplay {
  readonly code: ConnectedHistoryMetricCode;
  readonly label: string;
  readonly unit: '条' | '次';
  readonly description: string;
  readonly coverage: InsightsCoverageState;
  readonly total: number | null;
  readonly primaryValueText: string;
  readonly badgeText: string;
  readonly footnoteText: string;
}

export type HistoryBannerTone = 'notice' | 'warn' | 'danger';

export interface ClassifiedHistoryError {
  readonly code: string;
  readonly tone: HistoryBannerTone;
  readonly title: string;
  readonly detail: string;
  readonly canRetry: boolean;
  readonly requiresReadRecheck: boolean;
}

export type { HistoryCommand, HistoryReply, InsightsWindowDays };
