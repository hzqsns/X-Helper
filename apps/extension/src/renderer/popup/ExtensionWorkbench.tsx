import { RecallWorkbench } from '@xh/ui/recall';
import { Library } from './Library';
import { UsageInsights } from './UsageInsights';
import { controlDiagnostics, controlVisibility, resolveXContext, saveRules } from '../runtime/popup';
import type { FeedVisibility } from '../runtime/popup';
import { createExtensionRecallPort } from '../runtime/recall';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatDiagnosticSummaryText } from '../content/diagnostics';
import type { DiagnosticSummary } from '../content/diagnostics';
import type { SaveRequest, SaveResult } from '../../messaging/registry';
import { handleOf, type Settings } from '@xh/domain';
import { readSettings } from '../runtime/settings';
import './popup.css';
import './workbench-settings.css';
import { FilterList, type FilterDraft } from './FilterList';

const lines = (list: string[]) => list.map(name => '@' + name).join('\n');

type Section = 'library' | 'recall' | 'insights' | 'rules' | 'allowed' | 'settings';

interface InitialParamsHint {
  tabId?: number;
  viewer?: string;
  section: Section;
  recallNotice: '' | 'reselect';
  invalidHint: boolean;
}

function parseInitialParams(): InitialParamsHint {
  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get('tabId');
  const hasInvalidTab = rawTab !== null && !/^\d+$/.test(rawTab);
  const parsedTab = rawTab !== null && !hasInvalidTab ? Number(rawTab) : undefined;
  const rawViewer = params.get('viewer');
  const cleanViewer = rawViewer !== null && rawViewer.length > 0 ? handleOf(rawViewer) : null;
  const hasInvalidViewer = rawViewer !== null && rawViewer.length > 0 && cleanViewer !== rawViewer;
  const rawSec = params.get('section');
  const section: Section =
    rawSec === 'library' ||
    rawSec === 'insights' ||
    rawSec === 'allowed' ||
    rawSec === 'settings'
      ? rawSec
      : rawSec === 'recall' || rawSec === 'timeline'
        ? 'recall'
        : 'rules';
  const recallNotice = params.get('recallNotice') === 'reselect' ? 'reselect' : '';
  return {
    tabId: parsedTab,
    viewer: cleanViewer ?? undefined,
    section,
    recallNotice,
    invalidHint: hasInvalidTab || hasInvalidViewer,
  };
}

