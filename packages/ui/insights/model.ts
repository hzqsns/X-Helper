import {
  INSIGHTS_WINDOW_OPTIONS,
  isValidInsightsMutationId,
  type HistoryReport,
  type InsightsDailyTrendPoint,
  type InsightsTrendReport,
  type InsightsWeeklyTrendBucket,
  type InsightsWindowDays,
} from '@xh/domain';
import type {
  ClassifiedHistoryError,
  ConnectedHistoryMetricCode,
  ConnectedMetricMeta,
  MetricSummaryDisplay,
  ProjectedTrendItem,
  TrendBarVisualState,
} from './types';

export const DEFAULT_HISTORY_WINDOW_DAYS: InsightsWindowDays = 30;
export const HISTORY_WINDOW_OPTIONS: readonly InsightsWindowDays[] = INSIGHTS_WINDOW_OPTIONS;
export const DEFAULT_HISTORY_METRIC: ConnectedHistoryMetricCode = 'bookmarks_added_count';

export const CONNECTED_HISTORY_METRICS: readonly ConnectedMetricMeta[] = [
  {
    code: 'bookmarks_added_count',
    label: '新增收藏',
    unit: '条',
    description: '按本地自然日累计的新建收藏动作（后续删除不会改写历史新增数）',
  },
  {
    code: 'rereads_completed_count',
    label: '已读次数',
    unit: '次',
    description: '主动将收藏从「未读」或「已归档」标为「已读」的累计次数',
  },
] as const;

export const UNCONNECTED_CAPABILITY_LABELS: readonly string[] = [
  '首页过滤遮挡与展开',
  '检索与结果操作',
  '时间轴、阅读足迹与提醒',
] as const;

const ISO_WEEKDAY_LABELS: Readonly<Record<1 | 2 | 3 | 4 | 5 | 6 | 7, string>> = {
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};

let fallbackMutationCounter = 0;

export function getConnectedMetricMeta(
  code: ConnectedHistoryMetricCode,
): ConnectedMetricMeta {
  const found = CONNECTED_HISTORY_METRICS.find(item => item.code === code);
  return found ?? CONNECTED_HISTORY_METRICS[0]!;
}

export function createInsightsMutationId(prefix = 'ihm'): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) || 'ihm';
  let suffix: string;
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    suffix = globalThis.crypto.randomUUID();
  } else if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    suffix = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  } else {
    fallbackMutationCounter += 1;
    suffix = `seq-${fallbackMutationCounter.toString(36)}`;
  }
  const candidate = `${safePrefix}-${suffix}`.slice(0, 80);
  return isValidInsightsMutationId(candidate) ? candidate : `ihm-${++fallbackMutationCounter}`;
}

export function formatShortMonthDay(localDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    return localDate;
  }
  const month = Number(localDate.slice(5, 7));
  const day = Number(localDate.slice(8, 10));
  return `${month}/${day}`;
}

export function formatWindowOptionLabel(windowDays: InsightsWindowDays): string {
  return `近 ${windowDays} 天`;
}

export function formatGranularityLabel(windowDays: InsightsWindowDays): string {
  return windowDays === 90 ? '按自然周汇总（周一至周日，边界按窗口截断）' : '按本地自然日汇总';
}

function resolveBarVisualState(
  coverage: 'unobserved' | 'observed' | 'partial',
  value: number | null,
): TrendBarVisualState {
  if (coverage === 'unobserved') {
    return 'unobserved';
  }
  if (coverage === 'partial') {
    return value === null ? 'partial-gap' : 'partial';
  }
  return value === 0 ? 'observed-zero' : 'observed';
}

function computeBarHeightPct(value: number | null, maxValue: number): number | null {
  if (value === null) {
    return null;
  }
  if (value === 0) {
    return 0;
  }
  const safeMax = Math.max(1, maxValue);
  return Math.max(10, Math.min(100, Math.round((value / safeMax) * 100)));
}

function shouldShowDailyAxisTick(index: number, total: number): boolean {
  if (total <= 7) {
    return true;
  }
  if (index === 0 || index === total - 1) {
    return true;
  }
  const step = Math.max(5, Math.ceil(total / 6));
  return index % step === 0 && total - 1 - index >= 3;
}

function shouldShowWeeklyAxisTick(index: number, total: number): boolean {
  if (total <= 8) {
    return true;
  }
  if (index === 0 || index === total - 1) {
    return true;
  }
  return index % 2 === 0 && total - 1 - index >= 2;
}

