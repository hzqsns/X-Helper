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
import './popup-panel.css';

const lines = (list: string[]) => list.map(name => '@' + name).join('\n');
const verifyBeforeSaving = '未保存，请先核实 X 账号';

type PartitionOption = NonNullable<LibraryReply['partitions']>[number];

type FeedbackTone = 'normal' | 'saving' | 'success' | 'warning' | 'error';

const icons = {
  rules: <><circle cx="12" cy="12" r="9" /><path d="m5.7 5.7 12.6 12.6" /></>,
  allowed: <><circle cx="9" cy="7.5" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 9-6M14 16l2.5 2.5L22 13" /></>,
  library: <path d="M5.5 5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v16L12 17l-6.5 4Z" />,
  next: <path d="m9 5 7 7-7 7" />,
  open: <path d="M5 19 19 5M6 5h13v13" />,
  check: <path d="m4.5 12.5 5 5L20 6.5" />,
  alert: <><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5.25m0 3.5v.25" /></>,
};

function PopupIcon({ name, size = 17 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {icons[name]}
    </svg>
  );
}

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
  const [storageLabel, setStorageLabel] = useState('');
  const [feedback, setFeedback] = useState<{ text: string; tone: FeedbackTone }>({ text: '', tone: 'normal' });
  const saveButton = useRef<HTMLButtonElement>(null);
  const partitionSelect = useRef<HTMLSelectElement>(null);
  const focusTarget = useRef<HTMLElement | 'save' | null>(null);
  const [busy, setBusy] = useState(false);
  const opSeqRef = useRef(0);

  function setStatus(text: string, tone: FeedbackTone = 'normal') {
    setFeedback({ text, tone });
  }

  function startAction(target?: 'save') {
    const active = document.activeElement;
    focusTarget.current = target ?? (active instanceof HTMLElement ? active : null);
    setBusy(true);
  }

  useEffect(() => {
    if (busy) return;
    const target = focusTarget.current;
    focusTarget.current = null;
    // A disabled trigger loses focus. Do not override a new keyboard destination.
    const active = document.activeElement;
    if (!target || (active !== document.body && active !== saveButton.current)) return;
    if (target === 'save') (pendingIntent ? partitionSelect : saveButton).current?.focus();
    else if (target.isConnected) target.focus();
  }, [busy, pendingIntent]);

  useEffect(() => {
    const seq = ++opSeqRef.current;
    void resolveXContext()
      .then(async ctx => {
        const [loaded, vis, post, lib] = await Promise.all([
          readSettings(ctx.viewer, ctx.tabId).catch(() => undefined),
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
        // The list reports storage mode, not the desktop's connection status.
        if (!lib?.ok || !lib.partitions) {
          setStorageLabel('资料库状态未知');
          setStatus(lib?.message || '无法读取本机资料库', 'error');
        } else {
          const libraries = lib.partitions;
          if (lib.requiresExplicitSelection) setStorageLabel('请先核实 X 账号');
          else if (libraries.length > 1) setStorageLabel('多个资料库');
          else setStorageLabel(libraries[0]?.mode === 'SHARED_SQLITE' ? '与桌面共享' : '本地存储');
        }
      })
      .catch(() => {
        if (seq !== opSeqRef.current) return;
        setStatus('未识别到登录账号', 'warning');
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
    startAction();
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
        setStatus(reply.error, 'error');
        return;
      }
      setSettings(reply.settings);
      setVisibility(await controlVisibility(viewer, 'status', latest.tabId, reply.settings.revision));
      setStatus(reply.settings.enabled ? '首页过滤已开启' : '首页过滤已关闭');
    } catch {
      // A rejected message can mean a lost acknowledgement. Never issue a
      // second write or infer persistence from the previous switch position.
      const ctx = await resolveXContext(tabId, viewer).catch(() => null);
      if (!ctx) {
        setViewer('');
        setSettings(undefined);
        setPostPreview(null);
        setVisibility(null);
        clearPartitionSelectionPrompt();
        setStatus('账号状态已变化，请重新打开面板。', 'warning');
        return;
      }
      const loaded = await readSettings(ctx.viewer, ctx.tabId).catch(() => undefined);
      setSettings(loaded);
      setVisibility(loaded ? await controlVisibility(viewer, 'status', ctx.tabId, loaded.revision) : null);
      setStatus(loaded ? '未收到保存确认，已重新读取本机设置。' : '保存状态待核对，请重新打开面板。', 'warning');
    } finally {
      setBusy(false);
    }
  }

  async function toggleVisibility() {
    if (!viewer || busy) return;
    startAction();
    const next = await controlVisibility(viewer, visibility?.showing ? 'hide' : 'show', tabId);
    setVisibility(next);
    setStatus(next ? '' : '推荐流已切换，请重新打开面板。', next ? 'normal' : 'warning');
    setBusy(false);
  }

  async function clearManualHides() {
    if (!viewer || busy) return;
    startAction();
    const next = await controlVisibility(viewer, 'clearManual', tabId);
    setVisibility(next);
    setStatus(next ? '已恢复本页手动隐藏的帖子' : '推荐流已切换，请重新打开面板。', next ? 'normal' : 'warning');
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
    }).catch(() => null);
    if (seq !== opSeqRef.current) return;
    clearPartitionSelectionPrompt();
    if (saved?.ok && saved.saveOutcome === 'saved_current' && saved.savedPostId === livePost.postId) {
      setSavedRecord({ viewer: expectedViewer, partitionId: targetPartitionId, postId: livePost.postId });
      setStatus('可在「我的收藏」查看', 'success');
      return;
    }
    setSavedRecord(null);
    if (!saved || saved.ok || saved.saveOutcome === 'saved_current') {
      setStatus('本帖保存状态待核对，请在「我的收藏」中确认。', 'warning');
    } else if (saved.restoreTarget?.postId === livePost.postId) {
      setShowRestoreHelp(true);
      setStatus('此帖已从本机删除', 'warning');
    } else {
      const uncertain = saved.saveOutcome === 'pending_unconfirmed' || saved.saveOutcome?.startsWith('reconciled_');
      setStatus(saved.message || '无法确认保存结果，请在「我的收藏」中核对。', uncertain ? 'warning' : 'error');
    }
  }

  async function quickSaveCurrentPost() {
    if (!viewer || !postPreview || busy || pendingIntent) return;
    const seq = ++opSeqRef.current;
    setShowRestoreHelp(false);
    startAction('save');
    setStatus('正在保存…', 'saving');
    try {
      const liveCtx = await resolveXContext(tabId, viewer);
      if (liveCtx.viewer !== viewer) {
        if (seq === opSeqRef.current) {
          clearPartitionSelectionPrompt();
          setSavedRecord(null);
          setStatus('当前账号已变化，请重新打开面板。', 'warning');
        }
        return;
      }
      const livePost = await currentPostPreview(viewer, liveCtx.tabId);
      if (!livePost || livePost.postId !== postPreview.postId || livePost.authorHandle !== postPreview.authorHandle) {
        if (seq === opSeqRef.current) {
          setPostPreview(livePost);
          clearPartitionSelectionPrompt();
          setSavedRecord(null);
          setStatus('当前原帖已变化，请重新确认后再保存。', 'warning');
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
        setStatus(listReply.message || '无法读取本地资料库', 'error');
        return;
      }

      const candidates = listReply.partitions;
      if (candidates.length === 0) {
        if (listReply.requiresExplicitSelection) {
          clearPartitionSelectionPrompt();
          setSavedRecord(null);
          setStatus(verifyBeforeSaving, 'warning');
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
          setStatus(created.requiresExplicitSelection ? verifyBeforeSaving : created.message || '无法初始化本地资料库', 'error');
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
        setStatus('未能保存当前原帖，请在原帖详情页重试。', 'error');
      }
    } finally {
      if (seq === opSeqRef.current) setBusy(false);
    }
  }

  async function confirmSaveToChosenPartition() {
    if (!pendingIntent || !chosenPartitionId || busy) return;
    const seq = ++opSeqRef.current;
    startAction('save');
    setStatus('正在保存…', 'saving');
    try {
      const liveCtx = await resolveXContext(pendingIntent.tabId, pendingIntent.viewer).catch(() => null);
      if (!liveCtx || liveCtx.viewer !== pendingIntent.viewer) {
        if (seq === opSeqRef.current) {
          clearPartitionSelectionPrompt();
          setSavedRecord(null);
          setStatus('登录账号或来源标签页已变化，已取消保存', 'warning');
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
          setStatus('当前原帖已变化，已取消保存', 'warning');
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
        setStatus(verifyList.requiresExplicitSelection ? verifyBeforeSaving : verifyList.message || '所选资料库不可用，请重新选择', 'error');
        return;
      }
      await executeSaveToPartition(chosenPartitionId, pendingIntent.viewer, liveCtx.tabId, livePost, seq);
    } catch {
      if (seq === opSeqRef.current) {
        clearPartitionSelectionPrompt();
        setSavedRecord(null);
        setStatus('未能保存当前原帖，请在原帖详情页重试。', 'error');
      }
    } finally {
      if (seq === opSeqRef.current) setBusy(false);
    }
  }

  function cancelPartitionChoice() {
    if (busy) return;
    opSeqRef.current += 1;
    focusTarget.current = 'save';
    clearPartitionSelectionPrompt();
    setStatus('已取消保存');
  }

  const saving = feedback.tone === 'saving';
  const postSaved =
    !saving &&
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

  const navigation = [
    { section: 'rules', title: '个人过滤', count: settings?.blocked.length },
    { section: 'allowed', title: '白名单', count: settings?.allowed.length },
    { section: 'library', title: '我的收藏' },
  ] as const;
  const loading = !viewer && !feedback.text;

  return (
    <main className="xh-ext-popup">
      <header className="xh-popup-head">
        <div className="xh-popup-brand">
          <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none">
            <rect x="1" y="1" width="22" height="22" rx="6.5" fill="var(--xh-accent-fill)" />
            <path
              d="M6 7.75h12M8 12h8M10.25 16.25h3.5"
              stroke="var(--xh-accent-on-fill)"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>
          <strong>X-Helper</strong>
        </div>
        <span className="xh-account-badge">{viewer ? `@${viewer}` : loading ? '识别中…' : '未识别'}</span>
      </header>

      <section className="xh-popup-hero">
        <label className="xh-popup-hero-top">
          <span className="xh-popup-hero-title">首页过滤</span>
          <input
            type="checkbox"
            role="switch"
            className="xh-ext-switch"
            aria-label="首页过滤"
            aria-describedby="filter-description"
            checked={!!settings?.enabled}
            disabled={!settings || busy}
            onChange={e => void handleToggleEnabled(e.currentTarget.checked)}
          />
        </label>
        <p id="filter-description" className="xh-popup-hero-sub">
          {!settings
            ? loading ? '正在读取本地设置…'
              : viewer ? '无法读取过滤名单，请在工作台重试。'
              : '请在已登录的 X 网页打开此面板。刚安装扩展时，请先刷新网页。'
            : settings.enabled
              ? settings.mutePartitionId && !settings.forYouMuted
                ? '请在工作台确认本次会话的自动收起名单'
                : postPreview ? '已开启，仅过滤首页的「为你推荐」'
                : !visibility ? '当前未识别到「为你推荐」，自动过滤暂停'
                : !settings.forYouMuted?.length && !settings.blocked.length && !settings.subscribedBlocked?.length
                  ? '还没有自动收起规则，点击原帖盾牌添加'
                  : '已开启，仅过滤「为你推荐」'
              : '已关闭，首页按原貌显示'}
        </p>
        {settings?.enabled && visibility && !visibility.showing && (visibility.unknown || visibility.protectedHits) && (
          <p className="xh-popup-hero-sub">
            {visibility.unknown && <span>关注关系未知，保留 {visibility.unknown} 条。</span>}
            {visibility.protectedHits && <span>已保护 {visibility.protectedHits} 条。</span>}
          </p>
        )}
      </section>

      {showVisibilityBar && visibility && (
        <div className="xh-popup-context">
          <span>{visibility.showing ? '本页暂时显示全部' : `本页已隐藏 ${visibility.count} 条`}</span>
          <span className="xh-popup-actions">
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
        <div className="xh-popup-context xh-popup-post">
          <div className="xh-popup-post-row">
            <span className="xh-popup-author">
              当前原帖 @{postPreview.authorHandle}
            </span>
            <button
              type="button"
              ref={saveButton}
              className={`xh-ext-btn xh-ext-btn-sm ${postSaved ? 'xh-popup-saved' : 'xh-ext-btn-primary'}`}
              aria-busy={saving}
              disabled={busy || !!pendingIntent}
              onClick={() => void quickSaveCurrentPost()}
            >
              <PopupIcon name={postSaved ? 'check' : 'library'} size={15} />
              {saving ? '正在保存…' : postSaved ? '已保存到本机' : '保存当前原帖'}
            </button>
          </div>
          {showRestoreHelp && (
            <p className="xh-popup-restore">
              请在
              <button type="button" className="xh-ext-link-btn"
                onClick={() => void openExtensionWorkbench({ tabId, viewer, section: 'library' })}>
                工作台「我的收藏」
              </button>
              选择原资料库，点击「保存当前原帖」，再确认「重新保存到本机」。
            </p>
          )}
          {candidatePartitions.length > 0 && (
            <div className="xh-popup-choices" onKeyDown={event => {
              if (event.key === 'Escape' && !busy) {
                event.preventDefault();
                cancelPartitionChoice();
              }
            }}>
              <select
                ref={partitionSelect}
                aria-label="选择目标资料库"
                className="xh-ext-select"
                value={chosenPartitionId}
                disabled={busy}
                onChange={e => setChosenPartitionId(e.target.value)}
              >
                <option value="">选择要保存的目标资料库…</option>
                {candidatePartitions.map(p => (
                  <option key={p.partitionId} value={p.partitionId}>
                    @{p.displayHandle} · {p.mode === 'EXT_IDB' ? '本地存储' : '与桌面共享'} · 尾号{' '}
                    {formatPartitionShortCode(p.partitionId, candidateIds)}
                  </option>
                ))}
              </select>
              <div className="xh-popup-actions">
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
        {navigation.map(item => (
          <button
            key={item.section}
            type="button"
            className="xh-popup-row"
            disabled={!viewer}
            onClick={() => void openExtensionWorkbench({ tabId, viewer, section: item.section })}
          >
            <span className="xh-popup-row-left">
              <PopupIcon name={item.section} />
              <span>{item.title}</span>
            </span>
            <span className="xh-popup-row-right">
              {'count' in item && <span>{item.count ?? '—'}</span>}
              <PopupIcon name="next" size={13} />
            </span>
          </button>
        ))}
      </nav>

      <footer className="xh-popup-foot" data-tone={feedback.tone}>
        <span className="xh-popup-status" role="status" aria-atomic="true">
          {feedback.tone === 'error' || feedback.tone === 'warning' ? (
            <PopupIcon name="alert" size={15} />
          ) : feedback.tone === 'success' ? (
            <PopupIcon name="check" size={15} />
          ) : (
            <span className="xh-status-dot is-muted" aria-hidden="true" />
          )}
          <span>{feedback.text || storageLabel || '读取中…'}</span>
        </span>
        <button
          type="button"
          className="xh-ext-link-btn"
          onClick={() => void openExtensionWorkbench({ tabId, viewer: viewer || undefined, section: 'rules' })}
        >
          <span>打开工作台</span>
          <PopupIcon name="open" size={14} />
        </button>
      </footer>
    </main>
  );
}