export function ExtensionWorkbench() {
  const initialRef = useRef<InitialParamsHint | null>(null);
  if (!initialRef.current) initialRef.current = parseInitialParams();
  const initial = initialRef.current;

  const [section, setSection] = useState<Section>(initial.section);
  // URL query parameters are strictly unverified hints until live tab identity is confirmed.
  const [viewer, setViewer] = useState('');
  const [sourceTabId, setSourceTabId] = useState<number | undefined>(undefined);
  const [settings, setSettings] = useState<Settings | undefined>(undefined);
  const [draft, setDraft] = useState<FilterDraft>();
  const filters = draft ?? settings;
  const conflict = draft && draft.revision !== settings?.revision;
  const pendingEditor = draft?.editors?.blocked ? '个人过滤' : draft?.editors?.allowed ? '白名单' : '';
  const [visibility, setVisibility] = useState<FeedVisibility | null>(null);
  const [status, setStatus] = useState('正在核对已登录的 X 标签页…');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [diag, setDiag] = useState<DiagnosticSummary | null>(null);
  const [diagNotice, setDiagNotice] = useState('');
  const [themePref, setThemePref] = useState<'system' | 'light' | 'dark'>('system');
  const [recallNotice, setRecallNotice] = useState<'' | 'reselect'>(initial.recallNotice);
  const [recallResetSeq, setRecallResetSeq] = useState(0);
  const recallPort = useMemo(() => createExtensionRecallPort(), []);

  const verifySeqRef = useRef(0);
  const saving = useRef(false);
  const lockedContextRef = useRef<{ tabId: number; viewer: string } | null>(null);
  const lastVerifiedViewerRef = useRef<string>('');

  const clearVerifiedContext = useCallback((nextStatus: string) => {
    if (lastVerifiedViewerRef.current !== '') {
      lastVerifiedViewerRef.current = '';
      // If a previously bound X tab closed or changed account, wipe any displayed recall content back to blank selection.
      setRecallResetSeq(n => n + 1);
    }
    setViewer('');
    setSourceTabId(undefined);
    setSettings(undefined);
    setDraft(undefined);
    setVisibility(null);
    setDiag(null);
    setDiagNotice('');
    setError('');
    setStatus(nextStatus);
  }, []);

  const revalidateContext = useCallback(
    async (isInitial = false): Promise<{ viewer: string; tabId: number } | null> => {
      const seq = ++verifySeqRef.current;
      if (initial.invalidHint) {
        clearVerifiedContext('来源标签页或账号参数无效，请从已登录的 X 页面重新打开工作台。');
        return null;
      }
      const targetTabId = lockedContextRef.current?.tabId ?? initial.tabId;
      const expectedViewer = lockedContextRef.current?.viewer ?? initial.viewer;
      try {
        const ctx = await resolveXContext(targetTabId, expectedViewer);
        if (seq !== verifySeqRef.current) return null;
        const [loaded, d, vis] = await Promise.all([
          readSettings(ctx.viewer, ctx.tabId).catch(() => undefined),
          controlDiagnostics('status', ctx.tabId, ctx.viewer),
          controlVisibility(ctx.viewer, 'status', ctx.tabId),
        ]);
        if (seq !== verifySeqRef.current) return null;
        if (
          lastVerifiedViewerRef.current !== '' &&
          lastVerifiedViewerRef.current !== ctx.viewer
        ) {
          setRecallResetSeq(n => n + 1);
        }
        lastVerifiedViewerRef.current = ctx.viewer;
        lockedContextRef.current = { tabId: ctx.tabId, viewer: ctx.viewer };
        setViewer(ctx.viewer);
        setSourceTabId(ctx.tabId);
        setSettings(loaded);
        setDiag(d);
        setVisibility(vis);
        setError('');
        setStatus(loaded ? '' : '无法读取过滤名单。请重试，或先打开「我的收藏」。');
        return ctx;
      } catch {
        if (seq === verifySeqRef.current) {
          clearVerifiedContext(
            isInitial
              ? '请保持一个已登录的 X 标签页处于打开状态以同步规则或管理收藏。'
              : '来源 X 标签页已关闭或登录账号已变化，请从已登录的 X 页面重新打开工作台。',
          );
        }
        return null;
      }
    },
    [clearVerifiedContext, initial.invalidHint, initial.tabId, initial.viewer],
  );

  useEffect(() => {
    if (themePref === 'system') {
      document.documentElement.removeAttribute('data-xh-theme');
    } else {
      document.documentElement.setAttribute('data-xh-theme', themePref);
    }
  }, [themePref]);

  useEffect(() => {
    void revalidateContext(true);
    const onFocus = () => {
      const locked = lockedContextRef.current;
      if (!saving.current || !locked) {
        void revalidateContext(false);
        return;
      }
      // A focus event during a write must still detect a user switch, but a
      // read of the same account must not invalidate the in-flight receipt.
      const seq = verifySeqRef.current;
      void resolveXContext(locked.tabId, locked.viewer).catch(() => {
        if (seq !== verifySeqRef.current) return;
        verifySeqRef.current += 1;
        clearVerifiedContext('来源 X 标签页已关闭或登录账号已变化，请重新打开工作台。');
      });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onFocus();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      verifySeqRef.current += 1;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [clearVerifiedContext, revalidateContext]);

  function handleSelectSection(next: Section) {
    setSection(next);
    void revalidateContext(false);
  }

  function updateDraft(next?: FilterDraft) {
    setError('');
    setStatus('');
    const unchanged = next && settings && !next.editors?.blocked && !next.editors?.allowed &&
      next.enabled === settings.enabled && next.blocked.join() === settings.blocked.join() &&
      next.allowed.join() === settings.allowed.join();
    setDraft(unchanged ? undefined : next);
  }

  async function save(action?: { activateMutePartition: true } | { removeMute: string }) {
    // A per-author action is immediate and must never submit unrelated list edits.
    const source = action ? settings : filters;
    if (!viewer || sourceTabId === undefined || !source || busy || conflict || (!action && pendingEditor)) return;
    const seq = ++verifySeqRef.current;
    const expectedViewer = viewer;
    const expectedTabId = sourceTabId;
    const request: SaveRequest = {
      type: 'filter.save',
      viewer: expectedViewer,
      enabled: source.enabled,
      expectedRevision: source.revision ?? '',
      ...action,
      blocked: lines(source.blocked),
      allowed: lines(source.allowed),
      sourceTabId: expectedTabId,
    };
    saving.current = true;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const ctx = await resolveXContext(expectedTabId, expectedViewer);
      if (ctx.viewer !== expectedViewer || ctx.tabId !== expectedTabId) throw new Error('STALE_CONTEXT');
      if (seq !== verifySeqRef.current) return;
      const reply: SaveResult = await saveRules({ ...request, sourceTabId: ctx.tabId });
      if (seq !== verifySeqRef.current) return;
      if (!reply.ok) {
        setError(reply.error);
        return;
      }
      setVisibility(null);
      const updated = await controlVisibility(expectedViewer, 'status', ctx.tabId, reply.settings.revision);
      if (seq !== verifySeqRef.current || lockedContextRef.current?.viewer !== expectedViewer || lockedContextRef.current.tabId !== ctx.tabId) return;
      setSettings(reply.settings);
      setVisibility(updated);
      setDraft(previous => action && previous ? { ...previous, revision: reply.settings.revision } : undefined);
      setStatus(action ? ('removeMute' in action ? '已移除自动收起规则' : '已确认本次浏览器会话')
        : reply.settings.enabled ? '已保存 · 首页过滤已开启' : '已保存 · 首页过滤已关闭');
    } catch {
      if (seq !== verifySeqRef.current) return;
      // A lost reply can follow a successful write. Read back the revision without
      // retrying or discarding the draft. A failed identity check clears it.
      if (await revalidateContext()) setError('保存状态待核对，请检查本机名单后再操作。');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  async function handleDiagAction(action: 'status' | 'start' | 'stop') {
    if (!viewer || sourceTabId === undefined) return;
    setDiagNotice('');
    try {
      const ctx = await resolveXContext(sourceTabId, viewer);
      const next = await controlDiagnostics(action, ctx.tabId, ctx.viewer);
      setDiag(next);
      setVisibility(await controlVisibility(ctx.viewer, 'status', ctx.tabId));
      if (!next) setDiagNotice('暂时无法核对诊断状态，请重新检查。');
      else if (action === 'stop') setDiagNotice('已关闭诊断并清空临时计数');
    } catch {
      verifySeqRef.current += 1;
      clearVerifiedContext('来源 X 标签页已关闭或登录账号已变化，请重新打开工作台。');
    }
  }

  async function copyDiagSummary() {
    if (!viewer || sourceTabId === undefined) return;
    try {
      const ctx = await resolveXContext(sourceTabId, viewer);
      const latest = (await controlDiagnostics('status', ctx.tabId, ctx.viewer)) ?? diag;
      if (!latest) return;
      setDiag(latest);
      try {
        await navigator.clipboard.writeText(formatDiagnosticSummaryText(latest));
        setDiagNotice('已复制纯数字诊断汇总（不含账号与帖子内容）');
      } catch {
        setDiagNotice('无法复制，请检查剪贴板权限后重试。');
      }
    } catch {
      verifySeqRef.current += 1;
      clearVerifiedContext('来源 X 标签页已关闭或登录账号已变化，请重新打开工作台。');
    }
  }

  return (
    <div className="xh-ext-wb">
      <aside className="xh-ext-wb-sidebar" aria-label="扩展工作台导航">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '2px 8px 14px', fontWeight: 600, fontSize: 14.5 }}>
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none">
            <rect x="2" y="2" width="20" height="20" rx="6" fill="var(--xh-accent-fill)" />
            <path d="M6.75 8.25h10.5M8.75 12h6.5M10.5 15.75h3" stroke="var(--xh-accent-on-fill)" strokeWidth="2" strokeLinecap="round" />
          </svg>
          <span className="xh-ext-wb-label">X-Helper</span>
        </div>

        <div className="xh-ext-wb-group xh-ext-wb-label">资料库</div>
        <button
          type="button"
          className="xh-ext-wb-nav" disabled={busy}
          aria-label="我的收藏" title="我的收藏"
          aria-current={section === 'library' ? 'page' : undefined}
          onClick={() => handleSelectSection('library')}
        >
          <svg className="xh-ext-wb-compact-icon" width="16" height="16" viewBox="0 0 16 16"
            fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3.5 3a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v11L8 11l-4.5 3Z" />
          </svg>
          <span className="xh-ext-wb-label">我的收藏</span>
        </button>
        <button
          type="button"
          className="xh-ext-wb-nav" disabled={busy}
          data-testid="recall-open"
          aria-label="个人时间轴 · 那年今日"
          title="个人时间轴 · 那年今日"
          aria-current={section === 'recall' ? 'page' : undefined}
          onClick={() => {
            setRecallNotice('');
            handleSelectSection('recall');
          }}
        >
          <span className="xh-ext-wb-label">那年今日</span>
          <svg
            className="xh-ext-wb-compact-icon"
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
          >
            <rect
              x="2.25"
              y="3.25"
              width="11.5"
              height="10.5"
              rx="2"
              stroke="currentColor"
              strokeWidth="1.4"
            />
            <path
              d="M5 1.75v2.5M11 1.75v2.5M2.5 6.5h11"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          </svg>
        </button>
        <button
          type="button"
          className="xh-ext-wb-nav" disabled={busy}
          data-testid="xh-wb-nav-insights"
          aria-label="使用洞察"
          title="使用洞察"
          aria-current={section === 'insights' ? 'page' : undefined}
          onClick={() => handleSelectSection('insights')}
        >
          <span className="xh-ext-wb-label">使用洞察</span>
          <svg
            className="xh-ext-wb-compact-icon"
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
          >
            <path
              d="M3.25 12.75V8.5M8 12.75V4.25M12.75 12.75V6.5"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
        </button>

        <div className="xh-ext-wb-group xh-ext-wb-label">首页过滤</div>
        <button
          type="button"
          className="xh-ext-wb-nav" disabled={busy}
          aria-label="个人过滤"
          title="个人过滤"
          aria-current={section === 'rules' ? 'page' : undefined}
          onClick={() => handleSelectSection('rules')}
        >
          <svg className="xh-ext-wb-compact-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2 3h12M4 8h8M6 13h4" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="xh-ext-wb-label">个人过滤</span>
          <span className="xh-ext-wb-label" style={{ fontSize: 11.5, color: 'var(--xh-text-muted)' }}>
            {filters?.blocked.length ?? '—'}
          </span>
        </button>
        <button
          type="button"
          className="xh-ext-wb-nav" disabled={busy}
          aria-label="白名单"
          title="白名单"
          aria-current={section === 'allowed' ? 'page' : undefined}
          onClick={() => handleSelectSection('allowed')}
        >
          <svg className="xh-ext-wb-compact-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 1.5 14 4v3c0 3.4-2.5 6-6 7.5C4.5 13 2 10.4 2 7V4Z M5.5 8 7 9.5l3.5-3.5" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="xh-ext-wb-label">白名单</span>
          <span className="xh-ext-wb-label" style={{ fontSize: 11.5, color: 'var(--xh-text-muted)' }}>
            {filters?.allowed.length ?? '—'}
          </span>
        </button>

        <div style={{ marginTop: 'auto', paddingTop: 10, borderTop: '1px solid var(--xh-border)', display: 'flex', flexDirection: 'column', gap: 2 }}>
          <button
            type="button"
            className="xh-ext-wb-nav" disabled={busy}
            aria-label="设置与存储" title="设置与存储"
            aria-current={section === 'settings' ? 'page' : undefined}
            onClick={() => handleSelectSection('settings')}
          >
            <svg className="xh-ext-wb-compact-icon" width="16" height="16" viewBox="0 0 16 16"
              fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2 5h3m3 0h6M2 11h6m3 0h3"/><circle cx="6.5" cy="5" r="1.5"/><circle cx="9.5" cy="11" r="1.5"/>
            </svg>
            <span className="xh-ext-wb-label">设置与存储</span>
          </button>
          <div style={{ padding: '6px 10px', fontSize: 12, color: 'var(--xh-text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className={`xh-status-dot ${viewer ? '' : 'is-muted'}`} />
            <span className="xh-ext-wb-label" style={{ fontFamily: 'var(--xh-font-mono)' }}>
              {viewer ? `@${viewer}` : '未连接 X 页'}
            </span>
          </div>
        </div>
      </aside>

      <main className="xh-ext-wb-main">
        {section === 'recall' ? (
          <div className="xh-ext-wb-recall-host" data-testid="xh-ext-recall-pane">
            {recallNotice === 'reselect' && (
              <div
                role="status"
                data-testid="xh-recall-reselect-notice"
                className="xh-ext-alert xh-ext-insights-warn"
                style={{ margin: '16px 24px 0' }}
              >
                请重新选择有权查看的本机账号
              </div>
            )}
            <RecallWorkbench key={recallResetSeq} port={recallPort} />
          </div>
        ) : section === 'library' ? (
          viewer && sourceTabId !== undefined ? (
            <Library viewer={viewer} sourceTabId={sourceTabId} mode="bookmarks" />
          ) : (
            <div className="xh-ext-wb-pane">
              <div>
                <h1 style={{ fontSize: 18, fontWeight: 600, margin: '0 0 4px' }}>我的收藏</h1>
                <p role="status" style={{ margin: 0, fontSize: 13, color: 'var(--xh-text-muted)' }}>
                  {status || '请保持一个已登录的 X 标签页处于打开状态以访问当前账号收藏。'}
                </p>
              </div>
            </div>
          )
        ) : section === 'insights' ? (
          viewer && sourceTabId !== undefined ? (
            <UsageInsights
              key={`${viewer}:${sourceTabId}`}
              viewer={viewer}
              sourceTabId={sourceTabId}
              onContextInvalidated={() => void revalidateContext(false)}
            />
          ) : (
            <div className="xh-ext-wb-pane xh-ext-insights-pane">
              <div>
                <h1 className="xh-ext-insights-title">使用洞察</h1>
                <p
                  role="status"
                  data-testid="xh-insights-unconnected"
                  style={{ margin: 0, fontSize: 13, color: 'var(--xh-text-muted)' }}
                >
                  {status || '请保持一个已登录的 X 标签页处于打开状态以查看当前账号使用洞察。'}
                </p>
              </div>
            </div>
          )
        ) : section === 'settings' ? (
          <div className="xh-ext-wb-pane xh-ext-settings">
            <header>
              <h1>设置与本地存储</h1>
              <p>只用扩展就能过滤、收藏和搜索。想在其他应用中搜索收藏，可以连接桌面端，再确认共享范围。</p>
            </header>

            <div className="xh-ext-row-group">
              <div className="xh-ext-setting-row">
                <div>
                  <h2>工作台外观</h2>
                  <p>默认跟随系统，选择仅在当前页面生效。</p>
                </div>
                <div className="xh-ext-setting-actions" role="group" aria-label="工作台外观">
                  {(['system', 'light', 'dark'] as const).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      className={`xh-ext-btn xh-ext-btn-sm ${themePref === mode ? 'xh-ext-btn-primary' : ''}`}
                      aria-pressed={themePref === mode}
                      onClick={() => setThemePref(mode)}
                    >
                      {mode === 'system' ? '跟随系统' : mode === 'light' ? '浅色' : '深色'}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {viewer && sourceTabId !== undefined ? (
              <Library viewer={viewer} sourceTabId={sourceTabId} mode="pairing" />
            ) : (
              <section role="status">
                <h2>先确认 X 账号</h2>
                <p>{status}</p>
                <p>在要使用的 X 页面点击扩展图标，选择「打开工作台」，再进入「设置与存储」。</p>
              </section>
            )}

            <details className="xh-ext-settings-diagnostics">
              <summary>高级与临时验收诊断</summary>
              <div className="xh-ext-setting-row">
                <div>
                  <h2>
                    临时诊断 ·
                    {diag?.status === 'active'
                      ? `已开启 · 屏幕中央的帖子 ${diag.feedPostSeen.totalEnteredCentralBand}`
                      : diag?.status === 'incomplete'
                        ? '已中断'
                        : '默认关闭'}
                  </h2>
                  <p>开启后，推荐流会为隐藏的帖子保留原高度，统计进入屏幕中央的帖子数。计数只保存在内存中，关闭后清空并恢复自动收起。</p>
                  {diagNotice && <p role="status">{diagNotice}</p>}
                </div>
                <div className="xh-ext-setting-actions">
                  {diag?.status !== 'active' ? (
                    <button
                      type="button"
                      className="xh-ext-btn"
                      disabled={!viewer || sourceTabId === undefined || busy}
                      onClick={() => void handleDiagAction('start')}
                    >
                      开启诊断
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="xh-ext-btn"
                        disabled={!viewer || sourceTabId === undefined || busy}
                        onClick={() => void copyDiagSummary()}
                      >
                        复制汇总
                      </button>
                      <button
                        type="button"
                        className="xh-ext-btn"
                        disabled={!viewer || sourceTabId === undefined || busy}
                        onClick={() => void handleDiagAction('stop')}
                      >
                        关闭清空
                      </button>
                    </>
                  )}
                </div>
              </div>
            </details>
          </div>
        ) : (
          <div className="xh-ext-wb-pane xh-filter-pane">
            <header>
              <h1>{section === 'allowed' ? '白名单 · 始终显示' : '首页过滤与个人名单'}</h1>
              <p>{section === 'allowed'
                ? '白名单优先于其他过滤规则。保存时会移除同一作者的自动收起规则，手动隐藏的单帖不受影响。'
                : '仅在「为你推荐」生效。本人、白名单、已关注和转发帖优先显示。普通名单在关注关系未知时保留原帖。'}
              </p>
            </header>
            {settings && filters ? (
              <fieldset disabled={busy}>
                <label className="xh-ext-setting-row">
                  <span>
                    首页过滤
                    <small>{visibility && visibility.count > 0
                      ? `当前关联的推荐流页面已收起 ${visibility.count} 条帖子`
                      : '仅在本机生效，不更改 X 上的拉黑或关注关系'}</small>
                  </span>
                  <input type="checkbox" role="switch" name="enabled" aria-label="首页过滤"
                    className="xh-ext-switch" checked={filters.enabled}
                    onChange={event => updateDraft({ ...filters, enabled: event.currentTarget.checked })} />
                </label>

                <FilterList key={section} field={section === 'allowed' ? 'allowed' : 'blocked'}
                  value={filters} onChange={updateDraft} />

                {error && <div role="alert" className="xh-ext-alert">{error}</div>}
                {conflict && (
                  <div role="alert" className="xh-ext-alert">
                    名单已在其他地方更新。请先复制要保留的内容，再放弃草稿以查看最新名单。
                  </div>
                )}
                <div className="xh-filter-save">
                  <button type="button" className="xh-ext-btn xh-ext-btn-primary"
                    disabled={!!conflict || !!pendingEditor} onClick={() => void save()}>
                    {busy ? '正在保存…' : '保存设置'}
                  </button>
                  {draft && <button type="button" className="xh-ext-link-btn" onClick={() => updateDraft()}>放弃草稿</button>}
                  <span role="status">
                    {status}
                    {status && draft && !conflict && ' · '}
                    {draft && !conflict && !error && (pendingEditor
                      ? `请先完成「${pendingEditor}」的编辑`
                      : '更改尚未保存')}
                  </span>
                </div>

                {section === 'rules' && (
                  <section className="xh-filter-muted">
                    <h2>在推荐页自动收起</h2>
                    <p>需从原帖盾牌逐个确认。未显示关注关系时也会收起，仅按用户名匹配，用户名换人后可能误收起。</p>
                    {settings.mutePartitionId && !settings.forYouMuted ? (
                      <>
                        <p>无法核实稳定账号，已暂停这份名单。请确认 @{viewer} 仍是上次使用的账号。</p>
                        <button type="button" className="xh-ext-btn" disabled={!!conflict}
                          onClick={() => void save({ activateMutePartition: true })}>
                          确认本次会话使用 @{viewer} 的名单
                        </button>
                      </>
                    ) : !settings.forYouMuted?.length && <p>还没有自动收起规则</p>}
                    {settings.forYouMuted?.map(handle => (
                      <div className="xh-ext-setting-row" key={handle}>
                        <span>@{handle}</span>
                        <button type="button" className="xh-ext-btn" aria-label={'移除 @' + handle}
                          disabled={!!conflict} onClick={() => void save({ removeMute: handle })}>
                          移除
                        </button>
                      </div>
                    ))}
                  </section>
                )}
              </fieldset>
            ) : (
              <div role="status" style={{ fontSize: 13, color: 'var(--xh-text-muted)' }}>
                {status}
                {viewer && <button type="button" className="xh-ext-link-btn"
                  onClick={() => void revalidateContext()}>重试</button>}
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