function projectDailyPoints(
  points: readonly InsightsDailyTrendPoint[],
  metric: ConnectedMetricMeta,
): readonly ProjectedTrendItem[] {
  let maxValue = 0;
  for (const pt of points) {
    if (pt.value !== null && pt.value > maxValue) {
      maxValue = pt.value;
    }
  }

  return points.map((pt, index) => {
    const weekdayText = ISO_WEEKDAY_LABELS[pt.isoWeekday];
    const periodLabel = pt.isToday
      ? `${pt.localDate}（${weekdayText} · 今日）`
      : `${pt.localDate}（${weekdayText}）`;
    const barState = resolveBarVisualState(pt.coverage, pt.value);
    const heightPct = computeBarHeightPct(pt.value, maxValue);

    let valueText: string;
    let coverageText: string;
    let detailNote: string;

    if (pt.coverage === 'unobserved') {
      valueText = '无记录';
      coverageText = '未覆盖';
      detailNote = pt.isToday ? '今日尚未产生统计覆盖记录' : '当日无统计覆盖，不按 0 估算';
    } else if (pt.coverage === 'partial') {
      coverageText = pt.isToday ? '部分记录 · 截至当前' : '部分记录';
      if (pt.value === null) {
        valueText = '缺少记录 · 部分记录';
        detailNote = '当日存在统计中断或缺口，未推断具体次数';
      } else {
        valueText = `${pt.value} ${metric.unit} · 部分记录`;
        detailNote = '仅含当日已记录操作，部分时段存在停计或缺口';
      }
    } else {
      const safeVal = pt.value ?? 0;
      valueText = `${safeVal} ${metric.unit}`;
      coverageText = pt.isToday ? '已记录 · 截至当前' : '已记录';
      detailNote = pt.isToday
        ? '今日截至当前已记录汇总'
        : safeVal === 0
          ? '当日已观测，确认记录为 0'
          : '当日完整观测记录';
    }

    const ariaLabel = `${periodLabel}，${metric.label}：${valueText}，状态：${coverageText}`;

    return {
      key: pt.localDate,
      index,
      granularity: 'day',
      startDate: pt.localDate,
      endDate: pt.localDate,
      periodLabel,
      axisLabel: formatShortMonthDay(pt.localDate),
      showAxisTick: shouldShowDailyAxisTick(index, points.length),
      coverage: pt.coverage,
      value: pt.value,
      barState,
      heightPct,
      valueText,
      coverageText,
      detailNote,
      includesToday: pt.isToday,
      isTruncated: false,
      ariaLabel,
    };
  });
}

function projectWeeklyBuckets(
  buckets: readonly InsightsWeeklyTrendBucket[],
  metric: ConnectedMetricMeta,
): readonly ProjectedTrendItem[] {
  let maxValue = 0;
  for (const bucket of buckets) {
    if (bucket.value !== null && bucket.value > maxValue) {
      maxValue = bucket.value;
    }
  }

  return buckets.map((bucket, index) => {
    const isSingleDay = bucket.startDate === bucket.endDate;
    const baseRange = isSingleDay
      ? bucket.startDate
      : `${bucket.startDate} 至 ${bucket.endDate}`;
    const isTruncated = bucket.isTruncatedStart || bucket.isTruncatedEnd;
    const periodLabel = bucket.includesToday ? `${baseRange}（含今日）` : baseRange;
    const axisLabel = isSingleDay
      ? formatShortMonthDay(bucket.startDate)
      : `${formatShortMonthDay(bucket.startDate)}–${formatShortMonthDay(bucket.endDate)}`;
    const barState = resolveBarVisualState(bucket.coverage, bucket.value);
    const heightPct = computeBarHeightPct(bucket.value, maxValue);

    const spanNote = isTruncated
      ? `窗口截断周（共 ${bucket.dayCount} 天）`
      : `自然周（共 ${bucket.dayCount} 天）`;

    let valueText: string;
    let coverageText: string;
    let detailNote: string;

    if (bucket.coverage === 'unobserved') {
      valueText = '无记录';
      coverageText = '未覆盖';
      detailNote = `${spanNote} · 整周无统计观测，不填 0`;
    } else if (bucket.coverage === 'partial') {
      coverageText = bucket.includesToday ? '部分记录 · 截至当前' : '部分记录';
      if (bucket.value === null) {
        valueText = '缺少记录 · 部分记录';
      } else {
        valueText = `${bucket.value} ${metric.unit} · 部分记录`;
      }
      const parts: string[] = [spanNote];
      if (bucket.observedDays > 0) parts.push(`${bucket.observedDays} 天已观测`);
      if (bucket.partialDays > 0) parts.push(`${bucket.partialDays} 天部分记录`);
      if (bucket.unobservedDays > 0) parts.push(`${bucket.unobservedDays} 天未覆盖`);
      detailNote = parts.join(' · ');
    } else {
      const safeVal = bucket.value ?? 0;
      valueText = `${safeVal} ${metric.unit}`;
      coverageText = bucket.includesToday ? '已记录 · 截至当前' : '已记录';
      detailNote = `${spanNote} · 全部 ${bucket.dayCount} 天已观测${
        bucket.includesToday ? '（今日截至当前）' : ''
      }`;
    }

    const ariaLabel = `${periodLabel}，${metric.label}：${valueText}，覆盖：${coverageText}，${detailNote}`;

    return {
      key: `${bucket.startDate}..${bucket.endDate}`,
      index,
      granularity: 'week',
      startDate: bucket.startDate,
      endDate: bucket.endDate,
      periodLabel,
      axisLabel,
      showAxisTick: shouldShowWeeklyAxisTick(index, buckets.length),
      coverage: bucket.coverage,
      value: bucket.value,
      barState,
      heightPct,
      valueText,
      coverageText,
      detailNote,
      includesToday: bucket.includesToday,
      isTruncated,
      ariaLabel,
    };
  });
}

