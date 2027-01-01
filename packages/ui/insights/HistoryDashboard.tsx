import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { HistoryCommand, HistoryReply, HistoryReport, InsightsWindowDays } from '@xh/domain';
import '../styles/insights.css';
import {
  CONNECTED_HISTORY_METRICS,
  DEFAULT_HISTORY_METRIC,
  DEFAULT_HISTORY_WINDOW_DAYS,
  HISTORY_WINDOW_OPTIONS,
  UNCONNECTED_CAPABILITY_LABELS,
  classifyHistoryError,
  createInsightsMutationId,
  formatGranularityLabel,
  formatWindowOptionLabel,
  getConnectedMetricMeta,
  hasAnyRecordedHistory,
  hasPartialCoverageInConnectedMetrics,
  projectTrendItems,
  resolveWindowRangeText,
  summarizeMetricCard,
} from './model';
import type {
  ClassifiedHistoryError,
  ConnectedHistoryMetricCode,
  HistoryDashboardProps,
} from './types';

interface ScopedReportState {
  readonly contextKey: string;
  readonly windowDays: InsightsWindowDays;
  readonly report: HistoryReport;
}

interface ScopedErrorState {
  readonly contextKey: string;
  readonly error: ClassifiedHistoryError;
}

function matchesRequest(report: HistoryReport, command: HistoryCommand) {
  return report.partitionId === command.partitionId && report.authorityEpoch === command.authorityEpoch &&
    report.querySeq === command.querySeq && report.windowDays === command.windowDays;
}

