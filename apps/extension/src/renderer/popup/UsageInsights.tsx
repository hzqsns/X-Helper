import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatPartitionShortCode,
  type HistoryCommand,
  type HistoryReply,
} from '@xh/domain';
import { HistoryDashboard } from '@xh/ui/insights';
import {
  localHistoryAvailable,
  validHistoryCommand,
  type InsightsErrorCode,
  type InsightsFixed30DaySummaryPayload,
  type InsightsPartitionOption,
} from '../../messaging/registry';
import {
  listInsightsPartitions,
  readBookmarkInsights,
  runInsightsHistoryRequest,
  subscribeInsightsLocalChanges,
} from '../runtime/popup';

const STALE_CONTEXT_UI_MESSAGE =
  '来源 X 标签页已关闭或已切换账号，请从已登录的 X 页面重新打开工作台';

export interface UsageInsightsProps {
  readonly viewer: string;
  readonly sourceTabId?: number;
  readonly onContextInvalidated?: () => void;
  readonly historyExperimentEnabled?: boolean;
}

interface ScopedSummaryRecord {
  readonly contextKey: string;
  readonly partitionId: string;
  readonly authorityEpoch: number;
  readonly summary: InsightsFixed30DaySummaryPayload;
  readonly historyEligible: boolean;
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
  historyExperimentEnabled,
}: UsageInsightsProps) {
  const isHistoryEnabled = localHistoryAvailable && historyExperimentEnabled !== false;
  const contextKey = `${viewer}:${sourceTabId ?? 'none'}`;
  const [boundContextKey, setBoundContextKey] = useState(contextKey);
  const [partitions, setPartitions] = useState<readonly InsightsPartitionOption[]>([]);
  const [selectedPartitionId, setSelectedPartitionId] = useState('');
  const [listLoading, setListLoading] = useState(Boolean(viewer));
  const [listError, setListError] = useState('');
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryRecord, setSummaryRecord] = useState<ScopedSummaryRecord | null>(null);
  const [errorRecord, setErrorRecord] = useState<ScopedErrorRecord | null>(null);
  const [historySessionGen, setHistorySessionGen] = useState(0);

  const listSeqRef = useRef(0);
  const querySeqRef = useRef(0);
  const recheckSeqRef = useRef(0);
  const historySessionRef = useRef(0);
  const pendingHistoryRef = useRef<{ session: number } | null>(null);
  const mountedRef = useRef(true);
  const liveViewerRef = useRef(viewer);
  liveViewerRef.current = viewer;
  const liveSourceTabIdRef = useRef(sourceTabId);
  liveSourceTabIdRef.current = sourceTabId;
  const liveContextKeyRef = useRef(contextKey);
  liveContextKeyRef.current = contextKey;
  const livePartitionIdRef = useRef(selectedPartitionId);
  livePartitionIdRef.current = selectedPartitionId;
  const livePartitionsRef = useRef(partitions);
  livePartitionsRef.current = partitions;
  const liveSummaryRecordRef = useRef(summaryRecord);
  liveSummaryRecordRef.current = summaryRecord;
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
    historySessionRef.current += 1;
    setHistorySessionGen(historySessionRef.current);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listSeqRef.current += 1;
      querySeqRef.current += 1;
      recheckSeqRef.current += 1;
      historySessionRef.current += 1;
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
          historySessionRef.current += 1;
          setHistorySessionGen(historySessionRef.current);
          setPartitions([]);
          livePartitionsRef.current = [];
          setSelectedPartitionId('');
          livePartitionIdRef.current = '';
          setSummaryRecord(null);
          setSummaryLoading(false);
          setErrorRecord(null);
          setListError(msg);
          if (code === 'STALE_CONTEXT') {
            onContextInvalidatedRef.current?.();
          }
          return null;
        }
        livePartitionsRef.current = reply.partitions;
        setPartitions(reply.partitions);
        if (!options?.preserveSelection) {
          setSelectedPartitionId('');
          livePartitionIdRef.current = '';
        } else {
          const currentSelected = livePartitionIdRef.current;
          if (currentSelected && !reply.partitions.some(p => p.partitionId === currentSelected)) {
            querySeqRef.current += 1;
            historySessionRef.current += 1;
            setHistorySessionGen(historySessionRef.current);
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
          historySessionRef.current += 1;
          setHistorySessionGen(historySessionRef.current);
          setPartitions([]);
          livePartitionsRef.current = [];
          setSelectedPartitionId('');
          livePartitionIdRef.current = '';
          setSummaryRecord(null);
          setSummaryLoading(false);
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
      preserveExistingSummaryDuringCheck = false,
    ): Promise<void> => {
      const reqViewer = liveViewerRef.current;
      const reqTabId = liveSourceTabIdRef.current;
      const reqContextKey = liveContextKeyRef.current;
      if (!reqViewer || !targetPartitionId) {
        return;
      }

      const myQuerySeq = ++querySeqRef.current;
      if (!preserveExistingSummaryDuringCheck) {
        setSummaryLoading(true);
        setSummaryRecord(null);
        setErrorRecord(null);
      }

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
        if (!reply || ((reply.ok || reply.querySeq !== undefined) && reply.querySeq !== myQuerySeq) ||
            (reply.ok && reply.authorityEpoch !== expectedAuthorityEpoch)) {
          historySessionRef.current += 1;
          setHistorySessionGen(historySessionRef.current);
          setSummaryRecord(null);
          setErrorRecord({
            contextKey: reqContextKey, partitionId: targetPartitionId, code: 'STORAGE_ERROR',
            message: '资料库状态已变化，请刷新后重新核对',
          });
          return;
        }
        if (!reply.ok) {
          historySessionRef.current += 1;
          setHistorySessionGen(historySessionRef.current);
          setSummaryRecord(null);
          if (reply.code === 'STALE_CONTEXT') {
            setSummaryLoading(false);
            setPartitions([]);
            livePartitionsRef.current = [];
            setSelectedPartitionId('');
            livePartitionIdRef.current = '';
            setErrorRecord(null);
            setListError(reply.message);
            onContextInvalidatedRef.current?.();
            return;
          }
          if (reply.code === 'EPOCH_MISMATCH' && allowEpochRetry) {
            retryingSamePartition = true;
            setSummaryLoading(true);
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
            void loadPartitions({ preserveSelection: true });
          }
          return;
        }

        const prevSummary = liveSummaryRecordRef.current;
        if (
          preserveExistingSummaryDuringCheck &&
          prevSummary &&
          prevSummary.partitionId === targetPartitionId &&
          prevSummary.authorityEpoch !== reply.authorityEpoch
        ) {
          historySessionRef.current += 1;
          setHistorySessionGen(historySessionRef.current);
        }
        setErrorRecord(null);
        setSummaryRecord({
          contextKey: reqContextKey,
          partitionId: targetPartitionId,
          authorityEpoch: reply.authorityEpoch,
          summary: reply.summary,
          historyEligible: reply.historyEligible !== false,
        });
      } catch {
        if (
          mountedRef.current &&
          myQuerySeq === querySeqRef.current &&
          liveContextKeyRef.current === reqContextKey &&
          livePartitionIdRef.current === targetPartitionId
        ) {
          historySessionRef.current += 1;
          setHistorySessionGen(historySessionRef.current);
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

  const quietVerifyActiveSelection = useCallback(async () => {
    const reqContextKey = liveContextKeyRef.current;
    const currentSelected = livePartitionIdRef.current;
    if (!liveViewerRef.current || !currentSelected) return;

    const myRecheckSeq = ++recheckSeqRef.current;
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
    await fetchPartitionInsights(currentSelected, matched.authorityEpoch, true, true);
  }, [fetchPartitionInsights, loadPartitions]);

  const recheckActiveSelection = useCallback(async () => {
    const reqContextKey = liveContextKeyRef.current;
    const currentSelected = livePartitionIdRef.current;
    if (!liveViewerRef.current) return;

    const myRecheckSeq = ++recheckSeqRef.current;
    // Synchronously clear any displayed stats & history dashboard before re-verifying the selected partition.
    querySeqRef.current += 1;
    historySessionRef.current += 1;
    setHistorySessionGen(historySessionRef.current);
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
    await fetchPartitionInsights(currentSelected, matched.authorityEpoch, true, false);
  }, [fetchPartitionInsights, loadPartitions]);

  useEffect(() => {
    listSeqRef.current += 1;
    querySeqRef.current += 1;
    recheckSeqRef.current += 1;
    historySessionRef.current += 1;
    setHistorySessionGen(historySessionRef.current);
    livePartitionIdRef.current = '';
    livePartitionsRef.current = [];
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
      if (pendingHistoryRef.current?.session === historySessionRef.current) {
        void quietVerifyActiveSelection();
        return;
      }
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
  }, [viewer, sourceTabId, quietVerifyActiveSelection, recheckActiveSelection]);

  function handlePartitionChange(nextPartitionId: string) {
    recheckSeqRef.current += 1;
    querySeqRef.current += 1;
    historySessionRef.current += 1;
    setHistorySessionGen(historySessionRef.current);
    livePartitionIdRef.current = nextPartitionId;
    setSelectedPartitionId(nextPartitionId);
    setSummaryRecord(null);
    setErrorRecord(null);
    if (!nextPartitionId) {
      setSummaryLoading(false);
      return;
    }
    const matched = partitions.find(p => p.partitionId === nextPartitionId);
    void fetchPartitionInsights(nextPartitionId, matched?.authorityEpoch, true, false);
  }

  function handleManualRefresh() {
    void recheckActiveSelection();
  }

  const allPartitionIds = partitions.map(p => p.partitionId);
  const activeSummaryRecord =
    summaryRecord &&
    summaryRecord.contextKey === contextKey &&
    summaryRecord.partitionId === selectedPartitionId
      ? summaryRecord
      : null;
  const activeSummary = activeSummaryRecord ? activeSummaryRecord.summary : null;
  const activePartitionId = activeSummaryRecord?.historyEligible ? activeSummaryRecord.partitionId : '';
  const activeAuthorityEpoch = activeSummaryRecord?.authorityEpoch ?? 0;

  const boundRunHistory = useMemo(() => {
    if (!isHistoryEnabled || !activePartitionId || activeAuthorityEpoch < 1) {
      return null;
    }
    const boundContextKey = contextKey;
    const boundViewer = viewer;
    const boundTabId = sourceTabId;
    const boundPartitionId = activePartitionId;
    const boundEpoch = activeAuthorityEpoch;
    const boundSession = historySessionGen;

    let sessionCallOrder = 0;
    let latestReadOrder = 0;
    let latestMutationOrder = 0;
    let highestReadQuerySeq = 0;

    return async (command: HistoryCommand): Promise<HistoryReply> => {
      if (!isHistoryEnabled) {
        return { ok: false, code: 'UNAVAILABLE' };
      }
      if (
        !mountedRef.current ||
        liveContextKeyRef.current !== boundContextKey ||
        liveViewerRef.current !== boundViewer ||
        liveSourceTabIdRef.current !== boundTabId ||
        livePartitionIdRef.current !== boundPartitionId ||
        historySessionRef.current !== boundSession
      ) {
        return { ok: false, code: 'STALE_CONTEXT' };
      }
      if (!command || typeof command !== 'object') {
        return { ok: false, code: 'INVALID_INPUT' };
      }
      if (typeof command.partitionId === 'string' && command.partitionId.trim().length === 0) {
        return { ok: false, code: 'PARTITION_REQUIRED' };
      }
      if (!validHistoryCommand(command)) {
        return { ok: false, code: 'INVALID_INPUT' };
      }
      if (command.partitionId !== boundPartitionId) {
        return { ok: false, code: 'FORBIDDEN' };
      }
      if (command.authorityEpoch !== boundEpoch) {
        return { ok: false, code: 'EPOCH_MISMATCH' };
      }
      const partOpt = livePartitionsRef.current.find(p => p.partitionId === boundPartitionId);
      if (!partOpt) {
        return { ok: false, code: 'FORBIDDEN' };
      }
      if (partOpt.mode === 'SHARED_SQLITE') {
        return { ok: false, code: 'SHARED_DESKTOP_ONLY' };
      }
      if (partOpt.mode !== 'EXT_IDB') {
        return { ok: false, code: 'STORAGE_ERROR' };
      }
      if (partOpt.authorityEpoch !== boundEpoch) {
        return { ok: false, code: 'EPOCH_MISMATCH' };
      }

      if (command.op === 'read') {
        if (command.querySeq <= highestReadQuerySeq) {
          return { ok: false, code: 'STALE_CONTEXT' };
        }
        highestReadQuerySeq = command.querySeq;
      }

      const myOrder = ++sessionCallOrder;
      const pending = { session: boundSession };
      if (command.op === 'read') {
        latestReadOrder = myOrder;
      } else {
        latestMutationOrder = myOrder;
        pendingHistoryRef.current = pending;
      }

      let reply: HistoryReply;
      try {
        reply = await runInsightsHistoryRequest(
          {
            type: 'insights.history',
            viewer: boundViewer,
            ...(boundTabId !== undefined ? { sourceTabId: boundTabId } : {}),
            command,
          },
          { historyExperimentEnabled: isHistoryEnabled },
        );
      } finally {
        if (command.op !== 'read') {
          setTimeout(() => {
            if (pendingHistoryRef.current === pending) pendingHistoryRef.current = null;
          }, 0);
        }
      }

      if (
        !mountedRef.current ||
        liveContextKeyRef.current !== boundContextKey ||
        liveViewerRef.current !== boundViewer ||
        liveSourceTabIdRef.current !== boundTabId ||
        livePartitionIdRef.current !== boundPartitionId ||
        historySessionRef.current !== boundSession
      ) {
        return { ok: false, code: 'STALE_CONTEXT' };
      }
      if (command.op === 'read' && (myOrder < latestReadOrder || myOrder < latestMutationOrder)) {
        return { ok: false, code: 'STALE_CONTEXT' };
      }
      if (command.op !== 'read' && myOrder < latestMutationOrder) {
        return { ok: false, code: 'REV_CONFLICT' };
      }

      if (!reply.ok) {
        if (reply.code === 'STALE_CONTEXT') {
          historySessionRef.current += 1;
          setHistorySessionGen(historySessionRef.current);
          setPartitions([]);
          livePartitionsRef.current = [];
          setSelectedPartitionId('');
          livePartitionIdRef.current = '';
          setSummaryRecord(null);
          setSummaryLoading(false);
          setErrorRecord(null);
          setListError(STALE_CONTEXT_UI_MESSAGE);
          onContextInvalidatedRef.current?.();
        } else if (reply.code === 'SHARED_DESKTOP_ONLY') {
          historySessionRef.current += 1;
          setHistorySessionGen(historySessionRef.current);
          setSummaryRecord(null);
          setErrorRecord({
            contextKey: boundContextKey,
            partitionId: boundPartitionId,
            code: 'SHARED_DESKTOP_ONLY',
            message: '请在桌面工作台查看',
          });
          void loadPartitions({ preserveSelection: true });
        } else if (reply.code === 'MIGRATION_FROZEN') {
          historySessionRef.current += 1;
          setHistorySessionGen(historySessionRef.current);
          setSummaryRecord(null);
          setErrorRecord({
            contextKey: boundContextKey,
            partitionId: boundPartitionId,
            code: 'MIGRATION_FROZEN',
            message: '该资料库正在切换存储位置，请完成后再查看',
          });
        } else if (reply.code === 'FORBIDDEN') {
          historySessionRef.current += 1;
          setHistorySessionGen(historySessionRef.current);
          setSummaryRecord(null);
          setErrorRecord({
            contextKey: boundContextKey,
            partitionId: boundPartitionId,
            code: 'FORBIDDEN',
            message: '无法核实当前账号与资料库的绑定，已停止显示统计。请核对 X 账号或重新选择资料库。',
          });
          void loadPartitions({ preserveSelection: true });
        } else if (reply.code === 'EPOCH_MISMATCH') {
          void recheckActiveSelection();
        }
        return reply;
      }

      const latestPartOpt = livePartitionsRef.current.find(
        p => p.partitionId === boundPartitionId,
      );
      if (!latestPartOpt || latestPartOpt.mode !== 'EXT_IDB') {
        return {
          ok: false,
          code: latestPartOpt?.mode === 'SHARED_SQLITE' ? 'SHARED_DESKTOP_ONLY' : 'FORBIDDEN',
        };
      }
      if (latestPartOpt.authorityEpoch !== boundEpoch) {
        return { ok: false, code: 'EPOCH_MISMATCH' };
      }

      return reply;
    };
  }, [
    activeAuthorityEpoch,
    activePartitionId,
    contextKey,
    historySessionGen,
    isHistoryEnabled,
    loadPartitions,
    recheckActiveSelection,
    sourceTabId,
    viewer,
  ]);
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
            {isHistoryEnabled ? (
              <>
                <strong>本机使用历史</strong>
                <span>
                  。仅在本机按天记录新增收藏和主动已读次数。默认暂停，核实账号后可在「管理统计」开启。关闭期间不回填，数据不上传。
                </span>
              </>
            ) : (
              <>
                <strong>仅在本机即时计算，未记录使用历史</strong>
                <span>，不采集浏览行为或联网上报。</span>
              </>
            )}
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
      ) : activeSummary && activeSummaryRecord ? (
        <>
          {isHistoryEnabled && !activeSummaryRecord.historyEligible && (
            <p role="status" className="xh-ext-insights-notice" data-testid="xh-insights-history-unbound">
              使用历史需要核实账号。可在「我的收藏」新建已核实的本机资料库，不会合并旧数据。
            </p>
          )}
          {isHistoryEnabled && boundRunHistory ? (
            <HistoryDashboard
              key={`${contextKey}:${activeSummaryRecord.partitionId}:${activeSummaryRecord.authorityEpoch}:${historySessionGen}`}
              partitionId={activeSummaryRecord.partitionId}
              authorityEpoch={activeSummaryRecord.authorityEpoch}
              canManage={true}
              run={boundRunHistory}
            />
          ) : null}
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
            <span className="xh-ext-insights-pill">固定周期 · 30 个本地自然日</span>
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
            分母为含今日在内的近 30 个本地自然日内新增、且当前未删除的收藏总数。
            {isHistoryEnabled && activeSummaryRecord.historyEligible && '切换历史范围、暂停统计或清空历史都不会改变这里的收藏状态。'}
          </p>
        </section>
        </>
      ) : null}
    </div>
  );
}