export function projectTrendItems(
  trend: InsightsTrendReport | undefined,
  metric: ConnectedMetricMeta,
): readonly ProjectedTrendItem[] {
  if (!trend) {
    return [];
  }
  const useWeekly =
    trend.window.windowDays === 90 || trend.granularity === 'week';
  if (useWeekly) {
    return projectWeeklyBuckets(trend.weeklyBuckets, metric);
  }
  return projectDailyPoints(trend.dailyPoints, metric);
}

export function summarizeMetricCard(
  trend: InsightsTrendReport | undefined,
  metric: ConnectedMetricMeta,
): MetricSummaryDisplay {
  if (!trend || trend.summary.coverage === 'unobserved') {
    return {
      code: metric.code,
      label: metric.label,
      unit: metric.unit,
      description: metric.description,
      coverage: 'unobserved',
      total: null,
      primaryValueText: '无记录',
      badgeText: '未覆盖',
      footnoteText: '这段时间没有记录',
    };
  }

  if (trend.summary.coverage === 'partial') {
    const primaryValueText =
      trend.summary.total === null
        ? '缺少记录'
        : `${trend.summary.total} ${metric.unit}`;
    return {
      code: metric.code,
      label: metric.label,
      unit: metric.unit,
      description: metric.description,
      coverage: 'partial',
      total: trend.summary.total,
      primaryValueText,
      badgeText: '部分记录',
      footnoteText: `已记录 ${trend.summary.recordedDays}/${trend.summary.dayCount} 天 · 记录不完整，暂不比较上期`,
    };
  }

  const safeTotal = trend.summary.total ?? 0;
  return {
    code: metric.code,
    label: metric.label,
    unit: metric.unit,
    description: metric.description,
    coverage: 'observed',
    total: safeTotal,
    primaryValueText: `${safeTotal} ${metric.unit}`,
    badgeText: '已记录',
    footnoteText: `全部 ${trend.summary.dayCount} 天已观测（今日截至当前）`,
  };
}

export function hasAnyRecordedHistory(report: HistoryReport): boolean {
  return CONNECTED_HISTORY_METRICS.some(meta => {
    const trend = report.metrics[meta.code];
    return trend !== undefined && trend.summary.coverage !== 'unobserved';
  });
}

export function hasPartialCoverageInConnectedMetrics(report: HistoryReport): boolean {
  return CONNECTED_HISTORY_METRICS.some(meta => {
    const trend = report.metrics[meta.code];
    return trend !== undefined && trend.summary.coverage === 'partial';
  });
}

export function resolveWindowRangeText(report: HistoryReport): string {
  for (const meta of CONNECTED_HISTORY_METRICS) {
    const trend = report.metrics[meta.code];
    if (trend) {
      return `${trend.window.startDate} 至 ${trend.window.endDate}`;
    }
  }
  return `近 ${report.windowDays} 个本地自然日`;
}

