import {
  controlVisibility,
  currentPostPreview,
  libraryRequest,
  openExtensionWorkbench,
  resolveXContext,
  saveRules,
} from '../runtime/popup';
import type { CurrentPostPreview, FeedVisibility } from '../runtime/popup';
import type { LibraryReply } from '../../messaging/registry';
import { useEffect, useRef, useState } from 'react';
import { formatPartitionShortCode, type Settings } from '@xh/domain';
import { readSettings } from '../runtime/settings';
import './popup.css';

const lines = (list: string[]) => list.map(name => '@' + name).join('\n');
const verifyBeforeSaving = '未保存，请先核实 X 账号';

type PartitionOption = NonNullable<LibraryReply['partitions']>[number];

interface PendingSaveIntent {
  viewer: string;
  tabId: number;
  postId: string;
  authorHandle: string;
}

export function Popup() {
  const [viewer, setViewer] = useState('');
  const [tabId, setTabId] = useState<number>();
  const [settings, setSettings] = useState<Settings>();
  const [visibility, setVisibility] = useState<FeedVisibility | null>(null);
  const [postPreview, setPostPreview] = useState<CurrentPostPreview | null>(null);
  const [savedRecord, setSavedRecord] = useState<{ viewer: string; partitionId: string; postId: string } | null>(null);
  const [candidatePartitions, setCandidatePartitions] = useState<PartitionOption[]>([]);
  const [chosenPartitionId, setChosenPartitionId] = useState('');
  const [pendingIntent, setPendingIntent] = useState<PendingSaveIntent | null>(null);
  const [showRestoreHelp, setShowRestoreHelp] = useState(false);
  const [pairedMode, setPairedMode] = useState(false);
  const [status, setStatus] = useState('正在读取本地设置…');
  const [busy, setBusy] = useState(false);
  const opSeqRef = useRef(0);

  useEffect(() => {
    const seq = ++opSeqRef.current;
    void resolveXContext()
      .then(async ctx => {
        const [loaded, vis, post, lib] = await Promise.all([
          readSettings(ctx.viewer, ctx.tabId),
          controlVisibility(ctx.viewer, 'status', ctx.tabId),
          currentPostPreview(ctx.viewer, ctx.tabId),
          libraryRequest({ type: 'library', action: 'list', viewer: ctx.viewer, sourceTabId: ctx.tabId }).catch(
            () => null,
          ),
        ]);
        if (seq !== opSeqRef.current) return;
        setViewer(ctx.viewer);
        setTabId(ctx.tabId);
        setSettings(loaded);
        setVisibility(vis);
        setPostPreview(post);
        setPairedMode(Boolean(lib?.ok && lib.partitions?.some(p => p.mode === 'SHARED_SQLITE')));
        setStatus('');
      })
      .catch(() => {
        if (seq !== opSeqRef.current) return;
        setStatus('请在已登录的 X 网页打开此面板。刚安装扩展时，请先刷新网页。');
      });
  }, []);

  function clearPartitionSelectionPrompt() {
    setCandidatePartitions([]);
    setChosenPartitionId('');
    setPendingIntent(null);
  }

  async function handleToggleEnabled(nextEnabled: boolean) {
    if (!viewer || !settings || busy) return;
    const prevSettings = settings;
    setSettings({ ...prevSettings, enabled: nextEnabled });
    setBusy(true);
    setStatus('');
    try {
      const latest = await resolveXContext(tabId, viewer);
      if (latest.viewer !== viewer) throw new Error();
      const reply = await saveRules({
        type: 'filter.save',
        viewer,
        enabled: nextEnabled,
        toggleOnly: true,
        expectedRevision: prevSettings.revision ?? '',
        blocked: lines(prevSettings.blocked),
        allowed: lines(prevSettings.allowed),
        sourceTabId: latest.tabId,
      });
      if (!reply.ok) {
        setSettings(prevSettings);
        setStatus(reply.error);
        return;
      }
      setSettings(reply.settings);
      setVisibility(await controlVisibility(viewer, 'status', latest.tabId, reply.settings.revision));
      setStatus(reply.settings.enabled ? '首页过滤已开启' : '首页过滤已关闭');
    } catch {
      setSettings(prevSettings);
      setStatus('未能保存，请确认当前账号并重新打开面板。');
    } finally {
      setBusy(false);
    }
  }

  async function toggleVisibility() {
    if (!viewer || busy) return;
    setBusy(true);
    const next = await controlVisibility(viewer, visibility?.showing ? 'hide' : 'show', tabId);
    setVisibility(next);
    setStatus(next ? '' : '推荐流已切换，请重新打开面板。');
    setBusy(false);
  }

  async function clearManualHides() {
    if (!viewer || busy) return;
    setBusy(true);
    const next = await controlVisibility(viewer, 'clearManual', tabId);
    setVisibility(next);
    setStatus('已恢复本页手动隐藏的帖子');
    setBusy(false);
  }

  async function executeSaveToPartition(
    targetPartitionId: string,
    expectedViewer: string,
    liveTabId: number,
    livePost: CurrentPostPreview,
    seq: number,
  ) {
    const saved = await libraryRequest({
      type: 'library',
      action: 'save',
      viewer: expectedViewer,
      partitionId: targetPartitionId,
      expectedPostId: livePost.postId,
      sourceTabId: liveTabId,
    });
    if (seq !== opSeqRef.current) return;
    clearPartitionSelectionPrompt();
    const needsRestore = !saved.ok && saved.restoreTarget?.postId === livePost.postId;
    setShowRestoreHelp(needsRestore);
    setStatus(needsRestore ? '此帖已从本机删除' : saved.message);
    if (saved.ok && saved.saveOutcome === 'saved_current' && saved.savedPostId === livePost.postId) {
      setSavedRecord({ viewer: expectedViewer, partitionId: targetPartitionId, postId: livePost.postId });
    } else {
      setSavedRecord(null);
    }
  }

  async function quickSaveCurrentPost() {
    if (!viewer || !postPreview || busy) return;
    const seq = ++opSeqRef.current;
    setShowRestoreHelp(false);
    setBusy(true);
    setStatus('');
    try {
      const liveCtx = await resolveXContext(tabId, viewer);
      if (liveCtx.viewer !== viewer) {
        if (seq === opSeqRef.current) {
          clearPartitionSelectionPrompt();
          setSavedRecord(null);
          setStatus('当前账号已变化，请重新打开面板。');
        }
        return;
      }
      const livePost = await currentPostPreview(viewer, liveCtx.tabId);
      if (!livePost || livePost.postId !== postPreview.postId || livePost.authorHandle !== postPreview.authorHandle) {
        if (seq === opSeqRef.current) {
          setPostPreview(livePost);
          clearPartitionSelectionPrompt();
          setSavedRecord(null);
          setStatus('当前原帖已变化，请重新确认后再保存。');
        }
        return;
      }
      const listReply = await libraryRequest({
        type: 'library',
        action: 'list',
        viewer,
        sourceTabId: liveCtx.tabId,
      });
      if (seq !== opSeqRef.current) return;
      if (!listReply.ok || !Array.isArray(listReply.partitions)) {
        clearPartitionSelectionPrompt();
        setSavedRecord(null);
        setStatus(listReply.message || '无法读取本地资料库');
        return;
      }

      const candidates = listReply.partitions;
      if (candidates.length === 0) {
        if (listReply.requiresExplicitSelection) {
          clearPartitionSelectionPrompt();
          setSavedRecord(null);
          setStatus(verifyBeforeSaving);
          return;
        }
        const created = await libraryRequest({
          type: 'library',
          action: 'create',
          viewer,
          sourceTabId: liveCtx.tabId,
        });
        if (seq !== opSeqRef.current) return;
        if (!created.ok || !created.createdPartitionId || created.requiresExplicitSelection) {
          clearPartitionSelectionPrompt();
          setSavedRecord(null);
          setStatus(created.requiresExplicitSelection ? verifyBeforeSaving : created.message || '无法初始化本地资料库');
          return;
        }
        await executeSaveToPartition(created.createdPartitionId, viewer, liveCtx.tabId, livePost, seq);
        return;
      }

      if (candidates.length === 1 && !listReply.requiresExplicitSelection) {
        await executeSaveToPartition(candidates[0]!.partitionId, viewer, liveCtx.tabId, livePost, seq);
        return;
      }

      setCandidatePartitions(candidates);
      setChosenPartitionId('');
      setPendingIntent({
        viewer,
        tabId: liveCtx.tabId,
        postId: livePost.postId,
        authorHandle: livePost.authorHandle,
      });
      setSavedRecord(null);
      setStatus(listReply.requiresExplicitSelection ? '请核实账号并选择目标资料库' : '当前账号存在多个资料库，请先选择要保存的目标资料库');
    } catch {
      if (seq === opSeqRef.current) {
        clearPartitionSelectionPrompt();
        setSavedRecord(null);
        setStatus('未能保存当前原帖，请在原帖详情页重试。');
      }
    } finally {
      if (seq === opSeqRef.current) setBusy(false);
    }
  }

  async function confirmSaveToChosenPartition() {
    if (!pendingIntent || !chosenPartitionId || busy) return;
    const seq = ++opSeqRef.current;
    setBusy(true);
    setStatus('');
    try {
      const liveCtx = await resolveXContext(pendingIntent.tabId, pendingIntent.viewer).catch(() => null);
      if (!liveCtx || liveCtx.viewer !== pendingIntent.viewer) {
        if (seq === opSeqRef.current) {
          clearPartitionSelectionPrompt();
          setSavedRecord(null);
          setStatus('登录账号或来源标签页已变化，已取消保存');
        }
        return;
      }
      const livePost = await currentPostPreview(pendingIntent.viewer, liveCtx.tabId);
      if (
        !livePost ||
        livePost.postId !== pendingIntent.postId ||
        livePost.authorHandle !== pendingIntent.authorHandle
      ) {
        if (seq === opSeqRef.current) {
          setPostPreview(livePost);
          clearPartitionSelectionPrompt();
          setSavedRecord(null);
          setStatus('当前原帖已变化，已取消保存');
        }
        return;
      }
      const verifyList = await libraryRequest({
        type: 'library',
        action: 'list',
        viewer: pendingIntent.viewer,
        sourceTabId: liveCtx.tabId,
      });
      if (seq !== opSeqRef.current) return;
      if (!verifyList.ok || !verifyList.partitions?.some(p => p.partitionId === chosenPartitionId)) {
        clearPartitionSelectionPrompt();
        setSavedRecord(null);
        setStatus(verifyList.requiresExplicitSelection ? verifyBeforeSaving : verifyList.message || '所选资料库不可用，请重新选择');
        return;
      }
      await executeSaveToPartition(chosenPartitionId, pendingIntent.viewer, liveCtx.tabId, livePost, seq);
    } catch {
      if (seq === opSeqRef.current) {
        clearPartitionSelectionPrompt();
        setSavedRecord(null);
        setStatus('未能保存当前原帖，请在原帖详情页重试。');
      }
    } finally {
      if (seq === opSeqRef.current) setBusy(false);
    }
  }

  function cancelPartitionChoice() {
    opSeqRef.current += 1;
    clearPartitionSelectionPrompt();
    setStatus('已取消保存');
  }

  const postSaved =
    !!postPreview &&
    !!savedRecord &&
    savedRecord.viewer === viewer &&
    savedRecord.postId === postPreview.postId;

  const candidateIds = candidatePartitions.map(p => p.partitionId);

  const showVisibilityBar =
    !!visibility &&
    (visibility.showing ||
      (visibility.count > 0 && (!!settings?.enabled || (visibility.manualCount ?? 0) > 0)) ||
      (visibility.manualCount ?? 0) > 0);

  return (
    <main className="xh-ext-popup">
      <header className="xh-popup-head">
        <div className="xh-popup-brand">
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none">
            <rect x="2" y="2" width="20" height="20" rx="6" fill="var(--xh-accent-fill)" />
            <path
              d="M6.75 8.25h10.5M8.75 12h6.5M10.5 15.75h3"
              stroke="var(--xh-accent-on-fill)"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>
          <strong>X-Helper</strong>
        </div>
        <span className="xh-account-badge">{viewer ? `@${viewer}` : '未登录'}</span>
      </header>

      <section className="xh-popup-hero" style={!settings ? { opacity: 0.65 } : undefined}>
        <label className="xh-popup-hero-top" style={{ cursor: settings && !busy ? 'pointer' : 'not-allowed' }}>
          <span className="xh-popup-hero-title">首页过滤</span>
          <input
            type="checkbox"
            role="switch"
            className="xh-ext-switch"
            aria-label="首页过滤"
            checked={!!settings?.enabled}
            disabled={!settings || busy}
            onChange={e => void handleToggleEnabled(e.currentTarget.checked)}
          />
        </label>
        <p className="xh-popup-hero-sub">
          {!settings
            ? status || '请在已登录的 X 网页打开面板'
            : settings.enabled
              ? settings.mutePartitionId && !settings.forYouMuted
                ? '请在工作台确认本次会话的自动收起名单'
                : !visibility ? '当前未识别到「为你推荐」，自动过滤暂停'
                : !settings.forYouMuted?.length && !settings.blocked.length && !settings.subscribedBlocked?.length
                  ? '还没有自动收起规则，点击原帖盾牌添加'
                  : '已开启，仅作用于为你推荐'
              : '已关闭，首页按原貌显示'}
        </p>
        {settings?.enabled && visibility && !visibility.showing && (visibility.unknown || visibility.protectedHits) && (
          <p className="xh-popup-hero-sub">
            {visibility.unknown && <span>本页 {visibility.unknown} 条普通名单帖子因关注关系未知而保留。 </span>}
            {visibility.protectedHits && <span>另有 {visibility.protectedHits} 条受保护。</span>}
          </p>
        )}
      </section>

      {showVisibilityBar && visibility && (
        <div className="xh-popup-context">
          <span>{visibility.showing ? '本页暂时显示全部' : `本页已隐藏 ${visibility.count} 条`}</span>
          <span style={{ display: 'inline-flex', gap: 6, flexShrink: 0 }}>
            {!visibility.showing && (visibility.manualCount ?? 0) > 0 && (
              <button
                type="button"
                className="xh-ext-btn xh-ext-btn-sm"
                disabled={busy}
                onClick={() => void clearManualHides()}
              >
                恢复手动
              </button>
            )}
            <button
              type="button"
              className="xh-ext-btn xh-ext-btn-sm"
              disabled={busy}
              onClick={() => void toggleVisibility()}
            >
              {visibility.showing ? '恢复隐藏' : '临时显示'}
            </button>
          </span>
        </div>
      )}

      {postPreview && (
        <div className="xh-popup-context" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              当前原帖 @{postPreview.authorHandle}
            </span>
            <button
              type="button"
              className={`xh-ext-btn xh-ext-btn-sm ${postSaved ? '' : 'xh-ext-btn-primary'}`}
              disabled={busy}
              onClick={() => void quickSaveCurrentPost()}
            >
              {postSaved ? '已保存到本机' : '保存当前原帖'}
            </button>
          </div>
          {showRestoreHelp && (
            <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.65 }}>
              请在
              <button type="button" className="xh-ext-link-btn"
                onClick={() => void openExtensionWorkbench({ tabId, viewer, section: 'library' })}>
                工作台「我的收藏」
              </button>
              选择原资料库，点击「保存当前原帖」，再确认「重新保存到本机」。
            </p>
          )}
          {candidatePartitions.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 4, borderTop: '1px solid var(--xh-border)' }}>
              <select
                aria-label="选择目标资料库"
                className="xh-ext-select"
                value={chosenPartitionId}
                disabled={busy}
                onChange={e => setChosenPartitionId(e.target.value)}
              >
                <option value="">选择要保存的目标资料库…</option>
                {candidatePartitions.map(p => (
                  <option key={p.partitionId} value={p.partitionId}>
                    @{p.displayHandle} · {p.mode === 'EXT_IDB' ? '本地存储' : '已连接桌面'} · 尾号{' '}
                    {formatPartitionShortCode(p.partitionId, candidateIds)}
                  </option>
                ))}
              </select>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <button
                  type="button"
                  className="xh-ext-btn xh-ext-btn-sm"
                  disabled={busy}
                  onClick={cancelPartitionChoice}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="xh-ext-btn xh-ext-btn-sm xh-ext-btn-primary"
                  disabled={busy || !chosenPartitionId}
                  onClick={() => void confirmSaveToChosenPartition()}
                >
                  确认保存
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <nav className="xh-popup-nav" aria-label="规则与收藏入口">
        <button
          type="button"
          className="xh-popup-row"
          disabled={!viewer}
          onClick={() => void openExtensionWorkbench({ tabId, viewer, section: 'rules' })}
        >
          <span className="xh-popup-row-left">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="8.5" />
              <path d="M6.2 6.2 17.8 17.8" />
            </svg>
            <span>个人过滤</span>
          </span>
          <span className="xh-popup-row-right">
            <span>{settings?.blocked.length ?? 0}</span>
            <span aria-hidden="true">›</span>
          </span>
        </button>

        <button
          type="button"
          className="xh-popup-row"
          disabled={!viewer}
          onClick={() => void openExtensionWorkbench({ tabId, viewer, section: 'allowed' })}
        >
          <span className="xh-popup-row-left">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="10" cy="8" r="3.5" />
              <path d="M4 19c0-3 2.7-5 6-5m5 1.5 2 2 3.5-3.8" />
            </svg>
            <span>白名单</span>
          </span>
          <span className="xh-popup-row-right">
            <span>{settings?.allowed.length ?? 0}</span>
            <span aria-hidden="true">›</span>
          </span>
        </button>

        <button
          type="button"
          className="xh-popup-row"
          disabled={!viewer}
          onClick={() => void openExtensionWorkbench({ tabId, viewer, section: 'library' })}
        >
          <span className="xh-popup-row-left">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v17l-6-4-6 4V4Z" />
            </svg>
            <span>我的收藏</span>
          </span>
          <span className="xh-popup-row-right">
            <span aria-hidden="true">›</span>
          </span>
        </button>
      </nav>

      <footer className="xh-popup-foot">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }} role="status">
          {viewer && <span className={`xh-status-dot ${pairedMode ? '' : 'is-muted'}`} />}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {status || (!viewer ? '未识别到登录账号' : pairedMode ? '已连接桌面' : '本地存储')}
          </span>
        </span>
        <button
          type="button"
          className="xh-ext-link-btn"
          onClick={() => void openExtensionWorkbench({ tabId, viewer: viewer || undefined, section: 'rules' })}
        >
          <span>打开工作台</span>
          <span aria-hidden="true">↗</span>
        </button>
      </footer>
    </main>
  );
}
