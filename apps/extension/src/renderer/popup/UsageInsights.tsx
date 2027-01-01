import { useCallback, useEffect, useRef, useState } from 'react';
import { formatPartitionShortCode } from '@xh/domain';
import type {
  InsightsErrorCode,
  InsightsFixed30DaySummaryPayload,
  InsightsPartitionOption,
} from '../../messaging/registry';
import {
  listInsightsPartitions,
  readBookmarkInsights,
  subscribeInsightsLocalChanges,
} from '../runtime/popup';

export interface UsageInsightsProps {
  readonly viewer: string;
  readonly sourceTabId?: number;
  readonly onContextInvalidated?: () => void;
}

interface ScopedSummaryRecord {
  readonly contextKey: string;
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly summary: InsightsFixed30DaySummaryPayload;
}

interface ScopedErrorRecord {
  readonly contextKey: string;
  readonly partitionId: string;
  readonly code: InsightsErrorCode;
  readonly message: string;
}

export function UsageInsights({
  viewer,
  sourceTabId,
  onContextInvalidated,
}: UsageInsightsProps) {
  const contextKey = `${viewer}:${sourceTabId ?? 'none'}`;
  const [boundContextKey, setBoundContextKey] = useState(contextKey);
  const [partitions, setPartitions] = useState<readonly InsightsPartitionOption[]>([]);
  const [selectedPartitionId, setSelectedPartitionId] = useState('');
  const [listLoading, setListLoading] = useState(Boolean(viewer));
  const [listError, setListError] = useState('');
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryRecord, setSummaryRecord] = useState<ScopedSummaryRecord | null>(null);
  const [errorRecord, setErrorRecord] = useState<ScopedErrorRecord | null>(null);

  const listSeqRef = useRef(0);
  const querySeqRef = useRef(0);
  const recheckSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const liveViewerRef = useRef(viewer);
  liveViewerRef.current = viewer;
  const liveSourceTabIdRef = useRef(sourceTabId);
  liveSourceTabIdRef.current = sourceTabId;
  const liveContextKeyRef = useRef(contextKey);
  liveContextKeyRef.current = contextKey;
  const livePartitionIdRef = useRef(selectedPartitionId);
  livePartitionIdRef.current = selectedPartitionId;
  const onContextInvalidatedRef = useRef(onContextInvalidated);
  onContextInvalidatedRef.current = onContextInvalidated;

  if (boundContextKey !== contextKey) {
    setBoundContextKey(contextKey);
    setPartitions([]);
    setSelectedPartitionId('');
    setListLoading(Boolean(viewer));
    setListError('');
    setSummaryLoading(false);
    setSummaryRecord(null);
    setErrorRecord(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listSeqRef.current += 1;
      querySeqRef.current += 1;
      recheckSeqRef.current += 1;
    };
  }, []);

  const loadPartitions = useCallback(
    async (options?: {
      readonly preserveSelection?: boolean;
    }): Promise<readonly InsightsPartitionOption[] | null> => {
      const reqViewer = liveViewerRef.current;
      const reqTabId = liveSourceTabIdRef.current;
      const reqContextKey = liveContextKeyRef.current;
      if (!reqViewer) {
        setPartitions([]);
        setSelectedPartitionId('');
        setListLoading(false);
        return null;
      }

      const myListSeq = ++listSeqRef.current;
      setListLoading(true);
      setListError('');
      try {
        const reply = await listInsightsPartitions({
          type: 'insights.listPartitions',
          viewer: reqViewer,
          ...(reqTabId !== undefined ? { sourceTabId: reqTabId } : {}),
        });
        if (
          !mountedRef.current ||
          myListSeq !== listSeqRef.current ||
          liveContextKeyRef.current !== reqContextKey
        ) {
          return null;
        }
        if (!reply || !reply.ok) {
          const code = reply?.code ?? 'STORAGE_ERROR';
          const msg = reply?.message ?? '无法读取当前账号资料库列表，请稍后重试';
          setPartitions([]);
          setSelectedPartitionId('');
          livePartitionIdRef.current = '';
          setSummaryRecord(null);
          setErrorRecord(null);
          setListError(msg);
          if (code === 'STALE_CONTEXT') {
            onContextInvalidatedRef.current?.();
          }
          return null;
        }
        setPartitions(reply.partitions);
        if (!options?.preserveSelection) {
          setSelectedPartitionId('');
          livePartitionIdRef.current = '';
        } else {
          const currentSelected = livePartitionIdRef.current;
          if (currentSelected && !reply.partitions.some(p => p.partitionId === currentSelected)) {
            querySeqRef.current += 1;
            livePartitionIdRef.current = '';
            setSelectedPartitionId('');
            setSummaryRecord(null);
            setErrorRecord(null);
            setSummaryLoading(false);
          }
        }
        return reply.partitions;
      } catch {
        if (
          mountedRef.current &&
          myListSeq === listSeqRef.current &&
          liveContextKeyRef.current === reqContextKey
        ) {
          setPartitions([]);
          setSelectedPartitionId('');
          livePartitionIdRef.current = '';
          setSummaryRecord(null);
          setErrorRecord(null);
          setListError('连接中断，无法读取当前账号资料库列表');
        }
        return null;
      } finally {
        if (
          mountedRef.current &&
          myListSeq === listSeqRef.current &&
          liveContextKeyRef.current === reqContextKey
        ) {
          setListLoading(false);
        }
      }
    },
    [],
  );

  const fetchPartitionInsights = useCallback(
    async (
      targetPartitionId: string,
      expectedAuthorityEpoch?: number,
      allowEpochRetry = true,
    ): Promise<void> => {
      const reqViewer = liveViewerRef.current;
      const reqTabId = liveSourceTabIdRef.current;
      const reqContextKey = liveContextKeyRef.current;
      if (!reqViewer || !targetPartitionId) {
        return;
      }

      const myQuerySeq = ++querySeqRef.current;
      setSummaryLoading(true);
      setSummaryRecord(null);
      setErrorRecord(null);

      let retryingSamePartition = false;
      try {
        const reply = await readBookmarkInsights({
          type: 'insights.readBookmarkRates',
          viewer: reqViewer,
          partitionId: targetPartitionId,
          querySeq: myQuerySeq,
          ...(expectedAuthorityEpoch !== undefined ? { expectedAuthorityEpoch } : {}),
          ...(reqTabId !== undefined ? { sourceTabId: reqTabId } : {}),
        });
        if (
          !mountedRef.current ||
          myQuerySeq !== querySeqRef.current ||
          liveContextKeyRef.current !== reqContextKey ||
          livePartitionIdRef.current !== targetPartitionId
        ) {
          return;
        }
        if (!reply || (reply.querySeq !== undefined && reply.querySeq !== myQuerySeq)) {
          return;
        }
        if (!reply.ok) {
          setSummaryRecord(null);
          if (reply.code === 'STALE_CONTEXT') {
            setPartitions([]);
            setSelectedPartitionId('');
            livePartitionIdRef.current = '';
            setErrorRecord(null);
            setListError(reply.message);
            onContextInvalidatedRef.current?.();
            return;
          }
          if (reply.code === 'EPOCH_MISMATCH' && allowEpochRetry) {
            retryingSamePartition = true;
            const latestPartitions = await loadPartitions({ preserveSelection: true });
            if (
              !mountedRef.current ||
              myQuerySeq !== querySeqRef.current ||
              liveContextKeyRef.current !== reqContextKey ||
              livePartitionIdRef.current !== targetPartitionId
            ) {
              return;
            }
            const refreshedTarget = latestPartitions?.find(
              p => p.partitionId === targetPartitionId,
            );
            if (!refreshedTarget) {
              setSummaryLoading(false);
              return;
            }
            await fetchPartitionInsights(
              targetPartitionId,
              refreshedTarget.authorityEpoch,
              false,
            );
            return;
          }
          setErrorRecord({
            contextKey: reqContextKey,
            partitionId: targetPartitionId,
            code: reply.code,
            message: reply.message,
          });
          if (reply.code === 'FORBIDDEN' || reply.code === 'SHARED_DESKTOP_ONLY') {
            void loadPartitions({ preserveSelection: reply.code === 'SHARED_DESKTOP_ONLY' });
          }
          return;
        }

        setErrorRecord(null);
        setSummaryRecord({
          contextKey: reqContextKey,
          partitionId: targetPartitionId,
          authorityEpoch: reply.authorityEpoch,
          summary: reply.summary,
        });
      } catch {
        if (
          mountedRef.current &&
          myQuerySeq === querySeqRef.current &&
          liveContextKeyRef.current === reqContextKey &&
          livePartitionIdRef.current === targetPartitionId
        ) {
          setSummaryRecord(null);
          setErrorRecord({
            contextKey: reqContextKey,
            partitionId: targetPartitionId,
            code: 'STORAGE_ERROR',
            message: '连接中断，无法读取本机收藏统计，请重试',
          });
        }
      } finally {
        if (
          !retryingSamePartition &&
          mountedRef.current &&
          myQuerySeq === querySeqRef.current &&
          liveContextKeyRef.current === reqContextKey &&
          livePartitionIdRef.current === targetPartitionId
        ) {
          setSummaryLoading(false);
        }
      }
    },
    [loadPartitions],
  );

  const recheckActiveSelection = useCallback(async () => {
    const reqContextKey = liveContextKeyRef.current;
    const currentSelected = livePartitionIdRef.current;
    if (!liveViewerRef.current) return;

    const myRecheckSeq = ++recheckSeqRef.current;
    // Synchronously clear any displayed stats before re-verifying the selected partition.
    querySeqRef.current += 1;
    setSummaryRecord(null);
    setErrorRecord(null);

    if (!currentSelected) {
      await loadPartitions({ preserveSelection: false });
      return;
    }

    setSummaryLoading(true);
    const latestPartitions = await loadPartitions({ preserveSelection: true });
    if (
      !mountedRef.current ||
      myRecheckSeq !== recheckSeqRef.current ||
      liveContextKeyRef.current !== reqContextKey ||
      livePartitionIdRef.current !== currentSelected
    ) {
      return;
    }
    const matched = latestPartitions?.find(p => p.partitionId === currentSelected);
    if (!matched) {
      setSummaryLoading(false);
      return;
    }
    await fetchPartitionInsights(currentSelected, matched.authorityEpoch, true);
  }, [fetchPartitionInsights, loadPartitions]);

  useEffect(() => {
    listSeqRef.current += 1;
    querySeqRef.current += 1;
    recheckSeqRef.current += 1;
    livePartitionIdRef.current = '';
    setPartitions([]);
    setSelectedPartitionId('');
    setSummaryRecord(null);
    setErrorRecord(null);
    setSummaryLoading(false);
    setListError('');
    if (viewer) {
      void loadPartitions({ preserveSelection: false });
    } else {
      setListLoading(false);
    }
  }, [viewer, sourceTabId, loadPartitions]);

  useEffect(() => {
    if (!viewer) return;
    const unsubscribeLocal = subscribeInsightsLocalChanges(() => {
      void recheckActiveSelection();
    });
    const onFocus = () => {
      if (livePartitionIdRef.current) {
        void recheckActiveSelection();
      }
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && livePartitionIdRef.current) {
        void recheckActiveSelection();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      unsubscribeLocal();
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocus);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [viewer, sourceTabId, recheckActiveSelection]);

  function handlePartitionChange(nextPartitionId: string) {
    recheckSeqRef.current += 1;
    querySeqRef.current += 1;
    livePartitionIdRef.current = nextPartitionId;
    setSelectedPartitionId(nextPartitionId);
    setSummaryRecord(null);
    setErrorRecord(null);
    if (!nextPartitionId) {
      setSummaryLoading(false);
      return;
    }
    const matched = partitions.find(p => p.partitionId === nextPartitionId);
    void fetchPartitionInsights(nextPartitionId, matched?.authorityEpoch, true);
  }

  function handleManualRefresh() {
    void recheckActiveSelection();
  }

  const allPartitionIds = partitions.map(p => p.partitionId);
  const activeSummary =
    summaryRecord &&
    summaryRecord.contextKey === contextKey &&
    summaryRecord.partitionId === selectedPartitionId
      ? summaryRecord.summary
      : null;
  const activeError =
    errorRecord &&
    errorRecord.contextKey === contextKey &&
    errorRecord.partitionId === selectedPartitionId
      ? errorRecord
      : null;
  const isBusy = listLoading || summaryLoading;

  const readPct =
    activeSummary && activeSummary.totalActiveCount > 0
      ? (activeSummary.readCount / activeSummary.totalActiveCount) * 100
      : 0;
  const archivedPct =
    activeSummary && activeSummary.totalActiveCount > 0
      ? (activeSummary.archivedCount / activeSummary.totalActiveCount) * 100
      : 0;
  const unreadPct =
    activeSummary && activeSummary.totalActiveCount > 0
      ? Math.max(0, 100 - readPct - archivedPct)
      : 0;

  return (
    <div className="xh-ext-wb-pane xh-ext-insights-pane" data-testid="xh-insights-pane">
      <header className="xh-ext-insights-head">
        <div>
          <h1 className="xh-ext-insights-title">使用洞察</h1>
          <p className="xh-ext-insights-disclosure" data-testid="xh-insights-local-disclosure">
            <strong>仅在本机即时计算，未记录使用历史</strong>
            <span>，不采集浏览行为或联网上报。</span>
          </p>
        </div>
      </header>

      <div className="xh-ext-insights-toolbar" data-testid="xh-insights-toolbar">
        <div className="xh-ext-insights-select-wrap">
          <select
            id="xh-insights-partition-select"
            data-testid="xh-insights-partition-select"
            aria-label="资料库选择"
            className="xh-ext-select xh-ext-insights-select"
            value={selectedPartitionId}
            onChange={e => handlePartitionChange(e.target.value)}
          >
            <option value="">选择账号资料库…</option>
            {partitions.map(part => (
              <option key={part.partitionId} value={part.partitionId}>
                @{viewer} · {part.mode === 'EXT_IDB' ? '本地存储' : '桌面共享'} · 尾号{' '}
                {formatPartitionShortCode(part.partitionId, allPartitionIds)}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          data-testid="xh-insights-refresh"
          aria-label="刷新使用洞察"
          aria-busy={isBusy ? 'true' : undefined}
          className="xh-ext-btn xh-ext-insights-refresh"
          onClick={handleManualRefresh}
        >
          刷新
        </button>
      </div>

      {listError ? (
        <div role="alert" data-testid="xh-insights-error" className="xh-ext-alert">
          {listError}
        </div>
      ) : listLoading && partitions.length === 0 ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="xh-insights-loading"
          className="xh-ext-insights-state"
        >
          正在读取账号资料库…
        </div>
      ) : partitions.length === 0 ? (
        <div
          role="status"
          data-testid="xh-insights-no-partitions"
          className="xh-ext-insights-state"
        >
          当前账号还没有本地资料库，请先在左侧「我的收藏」中创建。
        </div>
      ) : !selectedPartitionId ? (
        <div
          role="status"
          data-testid="xh-insights-select-prompt"
          className="xh-ext-insights-state"
        >
          请先选择上方的账号资料库。
        </div>
      ) : summaryLoading && !activeSummary && !activeError ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="xh-insights-loading"
          className="xh-ext-insights-state"
        >
          正在计算本机收藏状态…
        </div>
      ) : activeError?.code === 'SHARED_DESKTOP_ONLY' ? (
        <section
          role="status"
          aria-live="polite"
          data-testid="xh-insights-shared-notice"
          className="xh-ext-insights-notice"
        >
          <div className="xh-ext-insights-notice-title">{activeError.message}</div>
          <p className="xh-ext-insights-notice-body">
            该资料库已切换到桌面端管理，请打开 X-Helper 桌面工作台查看使用洞察。
          </p>
        </section>
      ) : activeError ? (
        <div
          role="alert"
          data-testid="xh-insights-error"
          className={`xh-ext-alert ${activeError.code === 'MIGRATION_FROZEN' ? 'xh-ext-insights-warn' : ''}`}
        >
          {activeError.message}
        </div>
      ) : activeSummary ? (
        <section
          aria-labelledby="xh-insights-card-title"
          data-testid="xh-insights-card"
          className="xh-ext-insights-card"
        >
          <div className="xh-ext-insights-card-head">
            <div>
              <h2 id="xh-insights-card-title" className="xh-ext-insights-card-title">
                近 30 天新增且仍保留的收藏
              </h2>
              <div className="xh-ext-insights-range" data-testid="xh-insights-date-range">
                <span>
                  {activeSummary.startDate} 至 {activeSummary.endDate}
                </span>
                <span className="xh-ext-insights-dot" aria-hidden="true">
                  ·
                </span>
                <span>本机时区 {activeSummary.timeZone}</span>
              </div>
            </div>
            <span className="xh-ext-insights-pill">30 个本地自然日</span>
          </div>

          <div className="xh-ext-insights-rates">
            <div className="xh-ext-insights-rate-box" data-testid="xh-insights-reading-rate">
              <div className="xh-ext-insights-rate-label">阅读完成率</div>
              <div className="xh-ext-insights-rate-main">
                {activeSummary.readingCompletionRate.percentageText !== null ? (
                  <span className="xh-ext-insights-rate-pct">
                    {activeSummary.readingCompletionRate.percentageText}
                  </span>
                ) : (
                  <span className="xh-ext-insights-rate-empty">暂无样本</span>
                )}
                <span className="xh-ext-insights-rate-frac">
                  {activeSummary.readingCompletionRate.fractionText}
                </span>
              </div>
              <p className="xh-ext-insights-rate-sub">
                已读条数占保留收藏的比例（直接归档不计入已读）。
              </p>
            </div>

            <div className="xh-ext-insights-rate-box" data-testid="xh-insights-processed-rate">
              <div className="xh-ext-insights-rate-label">已处理比例</div>
              <div className="xh-ext-insights-rate-main">
                {activeSummary.processedRate.percentageText !== null ? (
                  <span className="xh-ext-insights-rate-pct">
                    {activeSummary.processedRate.percentageText}
                  </span>
                ) : (
                  <span className="xh-ext-insights-rate-empty">暂无样本</span>
                )}
                <span className="xh-ext-insights-rate-frac">
                  {activeSummary.processedRate.fractionText}
                </span>
              </div>
              <p className="xh-ext-insights-rate-sub">
                已读与已归档合计 {activeSummary.processedCount} 条，占保留收藏的比例。
              </p>
            </div>
          </div>

          <div className="xh-ext-insights-breakdown" data-testid="xh-insights-breakdown">
            <div className="xh-ext-insights-stat" data-testid="xh-insights-total-count">
              <span className="xh-ext-insights-stat-label">保留总数</span>
              <span className="xh-ext-insights-stat-val">{activeSummary.totalActiveCount}</span>
            </div>
            <div className="xh-ext-insights-stat" data-testid="xh-insights-read-count">
              <span className="xh-ext-insights-stat-label">
                <span className="xh-ext-insights-swatch is-read" aria-hidden="true" />
                已读
              </span>
              <span className="xh-ext-insights-stat-val">{activeSummary.readCount}</span>
            </div>
            <div className="xh-ext-insights-stat" data-testid="xh-insights-archived-count">
              <span className="xh-ext-insights-stat-label">
                <span className="xh-ext-insights-swatch is-archived" aria-hidden="true" />
                已归档
              </span>
              <span className="xh-ext-insights-stat-val">{activeSummary.archivedCount}</span>
            </div>
            <div className="xh-ext-insights-stat" data-testid="xh-insights-unread-count">
              <span className="xh-ext-insights-stat-label">
                <span className="xh-ext-insights-swatch is-unread" aria-hidden="true" />
                未读
              </span>
              <span className="xh-ext-insights-stat-val">{activeSummary.unreadCount}</span>
            </div>
          </div>

          {activeSummary.totalActiveCount > 0 ? (
            <div className="xh-ext-insights-bar" aria-hidden="true">
              {activeSummary.readCount > 0 && (
                <span
                  className="xh-ext-insights-bar-seg is-read"
                  style={{ width: `${readPct}%` }}
                />
              )}
              {activeSummary.archivedCount > 0 && (
                <span
                  className="xh-ext-insights-bar-seg is-archived"
                  style={{ width: `${archivedPct}%` }}
                />
              )}
              {activeSummary.unreadCount > 0 && (
                <span
                  className="xh-ext-insights-bar-seg is-unread"
                  style={{ width: `${unreadPct}%` }}
                />
              )}
            </div>
          ) : (
            <p className="xh-ext-insights-zero-note" data-testid="xh-insights-empty-sample">
              近 30 个本地自然日内暂无仍保留的收藏，记为 0/0。
            </p>
          )}

          <p className="xh-ext-insights-footnote" data-testid="xh-insights-denominator-note">
            分母为含今日在内的近 30 个本地自然日内新增、且当前未删除的收藏总数；已删除的收藏不计入。
          </p>
        </section>
      ) : null}
    </div>
  );
}
