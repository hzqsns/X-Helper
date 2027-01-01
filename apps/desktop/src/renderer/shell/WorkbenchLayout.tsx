import { useState } from 'react';
import {
  BookIcon,
  BrandLogo,
  CalendarIcon,
  ChartIcon,
  ClockIcon,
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
export type { DesktopWorkbenchViewProps, WorkbenchDiagnosticsSnapshot } from '../shared/workbench';

export function DesktopWorkbenchView(props: DesktopWorkbenchViewProps) {
  const {
    prefs,
    partitions,
    selectedPartitionId,
    activeReferenceSummary,
    onSelectPartition,
    onChangeTheme,
    onSummonPalette,
    activeSection: initialSection = 'library',
  } = props;
  const [section, setSection] = useState<'library' | 'insights' | 'settings'>(initialSection);
  const [category, setCategory] = useState<LibraryCategory>('bookmarks');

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
          title={`快捷搜索 (${prefs.shortcut})`}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <SearchIcon size={14} />
            <span className="xh-nav-label">搜索…</span>
          </span>
          <span className="xh-kbd xh-sidebar-kbd">⌥⇧Space</span>
        </button>

        <div className="xh-sidebar-group">资料库</div>
        <button
          type="button"
          className="xh-nav-btn"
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
          aria-pressed={section === 'library' && category === 'timeline'}
          onClick={() => {
            setSection('library');
            setCategory('timeline');
          }}
        >
          <span className="xh-nav-left">
            <CalendarIcon size={15} />
            <span className="xh-nav-label">个人时间轴</span>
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
            return (
              <button
                key={p.partitionId}
                type="button"
                className="xh-nav-btn"
                aria-pressed={active}
                onClick={() => onSelectPartition(p.partitionId)}
              >
                <span className="xh-nav-left">
                  <span className={`xh-dot ${active ? '' : 'xh-dot-muted'}`} />
                  <span className="xh-nav-label" style={{ fontFamily: 'var(--xh-font-mono)', fontSize: 12.5 }}>
                    @{p.displayHandle}
                  </span>
                </span>
              </button>
            );
          })}

          {partitions.length > 1 && (
            <button
              type="button"
              className="xh-nav-btn xh-nav-label"
              aria-pressed={selectedPartitionId === null}
              onClick={() => onSelectPartition(null)}
              style={{ fontSize: 12 }}
            >
              <span>锁定账号选择</span>
            </button>
          )}
        </div>
      </aside>

      {section === 'library' ? (
        <LibraryPage {...props} category={category} onOpenSettings={() => setSection('settings')} />
      ) : section === 'insights' ? (
        <main className="xh-wb-full-pane">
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
          <SettingsPage {...props} />
        </main>
      )}
    </div>
  );
}
