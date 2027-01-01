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
          readSettings(ctx.viewer, ctx.tabId),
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
        setStatus('');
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
      void revalidateContext(false);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void revalidateContext(false);
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      verifySeqRef.current += 1;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [revalidateContext]);

  function handleSelectSection(next: Section) {
    setSection(next);
    void revalidateContext(false);
  }

  async function save(form: HTMLFormElement, action?: { activateMutePartition: true } | { removeMute: string }) {
    if (!viewer || sourceTabId === undefined) return;
    const seq = verifySeqRef.current;
    const expectedViewer = viewer;
    const expectedTabId = sourceTabId;
    const data = new FormData(form);
    const request: SaveRequest = {
      type: 'filter.save',
      viewer: expectedViewer,
      enabled: data.has('enabled'),
      expectedRevision: settings?.revision ?? '',
      ...action,
      blocked: String(data.get('blocked') ?? lines(settings?.blocked ?? [])),
      allowed: String(data.get('allowed') ?? lines(settings?.allowed ?? [])),
      sourceTabId: expectedTabId,
    };
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const ctx = await resolveXContext(expectedTabId, expectedViewer);
      if (ctx.viewer !== expectedViewer || ctx.tabId !== expectedTabId) throw new Error('STALE_CONTEXT');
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
      for (const field of ['blocked', 'allowed'] as const) {
        const el = form.elements.namedItem(field) as HTMLTextAreaElement | null;
        if (el) el.value = lines(reply.settings[field]);
      }
      setStatus(action ? ('removeMute' in action ? '已移除自动收起规则' : '已确认本次浏览器会话')
        : reply.settings.enabled ? '已保存 · 首页过滤已开启' : '已保存 · 首页过滤已关闭');
    } catch {
      verifySeqRef.current += 1;
      clearVerifiedContext('来源 X 标签页已关闭或登录账号已变化，未能保存，请重新打开工作台。');
    } finally {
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
      if (action === 'stop') setDiagNotice('已关闭诊断并清空临时计数');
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
      await navigator.clipboard.writeText(formatDiagnosticSummaryText(latest));
      setDiagNotice('已复制纯数字诊断汇总（不含账号与帖子内容）');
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
          className="xh-ext-wb-nav"
          aria-current={section === 'library' ? 'page' : undefined}
          onClick={() => handleSelectSection('library')}
        >
          <span className="xh-ext-wb-label">我的收藏</span>
        </button>
        <button
          type="button"
          className="xh-ext-wb-nav"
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
          className="xh-ext-wb-nav"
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
          className="xh-ext-wb-nav"
          aria-current={section === 'rules' ? 'page' : undefined}
          onClick={() => handleSelectSection('rules')}
        >
          <span className="xh-ext-wb-label">个人过滤</span>
          <span className="xh-ext-wb-label" style={{ fontSize: 11.5, color: 'var(--xh-text-muted)' }}>
            {settings?.blocked.length ?? 0}
          </span>
        </button>
        <button
          type="button"
          className="xh-ext-wb-nav"
          aria-current={section === 'allowed' ? 'page' : undefined}
          onClick={() => handleSelectSection('allowed')}
        >
          <span className="xh-ext-wb-label">白名单</span>
          <span className="xh-ext-wb-label" style={{ fontSize: 11.5, color: 'var(--xh-text-muted)' }}>
            {settings?.allowed.length ?? 0}
          </span>
        </button>

        <div style={{ marginTop: 'auto', paddingTop: 10, borderTop: '1px solid var(--xh-border)', display: 'flex', flexDirection: 'column', gap: 2 }}>
          <button
            type="button"
            className="xh-ext-wb-nav"
            aria-current={section === 'settings' ? 'page' : undefined}
            onClick={() => handleSelectSection('settings')}
          >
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
          <div className="xh-ext-wb-pane">
            <div>
              <h1 style={{ fontSize: 18, fontWeight: 600, margin: '0 0 4px' }}>设置与本地存储</h1>
              <p style={{ margin: 0, fontSize: 12.5, color: 'var(--xh-text-muted)' }}>
                未安装桌面端时扩展完全独立运行；连接桌面端后可在任意应用内用快捷键搜索收藏。
              </p>
            </div>

            <div className="xh-ext-row-group">
              <div className="xh-ext-setting-row">
                <div>
                  <div style={{ fontWeight: 500 }}>工作台外观</div>
                  <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                    默认跟随系统浅色或深色外观
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {(['system', 'light', 'dark'] as const).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      className={`xh-ext-btn xh-ext-btn-sm ${themePref === mode ? 'xh-ext-btn-primary' : ''}`}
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
              <div role="status" style={{ fontSize: 13, color: 'var(--xh-text-muted)' }}>
                {status}
              </div>
            )}

            <details style={{ borderTop: '1px solid var(--xh-border)', paddingTop: 12 }}>
              <summary style={{ cursor: 'pointer', fontSize: 13, color: 'var(--xh-text-secondary)', fontWeight: 500 }}>
                高级与临时验收诊断
              </summary>
              <div className="xh-ext-setting-row" style={{ borderBottom: 0 }}>
                <div>
                  <div style={{ fontWeight: 500, fontSize: 13.5 }}>
                    临时验收诊断（仅内存）：
                    {diag?.status === 'active'
                      ? `等高遮罩 · 中央帖 ${diag.feedPostSeen.totalEnteredCentralBand}`
                      : diag?.status === 'incomplete'
                        ? '已中断'
                        : '默认关闭'}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                    开启期间推荐流切换为等高遮罩以统计阅读带样本，关闭后立即恢复自动收起并清除计数。
                  </div>
                  {diagNotice && (
                    <div style={{ fontSize: 12, color: 'var(--xh-accent)', marginTop: 4 }}>{diagNotice}</div>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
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
          <div className="xh-ext-wb-pane">
            <div>
              <h1 style={{ fontSize: 18, fontWeight: 600, margin: '0 0 4px' }}>
                {section === 'allowed' ? '白名单 · 始终显示' : '首页过滤与个人名单'}
              </h1>
              <p style={{ margin: 0, fontSize: 12.5, color: 'var(--xh-text-muted)' }}>
                仅在「为你推荐」生效。本人、白名单、确认已关注和可识别的转发帖优先显示。普通名单在关注关系未知时保留原帖。
              </p>
            </div>

            {settings ? (
              <form
                key={viewer + (settings.revision ?? '')}
                onSubmit={event => {
                  event.preventDefault();
                  void save(event.currentTarget);
                }}
                onChange={() => {
                  setError('');
                  setStatus('');
                }}
              >
                <fieldset disabled={busy} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                  <div className="xh-ext-row-group">
                    <label className="xh-ext-setting-row" style={{ cursor: 'pointer' }}>
                      <div>
                        <div style={{ fontWeight: 500 }}>首页过滤</div>
                        <div style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', marginTop: 2 }}>
                          {visibility && visibility.count > 0
                            ? `当前关联的推荐流页面已收起 ${visibility.count} 条帖子`
                            : '按本机名单静默收起干扰内容，不更改 X 线上拉黑或关注关系'}
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        role="switch"
                        name="enabled"
                        className="xh-ext-switch"
                        defaultChecked={settings.enabled}
                      />
                    </label>
                  </div>

                  {section !== 'allowed' && (
                    <div className="xh-ext-row-group">
                      <div className="xh-ext-setting-row">
                        <div>
                          <div style={{ fontWeight: 500 }}>在推荐页自动收起</div>
                          <p style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', margin: '4px 0' }}>
                            从原帖盾牌逐个确认。仅按用户名匹配，用户名换人后可能误收起。X 未显示关注关系时也会收起。
                          </p>
                          {settings.mutePartitionId && !settings.forYouMuted ? (
                            <>
                              <p>无法核实稳定账号，已暂停这份名单。请确认 @{viewer} 仍是上次使用的账号。</p>
                              <button type="button" className="xh-ext-btn"
                                onClick={e => void save(e.currentTarget.form!, { activateMutePartition: true })}>
                                确认本次会话使用 @{viewer} 的名单
                              </button>
                            </>
                          ) : !settings.forYouMuted?.length && <span>还没有自动收起规则</span>}
                        </div>
                      </div>
                      {settings.forYouMuted?.map(handle => (
                        <div className="xh-ext-setting-row" key={handle}>
                          <span>@{handle}</span>
                          <button type="button" className="xh-ext-btn" aria-label={'移除 @' + handle}
                            onClick={e => void save(e.currentTarget.form!, { removeMute: handle })}>
                            移除
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div style={{ display: section === 'allowed' ? 'none' : 'block' }}>
                    <label style={{ display: 'block', fontSize: 13, fontWeight: 500, marginBottom: 6 }}>
                      个人过滤名单（每行一个 @用户名）
                    </label>
                    <textarea
                      className="xh-ext-textarea"
                      name="blocked"
                      spellCheck={false}
                      rows={8}
                      placeholder={'@example\n每行一个用户名'}
                      defaultValue={lines(settings.blocked)}
                    />
                  </div>

                  <details open={section === 'allowed' || settings.allowed.length > 0}>
                    <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 500, marginBottom: 6 }}>
                      白名单 · 始终显示
                    </summary>
                    <textarea
                      className="xh-ext-textarea"
                      aria-label="白名单"
                      name="allowed"
                      spellCheck={false}
                      rows={5}
                      placeholder="每行一个 @用户名"
                      defaultValue={lines(settings.allowed)}
                    />
                  </details>

                  {error && (
                    <div role="alert" className="xh-ext-alert">
                      {error}
                    </div>
                  )}

                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <button type="submit" className="xh-ext-btn xh-ext-btn-primary">
                      {busy ? '正在保存…' : '保存设置'}
                    </button>
                    {status && (
                      <span role="status" style={{ fontSize: 12.5, color: 'var(--xh-text-secondary)' }}>
                        {status}
                      </span>
                    )}
                  </div>
                </fieldset>
              </form>
            ) : (
              <div role="status" style={{ fontSize: 13, color: 'var(--xh-text-muted)' }}>
                {status}
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