export function classifyHistoryError(code: string): ClassifiedHistoryError {
  switch (code) {
    case 'MIGRATION_FROZEN':
      return {
        code,
        tone: 'warn',
        title: '资料迁移中，统计已暂停',
        detail: '迁移冻结期间暂停读取或修改使用统计，请等待迁移完成后再试。',
        canRetry: true,
        requiresReadRecheck: false,
      };
    case 'TIMEOUT_UNCONFIRMED':
      return {
        code,
        tone: 'warn',
        title: '操作结果待核对，重新连接后将检查状态',
        detail: '完成只读状态核对前，暂不允许重复提交清空操作。',
        canRetry: true,
        requiresReadRecheck: true,
      };
    case 'REV_CONFLICT':
    case 'INSIGHTS_REV_CONFLICT':
    case 'MUTATION_ID_CONFLICT':
      return {
        code,
        tone: 'warn',
        title: '统计版本已更新，请核对最新状态',
        detail: '当前资料库的统计设置或清空版本已变化，请重新读取最新状态后再试。',
        canRetry: true,
        requiresReadRecheck: true,
      };
    case 'EPOCH_MISMATCH':
      return {
        code,
        tone: 'warn',
        title: '资料库状态已更新，请刷新后重试',
        detail: '当前资料库的写入版本已变化，已移除旧图表以避免显示过期数据。',
        canRetry: true,
        requiresReadRecheck: false,
      };
    case 'STALE_CONTEXT':
    case 'STALE_CONTEXT_VERSION':
    case 'IDENTITY_UNCERTAIN':
    case 'HANDLE_SESSION_EXPIRED':
    case 'ACCOUNT_ID_CONFLICT':
      return {
        code,
        tone: 'warn',
        title: '请选择资料库后查看使用洞察',
        detail: '账号状态发生变化，请重新选择资料库。',
        canRetry: false,
        requiresReadRecheck: false,
      };
    case 'PARTITION_REQUIRED':
    case 'INVALID_PARTITION':
    case 'PARTITION_MISMATCH':
      return {
        code,
        tone: 'notice',
        title: '请选择资料库后查看使用洞察',
        detail: '选定有效资料库后即可按本地自然日查看历史趋势。',
        canRetry: false,
        requiresReadRecheck: false,
      };
    case 'UNBOUND_PARTITION':
      return {
        code,
        tone: 'notice',
        title: '创建或选定资料库并确认账号后，开始记录使用统计',
        detail: '确认账号前不会记录使用情况。',
        canRetry: false,
        requiresReadRecheck: false,
      };
    case 'SHARED_DESKTOP_ONLY':
    case 'FROZEN_SEALED_BACKUP':
    case 'UNMIGRATED_PARTITION':
      return {
        code,
        tone: 'notice',
        title: '当前验收版仅在扩展独立资料库启用历史趋势',
        detail: '该资料库已共享或封存。扩展已停止读写原来的统计。',
        canRetry: false,
        requiresReadRecheck: false,
      };
    case 'FORBIDDEN':
    case 'UNPAIRED':
    case 'CONFIRMATION_REQUIRED':
      return {
        code,
        tone: 'danger',
        title: '当前无权访问或修改该资料库的使用统计',
        detail: '请确认当前账号是否有权查看或管理这份统计。',
        canRetry: false,
        requiresReadRecheck: false,
      };
    case 'INVALID_TIME_ZONE':
      return {
        code,
        tone: 'warn',
        title: '统计时区无法解析，已暂停统计计算',
        detail: '请检查资料库的时区设置。',
        canRetry: true,
        requiresReadRecheck: false,
      };
    case 'UNSUPPORTED_FORMAT_VERSION':
    case 'PREFLIGHT_INCOMPATIBLE':
      return {
        code,
        tone: 'warn',
        title: '请升级或确认配对范围后使用统计',
        detail: '当前统计存储版本不兼容，原有收藏与过滤功能不受影响。',
        canRetry: false,
        requiresReadRecheck: false,
      };
    case 'UNAVAILABLE':
    case 'CORE_UNAVAILABLE':
    case 'STORAGE_ERROR':
    default:
      return {
        code,
        tone: 'danger',
        title: '本地数据服务不可用，暂时无法读取或修改统计',
        detail: '已有统计可能发生变化，请稍后重试。',
        canRetry: true,
        requiresReadRecheck: false,
      };
  }
}
