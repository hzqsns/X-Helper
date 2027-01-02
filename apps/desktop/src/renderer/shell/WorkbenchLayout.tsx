import { shortcutLabel } from '../shared/shortcut';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { formatPartitionShortCode } from '@xh/domain';
import { RecallWorkbench } from '@xh/ui/recall';
import {
  BookIcon,
  BrandLogo,
  CalendarIcon,
  ChartIcon,
  ClockIcon,
  CloseIcon,
  MoonIcon,
  SearchIcon,
  SettingIcon,
  ShieldIcon,
  SunIcon,
} from '../shared/Icons';

import { InsightsPage } from '../pages/insights/InsightsPage';
import { SettingsPage } from '../pages/settings/SettingsPage';
import { LibraryPage } from '../pages/library/LibraryPage';
import type { DesktopWorkbenchViewProps, LibraryCategory } from '../shared/workbench';
import './workbench-settings.css';
export type { DesktopWorkbenchViewProps, WorkbenchDiagnosticsSnapshot } from '../shared/workbench';

export function DesktopWorkbenchView(props: DesktopWorkbenchViewProps) {
  const {
    prefs,
    partitions,
    selectedPartitionId,
    storageStatus,
    recallPort,
    recallInvalidationSeq = 0,
    recallNotice,
    onDismissRecallNotice,
    onOpenExternal,
    activeReferenceSummary,
    onSelectPartition,
    onChangeTheme,
    onSummonPalette,
    activeSection: initialSection = 'library',
  } = props;
  const [section, setSection] = useState<'library' | 'recall' | 'insights' | 'settings'>(initialSection);
  const [category, setCategory] = useState<LibraryCategory>('bookmarks');
  const [hasUnreadRecallDot, setHasUnreadRecallDot] = useState(false);
  const [recallSessionKey, setRecallSessionKey] = useState(0);

  const prevSelectedPartitionRef = useRef<string | null>(selectedPartitionId);
  const summarySeqRef = useRef(0);

  // Reset active RecallWorkbench session immediately when desktop sidebar switches or locks partition.
  useEffect(() => {
    if (prevSelectedPartitionRef.current !== selectedPartitionId) {
      prevSelectedPartitionRef.current = selectedPartitionId;
      setHasUnreadRecallDot(false);
      setRecallSessionKey(k => k + 1);
    }
  }, [selectedPartitionId]);

  // Read summary ONLY for the single explicitly selected shared partition to control the sidebar unread dot.
  useEffect(() => {
    setHasUnreadRecallDot(false);
    if (!recallPort || !selectedPartitionId || storageStatus !== 'ready') {
      return;
    }
    let cancelled = false;
    const seq = ++summarySeqRef.current;

    void (async () => {
      try {
        const list = await recallPort.partitions();
        if (cancelled || seq !== summarySeqRef.current) return;
        const target = list.find(
          p => p.partitionId === selectedPartitionId && p.mode === 'SHARED_SQLITE',
        );
        if (!target) {
          setHasUnreadRecallDot(false);
          return;
        }
        const reply = await recallPort.run({
          partitionId: target.partitionId,
          authorityEpoch: target.authorityEpoch,
          querySeq: seq,
          op: 'summary',
        });
        if (cancelled || seq !== summarySeqRef.current) return;
        if (
          reply.ok &&
          reply.partitionId === selectedPartitionId &&
          reply.authorityEpoch === target.authorityEpoch &&
          reply.timelineEnabled &&
          reply.enabled &&
          reply.totalCount > 0 &&
          !reply.seen &&
          !reply.dismissed
        ) {
          setHasUnreadRecallDot(true);
        } else {
          setHasUnreadRecallDot(false);
        }
      } catch {
        if (!cancelled && seq === summarySeqRef.current) {
          setHasUnreadRecallDot(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [recallPort, selectedPartitionId, storageStatus, recallInvalidationSeq]);

  function handleRecallExternalLinkClick(event: MouseEvent<HTMLElement>) {
    if (!onOpenExternal) return;
    const targetEl = event.target instanceof Element ? event.target : null;
    const anchor = targetEl?.closest('a[href]');
    if (!(anchor instanceof HTMLAnchorElement)) return;
    const href = anchor.getAttribute('href') ?? '';
    if (anchor.target === '_blank' && href.startsWith('https://')) {
      event.preventDefault();
      void onOpenExternal(href);
    }
  }

  const noticeBanner = recallNotice ? (
    <div
      role="status"
      data-testid="desktop-recall-notice"
      className="xh-banner"
      style={{
        margin: '12px 16px 0',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
      }}
    >
      <span>{recallNotice}</span>
      {onDismissRecallNotice && (
        <button
          type="button"
          className="xh-icon-btn"
          aria-label="关闭提醒提示"
          onClick={() => void onDismissRecallNotice()}
        >
          <CloseIcon size={14} />
        </button>
      )}
    </div>
  ) : null;

  return (
    <div className="xh-root xh-workbench" data-xh-theme={prefs.theme}>
      <aside className="xh-sidebar" aria-label="主导航">
        <div className="xh-brand">
          <BrandLogo size={20} />
          <span className="xh-nav-label">X-Helper</span>
        </div>

        <button
          type="button"
          className="xh-sidebar-search"
          onClick={() => void onSummonPalette()}
          aria-label="快捷搜索"
          title={prefs.shortcutRegistered ? `快捷搜索 (${shortcutLabel(prefs.shortcut)})` : '快捷搜索（快捷键未启用）'}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <SearchIcon size={14} />
            <span className="xh-nav-label">搜索…</span>
          </span>
          {prefs.shortcutRegistered && (
            <span className="xh-kbd xh-sidebar-kbd">
              {shortcutLabel(prefs.shortcut)}
            </span>
          )}
        </button>

        <div className="xh-sidebar-group">资料库</div>
        <button
          type="button"
          className="xh-nav-btn"
          aria-label="我的收藏"
          title="我的收藏"
          aria-pressed={section === 'library' && category === 'bookmarks'}
          onClick={() => {
            setSection('library');
            setCategory('bookmarks');
          }}
        >
          <span className="xh-nav-left">
            <BookIcon size={15} />
            <span className="xh-nav-label">我的收藏</span>
          </span>
        </button>
        <button
          type="button"
          className="xh-nav-btn"
          aria-label="浏览足迹"
          title="浏览足迹"
          aria-pressed={section === 'library' && category === 'footprints'}
          onClick={() => {
            setSection('library');
            setCategory('footprints');
          }}
        >
          <span className="xh-nav-left">
            <ClockIcon size={15} />
            <span className="xh-nav-label">浏览足迹</span>
          </span>
        </button>
        <button
          type="button"
          className="xh-nav-btn"
          title="个人时间轴"
          aria-label={hasUnreadRecallDot ? '个人时间轴，今天有回顾' : '个人时间轴'}
          aria-pressed={section === 'library' && category === 'timeline'}
          onClick={() => {
            setSection('library');
            setCategory('timeline');
          }}
        >
          <span className="xh-nav-left">
            <CalendarIcon size={15} />
            <span className="xh-nav-label">个人时间轴</span>
            {hasUnreadRecallDot && (
              <span
                className="xh-dot"
                data-testid="timeline-recall-unread-dot"
                aria-hidden="true"
              />
            )}
          </span>
        </button>
        <button
          type="button"
          className="xh-nav-btn"
          data-testid="recall-open"
          aria-label="那年今日"
          title="那年今日"
          aria-pressed={section === 'recall'}
          onClick={() => setSection('recall')}
        >
          <span className="xh-nav-left">
            <CalendarIcon size={15} />
            <span className="xh-nav-label">那年今日</span>
          </span>
        </button>
        <button
          type="button"
          className="xh-nav-btn"
          data-testid="workbench-nav-insights"
          title="使用洞察"
          aria-label="使用洞察"
          aria-pressed={section === 'insights'}
          onClick={() => setSection('insights')}
        >
          <span className="xh-nav-left">
            <ChartIcon size={15} />
            <span className="xh-nav-label">使用洞察</span>
          </span>
        </button>

        <div className="xh-sidebar-group">首页过滤</div>
        <button
          type="button"
          className="xh-nav-btn"
          aria-label="过滤与同步"
          title="过滤与同步"
          aria-pressed={section === 'settings'}
          onClick={() => setSection('settings')}
        >
          <span className="xh-nav-left">
            <ShieldIcon size={15} />
            <span className="xh-nav-label">过滤与同步</span>
          </span>
        </button>

        <div
          style={{
            marginTop: 'auto',
            paddingTop: 8,
            borderTop: '1px solid var(--xh-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          {activeReferenceSummary && (
            <div
              className="xh-tag xh-tag-accent xh-nav-label"
              data-testid="workbench-ref-summary"
              style={{ margin: '0 4px 6px', justifyContent: 'center' }}
            >
              参考卡：@{activeReferenceSummary.sourceDisplayHandle}
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="xh-nav-btn"
              style={{ flex: 1 }}
              aria-label="设置"
              title="设置"
              aria-pressed={section === 'settings'}
              onClick={() => setSection('settings')}
            >
              <span className="xh-nav-left">
                <SettingIcon size={15} />
                <span className="xh-nav-label">设置</span>
              </span>
            </button>
            <button
              type="button"
              className="xh-icon-btn xh-nav-label"
              title={prefs.theme === 'dark' ? '切换浅色外观' : '切换深色外观'}
              aria-label={prefs.theme === 'dark' ? '切换浅色' : '切换深色'}
              onClick={() => void onChangeTheme(prefs.theme === 'dark' ? 'light' : 'dark')}
            >
              {prefs.theme === 'dark' ? <SunIcon size={14} /> : <MoonIcon size={14} />}
            </button>
          </div>

          {partitions.map(p => {
            const active = p.partitionId === selectedPartitionId;
            const account = partitions.some(other => other !== p && other.displayHandle === p.displayHandle)
              ? `@${p.displayHandle} · 尾号 ${formatPartitionShortCode(p.partitionId, partitions.map(item => item.partitionId))}`
              : `@${p.displayHandle}`;
            return (
              <button
                key={p.partitionId}
                type="button"
                className="xh-nav-btn"
                aria-label={account}
                title={account}
                aria-pressed={active}
                onClick={() => onSelectPartition(p.partitionId)}
              >
                <span className="xh-nav-left">
                  <span className={`xh-dot ${active ? '' : 'xh-dot-muted'}`} />
                  <span className="xh-nav-label xh-sidebar-account">{account}</span>
                </span>
              </button>
            );
          })}

          {partitions.length > 1 && (
            <button
              type="button"
              className="xh-nav-btn"
              aria-label="锁定账号选择"
              title="锁定账号选择"
              aria-pressed={selectedPartitionId === null}
              onClick={() => onSelectPartition(null)}
              style={{ fontSize: 12 }}
            >
              <span className="xh-nav-left">
                <svg aria-hidden="true" width="15" height="15" viewBox="0 0 20 20"
                  fill="none" stroke="currentColor" strokeWidth="1.5">
                  <rect x="4" y="8" width="12" height="10" rx="2" />
                  <path d="M6 8V6a4 4 0 0 1 8 0v2M10 12v2" />
                </svg>
                <span className="xh-nav-label">锁定账号选择</span>
              </span>
            </button>
          )}
        </div>
      </aside>

      {section === 'recall' ? (
        <main
          className="xh-wb-full-pane"
          data-testid="desktop-recall-pane"
          onClick={handleRecallExternalLinkClick}
        >
          {noticeBanner}
          {recallPort ? (
            <RecallWorkbench key={recallSessionKey} port={recallPort} />
          ) : (
            <div className="xh-empty" role="alert">
              <b>桌面服务不可用，暂时无法读取回顾</b>
              <p style={{ fontSize: 12.5, margin: 0 }}>请检查本地数据服务状态后重试。</p>
            </div>
          )}
        </main>
      ) : section === 'library' ? (
        <>
          {noticeBanner && (
            <div style={{ position: 'fixed', top: 8, right: 16, zIndex: 20, maxWidth: 420 }}>
              {noticeBanner}
            </div>
          )}
          <LibraryPage
            {...props}
            category={category}
            onOpenSettings={() => setSection('settings')}
            onOpenRecall={() => setSection('recall')}
          />
        </>
      ) : section === 'insights' ? (
        <main className="xh-wb-full-pane">
          {noticeBanner}
          <InsightsPage
            partitions={partitions}
            selectedPartitionId={selectedPartitionId}
            storageStatus={props.storageStatus}
            revision={props.revision}
            queryInsights={props.queryInsights}
            onSelectPartition={onSelectPartition}
          />
        </main>
      ) : (
        <main className="xh-wb-full-pane">
          {noticeBanner}
          <SettingsPage {...props} />
        </main>
      )}
    </div>
  );
}