export function HistoryDashboard({
  partitionId,
  authorityEpoch,
  canManage,
  run,
}: HistoryDashboardProps) {
  const normalizedPartitionId = partitionId.trim();
  const hasValidContext =
    normalizedPartitionId.length > 0 &&
    Number.isSafeInteger(authorityEpoch) &&
    authorityEpoch >= 1;
  const contextKey = hasValidContext ? `${normalizedPartitionId}:${authorityEpoch}` : '';

  const [boundContextKey, setBoundContextKey] = useState(contextKey);
  const [boundCanManage, setBoundCanManage] = useState(canManage);
  const [windowDays, setWindowDays] = useState<InsightsWindowDays>(DEFAULT_HISTORY_WINDOW_DAYS);
  const [selectedMetric, setSelectedMetric] =
    useState<ConnectedHistoryMetricCode>(DEFAULT_HISTORY_METRIC);
  const [loading, setLoading] = useState(hasValidContext);
  const [mutatingOp, setMutatingOp] = useState<'setEnabled' | 'clear' | null>(null);
  const [reportState, setReportState] = useState<ScopedReportState | null>(null);
  const [errorState, setErrorState] = useState<ScopedErrorState | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [tableOpen, setTableOpen] = useState(true);
  const [activeBarIndex, setActiveBarIndex] = useState<number>(-1);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [unconfirmedMutationContextKey, setUnconfirmedMutationContextKey] = useState<string | null>(
    null,
  );

  const uid = useId();
  const titleId = `${uid}-title`;
  const managePanelId = `${uid}-manage-panel`;
  const tableId = `${uid}-table`;
  const modalTitleId = `${uid}-clear-title`;
  const modalDescId = `${uid}-clear-desc`;

  const mountedRef = useRef(true);
  const querySeqRef = useRef(0);
  const requestTokenRef = useRef(0);
  const pendingMutationRef = useRef<number | null>(null);
  const liveContextKeyRef = useRef(contextKey);
  liveContextKeyRef.current = contextKey;
  const liveWindowDaysRef = useRef(windowDays);
  liveWindowDaysRef.current = windowDays;
  const liveCanManageRef = useRef(canManage);
  liveCanManageRef.current = canManage;
  const runRef = useRef(run);
  runRef.current = run;

  const shellRef = useRef<HTMLElement | null>(null);
  const manageEntryRef = useRef<HTMLButtonElement | null>(null);
  const retryBtnRef = useRef<HTMLButtonElement | null>(null);
  const cancelClearBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmClearBtnRef = useRef<HTMLButtonElement | null>(null);
  const barButtonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const pendingFocusManageRef = useRef(false);

  // Synchronous cleanup on partition/epoch switch so previous partition stats or open dialogs never flash.
  if (boundContextKey !== contextKey) {
    setBoundContextKey(contextKey);
    pendingMutationRef.current = null;
    setWindowDays(DEFAULT_HISTORY_WINDOW_DAYS);
    setSelectedMetric(DEFAULT_HISTORY_METRIC);
    setLoading(hasValidContext);
    setMutatingOp(null);
    setReportState(null);
    setErrorState(null);
    setManageOpen(false);
    setConfirmClearOpen(false);
    setActiveBarIndex(-1);
    setLiveAnnouncement('');
    setUnconfirmedMutationContextKey(null);
  }

  // Synchronous cleanup on management revocation (`canManage: true -> false`).
  if (boundCanManage !== canManage) {
    setBoundCanManage(canManage);
    requestTokenRef.current += 1;
    pendingMutationRef.current = null;
    setManageOpen(false);
    setConfirmClearOpen(false);
    setMutatingOp(null);
    setReportState(null);
    setErrorState(null);
    setLiveAnnouncement('');
    setLoading(hasValidContext);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestTokenRef.current += 1;
    };
  }, []);

  // Inert background shell while clear confirmation modal is open.
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    if (confirmClearOpen) {
      shell.setAttribute('inert', '');
      shell.setAttribute('aria-hidden', 'true');
    } else {
      shell.removeAttribute('inert');
      shell.removeAttribute('aria-hidden');
    }
    return () => {
      shell.removeAttribute('inert');
      shell.removeAttribute('aria-hidden');
    };
  }, [confirmClearOpen]);

  // Default focus lands on Cancel when clear confirmation opens; returns to Manage entry (or Retry on error) when closed.
  useEffect(() => {
    if (confirmClearOpen) {
      cancelClearBtnRef.current?.focus();
      return;
    }
    if (pendingFocusManageRef.current) {
      pendingFocusManageRef.current = false;
      (manageEntryRef.current ?? retryBtnRef.current)?.focus();
    }
  }, [confirmClearOpen]);

  const executeRead = useCallback(
    async (
      targetPartitionId: string,
      targetEpoch: number,
      targetWindowDays: InsightsWindowDays,
      afterConflict = false,
    ): Promise<void> => {
      if (!targetPartitionId || !Number.isSafeInteger(targetEpoch) || targetEpoch < 1) {
        return;
      }
      const expectedContextKey = `${targetPartitionId}:${targetEpoch}`;
      const myToken = ++requestTokenRef.current;
      const myQuerySeq = ++querySeqRef.current;

      setLoading(true);
      setLiveAnnouncement('');
      setMutatingOp(null);
      setReportState(null);
      setErrorState(null);

      const command: HistoryCommand = {
        partitionId: targetPartitionId,
        authorityEpoch: targetEpoch,
        querySeq: myQuerySeq,
        windowDays: targetWindowDays,
        op: 'read',
      };

      try {
        const reply = await runRef.current(command);
        if (
          !mountedRef.current ||
          myToken !== requestTokenRef.current ||
          liveContextKeyRef.current !== expectedContextKey ||
          liveWindowDaysRef.current !== targetWindowDays
        ) {
          return;
        }

        if (!reply || !reply.ok) {
          const code = reply && !reply.ok && reply.code ? reply.code : 'UNAVAILABLE';
          setReportState(null);
          setErrorState({
            contextKey: expectedContextKey,
            error: classifyHistoryError(code),
          });
          return;
        }

        const { report } = reply;
        if (!matchesRequest(report, command)) {
          setErrorState({ contextKey: expectedContextKey, error: classifyHistoryError('UNAVAILABLE') });
          return;
        }
        if (afterConflict) setLiveAnnouncement('统计设置版本已变化，已自动同步最新状态。');

        setUnconfirmedMutationContextKey(prev => (prev === expectedContextKey ? null : prev));
        setErrorState(null);
        setReportState({
          contextKey: expectedContextKey,
          windowDays: targetWindowDays,
          report,
        });
      } catch {
        if (
          mountedRef.current &&
          myToken === requestTokenRef.current &&
          liveContextKeyRef.current === expectedContextKey &&
          liveWindowDaysRef.current === targetWindowDays
        ) {
          setReportState(null);
          setErrorState({
            contextKey: expectedContextKey,
            error: classifyHistoryError('UNAVAILABLE'),
          });
        }
      } finally {
        if (
          mountedRef.current &&
          myToken === requestTokenRef.current &&
          liveContextKeyRef.current === expectedContextKey &&
          liveWindowDaysRef.current === targetWindowDays
        ) {
          setLoading(false);
        }
      }
    },
    [],
  );

  // Refresh after a role change, retaining the current window only for the same partition and epoch.
  useEffect(() => {
    requestTokenRef.current += 1;
    if (!hasValidContext) {
      setLoading(false);
      setReportState(null);
      setErrorState(null);
      return;
    }
    void executeRead(normalizedPartitionId, authorityEpoch, liveWindowDaysRef.current);
  }, [hasValidContext, normalizedPartitionId, authorityEpoch, canManage, executeRead]);

  const activeReport =
    reportState &&
    reportState.contextKey === contextKey &&
    reportState.windowDays === windowDays
      ? reportState.report
      : null;

  const activeError =
    errorState && errorState.contextKey === contextKey ? errorState.error : null;

  const selectedMetricMeta = useMemo(
    () => getConnectedMetricMeta(selectedMetric),
    [selectedMetric],
  );

  const selectedTrend = activeReport?.metrics[selectedMetric];

  const projectedItems = useMemo(
    () => projectTrendItems(selectedTrend, selectedMetricMeta),
    [selectedTrend, selectedMetricMeta],
  );

  const metricSummaries = useMemo(
    () =>
      CONNECTED_HISTORY_METRICS.map(meta =>
        summarizeMetricCard(activeReport?.metrics[meta.code], meta),
      ),
    [activeReport],
  );

  // Single-Tab-stop roving index clamped to `[0, projectedItems.length - 1]`, defaulting to last (most recent) bar.
  const resolvedActiveBarIndex = useMemo(() => {
    if (projectedItems.length === 0) {
      return -1;
    }
    if (activeBarIndex >= 0 && activeBarIndex < projectedItems.length) {
      return activeBarIndex;
    }
    return projectedItems.length - 1;
  }, [activeBarIndex, projectedItems.length]);

  const inspectedItem =
    resolvedActiveBarIndex >= 0 ? projectedItems[resolvedActiveBarIndex] ?? null : null;

  const isMutationUnconfirmed =
    unconfirmedMutationContextKey !== null && unconfirmedMutationContextKey === contextKey;

  function handleSelectWindow(nextWindow: InsightsWindowDays) {
    if (!hasValidContext || mutatingOp !== null) return;
    if (nextWindow === windowDays && activeReport) return;
    liveWindowDaysRef.current = nextWindow;
    setWindowDays(nextWindow);
    setActiveBarIndex(-1);
    setConfirmClearOpen(false);
    void executeRead(normalizedPartitionId, authorityEpoch, nextWindow);
  }

  function handleManualRefresh() {
    if (!hasValidContext || mutatingOp !== null) return;
    setConfirmClearOpen(false);
    void executeRead(normalizedPartitionId, authorityEpoch, windowDays);
  }

  function handleSelectMetric(nextCode: ConnectedHistoryMetricCode) {
    setSelectedMetric(nextCode);
    if (!activeReport) return;
    const nextMeta = getConnectedMetricMeta(nextCode);
    const nextSummary = summarizeMetricCard(activeReport.metrics[nextCode], nextMeta);
    const rangeText = resolveWindowRangeText(activeReport);
    setLiveAnnouncement(
      `已切换至${nextMeta.label}，统计范围 ${rangeText}（${formatGranularityLabel(
        activeReport.windowDays,
      )}），累计 ${nextSummary.primaryValueText}（${nextSummary.badgeText}）`,
    );
  }

  function handleBarKeyDown(index: number, event: ReactKeyboardEvent<HTMLButtonElement>) {
    const count = projectedItems.length;
    if (count === 0) return;

    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = Math.min(count - 1, index + 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = Math.max(0, index - 1);
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = count - 1;
    }

    if (nextIndex !== null) {
      event.preventDefault();
      setActiveBarIndex(nextIndex);
      barButtonRefs.current[nextIndex]?.focus();
    }
  }

  async function handleManagement(op: 'setEnabled' | 'clear') {
    // A second click can arrive before React commits the disabled state.
    if (!canManage || !liveCanManageRef.current || !activeReport || pendingMutationRef.current !== null ||
        mutatingOp !== null || isMutationUnconfirmed || (op === 'clear' && !confirmClearOpen)) return;
    const myToken = ++requestTokenRef.current;
    pendingMutationRef.current = myToken;
    const enabled = op === 'clear' ? activeReport.insightsEnabled : !activeReport.insightsEnabled;
    const command: HistoryCommand = {
      partitionId: normalizedPartitionId,
      authorityEpoch,
      querySeq: ++querySeqRef.current,
      windowDays,
      op,
      expectedRev: activeReport.insightsRev,
      ...(op === 'setEnabled' ? { enabled } : {}),
      mutationId: createInsightsMutationId(op === 'clear' ? 'clr' : 'set'),
    };
    const current = () => mountedRef.current && myToken === requestTokenRef.current &&
      liveContextKeyRef.current === contextKey && liveCanManageRef.current;
    setMutatingOp(op);
    setErrorState(null);
    setLiveAnnouncement('');

    try {
      let reply: HistoryReply | null;
      try {
        reply = await runRef.current(command);
      } catch {
        reply = null;
      }
      if (!current()) return;
      if (op === 'clear') {
        pendingFocusManageRef.current = true;
        setConfirmClearOpen(false);
      }
      if (!reply?.ok && (reply?.code === 'REV_CONFLICT' ||
          reply?.code === 'INSIGHTS_REV_CONFLICT' || reply?.code === 'MUTATION_ID_CONFLICT')) {
        // A concurrent change is reconciled by reading once, never by retrying a write.
        await executeRead(normalizedPartitionId, authorityEpoch, windowDays, true);
        return;
      }
      const report = reply?.ok ? reply.report : undefined;
      // A mutation returns its own transaction's snapshot. Changing the switch
      // and clearing both advance exactly one revision; a clear preserves the switch.
      if (!report || !matchesRequest(report, command) ||
          report.insightsRev !== activeReport.insightsRev + 1 ||
          report.insightsEnabled !== enabled || (op === 'clear' && hasAnyRecordedHistory(report))) {
        const code = reply && !reply.ok && reply.code !== 'UNAVAILABLE'
          ? reply.code : 'TIMEOUT_UNCONFIRMED';
        if (code === 'TIMEOUT_UNCONFIRMED') setUnconfirmedMutationContextKey(contextKey);
        setReportState(null);
        setErrorState({ contextKey, error: classifyHistoryError(code) });
        return;
      }

      setUnconfirmedMutationContextKey(null);
      setReportState({ contextKey, windowDays, report });
      if (op === 'clear') {
        setActiveBarIndex(-1);
        setLiveAnnouncement('已清空当前资料库的历史统计，收藏、足迹和媒体不受影响。');
      } else {
        setLiveAnnouncement(enabled
          ? '已开启本机统计，暂停期间的操作不会补记。'
          : '已暂停记录，历史统计仍保留。');
      }
    } finally {
      if (pendingMutationRef.current === myToken) pendingMutationRef.current = null;
      if (current()) setMutatingOp(null);
    }
  }

  function handleOpenClearDialog() {
    if (
      !canManage ||
      !activeReport ||
      mutatingOp !== null ||
      isMutationUnconfirmed
    ) {
      return;
    }
    setManageOpen(false);
    setConfirmClearOpen(true);
  }

  function handleCancelClearDialog() {
    if (mutatingOp === 'clear') return;
    pendingFocusManageRef.current = true;
    setConfirmClearOpen(false);
  }

  function handleModalKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      handleCancelClearDialog();
      return;
    }
    if (event.key === 'Tab') {
      const focusables = [cancelClearBtnRef.current, confirmClearBtnRef.current].filter(
        (el): el is HTMLButtonElement => el !== null && !el.disabled,
      );
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !focusables.includes(active as HTMLButtonElement)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !focusables.includes(active as HTMLButtonElement)) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  const hasHistory = activeReport ? hasAnyRecordedHistory(activeReport) : false;
  const hasPartial = activeReport ? hasPartialCoverageInConnectedMetrics(activeReport) : false;
  const barGridStyle = {
    '--xh-bar-count': Math.max(1, projectedItems.length),
  } as CSSProperties;

  return (
    <div className="xh-insights-history" data-testid="xh-history-dashboard">
      <div
        className="xh-insights-sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="xh-history-live-announcer"
      >
        {liveAnnouncement}
      </div>

      <section
        ref={shellRef}
        className="xh-insights-shell"
        aria-labelledby={titleId}
      >
        <header className="xh-insights-top">
          <div className="xh-insights-heading-wrap">
            <div className="xh-insights-title-row">
              <h2 id={titleId} className="xh-insights-title">
                历史趋势看板
              </h2>
              <span
                className="xh-insights-badge xh-insights-badge-warn"
                data-testid="xh-history-local-badge"
              >
                本机资料库
              </span>
              {activeReport ? (
                <span
                  className={`xh-insights-badge ${
                    activeReport.insightsEnabled
                      ? 'xh-insights-badge-accent'
                      : 'xh-insights-badge-muted'
                  }`}
                  data-testid="xh-history-recording-badge"
                >
                  <span className="xh-insights-dot" aria-hidden="true" />
                  {activeReport.insightsEnabled ? '统计中' : '已暂停记录'}
                </span>
              ) : null}
              {!canManage ? (
                <span
                  className="xh-insights-badge xh-insights-badge-muted"
                  data-testid="xh-history-readonly-badge"
                >
                  仅查看（只读）
                </span>
              ) : null}
            </div>

            <p className="xh-insights-subtitle" data-testid="xh-history-disclosure">
              {canManage
                ? '按天统计使用次数，仅保存在本机。可随时关闭或清空。统计不保存帖子正文或链接。'
                : '按天统计使用次数，仅保存在本机。当前为只读状态，不可修改统计开关或清空历史。'}
            </p>

            {activeReport ? (
              <div className="xh-insights-meta-line" data-testid="xh-history-window-meta">
                <span>{resolveWindowRangeText(activeReport)}</span>
                <span aria-hidden="true">·</span>
                <span>统计时区 {activeReport.insightsTimeZone}</span>
                <span aria-hidden="true">·</span>
                <span>今日数据截至当前</span>
              </div>
            ) : null}
          </div>

          {hasValidContext ? (
            <div className="xh-insights-controls">
              <div
                className="xh-insights-window-group"
                role="group"
                aria-label="历史时间范围"
                data-testid="xh-history-window-filter"
              >
                {HISTORY_WINDOW_OPTIONS.map(option => (
                  <button
                    key={option}
                    type="button"
                    className="xh-insights-window-btn"
                    data-testid={`xh-history-window-${option}`}
                    aria-pressed={windowDays === option}
                    disabled={mutatingOp !== null}
                    onClick={() => handleSelectWindow(option)}
                  >
                    {formatWindowOptionLabel(option)}
                  </button>
                ))}
              </div>

              <button
                type="button"
                className="xh-insights-btn"
                data-testid="xh-history-refresh-btn"
                aria-label="刷新历史统计"
                aria-busy={loading ? 'true' : undefined}
                disabled={loading || mutatingOp !== null}
                onClick={handleManualRefresh}
              >
                刷新
              </button>

              {canManage && activeReport ? (
                <button
                  ref={manageEntryRef}
                  type="button"
                  className="xh-insights-btn"
                  data-testid="xh-history-manage-btn"
                  aria-expanded={manageOpen}
                  aria-controls={managePanelId}
                  disabled={mutatingOp !== null}
                  onClick={() => setManageOpen(open => !open)}
                >
                  管理统计
                </button>
              ) : null}
            </div>
          ) : null}
        </header>

        {canManage && manageOpen && activeReport ? (
          <div
            id={managePanelId}
            className="xh-insights-manage-panel"
            role="region"
            aria-label="管理本资料库使用统计"
            data-testid="xh-history-manage-panel"
          >
            <div className="xh-insights-manage-row">
              <div className="xh-insights-manage-text">
                <span className="xh-insights-manage-label">按天记录本资料库统计</span>
                <p className="xh-insights-manage-desc">
                  关闭后仍可查看或清空已有统计。重新开启后从当天继续记录。
                </p>
              </div>
              <div className="xh-insights-switch-wrap">
                <button
                  type="button"
                  role="switch"
                  aria-label="按天记录本资料库统计"
                  aria-checked={activeReport.insightsEnabled}
                  aria-busy={mutatingOp === 'setEnabled' ? 'true' : undefined}
                  data-testid="xh-history-enabled-switch"
                  className="xh-insights-switch"
                  disabled={mutatingOp !== null}
                  onClick={() => {
                    void handleManagement('setEnabled');
                  }}
                >
                  <span className="xh-insights-switch-thumb" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="xh-insights-manage-row">
              <div className="xh-insights-manage-text">
                <span className="xh-insights-manage-label">清空历史统计</span>
                <p className="xh-insights-manage-desc">
                  仅删除当前资料库的使用统计。收藏、浏览足迹、媒体和统计开关保持不变。
                </p>
              </div>
              <button
                type="button"
                className="xh-insights-btn xh-insights-btn-danger"
                data-testid="xh-history-clear-trigger"
                disabled={mutatingOp !== null || isMutationUnconfirmed}
                onClick={handleOpenClearDialog}
              >
                清空历史统计…
              </button>
            </div>
          </div>
        ) : null}

        {!hasValidContext ? (
          <div
            role="status"
            data-testid="xh-history-select-prompt"
            className="xh-insights-state-box"
          >
            请选择资料库后查看使用洞察。
          </div>
        ) : loading && !activeReport && !activeError ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="xh-history-loading"
            className="xh-insights-state-box"
          >
            正在读取本机历史趋势…
          </div>
        ) : activeError ? (
          <div
            role={activeError.tone === 'danger' ? 'alert' : 'status'}
            aria-live={activeError.tone === 'danger' ? 'assertive' : 'polite'}
            data-testid="xh-history-error"
            data-error-code={activeError.code}
            className={`xh-insights-banner ${
              activeError.tone === 'danger'
                ? 'xh-insights-banner-danger'
                : activeError.tone === 'warn'
                  ? 'xh-insights-banner-warn'
                  : ''
            }`}
          >
            <div className="xh-insights-banner-copy">
              <span className="xh-insights-banner-title">{activeError.title}</span>
              <p className="xh-insights-banner-detail">{activeError.detail}</p>
            </div>
            {activeError.canRetry ? (
              <button
                ref={retryBtnRef}
                type="button"
                className="xh-insights-btn"
                data-testid="xh-history-retry-btn"
                disabled={loading || mutatingOp !== null}
                onClick={handleManualRefresh}
              >
                {activeError.requiresReadRecheck ? '核对最新状态' : '重试'}
              </button>
            ) : null}
          </div>
        ) : activeReport ? (
          <>
            {!activeReport.insightsEnabled ? (
              <div
                role="status"
                data-testid="xh-history-paused-banner"
                className="xh-insights-banner"
              >
                <div className="xh-insights-banner-copy">
                  <span className="xh-insights-banner-title">
                    {hasHistory ? '已暂停记录，历史统计仍保留' : '已暂停记录'}
                  </span>
                  <p className="xh-insights-banner-detail">
                    暂停期间的操作不会补记。{canManage ? '可在「管理统计」开启记录或清空已有统计。' : '当前为只读查看。'}
                  </p>
                </div>
              </div>
            ) : null}

            {hasPartial ? (
              <div
                role="status"
                data-testid="xh-history-partial-banner"
                className="xh-insights-banner xh-insights-banner-warn"
              >
                <div className="xh-insights-banner-copy">
                  <span className="xh-insights-banner-title">
                    仅显示已记录的操作，部分日期缺少数据
                  </span>
                  <p className="xh-insights-banner-detail">
                    当天只统计了部分时段时会标为「部分记录」。没有记录的日期留空。
                  </p>
                </div>
              </div>
            ) : null}

            {!hasHistory ? (
              <div
                role="status"
                data-testid="xh-history-empty-banner"
                className="xh-insights-banner"
              >
                <div className="xh-insights-banner-copy">
                  <span className="xh-insights-banner-title">暂无统计记录</span>
                  <p className="xh-insights-banner-detail">
                    这段时间没有记录。没有数据的日期会留空。
                  </p>
                </div>
              </div>
            ) : null}

            <div
              className="xh-insights-metric-grid"
              role="group"
              aria-label="选择历史趋势指标"
              data-testid="xh-history-metric-cards"
            >
              {metricSummaries.map(summary => {
                const isSelected = selectedMetric === summary.code;
                return (
                  <button
                    key={summary.code}
                    type="button"
                    className="xh-insights-metric-card"
                    data-testid={`xh-history-metric-${summary.code}`}
                    aria-pressed={isSelected}
                    onClick={() => handleSelectMetric(summary.code)}
                  >
                    <div className="xh-insights-metric-card-top">
                      <span className="xh-insights-metric-name">{summary.label}</span>
                      <span
                        className={`xh-insights-badge ${
                          summary.coverage === 'observed'
                            ? 'xh-insights-badge-accent'
                            : summary.coverage === 'partial'
                              ? 'xh-insights-badge-warn'
                              : 'xh-insights-badge-muted'
                        }`}
                      >
                        {summary.badgeText}
                      </span>
                    </div>
                    <div
                      className={`xh-insights-metric-value ${
                        summary.coverage === 'unobserved' ? 'is-unobserved' : ''
                      }`}
                    >
                      {summary.primaryValueText}
                    </div>
                    <span className="xh-insights-metric-foot">{summary.footnoteText}</span>
                  </button>
                );
              })}
            </div>

            <div
              className="xh-insights-trend-section"
              data-testid="xh-history-trend-section"
            >
              <div className="xh-insights-trend-head">
                <div className="xh-insights-trend-title-group">
                  <h3 className="xh-insights-trend-title">
                    {selectedMetricMeta.label}趋势（{selectedMetricMeta.unit}）
                  </h3>
                  <span
                    className="xh-insights-trend-granularity"
                    data-testid="xh-history-granularity"
                  >
                    {formatGranularityLabel(activeReport.windowDays)}
                  </span>
                </div>

                <button
                  type="button"
                  className="xh-insights-btn xh-insights-btn-ghost"
                  data-testid="xh-history-table-toggle"
                  aria-expanded={tableOpen}
                  aria-controls={tableId}
                  onClick={() => setTableOpen(open => !open)}
                >
                  {tableOpen ? '收起数据表' : '查看数据表'}
                </button>
              </div>

              <div className="xh-insights-legend" aria-hidden="true">
                <span className="xh-insights-legend-item">
                  <span className="xh-insights-swatch is-observed" />
                  已记录
                </span>
                <span className="xh-insights-legend-item">
                  <span className="xh-insights-swatch is-zero" />
                  确认 0 值
                </span>
                <span className="xh-insights-legend-item">
                  <span className="xh-insights-swatch is-partial" />
                  部分记录（斜纹）
                </span>
                <span className="xh-insights-legend-item">
                  <span className="xh-insights-swatch is-unobserved" />
                  未覆盖（留空）
                </span>
              </div>

              {projectedItems.length > 0 ? (
                <>
                  <div
                    className={`xh-insights-bars ${
                      projectedItems.length >= 20 ? 'is-dense' : ''
                    }`}
                    style={barGridStyle}
                    role="group"
                    aria-label={`${selectedMetricMeta.label}趋势柱状图，使用左右方向键切换日期，Home 或 End 跳至首尾`}
                    data-testid="xh-history-chart"
                  >
                    {projectedItems.map((item, idx) => {
                      const isActive = idx === resolvedActiveBarIndex;
                      return (
                        <button
                          key={item.key}
                          ref={el => {
                            barButtonRefs.current[idx] = el;
                          }}
                          type="button"
                          className="xh-insights-bar-btn"
                          tabIndex={isActive ? 0 : -1}
                          data-testid={`xh-history-bar-${idx}`}
                          data-bar-state={item.barState}
                          data-coverage={item.coverage}
                          data-active={isActive ? 'true' : 'false'}
                          aria-label={item.ariaLabel}
                          onFocus={() => setActiveBarIndex(idx)}
                          onMouseEnter={() => setActiveBarIndex(idx)}
                          onClick={() => setActiveBarIndex(idx)}
                          onKeyDown={event => handleBarKeyDown(idx, event)}
                        >
                          <span className="xh-insights-bar-track" aria-hidden="true">
                            <span
                              className={`xh-insights-bar-fill is-${item.barState}`}
                              style={
                                item.heightPct !== null && item.heightPct > 0
                                  ? { height: `${item.heightPct}%` }
                                  : undefined
                              }
                            />
                          </span>
                          <span className="xh-insights-bar-tick" aria-hidden="true">
                            {item.showAxisTick ? item.axisLabel : ''}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {inspectedItem ? (
                    <div
                      className="xh-insights-inspector"
                      data-testid="xh-history-inspector"
                    >
                      <div className="xh-insights-inspector-main">
                        <span className="xh-insights-inspector-period">
                          {inspectedItem.periodLabel}
                        </span>
                        <span className="xh-insights-inspector-val">
                          {selectedMetricMeta.label} {inspectedItem.valueText}
                        </span>
                        <span
                          className={`xh-insights-badge ${
                            inspectedItem.coverage === 'observed'
                              ? 'xh-insights-badge-accent'
                              : inspectedItem.coverage === 'partial'
                                ? 'xh-insights-badge-warn'
                                : 'xh-insights-badge-muted'
                          }`}
                        >
                          {inspectedItem.coverageText}
                        </span>
                      </div>
                      <span className="xh-insights-inspector-note">
                        {inspectedItem.detailNote}
                      </span>
                    </div>
                  ) : null}

                  {tableOpen ? (
                    <div
                      id={tableId}
                      className="xh-insights-table-wrap"
                      data-testid="xh-history-table-wrap"
                    >
                      <table
                        className="xh-insights-table"
                        data-testid="xh-history-table"
                      >
                        <caption className="xh-insights-sr-only">
                          {selectedMetricMeta.label}等价历史数据表（
                          {formatGranularityLabel(activeReport.windowDays)}）
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col">
                              {activeReport.windowDays === 90 ? '自然周区间' : '本地日期'}
                            </th>
                            <th scope="col">
                              {selectedMetricMeta.label}（{selectedMetricMeta.unit}）
                            </th>
                            <th scope="col">覆盖状态</th>
                          </tr>
                        </thead>
                        <tbody>
                          {projectedItems.map((item, idx) => (
                            <tr
                              key={item.key}
                              data-testid={`xh-history-row-${idx}`}
                              data-coverage={item.coverage}
                              data-active={
                                idx === resolvedActiveBarIndex ? 'true' : 'false'
                              }
                            >
                              <td>{item.periodLabel}</td>
                              <td>{item.valueText}</td>
                              <td>{item.coverageText}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                </>
              ) : (
                <div
                  role="status"
                  data-testid="xh-history-no-series"
                  className="xh-insights-state-box"
                >
                  暂无统计记录
                </div>
              )}
            </div>

            <footer
              className="xh-insights-scope-foot"
              data-testid="xh-history-unconnected-note"
            >
              <span>
                新增收藏按保存成功计数。已读次数仅统计明确标记为已读的操作，打开帖子不计入。暂未接入
                {UNCONNECTED_CAPABILITY_LABELS.join('、')}。
              </span>
            </footer>
          </>
        ) : null}
      </section>

      {confirmClearOpen && canManage ? (
        <div
          className="xh-insights-modal-backdrop"
          data-testid="xh-history-clear-backdrop"
          onClick={event => {
            if (event.target === event.currentTarget) {
              handleCancelClearDialog();
            }
          }}
        >
          <div
            className="xh-insights-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby={modalTitleId}
            aria-describedby={modalDescId}
            data-testid="xh-history-clear-dialog"
            onKeyDown={handleModalKeyDown}
          >
            <h3 id={modalTitleId} className="xh-insights-modal-title">
              清空当前资料库的历史统计？
            </h3>
            <p id={modalDescId} className="xh-insights-modal-body">
              仅删除当前资料库的使用统计，收藏、足迹和媒体不受影响。清空不会改变当前统计开关，重新开启也不会回填过往记录。
            </p>
            <div className="xh-insights-modal-actions">
              <button
                ref={cancelClearBtnRef}
                type="button"
                className="xh-insights-btn"
                data-testid="xh-history-clear-cancel"
                disabled={mutatingOp === 'clear'}
                onClick={handleCancelClearDialog}
              >
                取消
              </button>
              <button
                ref={confirmClearBtnRef}
                type="button"
                className="xh-insights-btn xh-insights-btn-danger"
                data-testid="xh-history-clear-confirm"
                aria-busy={mutatingOp === 'clear' ? 'true' : undefined}
                disabled={mutatingOp === 'clear'}
                onClick={() => {
                  void handleManagement('clear');
                }}
              >
                确认清空
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
