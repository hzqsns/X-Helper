import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatPartitionShortCode } from '@xh/domain';
import type { BookmarkEdit, ForwardMigrationPreview, LibraryReply, LibraryRequest, ReadingAction } from '../../messaging/registry';
import { libraryRequest, subscribeLibraryPartitionWatch } from '../runtime/popup';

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
  const detailRef = useRef<HTMLElement>(null);
  const pause = useRef(false);
  const [moving, setMoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshStatus, setRefreshStatus] = useState<'idle' | 'checking' | 'failed' | 'offline'>('idle');
  const [committedSearch, setCommittedSearch] = useState<{
    viewer: string;
    partitionId: string;
    sourceTabId?: number;
    query: string;
  } | null>(null);
  const [isDocVisible, setIsDocVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );

  const searchSeqRef = useRef(0);
  const manualOpSeqRef = useRef(0);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [confirmBinding, setConfirmBinding] = useState(false);
  const pendingChangeRef = useRef<number | null>(null);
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
  const autoRefreshInFlightRef = useRef<number | null>(null);
  const autoRefreshQueuedRef = useRef(false);

  const clearActiveSearchWatch = useCallback(() => {
    searchSeqRef.current += 1;
    lastSearchRevisionRef.current = null;
    autoRefreshQueuedRef.current = false;
    setRefreshStatus('idle');
    committedSearchRef.current = null;
    setCommittedSearch(null);
  }, []);

  const rejectSearch = useCallback((reply: LibraryReply) => {
    clearActiveSearchWatch();
    if (reply.code === 'STALE_CONTEXT') {
      setQuery('');
      select('');
      setPartitions(parts => parts?.filter(p => !p.verified));
      setConfirmBinding(false);
      setConfirmDelete(null);
      setSelectedPostId(null);
    }
    setResult(reply);
  }, [clearActiveSearchWatch]);

  const refreshCommittedSearch = useCallback(async () => {
    const active = committedSearchRef.current;
    if (
      mode !== 'bookmarks' ||
      !active ||
      !isDocVisibleRef.current ||
      active.viewer !== liveViewerRef.current ||
      active.sourceTabId !== liveSourceTabIdRef.current ||
      active.partitionId !== liveIdRef.current
    ) {
      return;
    }
    if (autoRefreshInFlightRef.current === searchSeqRef.current || pendingChangeRef.current === manualOpSeqRef.current) {
      autoRefreshQueuedRef.current = true;
      return;
    }
    const mySearchSeq = ++searchSeqRef.current;
    autoRefreshInFlightRef.current = mySearchSeq;
    const current = () => mySearchSeq === searchSeqRef.current && isDocVisibleRef.current &&
      committedSearchRef.current === active && liveViewerRef.current === active.viewer &&
      liveSourceTabIdRef.current === active.sourceTabId && liveIdRef.current === active.partitionId;
    try {
      const reply = await libraryRequest({
        type: 'library',
        action: 'search',
        viewer: active.viewer,
        partitionId: active.partitionId,
        query: active.query,
        sourceTabId: active.sourceTabId,
      });
      if (!current()) return;
      if (!reply.ok) {
        // The worker rechecks the owner even when Core is temporarily offline.
        if (reply.code === 'CORE_UNAVAILABLE') {
          setRefreshStatus('offline');
          setResult(previous => previous?.ok ? previous : reply);
        } else rejectSearch(reply);
        return;
      }
      setRefreshStatus('idle');
      lastSearchRevisionRef.current = reply.partitionRevision ?? null;
      setSelectedPostId(prev =>
        prev && (reply.items?.some(i => i.postId === prev) || reply.dailyDigest?.some(i => i.postId === prev))
          ? prev : (reply.items?.[0]?.postId ?? null),
      );
      setResult(reply);
    } catch {
      // A transport failure is not proof of identity. Keep the previous view masked on return.
      if (current()) setRefreshStatus(status => status === 'checking' ? 'failed' : status);
    } finally {
      if (autoRefreshInFlightRef.current === mySearchSeq) {
        autoRefreshInFlightRef.current = null;
        if (autoRefreshQueuedRef.current) {
          autoRefreshQueuedRef.current = false;
          void refreshCommittedSearch();
        }
      }
    }
  }, [mode, rejectSearch]);

  async function run(
    action: Exclude<LibraryRequest['action'], ReadingAction>,
    explicitPartitionId?: string,
    confirmMigration?: boolean,
  ) {
    const targetId = explicitPartitionId ?? id;
    const opViewer = viewer;
    const opQuery = query;
    const myManualSeq = ++manualOpSeqRef.current;

    setConfirmDelete(null);
    if (action === 'search') {
      searchSeqRef.current += 1;
      setRefreshStatus('idle');
      lastSearchRevisionRef.current = null;
      autoRefreshQueuedRef.current = false;
      const nextCommitted = targetId
        ? { viewer: opViewer, partitionId: targetId, sourceTabId, query: opQuery }
        : null;
      committedSearchRef.current = nextCommitted;
      setCommittedSearch(nextCommitted);
    } else if (action === 'save') {
      clearActiveSearchWatch();
    }
    const mySearchSeq = searchSeqRef.current;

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
      if (reply.restoreTarget && mySearchSeq !== searchSeqRef.current) {
        setResult({ ok: false, message: '请核对当前账号和原帖，再次点击「保存当前原帖」' });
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
        if (!reply.ok) return rejectSearch(reply);
        lastSearchRevisionRef.current = reply.partitionRevision ?? null;
      } else if (mode === 'bookmarks' && reply.code === 'STALE_CONTEXT') {
        return rejectSearch(reply);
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
        } else if (reply.partitions.length === 1 && !reply.requiresExplicitSelection) {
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

  // Discard the previous account's search, including any draft, before the next paint.
  useLayoutEffect(() => {
    clearActiveSearchWatch();
    setMigrationPreview(null);
    setMissingBasePartitionId(null);
    setPartitions([]);
    select('');
    setQuery('');
    setResult(undefined);
    setSelectedPostId(null);
    setConfirmBinding(false);
    if (viewer) void run('list');
    return () => {
      manualOpSeqRef.current += 1;
      searchSeqRef.current += 1;
      autoRefreshQueuedRef.current = false;
    };
  }, [viewer, sourceTabId, mode, clearActiveSearchWatch]);

  const allPartitionIds = partitions?.map(p => p.partitionId) ?? [];
  const currentPart = partitions?.find(p => p.partitionId === id);
  const activeSearch = mode === 'bookmarks' && currentPart?.displayHandle === viewer &&
    committedSearch?.viewer === viewer && committedSearch.sourceTabId === sourceTabId &&
    committedSearch.partitionId === id ? committedSearch : null;

  useEffect(() => {
    if (mode !== 'bookmarks') return;
    const recheck = () => {
      setConfirmDelete(null);
      setConfirmBinding(false);
      if (!currentPart?.verified) return;
      // A tab and handle can both stay the same across an X account change.
      searchSeqRef.current += 1;
      if (!committedSearchRef.current) {
        setQuery('');
        setResult(prev => prev?.restoreTarget ? undefined : prev);
        return;
      }
      autoRefreshQueuedRef.current = false;
      setRefreshStatus('checking');
      if (isDocVisibleRef.current) void refreshCommittedSearch();
    };
    const onVisibilityChange = () => {
      const visible = document.visibilityState !== 'hidden';
      isDocVisibleRef.current = visible;
      setIsDocVisible(visible);
      recheck();
      if (visible && !currentPart?.verified && currentPart?.mode === 'SHARED_SQLITE') {
        void refreshCommittedSearch();
      }
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [currentPart, mode, refreshCommittedSearch]);

  const masked = refreshStatus === 'checking' || refreshStatus === 'failed';
  const items = !masked && activeSearch && result?.ok ? result.items ?? [] : [];
  const dailyDigest = !masked && activeSearch && !activeSearch.query.trim() && currentPart?.verified &&
    sourceTabId !== undefined && result?.ok && result.authorityEpoch
    ? result.dailyDigest?.filter(item => item.bookmarkStatus === 'unread' && !item.read && item.saveId).slice(0, 3) ?? []
    : [];
  // The unread queue can include posts outside the first page of results.
  const activeItem = items.find(i => i.postId === selectedPostId) ??
    dailyDigest.find(i => i.postId === selectedPostId) ?? items[0] ?? null;
  const expectedStatus = activeItem?.bookmarkStatus;
  const canEdit = sourceTabId !== undefined && Boolean(expectedStatus && activeItem?.saveId && result?.authorityEpoch);
  const shared = currentPart?.mode === 'SHARED_SQLITE';
  const canDelete = canEdit && (currentPart?.mode === 'EXT_IDB' || (shared && currentPart.verified));
  const restoreTarget = !masked && currentPart?.verified && result?.ok === false ? result.restoreTarget : undefined;
  const selection = [id, currentPart?.mode, result?.authorityEpoch, activeItem?.postId, activeItem?.saveId, expectedStatus].join(':');
  useEffect(() => { setConfirmDelete(null); }, [selection]);

  function openPost(postId: string) {
    setConfirmDelete(null);
    setSelectedPostId(postId);
    if (window.matchMedia('(max-width: 820px)').matches) {
      detailRef.current?.focus({ preventScroll: true });
      detailRef.current?.scrollIntoView({ block: 'start' });
    }
  }

  async function createOrRestore(action: 'createVerified' | 'restoreBookmark') {
    if (busy || sourceTabId === undefined || pendingChangeRef.current === manualOpSeqRef.current) return;
    const target = restoreTarget;
    const seq = ++manualOpSeqRef.current;
    pendingChangeRef.current = seq;
    const current = () => seq === manualOpSeqRef.current && liveIdRef.current === id &&
      liveViewerRef.current === viewer && liveSourceTabIdRef.current === sourceTabId;
    clearActiveSearchWatch();
    setConfirmBinding(false);
    setBusy(true);
    setResult(undefined);
    try {
      const context = { type: 'library' as const, viewer, sourceTabId };
      const reply = action === 'createVerified'
        ? await libraryRequest({ ...context, action })
        : target && id ? await libraryRequest({ ...context, action, partitionId: id, ...target }) : undefined;
      if (!current() || !reply) return;
      if (reply.code === 'STALE_CONTEXT') return rejectSearch(reply);
      if (reply.ok && reply.createdPartitionId && reply.partitions) {
        setPartitions(reply.partitions);
        select(reply.partitions.some(p => p.partitionId === reply.createdPartitionId) ? reply.createdPartitionId : '');
        setQuery('');
      }
      setResult(reply);
      setSelectedPostId(null);
    } catch {
      if (current()) setResult({ ok: false, message: '结果待核对，请重新打开工作台' });
    } finally {
      if (pendingChangeRef.current === seq) pendingChangeRef.current = null;
      if (seq === manualOpSeqRef.current) setBusy(false);
    }
  }

  async function changeBookmark(action: BookmarkEdit) {
    const search = committedSearchRef.current;
    if (!canEdit || !expectedStatus || (action === 'deleteBookmark' && (!canDelete || confirmDelete !== selection)) ||
        busy || pendingChangeRef.current === manualOpSeqRef.current ||
        !search || search.partitionId !== id || search.viewer !== viewer ||
        sourceTabId === undefined || !result?.authorityEpoch || !activeItem?.saveId) return;
    const seq = ++manualOpSeqRef.current;
    pendingChangeRef.current = seq;
    // A watch reply started before this edit must not bring the unread item back.
    searchSeqRef.current += 1;
    const current = () => seq === manualOpSeqRef.current && search === committedSearchRef.current &&
      liveIdRef.current === id && liveViewerRef.current === viewer && liveSourceTabIdRef.current === sourceTabId;
    const context = { type: 'library' as const, viewer, sourceTabId, partitionId: id };
    setBusy(true);
    setConfirmDelete(null);
    let confirmed = false;
    try {
      const reply = await libraryRequest({
        ...context, action, authorityEpoch: result.authorityEpoch,
        postId: activeItem.postId, saveId: activeItem.saveId, expectedStatus,
      });
      if (!current()) return;
      if (!reply.ok) return rejectSearch(reply);
      confirmed = true;
      // Refresh the submitted query and keep the selected post, even if the user edited the search box.
      autoRefreshQueuedRef.current = false;
      const refreshSeq = ++searchSeqRef.current;
      const updated = await libraryRequest({ ...context, action: 'search', query: search.query });
      if (!current() || refreshSeq !== searchSeqRef.current) return;
      if (!updated.ok) return rejectSearch(updated);
      lastSearchRevisionRef.current = updated.partitionRevision ?? null;
      if (isDocVisibleRef.current) setRefreshStatus('idle');
      setResult(updated);
    } catch {
      if (!current()) return;
      clearActiveSearchWatch();
      setResult({ ok: false, message: confirmed
        ? '操作已完成，列表刷新失败，请重新搜索核对'
        : action === 'markRead' ? '已读状态待核对，请重新搜索确认' : '收藏状态待核对，请重新搜索确认' });
    } finally {
      if (pendingChangeRef.current === seq) pendingChangeRef.current = null;
      if (seq === manualOpSeqRef.current) {
        setBusy(false);
        if (autoRefreshQueuedRef.current) {
          autoRefreshQueuedRef.current = false;
          void refreshCommittedSearch();
        }
      }
    }
  }

  const shouldWatchSharedPartition = activeSearch !== null && shared;

  useEffect(() => {
    if (!shouldWatchSharedPartition || !isDocVisible) return;
    return subscribeLibraryPartitionWatch(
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
  }, [shouldWatchSharedPartition, isDocVisible, viewer, id, sourceTabId, refreshCommittedSearch]);

  if (mode === 'pairing') {
    const hasPendingMedia = Boolean(currentPart?.pendingMedia || currentPart?.failedMedia?.length);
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
                  setConfirmBinding(false);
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
                    disabled={busy || !profileLabel.trim() || hasPendingMedia}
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
                      disabled={busy || hasPendingMedia}
                      onClick={() => void run(currentPart.canCancel ? 'migrate' : 'previewMigrate')}
                    >
                      {currentPart.canCancel ? '继续切换到桌面共享' : '切换到桌面共享'}
                    </button>
                  ) : (
                    <button type="button" className="xh-ext-btn" disabled={busy || hasPendingMedia} onClick={() => void run('reverse')}>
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
                    <li>本机使用历史不会传到桌面。成功切换到桌面共享后将清除本机使用历史，回迁后默认暂停统计。</li>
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
        {hasPendingMedia && (
          <p role="status">请先完成归档媒体同步，再更换配对或切换存储。原配对已撤销时，请保留原始副本。</p>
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
      <section className="xh-ext-wb-listcol" style={{ maxHeight: 'max(420px, 100dvh)' }}>
        <div style={{ padding: '14px 14px 12px', borderBottom: '1px solid var(--xh-border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <h2 style={{ fontSize: 15, fontWeight: 600, margin: 0 }}>我的收藏</h2>
            {id && (
              <button
                type="button"
                className="xh-ext-btn xh-ext-btn-sm"
                disabled={busy || masked}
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
              style={{ minWidth: 0 }}
              value={id}
              disabled={busy}
              onChange={e => {
                clearActiveSearchWatch();
                setConfirmBinding(false);
                setConfirmDelete(null);
                select(e.target.value);
                setQuery('');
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
            {!partitions?.length && !result?.requiresExplicitSelection && (
              <button type="button" className="xh-ext-btn" disabled={busy} onClick={() => void run('create')}>
                初始化
              </button>
            )}
          </div>

          {sourceTabId !== undefined && !currentPart?.verified && (
            <div style={{ fontSize: 12, lineHeight: 1.6, color: 'var(--xh-text-muted)' }}>
              {confirmBinding ? (
                <>
                  <p>使用当前 X 页的稳定账号标识为 @{viewer} 核实资料库。账号改名或已导入同一账号的档案时会重新关联原资料库，不会合并其他资料库。新建资料库的使用历史默认暂停。</p>
                  <button type="button" className="xh-ext-btn xh-ext-btn-sm" disabled={busy}
                    onClick={() => void createOrRestore('createVerified')}>确认新建</button>{' '}
                  <button type="button" className="xh-ext-btn xh-ext-btn-sm" onClick={() => setConfirmBinding(false)}>取消</button>
                </>
              ) : <button type="button" className="xh-ext-link-btn" disabled={busy}
                onClick={() => setConfirmBinding(true)}>新建已核实的本机资料库</button>}
            </div>
          )}
          {restoreTarget && (
            <>
              {shared && <span style={{ fontSize: 12.5 }}>重新保存后，浏览器和桌面端都能看到此收藏。</span>}
              <button type="button" className="xh-ext-btn" disabled={busy}
                onClick={() => void createOrRestore('restoreBookmark')}>重新保存到本机</button>
            </>
          )}
          {id && (
            <form
              style={{ display: 'flex', gap: 6 }}
              onSubmit={e => {
                e.preventDefault();
                if (!busy && !masked) void run('search');
              }}
            >
              <input
                className="xh-ext-input"
                style={{ minWidth: 0 }}
                maxLength={1024}
                aria-label="搜索本地收藏"
                placeholder="搜索帖子、作者或网址…"
                disabled={masked}
                value={masked ? '' : query}
                onChange={e => setQuery(e.target.value)}
              />
              <button type="submit" className="xh-ext-btn" disabled={busy || masked}>
                搜索
              </button>
            </form>
          )}
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '8px' }}>
          {refreshStatus === 'offline' && result?.ok && (
            <p role="status" style={{ paddingInline: 8, fontSize: 12.5, color: 'var(--xh-text-muted)' }}>
              桌面服务暂时不可用，当前显示上次搜索结果。
            </p>
          )}
          {dailyDigest.length > 0 && (
            <details data-testid="xh-library-daily-digest"
              style={{ marginBottom: 8, padding: '4px 6px', borderRadius: 8, background: 'var(--xh-surface-tint)' }}>
              <summary style={{ cursor: 'pointer', padding: '5px 6px', fontSize: 13, fontWeight: 500 }}>
                每日回顾 <span style={{ color: 'var(--xh-text-muted)', fontSize: 12 }}>· {dailyDigest.length} 条未读</span>
              </summary>
              {dailyDigest.map(item => (
                <button key={item.saveId} type="button" className="xh-ext-link-btn" disabled={busy}
                  aria-current={item.postId === activeItem?.postId ? 'true' : undefined}
                  style={{ width: '100%', paddingBlock: 6, textAlign: 'left', fontSize: 13 }}
                  onClick={() => openPost(item.postId)}>
                  <span style={{ flexShrink: 0, maxWidth: '50%', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {item.authorHandle ? `@${item.authorHandle}` : `帖子 #${item.postId}`}
                  </span>
                  <span style={{ color: 'var(--xh-text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {item.text}
                  </span>
                </button>
              ))}
            </details>
          )}
          {masked ? (
            <div role="status" style={{ padding: '32px 14px', textAlign: 'center', color: 'var(--xh-text-muted)' }}>
              {refreshStatus === 'checking' ? '正在核实当前账号…' : (
                <>
                  无法核实当前账号
                  <button className="xh-ext-link-btn" type="button" onClick={() => {
                    setRefreshStatus('checking');
                    void refreshCommittedSearch();
                  }}>重试</button>
                </>
              )}
            </div>
          ) : items.length === 0 ? (
            <div role={result?.ok === false ? 'alert' : undefined} style={{ padding: '32px 14px', textAlign: 'center', fontSize: 12.5, color: 'var(--xh-text-muted)' }}>
              {result?.requiresExplicitSelection && !partitions?.length
                ? '请先核实 X 账号，再重新打开工作台'
                : result?.message || (id ? '输入关键词或直接点击「搜索」浏览已保存帖子' : '请先选择或初始化当前账号资料库')}
            </div>
          ) : (
            items.map(item => (
              <button
                key={item.postId}
                type="button"
                className="xh-ext-flat-item"
                aria-selected={item.postId === activeItem?.postId}
                disabled={busy}
                onClick={() => openPost(item.postId)}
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

      <section aria-label="收藏详情" ref={detailRef} tabIndex={-1}
        style={{ display: 'flex', flexDirection: 'column', minWidth: 0, overflowWrap: 'anywhere' }}>
        {activeItem ? (
          <>
            <div style={{ minHeight: 48, flexWrap: 'wrap', gap: 8, padding: '8px 20px', borderBottom: '1px solid var(--xh-border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12.5, color: 'var(--xh-text-muted)' }}>
                {activeItem.bookmarkStatus === 'read'
                  ? '已读收藏'
                  : activeItem.bookmarkStatus === 'archived'
                    ? '已归档收藏'
                    : activeItem.bookmarkStatus === 'unread'
                      ? '未读收藏'
                      : '本地记录'}
              </span>
              {canEdit && (
                <div role="group" aria-label="管理收藏" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {expectedStatus !== 'read' && (
                    <button type="button" className="xh-ext-btn xh-ext-btn-sm" data-testid="xh-library-mark-read"
                      disabled={busy} onClick={() => void changeBookmark('markRead')}>标为已读</button>
                  )}
                  {expectedStatus !== 'unread' && (
                    <button type="button" className="xh-ext-btn xh-ext-btn-sm" disabled={busy}
                      onClick={() => void changeBookmark('markUnread')}>恢复未读</button>
                  )}
                  {expectedStatus !== 'archived' && (
                    <button type="button" className="xh-ext-btn xh-ext-btn-sm" disabled={busy}
                      onClick={() => void changeBookmark('archive')}>归档</button>
                  )}
                  {canDelete && (
                    <button type="button" className="xh-ext-btn xh-ext-btn-sm" disabled={busy}
                      onClick={() => setConfirmDelete(selection)}>删除收藏</button>
                  )}
                </div>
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
            {canDelete && confirmDelete === selection && (
              <div role="alert" className="xh-ext-alert">
                <p>{shared ? '删除共享收藏及关联提醒？浏览器和桌面端都会移除此收藏，' : '删除本机收藏及关联提醒？'}X 上的书签不受影响。之后需要打开原帖并明确重新保存。</p>
                <button type="button" className="xh-ext-btn" disabled={busy} onClick={() => setConfirmDelete(null)}>取消</button>{' '}
                <button type="button" className="xh-ext-btn" disabled={busy}
                  onClick={() => void changeBookmark('deleteBookmark')}>确认删除</button>
              </div>
            )}
            <div style={{ flex: 1, padding: '22px 24px', fontSize: 14.5, lineHeight: 1.72, whiteSpace: 'pre-wrap' }}>
              <div style={{ marginBottom: 14, fontSize: 13, color: 'var(--xh-text-muted)' }}>
                <strong style={{ color: 'var(--xh-text-primary)' }}>
                  {activeItem.authorHandle ? `@${activeItem.authorHandle}` : ''}
                </strong>
                {activeItem.publishedDate ? ` · ${activeItem.publishedDate}` : ''}
              </div>
              {activeItem.isExcerpt && (
                <span title="仅保存了当时已展开的可见正文" style={{ marginRight: 6, color: 'var(--xh-warn-text)' }}>[节选]</span>
              )}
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
