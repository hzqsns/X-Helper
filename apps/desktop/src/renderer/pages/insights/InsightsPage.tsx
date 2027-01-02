import { useCallback, useEffect, useRef, useState } from 'react';
import type { PartitionSummary } from '@xh/contracts';
import type { InsightsFixed30DayBookmarkSummary } from '@xh/domain';
import type {
  DesktopBookmarkLiveInsightsErrorCode,
  DesktopBookmarkLiveInsightsOutput,
  DesktopInsightsQueryInput,
} from '../../../ipc/registry';
import { RefreshIcon } from '../../shared/Icons';

export interface InsightsPageProps {
  readonly partitions: readonly PartitionSummary[];
  readonly selectedPartitionId: string | null;
  readonly storageStatus?: 'ready' | 'unmigrated_sample' | 'core_unavailable';
  readonly revision?: number;
  readonly queryInsights?: (
    input: DesktopInsightsQueryInput,
  ) => Promise<DesktopBookmarkLiveInsightsOutput>;
  readonly onSelectPartition: (partitionId: string | null) => void;
}

interface PartitionInsightsState {
  readonly partitionId: string;
  readonly revision: number;
  readonly querySeq: number;
  readonly phase: 'loading' | 'ready' | 'error';
  readonly summary: InsightsFixed30DayBookmarkSummary | null;
  readonly errorCode: DesktopBookmarkLiveInsightsErrorCode | null;
  readonly errorMessage: string | null;
}

