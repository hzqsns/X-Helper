import { useCallback, useEffect, useRef, useState } from 'react';
import { formatPartitionShortCode } from '@xh/domain';
import type { ForwardMigrationPreview, LibraryReply, LibraryRequest } from '../../messaging/registry';
import { libraryRequest, subscribeLibraryPartitionWatch } from '../runtime/popup';

declare const __XH_TEST__: boolean;

export interface LibraryProps {
  viewer: string;
  sourceTabId?: number;
  mode?: 'bookmarks' | 'pairing';
}

export function Library({ viewer, sourceTabId, mode = 'bookmarks' }: LibraryProps) {
  const [partitions, setPartitions] = useState<LibraryReply['partitions']>([]);
  const [id, select] = useState('');
  const [profileLabel, setLabel] = useState('');
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<LibraryReply>();
  const [migrationPreview, setMigrationPreview] = useState<ForwardMigrationPreview | null>(null);
  const [missingBasePartitionId, setMissingBasePartitionId] = useState<string | null>(null);
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const pause = useRef(false);
  const [moving, setMoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [committedSearch, setCommittedSearch] = useState<{
    viewer: string;
    partitionId: string;
    query: string;
  } | null>(null);
  const [isDocVisible, setIsDocVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );

  const searchSeqRef = useRef(0);
  const manualOpSeqRef = useRef(0);
  const pendingMarkReadRef = useRef<number | null>(null);
  const lastSearchRevisionRef = useRef<number | null>(null);
  const committedSearchRef = useRef(committedSearch);
  committedSearchRef.current = committedSearch;
  const liveViewerRef = useRef(viewer);
  liveViewerRef.current = viewer;
  const liveIdRef = useRef(id);
  liveIdRef.current = id;
  const liveSourceTabIdRef = useRef(sourceTabId);
  liveSourceTabIdRef.current = sourceTabId;
  const isDocVisibleRef = useRef(isDocVisible);
  isDocVisibleRef.current = isDocVisible;
  const autoRefreshInFlightRef = useRef(false);
  const autoRefreshQueuedRef = useRef(false);
  const hiddenWhileWatchingRef = useRef<{ viewer: string; partitionId: string } | null>(null);

  const clearActiveSearchWatch = useCallback(() => {
    searchSeqRef.current += 1;
    lastSearchRevisionRef.current = null;
    autoRefreshQueuedRef.current = false;
    hiddenWhileWatchingRef.current = null;
    committedSearchRef.current = null;
    setCommittedSearch(null);
  }, []);

  const refreshCommittedSearch = useCallback(async () => {
    const active = committedSearchRef.current;
    if (
      mode !== 'bookmarks' ||
      !active ||
      !isDocVisibleRef.current ||
      active.viewer !== liveViewerRef.current ||
      active.partitionId !== liveIdRef.current
    ) {
      return;
    }
    if (autoRefreshInFlightRef.current) {
      autoRefreshQueuedRef.current = true;
      return;
    }
    autoRefreshInFlightRef.current = true;
    const mySearchSeq = ++searchSeqRef.current;
    try {
      const reply = await libraryRequest({
        type: 'library',
        action: 'search',
        viewer: active.viewer,
        partitionId: active.partitionId,
        query: active.query,
        sourceTabId: liveSourceTabIdRef.current,
      });
      if (
        mySearchSeq !== searchSeqRef.current ||
        !isDocVisibleRef.current ||
        liveViewerRef.current !== active.viewer ||
        liveIdRef.current !== active.partitionId ||
        committedSearchRef.current?.query !== active.query
      ) {
        return;
      }
      if (reply.ok) {
        lastSearchRevisionRef.current = reply.partitionRevision ?? null;
        setResult(reply);
        setSelectedPostId(prev =>
          prev && reply.items?.some(i => i.postId === prev) ? prev : (reply.items?.[0]?.postId ?? null),
        );
      }
    } catch {
      /* Preserve existing view on transient background refresh error */
    } finally {
      autoRefreshInFlightRef.current = false;
      if (autoRefreshQueuedRef.current) {
        autoRefreshQueuedRef.current = false;
        void refreshCommittedSearch();
      }
    }
  }, [mode]);

  async function run(
    action: Exclude<LibraryRequest['action'], 'markRead'>,
    explicitPartitionId?: string,
    confirmMigration?: boolean,
  ) {
    const targetId = explicitPartitionId ?? id;
    const opViewer = viewer;
    const opQuery = query;
    const myManualSeq = ++manualOpSeqRef.current;
    const mySearchSeq = action === 'search' ? ++searchSeqRef.current : 0;

    if (action === 'search') {
      lastSearchRevisionRef.current = null;
      autoRefreshQueuedRef.current = false;
      const nextCommitted = targetId
        ? { viewer: opViewer, partitionId: targetId, query: opQuery }
        : null;
      committedSearchRef.current = nextCommitted;
      setCommittedSearch(nextCommitted);
    }

    setBusy(true);
    if (action !== 'list') setResult(undefined);
    try {
      if (action === 'media') {
        setMoving(true);
        pause.current = false;
        do {
          const reply = await libraryRequest({
            type: 'library',
            action,
            viewer: opViewer,
            partitionId: targetId,
            sourceTabId,
          });
          if (liveViewerRef.current !== opViewer) return;
          setResult(reply);
          setPartitions(parts =>
            parts?.map(p =>
              p.partitionId === targetId
                ? { ...p, failedMedia: reply.failedMedia, pendingMedia: reply.pendingMedia }
                : p,
            ),
          );
          if (!reply.ok || !reply.pendingMedia) break;
        } while (!pause.current);
        return;
      }
      const reply = await libraryRequest({
        type: 'library',
        action,
        viewer: opViewer,
        partitionId: targetId || undefined,
        profileLabel,
        query: opQuery,
        ...(confirmMigration !== undefined ? { confirmMigration } : {}),
        sourceTabId,
      });

      if (liveViewerRef.current !== opViewer || liveSourceTabIdRef.current !== sourceTabId ||
          myManualSeq !== manualOpSeqRef.current) {
        return;
      }
      if (targetId && reply.missingRecallBaseCapability) {
        setMissingBasePartitionId(targetId);
      } else if (reply.ok && (action === 'pair' || action === 'grantRecall')) {
        setMissingBasePartitionId(prev => (prev === targetId ? null : prev));
      }
      if (action === 'search') {
        if (mySearchSeq !== searchSeqRef.current || liveIdRef.current !== targetId) {
          return;
        }
        if (reply.ok) {
          lastSearchRevisionRef.current = reply.partitionRevision ?? null;
        } else {
          committedSearchRef.current = null;
          setCommittedSearch(null);
        }
      }
      if (action === 'previewMigrate') {
        if (!reply.ok || !reply.migrationPreview) {
          setMigrationPreview(null);
          setResult(reply);
          return;
        }
        if (reply.migrationPreview.inFlight) {
          setMigrationPreview(null);
          // Already frozen or committing: resume/reconcile directly rather than treating preview dismissal as abort.
          const resumed = await libraryRequest({
            type: 'library',
            action: 'migrate',
            viewer,
            partitionId: targetId || undefined,
            sourceTabId,
          });
          setResult(resumed);
          if (resumed.canCancel !== undefined || resumed.ok) {
            setPartitions(parts =>
              parts?.map(p =>
                p.partitionId === targetId
                  ? {
                      ...p,
                      canCancel: !!resumed.canCancel,
                      ...(resumed.ok
                        ? {
                            failedMedia: resumed.failedMedia,
                            pendingMedia: resumed.pendingMedia,
                            mode: 'SHARED_SQLITE',
                          }
                        : {}),
                    }
                  : p,
              ),
            );
          }
          return;
        }
        setMigrationPreview(reply.migrationPreview);
        setResult(undefined);
        return;
      }
      setMigrationPreview(null);
      setResult(reply);
      if (reply.canCancel !== undefined || (reply.ok && ['reverse', 'migrate'].includes(action))) {
        setPartitions(parts =>
          parts?.map(p => (p.partitionId === targetId ? { ...p, canCancel: !!reply.canCancel } : p)),
        );
      }
      if (reply.partitions) {
        setPartitions(reply.partitions);
        if (reply.createdPartitionId && reply.partitions.some(p => p.partitionId === reply.createdPartitionId)) {
          select(reply.createdPartitionId);
        } else if (reply.partitions.length === 1) {
          select(reply.partitions[0]!.partitionId);
        } else if (!reply.partitions.some(p => p.partitionId === targetId)) {
          select('');
        }
      }
      if (reply.items?.length) {
        setSelectedPostId(reply.items[0]!.postId);
      } else if (action === 'search') {
        setSelectedPostId(null);
      }
      if (reply.ok && action === 'pair') {
        setPartitions(parts =>
          parts?.map(p => (p.partitionId === targetId ? { ...p, paired: true } : p)),
        );
      }
      if (reply.ok && (action === 'migrate' || action === 'reverse')) {
        setPartitions(parts =>
          parts?.map(p =>
            p.partitionId === targetId
              ? {
                  ...p,
                  failedMedia: reply.failedMedia,
                  pendingMedia: reply.pendingMedia,
                  mode: action === 'migrate' ? 'SHARED_SQLITE' : 'EXT_IDB',
                }
              : p,
          ),
        );
      }
    } catch {
      if (myManualSeq === manualOpSeqRef.current && liveViewerRef.current === opViewer &&
          liveSourceTabIdRef.current === sourceTabId && (action !== 'search' || mySearchSeq === searchSeqRef.current)) {
        setResult({ ok: false, message: '连接中断，请刷新页面并核对进度' });
      }
    } finally {
      if (myManualSeq === manualOpSeqRef.current) {
        setBusy(false);
        setMoving(false);
      }
    }
  }

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      const nextVisible = document.visibilityState !== 'hidden';
      isDocVisibleRef.current = nextVisible;
      setIsDocVisible(nextVisible);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    clearActiveSearchWatch();
    setMigrationPreview(null);
    setMissingBasePartitionId(null);
    setPartitions([]);
    select('');
    setResult(undefined);
    setSelectedPostId(null);
    if (viewer) void run('list');
    return () => { manualOpSeqRef.current += 1; };
  }, [viewer, sourceTabId, clearActiveSearchWatch]);

  const allPartitionIds = partitions?.map(p => p.partitionId) ?? [];
  const currentPart = partitions?.find(p => p.partitionId === id);
  const items = result?.items ?? [];
  const activeItem = items.find(i => i.postId === selectedPostId) ?? items[0] ?? null;
  const expectedStatus = activeItem?.bookmarkStatus;
  const canMarkRead = typeof __XH_TEST__ !== 'undefined' && __XH_TEST__ && currentPart?.mode === 'EXT_IDB' &&
    sourceTabId !== undefined && (expectedStatus === 'unread' || expectedStatus === 'archived') &&
    Boolean(activeItem?.saveId && result?.authorityEpoch);

  async function markRead() {
    const search = committedSearchRef.current;
    if (!canMarkRead || busy || pendingMarkReadRef.current === manualOpSeqRef.current ||
        !search || search.partitionId !== id || search.viewer !== viewer ||
        sourceTabId === undefined || !result?.authorityEpoch || !activeItem?.saveId) return;
    const seq = ++manualOpSeqRef.current;
    pendingMarkReadRef.current = seq;
    const current = () => seq === manualOpSeqRef.current && search === committedSearchRef.current &&
      liveIdRef.current === id && liveViewerRef.current === viewer && liveSourceTabIdRef.current === sourceTabId;
    const context = { type: 'library' as const, viewer, sourceTabId, partitionId: id };
    setBusy(true);
    let confirmed = false;
    try {
      const reply = await libraryRequest({
        ...context, action: 'markRead', authorityEpoch: result.authorityEpoch,
        postId: activeItem.postId, saveId: activeItem.saveId, expectedStatus,
      });
      if (!current()) return;
      if (!reply.ok) {
        setResult(reply);
        return;
      }
      confirmed = true;
      // Refresh the submitted query and keep the selected post, even if the user edited the search box.
      const updated = await libraryRequest({ ...context, action: 'search', query: search.query });
      if (current()) setResult(updated);
    } catch {
      if (current()) setResult({ ok: false, message: confirmed
        ? '已标为已读，列表刷新失败，请重新搜索核对'
        : '已读状态待核对，请重新搜索确认' });
    } finally {
      if (pendingMarkReadRef.current === seq) pendingMarkReadRef.current = null;
      if (seq === manualOpSeqRef.current) setBusy(false);
    }
  }

  const shouldWatchSharedPartition =
    mode === 'bookmarks' &&
    Boolean(viewer) &&
    Boolean(id) &&
    currentPart?.mode === 'SHARED_SQLITE' &&
    committedSearch !== null &&
    committedSearch.viewer === viewer &&
    committedSearch.partitionId === id;

  useEffect(() => {
    if (!shouldWatchSharedPartition) {
      hiddenWhileWatchingRef.current = null;
      return;
    }
    if (!isDocVisible) {
      hiddenWhileWatchingRef.current = { viewer, partitionId: id };
      autoRefreshQueuedRef.current = false;
      return;
    }
    const resumedFromHidden =
      hiddenWhileWatchingRef.current?.viewer === viewer &&
      hiddenWhileWatchingRef.current?.partitionId === id;
    hiddenWhileWatchingRef.current = null;

    const disconnect = subscribeLibraryPartitionWatch(
      { viewer, partitionId: id, sourceTabId },
      event => {
        if (event.partitionId !== id) return;
        if (event.type === 'library.watchReady') {
          if (
            lastSearchRevisionRef.current !== null &&
            event.revision !== lastSearchRevisionRef.current
          ) {
            void refreshCommittedSearch();
          }
          return;
        }
        if (event.type === 'library.partitionInvalidated') {
          void refreshCommittedSearch();
        }
      },
    );

    if (resumedFromHidden) {
      void refreshCommittedSearch();
    }

    return () => {
      disconnect();
    };
  }, [shouldWatchSharedPartition, isDocVisible, viewer, id, sourceTabId, refreshCommittedSearch]);

  if (mode === 'pairing') {
    return (
      <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="xh-ext-row-group">
          <div className="xh-ext-setting-row">
            <div>
              <div style={{ fontWeight: 500 }}>当前账号资料库</div>
              <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                账号改名或被重新注册时，可新建独立资料库避免混入旧内容。
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <select
                aria-label="资料库选择"
                className="xh-ext-select"
                style={{ width: 250 }}
                value={id}
                disabled={busy}
                onChange={e => {
                  select(e.target.value);
                  setMigrationPreview(null);
                  setResult(undefined);
                }}
              >
                <option value="">选择账号资料库…</option>
                {partitions?.map(p => (
                  <option key={p.partitionId} value={p.partitionId}>
                    @{p.displayHandle} · {p.mode === 'EXT_IDB' ? '本地存储' : '已连接桌面'} · 尾号{' '}
                    {formatPartitionShortCode(p.partitionId, allPartitionIds)}
                  </option>
                ))}
              </select>
              <button type="button" className="xh-ext-btn" disabled={busy} onClick={() => void run('create')}>
                新建资料库
              </button>
            </div>
          </div>

          {id && (
            <>
              <div className="xh-ext-setting-row">
                <div>
                  <div style={{ fontWeight: 500 }}>连接桌面端</div>
                  <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                    输入当前浏览器名称并发送连接请求。新连接将在桌面弹窗列清并确认基础权限（发送桌面参考卡、读取与检索、保存收藏、同步模块开关设置、导入与清理资料）；不会自动提升旧配对权限，「那年今日」回顾管理范围默认不开启，需另行单独确认。
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="xh-ext-input"
                    style={{ width: 170 }}
                    aria-label="浏览器配置名称"
                    placeholder="例如：日常 Chrome"
                    value={profileLabel}
                    maxLength={64}
                    disabled={busy}
                    onChange={e => setLabel(e.target.value)}
                  />
                  <button
                    type="button"
                    className="xh-ext-btn"
                    disabled={busy || !profileLabel.trim()}
                    onClick={() => void run('pair')}
                  >
                    连接桌面
                  </button>
                </div>
              </div>

              {(currentPart?.paired ||
                currentPart?.mode === 'SHARED_SQLITE' ||
                result?.requiresRecallGrant ||
                missingBasePartitionId === id) && (
                <div className="xh-ext-setting-row">
                  <div>
                    <div style={{ fontWeight: 500 }}>那年今日 · 回顾管理授权</div>
                    <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                      迁移含「那年今日」设置或隐藏记录的资料库前，或在共享模式下修改回顾设置前，需在桌面端单独确认回顾管理子范围（旧配对若缺少设置管理基础权限，请在桌面配对管理中检查权限）。
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    {missingBasePartitionId === id ? (
                      <span
                        role="status"
                        data-testid="xh-pairing-missing-base-permission"
                        style={{
                          fontSize: 12.5,
                          fontWeight: 500,
                          color: 'var(--xh-danger, #b42318)',
                        }}
                      >
                        请在桌面配对管理中检查权限
                      </span>
                    ) : (
                      <button
                        type="button"
                        data-testid="xh-pairing-grant-recall"
                        className={`xh-ext-btn ${result?.requiresRecallGrant ? 'xh-ext-btn-primary' : ''}`}
                        disabled={busy}
                        onClick={() => void run('grantRecall')}
                      >
                        申请管理回顾
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="xh-ext-setting-row">
                <div>
                  <div style={{ fontWeight: 500 }}>同步存储位置</div>
                  <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                    切换到桌面共享后，关闭浏览器也能用快捷键搜索收藏；彻底退出桌面应用期间将暂停新增网页收藏。
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {currentPart?.mode === 'EXT_IDB' ? (
                    <button
                      type="button"
                      className="xh-ext-btn xh-ext-btn-primary"
                      disabled={busy}
                      onClick={() => void run(currentPart.canCancel ? 'migrate' : 'previewMigrate')}
                    >
                      {currentPart.canCancel ? '继续切换到桌面共享' : '切换到桌面共享'}
                    </button>
                  ) : (
                    <button type="button" className="xh-ext-btn" disabled={busy} onClick={() => void run('reverse')}>
                      导回浏览器本地存储
                    </button>
                  )}
                  {currentPart?.canCancel && (
                    <button
                      type="button"
                      className="xh-ext-btn"
                      disabled={busy}
                      onClick={() => void run('cancelMigration')}
                    >
                      取消本次切换
                    </button>
                  )}
                  <button type="button" className="xh-ext-btn" disabled={busy} onClick={() => void run('media')}>
                    同步离线图片
                  </button>
                  <button type="button" className="xh-ext-btn" disabled={busy} onClick={() => void run('reconcile')}>
                    核对保存状态
                  </button>
                </div>
              </div>

              {migrationPreview && migrationPreview.partitionId === id && currentPart?.mode === 'EXT_IDB' && (
                <div
                  role="region"
                  aria-label="首次切换到桌面共享确认"
                  style={{
                    padding: '12px 14px',
                    borderTop: '1px solid var(--xh-border)',
                    background: 'var(--xh-surface-subtle)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    fontSize: 12.5,
                    lineHeight: 1.55,
                  }}
                >
                  <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--xh-text-primary)' }}>
                    请确认桌面可见范围与存储切换规则
                  </div>
                  <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--xh-text-secondary)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <li>
                      目标资料库：<b>@{migrationPreview.displayHandle}</b> · 尾号{' '}
                      <b>{formatPartitionShortCode(migrationPreview.partitionId, allPartitionIds)}</b> → 本机桌面共享资料库
                    </li>
                    <li>
                      共享收藏与时间轴：收藏 <b>{migrationPreview.bookmarkCount}</b> 条、个人时间轴{' '}
                      <b>{migrationPreview.timelineCount}</b> 条将由浏览器与桌面共同读写。
                    </li>
                    <li>
                      {migrationPreview.footprintState === 'off' ? (
                        <>
                          浏览足迹：当前已关闭（<b>0</b> 条有效足迹移入，7 天到期规则保持不变）；切换确认后将清除扩展内的旧足迹副本。
                        </>
                      ) : migrationPreview.validFootprintCount === 0 ? (
                        <>
                          浏览足迹：当前{migrationPreview.footprintState === 'paused' ? '已暂停' : '已开启'}，暂无未过期的有效记录（<b>0</b> 条移入，7 天自动到期）；切换确认后将清除扩展内的旧足迹副本。
                        </>
                      ) : (
                        <>
                          浏览足迹：当前{migrationPreview.footprintState === 'paused' ? '已暂停但未过期' : '已开启'}的有效浏览足迹{' '}
                          <b>{migrationPreview.validFootprintCount}</b> 条（7 天自动到期）将移入桌面可见范围，并在切换确认后立即清除旧扩展足迹副本。
                        </>
                      )}
                    </li>
                    <li>
                      离线图片与桌面退出限制：已归档图片（<b>{migrationPreview.archivedMediaCount}</b> 项）将在文字切换后分片同步；彻底退出桌面应用期间将暂停新增网页共享收藏与足迹。
                    </li>
                  </ul>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                    <button
                      type="button"
                      className="xh-ext-btn"
                      disabled={busy}
                      onClick={() => setMigrationPreview(null)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="xh-ext-btn xh-ext-btn-primary"
                      disabled={busy}
                      onClick={() => void run('migrate', migrationPreview.partitionId, true)}
                    >
                      确认切换到桌面共享
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {moving && (
          <div>
            <button type="button" className="xh-ext-btn" onClick={() => { pause.current = true; }}>
              暂停图片同步
            </button>
          </div>
        )}
        {(currentPart?.pendingMedia ?? 0) > 0 && (
          <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)' }}>
            待同步图片 {currentPart?.pendingMedia} 项
          </div>
        )}
        {!!currentPart?.failedMedia?.length && (
          <div className="xh-ext-alert">
            部分图片尚未完成同步（帖子 {currentPart.failedMedia.join('、')}），可点击「同步离线图片」继续重试。
          </div>
        )}
        {(busy || result?.message) && (
          <output style={{ fontSize: 12.5, color: 'var(--xh-text-secondary)' }}>
            {busy && !moving ? '正在处理，请在桌面端查看确认提示…' : result?.message}
          </output>
        )}
      </section>
    );
  }

  return (
    <div className="xh-ext-wb-split">
      <section className="xh-ext-wb-listcol">
        <div style={{ padding: '14px 14px 12px', borderBottom: '1px solid var(--xh-border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <h2 style={{ fontSize: 15, fontWeight: 600, margin: 0 }}>我的收藏</h2>
            {id && (
              <button
                type="button"
                className="xh-ext-btn xh-ext-btn-sm"
                disabled={busy}
                onClick={() => void run('save')}
              >
                保存当前原帖
              </button>
            )}
          </div>

          <div style={{ display: 'flex', gap: 6 }}>
            <select
              aria-label="资料库选择"
              className="xh-ext-select"
              value={id}
              disabled={busy}
              onChange={e => {
                clearActiveSearchWatch();
                select(e.target.value);
                setResult(undefined);
                setSelectedPostId(null);
              }}
            >
              <option value="">选择账号资料库…</option>
              {partitions?.map(p => (
                <option key={p.partitionId} value={p.partitionId}>
                  @{p.displayHandle} · {p.mode === 'EXT_IDB' ? '本地存储' : '已同步'} · 尾号{' '}
                  {formatPartitionShortCode(p.partitionId, allPartitionIds)}
                </option>
              ))}
            </select>
            {!partitions?.length && (
              <button type="button" className="xh-ext-btn" disabled={busy} onClick={() => void run('create')}>
                初始化
              </button>
            )}
          </div>

          {id && (
            <form
              style={{ display: 'flex', gap: 6 }}
              onSubmit={e => {
                e.preventDefault();
                void run('search');
              }}
            >
              <input
                className="xh-ext-input"
                maxLength={1024}
                aria-label="搜索本地收藏"
                placeholder="搜索帖子、作者或网址…"
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
              <button type="submit" className="xh-ext-btn" disabled={busy}>
                搜索
              </button>
            </form>
          )}
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '8px' }}>
          {items.length === 0 ? (
            <div role={result?.ok === false ? 'alert' : undefined} style={{ padding: '32px 14px', textAlign: 'center', fontSize: 12.5, color: 'var(--xh-text-muted)' }}>
              {result?.message || (id ? '输入关键词或直接点击「搜索」浏览已保存帖子' : '请先选择或初始化当前账号资料库')}
            </div>
          ) : (
            items.map(item => (
              <button
                key={item.postId}
                type="button"
                className="xh-ext-flat-item"
                aria-selected={item.postId === activeItem?.postId}
                onClick={() => setSelectedPostId(item.postId)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', fontSize: 12, color: 'var(--xh-text-muted)' }}>
                  <span style={{ fontWeight: 600, color: 'var(--xh-text-primary)' }}>
                    {item.authorHandle ? `@${item.authorHandle}` : `帖子 #${item.postId}`}
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    {item.bookmarkStatus === 'unread' && <span className="xh-status-dot" />}
                    <span>
                      {item.publishedDate ||
                        (item.bookmarkStatus === 'read'
                          ? '已读'
                          : item.bookmarkStatus === 'archived'
                            ? '已归档'
                            : item.bookmarkStatus === 'unread'
                              ? '未读'
                              : '记录')}
                    </span>
                  </span>
                </div>
                <div style={{ fontSize: 13, color: 'var(--xh-text-secondary)', lineHeight: 1.48, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                  {item.text}
                </div>
              </button>
            ))
          )}
        </div>
      </section>

      <section style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {activeItem ? (
          <>
            <div style={{ height: 48, padding: '0 20px', borderBottom: '1px solid var(--xh-border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12.5, color: 'var(--xh-text-muted)' }}>
                {activeItem.bookmarkStatus === 'read'
                  ? '已读收藏'
                  : activeItem.bookmarkStatus === 'archived'
                    ? '已归档收藏'
                    : activeItem.bookmarkStatus === 'unread'
                      ? '未读收藏'
                      : '本地记录'}
              </span>
              {canMarkRead && (
                <button type="button" className="xh-ext-btn xh-ext-btn-sm" data-testid="xh-library-mark-read"
                  disabled={busy} onClick={() => void markRead()}>
                  标为已读
                </button>
              )}
              {activeItem.postUrl && (
                <a
                  href={activeItem.postUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="xh-ext-link-btn"
                  style={{ textDecoration: 'none' }}
                >
                  打开原帖 ↗
                </a>
              )}
            </div>
            <div style={{ flex: 1, padding: '22px 24px', fontSize: 14.5, lineHeight: 1.72, whiteSpace: 'pre-wrap' }}>
              <div style={{ marginBottom: 14, fontSize: 13, color: 'var(--xh-text-muted)' }}>
                <strong style={{ color: 'var(--xh-text-primary)' }}>
                  {activeItem.authorHandle ? `@${activeItem.authorHandle}` : ''}
                </strong>
                {activeItem.publishedDate ? ` · ${activeItem.publishedDate}` : ''}
              </div>
              {activeItem.text}
            </div>
            <footer style={{ height: 42, padding: '0 20px', borderTop: '1px solid var(--xh-border)', background: 'var(--xh-sidebar)', display: 'flex', alignItems: 'center', fontSize: 12, color: 'var(--xh-text-muted)' }}>
              {activeItem.bookmarkStatus ? '已保存到本机' : '本地记录'}
            </footer>
          </>
        ) : (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--xh-text-muted)', fontSize: 13 }}>
            从左侧选择一条收藏阅读全文
          </div>
        )}
      </section>
    </div>
  );
}