export function InsightsPage({
  partitions,
  selectedPartitionId,
  storageStatus = 'ready',
  revision = 0,
  queryInsights,
  onSelectPartition,
}: InsightsPageProps) {
  const [viewState, setViewState] = useState<PartitionInsightsState | null>(null);
  const latestSeqRef = useRef(0);
  const activePartitionIdRef = useRef<string | null>(null);
  const revisionRef = useRef(revision);
  const storageStatusRef = useRef(storageStatus);

  const activePartition = selectedPartitionId
    ? (partitions.find(p => p.partitionId === selectedPartitionId) ?? null)
    : null;
  const effectivePartitionId =
    storageStatus === 'ready' && activePartition && queryInsights
      ? activePartition.partitionId
      : null;

  activePartitionIdRef.current = effectivePartitionId;
  revisionRef.current = revision;
  storageStatusRef.current = storageStatus;

  const triggerFetch = useCallback(
    (targetPartitionId: string, requestRevision: number, retryDepth = 0) => {
      if (!queryInsights || storageStatusRef.current !== 'ready') return;
      if (activePartitionIdRef.current !== targetPartitionId) return;

      const nextSeq = latestSeqRef.current + 1;
      latestSeqRef.current = nextSeq;

      // Always clear previous statistics immediately before fetching on switch, invalidation, or manual refresh.
      setViewState(
        activePartitionIdRef.current === targetPartitionId
          ? {
              partitionId: targetPartitionId,
              revision: requestRevision,
              querySeq: nextSeq,
              phase: 'loading',
              summary: null,
              errorCode: null,
              errorMessage: null,
            }
          : null,
      );

      void queryInsights({ partitionId: targetPartitionId, querySeq: nextSeq })
        .then(res => {
          if (
            nextSeq !== latestSeqRef.current ||
            res.querySeq !== nextSeq ||
            targetPartitionId !== activePartitionIdRef.current ||
            res.partitionId !== targetPartitionId ||
            requestRevision !== revisionRef.current ||
            storageStatusRef.current !== 'ready'
          ) {
            return;
          }
          if (!res.ok) {
            if (
              (res.code === 'STALE_CONTEXT' || res.code === 'EPOCH_MISMATCH') &&
              retryDepth < 1 &&
              targetPartitionId === activePartitionIdRef.current &&
              storageStatusRef.current === 'ready'
            ) {
              triggerFetch(targetPartitionId, revisionRef.current, retryDepth + 1);
              return;
            }
            setViewState(prev =>
              activePartitionIdRef.current === targetPartitionId &&
              revisionRef.current === requestRevision
                ? {
                    partitionId: targetPartitionId,
                    revision: requestRevision,
                    querySeq: nextSeq,
                    phase: 'error',
                    summary: null,
                    errorCode: res.code,
                    errorMessage: res.error,
                  }
                : prev?.partitionId === activePartitionIdRef.current
                  ? prev
                  : null,
            );
            return;
          }
          setViewState(prev =>
            activePartitionIdRef.current === targetPartitionId &&
            revisionRef.current === requestRevision
              ? {
                  partitionId: targetPartitionId,
                  revision: requestRevision,
                  querySeq: nextSeq,
                  phase: 'ready',
                  summary: res.summary,
                  errorCode: null,
                  errorMessage: null,
                }
              : prev?.partitionId === activePartitionIdRef.current
                ? prev
                : null,
          );
        })
        .catch(() => {
          if (
            nextSeq !== latestSeqRef.current ||
            targetPartitionId !== activePartitionIdRef.current ||
            requestRevision !== revisionRef.current
          ) {
            return;
          }
          setViewState({
            partitionId: targetPartitionId,
            revision: requestRevision,
            querySeq: nextSeq,
            phase: 'error',
            summary: null,
            errorCode: 'CORE_UNAVAILABLE',
            errorMessage: '本地数据服务不可用，暂时无法读取统计',
          });
        });
    },
    [queryInsights],
  );

  // Single unified effect for partition selection & revision invalidation (no duplicate fetch when revision !== 0).
  useEffect(() => {
    if (!effectivePartitionId) {
      latestSeqRef.current += 1;
      setViewState(null);
      return;
    }
    triggerFetch(effectivePartitionId, revision);
  }, [effectivePartitionId, revision, triggerFetch]);

  // Synchronous partition + revision match guard prevents 1-frame stale leakage on switch or invalidation.
  const matchedState =
    effectivePartitionId &&
    viewState?.partitionId === effectivePartitionId &&
    viewState.revision === revision
      ? viewState
      : null;
  const isBusy =
    Boolean(effectivePartitionId) && (!matchedState || matchedState.phase === 'loading');

  const canManualRefresh = Boolean(effectivePartitionId && !isBusy);

  return (
    <div className="xh-insights-inner" data-testid="desktop-insights-page">
      <header className="xh-insights-head">
        <div className="xh-insights-head-main">
          <div className="xh-insights-title-row">
            <h2 className="xh-insights-title">使用洞察</h2>
            <span className="xh-tag" data-testid="insights-local-only-badge">
              本机即时统计
            </span>
          </div>
          <div className="xh-insights-subtitle" data-testid="insights-local-only-note">
            {activePartition ? (
              <>
                当前资料库 <span className="xh-insights-mono">@{activePartition.displayHandle}</span>
                {' · '}
              </>
            ) : null}
            仅在本机即时计算，未记录使用历史
          </div>
        </div>

        <div className="xh-insights-head-actions">
          <button
            type="button"
            className="xh-btn"
            data-testid="insights-refresh-btn"
            disabled={!canManualRefresh}
            aria-label="刷新使用洞察"
            onClick={() => {
              if (effectivePartitionId) {
                triggerFetch(effectivePartitionId, revision);
              }
            }}
          >
            <RefreshIcon size={13} />
            <span>{isBusy ? '刷新中…' : '刷新'}</span>
          </button>
        </div>
      </header>

      {storageStatus === 'core_unavailable' ? (
        <div
          role="alert"
          className="xh-banner xh-banner-danger"
          data-testid="insights-state-unavailable"
        >
          <span>本地数据服务不可用，暂时无法读取统计。</span>
        </div>
      ) : storageStatus === 'unmigrated_sample' || partitions.length === 0 ? (
        <section
          className="xh-insights-panel xh-insights-empty-card"
          data-testid="insights-state-unmigrated"
        >
          <div className="xh-empty">
            <b>尚无已迁移的桌面资料库</b>
            <div>
              在浏览器扩展中完成配对并将收藏同步到桌面端后，可在此查看近 30 天的阅读进展。
            </div>
            <div className="xh-insights-empty-hint">
              仅在本机即时计算，未记录使用历史。
            </div>
          </div>
        </section>
      ) : !selectedPartitionId || !activePartition ? (
        <section
          className="xh-insights-panel xh-insights-empty-card"
          data-testid="insights-state-unselected"
        >
          <div className="xh-empty">
            <b>请选择资料库后查看使用洞察</b>
            <div>请先选择要查看的账号资料库。</div>
            <div className="xh-insights-account-picks" role="group" aria-label="选择资料库分区">
              {partitions.map(part => (
                <button
                  key={part.partitionId}
                  type="button"
                  className="xh-btn"
                  data-testid={`insights-pick-${part.partitionId}`}
                  onClick={() => onSelectPartition(part.partitionId)}
                >
                  <span className="xh-dot" />
                  <span className="xh-insights-mono">@{part.displayHandle}</span>
                </button>
              ))}
            </div>
          </div>
        </section>
      ) : !queryInsights ? (
        <div
          role="alert"
          className="xh-banner xh-banner-danger"
          data-testid="insights-state-unavailable"
        >
          <span>本地数据服务不可用，暂时无法读取统计。</span>
        </div>
      ) : !matchedState || matchedState.phase === 'loading' ? (
        <section
          className="xh-insights-panel xh-insights-empty-card"
          aria-busy="true"
          aria-live="polite"
          data-testid="insights-state-loading"
        >
          <div className="xh-empty">
            <b>正在读取近 30 天收藏统计…</b>
          </div>
        </section>
      ) : matchedState.phase === 'error' || !matchedState.summary ? (
        <div
          role="alert"
          className={`xh-banner ${
            matchedState.errorCode === 'MIGRATION_FROZEN' ||
            matchedState.errorCode === 'UNMIGRATED_PARTITION'
              ? 'xh-banner-warn'
              : 'xh-banner-danger'
          }`}
          data-testid="insights-state-error"
        >
          <span>
            {matchedState.errorMessage ?? '暂时无法读取当前资料库的使用洞察，请稍后刷新重试。'}
          </span>
          <button
            type="button"
            className="xh-btn"
            data-testid="insights-retry-btn"
            onClick={() => triggerFetch(effectivePartitionId!, revision)}
          >
            重试
          </button>
        </div>
      ) : (
        <LiveBookmarkSummaryPanel summary={matchedState.summary} />
      )}
    </div>
  );
}

function LiveBookmarkSummaryPanel({
  summary,
}: {
  readonly summary: InsightsFixed30DayBookmarkSummary;
}) {
  const {
    range,
    totalActiveCount,
    readCount,
    archivedCount,
    unreadCount,
    processedCount,
    readingCompletionRate,
    processedRate,
  } = summary;

  const readWidthPct = totalActiveCount > 0 ? (readCount / totalActiveCount) * 100 : 0;
  const archivedWidthPct = totalActiveCount > 0 ? (archivedCount / totalActiveCount) * 100 : 0;
  const unreadWidthPct =
    totalActiveCount > 0 ? Math.max(0, 100 - readWidthPct - archivedWidthPct) : 0;

  return (
    <section
      className="xh-insights-panel"
      aria-labelledby="xh-insights-live-heading"
      data-testid="insights-live-bookmark-section"
    >
      <div className="xh-insights-panel-head">
        <div className="xh-insights-panel-title-wrap">
          <h3 id="xh-insights-live-heading" className="xh-insights-panel-title">
            近 30 天新增且仍保留的收藏
          </h3>
          <span className="xh-tag xh-tag-accent">近 30 个自然日</span>
        </div>
        <div className="xh-insights-range xh-tabular" data-testid="insights-date-range">
          <span>
            {range.startDate} 至 {range.endDate}
          </span>
          <span aria-hidden="true">·</span>
          <span>截至当前</span>
          <span aria-hidden="true">·</span>
          <span data-testid="insights-host-timezone">
            本机时区 <span className="xh-insights-mono">{range.timeZone}</span>
          </span>
        </div>
      </div>

      <div className="xh-insights-grid">
        <div className="xh-insights-metric">
          <div className="xh-insights-metric-label">仍保留收藏</div>
          <div
            className="xh-insights-metric-value xh-tabular"
            data-testid="insights-total-active"
          >
            {totalActiveCount}
            <span className="xh-insights-metric-unit">条</span>
          </div>
          <div className="xh-insights-metric-sub xh-tabular">
            {totalActiveCount > 0 ? '近 30 天内新增且未删除' : '近 30 天内暂无保留收藏'}
          </div>
        </div>

        <div className="xh-insights-metric" data-testid="insights-reading-completion-rate">
          <div className="xh-insights-metric-label">阅读完成率</div>
          {readingCompletionRate.hasSample && readingCompletionRate.percentageText !== null ? (
            <>
              <div className="xh-insights-metric-value xh-tabular">
                {readingCompletionRate.percentageText}
              </div>
              <div className="xh-insights-metric-sub xh-tabular">
                <span className="xh-insights-mono">{readingCompletionRate.fractionText}</span>
                {' · '}已读 {readCount} 条
              </div>
            </>
          ) : (
            <>
              <div className="xh-insights-metric-empty xh-tabular">
                暂无样本（<span className="xh-insights-mono">{readingCompletionRate.fractionText}</span>）
              </div>
              <div className="xh-insights-metric-sub">
                近 30 天内暂无保留收藏
              </div>
            </>
          )}
        </div>

        <div className="xh-insights-metric" data-testid="insights-processed-rate">
          <div className="xh-insights-metric-label">已处理比例</div>
          {processedRate.hasSample && processedRate.percentageText !== null ? (
            <>
              <div className="xh-insights-metric-value xh-tabular">
                {processedRate.percentageText}
              </div>
              <div className="xh-insights-metric-sub xh-tabular">
                <span className="xh-insights-mono">{processedRate.fractionText}</span>
                {' · '}已读与已归档共 {processedCount} 条
              </div>
            </>
          ) : (
            <>
              <div className="xh-insights-metric-empty xh-tabular">
                暂无样本（<span className="xh-insights-mono">{processedRate.fractionText}</span>）
              </div>
              <div className="xh-insights-metric-sub">
                近 30 天内暂无保留收藏
              </div>
            </>
          )}
        </div>
      </div>

      <div className="xh-insights-composition" data-testid="insights-status-breakdown">
        <div className="xh-insights-bar" aria-hidden="true">
          {totalActiveCount > 0 ? (
            <>
              <span
                className="xh-insights-bar-seg xh-insights-bar-read"
                style={{ width: `${readWidthPct}%` }}
              />
              <span
                className="xh-insights-bar-seg xh-insights-bar-archived"
                style={{ width: `${archivedWidthPct}%` }}
              />
              <span
                className="xh-insights-bar-seg xh-insights-bar-unread"
                style={{ width: `${unreadWidthPct}%` }}
              />
            </>
          ) : null}
        </div>

        <div className="xh-insights-legend xh-tabular">
          <span className="xh-insights-legend-item" data-testid="insights-count-read">
            <span className="xh-insights-swatch xh-insights-swatch-read" aria-hidden="true" />
            <span>已读</span>
            <b>{readCount}</b>
          </span>
          <span className="xh-insights-legend-item" data-testid="insights-count-archived">
            <span className="xh-insights-swatch xh-insights-swatch-archived" aria-hidden="true" />
            <span>已归档</span>
            <b>{archivedCount}</b>
          </span>
          <span className="xh-insights-legend-item" data-testid="insights-count-unread">
            <span className="xh-insights-swatch xh-insights-swatch-unread" aria-hidden="true" />
            <span>未读</span>
            <b>{unreadCount}</b>
          </span>
        </div>
      </div>

      <footer className="xh-insights-foot" data-testid="insights-denominator-note">
        <div>
          统计分母为近 30 个自然日内新增且当前未删除的收藏数；直接归档计入「已处理」，不算读完。
        </div>
        <div>
          日期按本机时区（<code>{range.timeZone}</code>）计算。数据仅在本机即时统计，未记录使用历史，不采集浏览行为。
        </div>
      </footer>
    </section>
  );
}
