import { shortcutLabel } from '../../shared/shortcut';
import { useLayoutEffect } from 'react';
import { bookmarkLabels, type ChangeBookmark } from '../../shared/useBookmarkActions';
import { usePalette } from './model/usePalette';
import { type LibrarySearchProps } from '../../shared/useLibrarySearch';
import { classifyResultEnterAction } from '@xh/domain';
import type { PartitionSummary, SearchResultRow, SyntheticKnowledgeRecord } from '@xh/contracts';
import {
  ArrowLeftIcon,
  BookIcon,
  BrandLogo,
  CalendarIcon,
  ClockIcon,
  CommandIcon,
  SearchIcon,
} from '../../shared/Icons';
import './palette.css';

export interface QuickPaletteHostAdapter {
  copyText: (text: string) => Promise<void>;
  openExternalHttps: (url: string) => Promise<{ ok: boolean; error?: string }>;
  pinToReferenceWindow?: (row: SearchResultRow) => Promise<void>;
  updateBookmarkStatus?: ChangeBookmark;
  openWorkbenchSection?: (section: 'search' | 'library' | 'settings' | 'recall') => Promise<void>;
  dismissAndRestoreFocus: (reason: 'copy_complete' | 'escape_cancel') => Promise<void>;
}

export interface QuickPaletteViewProps extends LibrarySearchProps {
  theme: 'light' | 'dark';
  partitions: readonly PartitionSummary[];
  records: readonly SyntheticKnowledgeRecord[];
  selectedPartitionId: string | null;
  onSelectPartition: (partitionId: string | null) => void;
  storageStatus?: 'ready' | 'unmigrated_sample' | 'core_unavailable';
  nowMs?: number;
  wakeupNonce?: number;
  initialQueryBuffer?: string;
  host: QuickPaletteHostAdapter;
}

function avatarInitials(name: string, handle: string) {
  const chars = Array.from((name.trim() || handle).replace(/^@/, ''));
  return /^[a-z0-9]$/i.test(chars[0] ?? '') ? chars.slice(0, 2).join('').toUpperCase() : chars[0];
}

function ResultContent({ row }: { row: SearchResultRow }) {
  const { bookmarkSavedDate, bookmarkStatus, selfTimelineMonth, footprintSeenLabel } = row.memoryBadges;
  const saved = Boolean(bookmarkStatus || bookmarkSavedDate || row.saveId);
  const SourceGlyph = saved ? BookIcon : selfTimelineMonth ? CalendarIcon : ClockIcon;
  const details = [`@${row.authorHandle.replace(/^@/, '')}`];
  if (saved) {
    details.push(bookmarkSavedDate && bookmarkSavedDate !== row.publishedDate ? `收藏于 ${bookmarkSavedDate}` : '我的收藏');
    if (bookmarkStatus) details.push(bookmarkLabels[bookmarkStatus]);
  }
  if (selfTimelineMonth) details.push(`本人发布 ${selfTimelineMonth}`);
  if (footprintSeenLabel) details.push(footprintSeenLabel);

  const links = row.externalLinks.filter(link => !link.isShortLink);
  const link = links[0] ?? row.externalLinks[0];
  const title = row.text.trim() || row.codeSnippet?.trim() || link?.label || `帖子 #${row.postId}`;
  if (link && !title.includes(link.label)) {
    details.push(links.length > 1 ? `${link.label} 等 ${links.length} 条外链` : link.label);
  }

  return (
    <>
      <span className="xh-avatar" aria-hidden="true">{avatarInitials(row.authorName, row.authorHandle)}</span>
      <div className="xh-palette-row-main">
        <div className="xh-palette-row-line1">
          {bookmarkStatus === 'unread' && <span className="xh-dot" title="未读收藏" />}
          <span className="xh-palette-row-title">{title}</span>
          {row.isExcerpt && <span className="xh-tag xh-tag-warn">[节选]</span>}
        </div>
        <div className="xh-palette-row-line2" title={details.join(' · ')}>{details.join(' · ')}</div>
      </div>
      <div className="xh-palette-row-meta">
        <time title="发布日期">{row.publishedDate}</time>
        <SourceGlyph size={13} />
      </div>
    </>
  );
}

export function QuickPaletteView(props: QuickPaletteViewProps) {
  const { theme, partitions, onSelectPartition, storageStatus = 'unmigrated_sample' } = props;
  const {
    query, changeQuery, inputRef, feedback, setSelectedIndex, submenuMode, submenuIndex, setSubmenuIndex,
    digestExpanded, output, navEntries, clampedIndex, submenuActions, currentAction, executePrimaryEnter,
    executeSelection, toggleMenu, back, handleKeyDown, copyOriginal,
  } = usePalette(props);

  const activeEntry = navEntries[clampedIndex];
  const selecting = output.status === 'partition_required';
  const unavailable = output.status === 'core_unavailable';
  const menuOpen = submenuActions.length > 0;
  const canGoBack = Boolean(query || digestExpanded || menuOpen);
  const account = output.selectedPartition;
  const decision = activeEntry?.kind === 'row' ? classifyResultEnterAction(activeEntry.row) : null;
  const primaryLabel = menuOpen ? (submenuMode === 'links' ? '复制外链' : '执行操作')
    : activeEntry?.kind === 'command' ? '执行命令'
    : decision?.kind === 'copy_single_link' ? '复制外链'
    : decision?.kind === 'choose_multiple_links' ? `选择外链 (${decision.links.length})`
    : '展开操作';

  const selectedId = menuOpen ? `xh-action-${submenuIndex}` : activeEntry ? `xh-result-${clampedIndex}` : undefined;
  useLayoutEffect(() => {
    if (selectedId) document.getElementById(selectedId)?.scrollIntoView({ block: 'nearest' });
  }, [selectedId, query, digestExpanded]);

  useLayoutEffect(() => {
    if (unavailable) inputRef.current?.closest<HTMLElement>('.xh-palette')?.focus();
  }, [unavailable, inputRef]);

  return (
    <div className="xh-root xh-palette" data-xh-theme={theme} tabIndex={-1} onKeyDown={e => void handleKeyDown(e)}>
      <header className="xh-palette-header">
        <button type="button" className="xh-icon-btn" aria-label={canGoBack ? '返回上一级' : '收起搜索浮窗'}
          onClick={() => void back()}>
          {canGoBack ? <ArrowLeftIcon size={16} /> : <SearchIcon size={16} />}
        </button>
        <input
          ref={inputRef}
          type="text"
          data-xh-search-input="true"
          className="xh-search-input"
          aria-label="搜索当前账号的资料或输入命令"
          aria-controls={menuOpen ? 'xh-palette-menu' : activeEntry ? 'xh-palette-results' : undefined}
          aria-activedescendant={selectedId}
          autoComplete="off"
          spellCheck={false}
          disabled={selecting || unavailable}
          placeholder={unavailable ? '暂时无法搜索' : selecting ? '搜索本机资料' : '搜索帖子、作者或网址…'}
          value={query}
          onChange={e => changeQuery(e.target.value)}
        />
        {output.normalizedRepoQuery && (
          <span className="xh-tag xh-tag-accent xh-palette-repo" title={output.normalizedRepoQuery}>
            仓库: {output.normalizedRepoQuery}
          </span>
        )}
        {storageStatus === 'unmigrated_sample' && (
          <span className="xh-tag" data-testid="sample-watermark">演示样本</span>
        )}
        {account && (partitions.length > 1 ? (
          <button type="button" className="xh-tag" title="切换账号"
            onClick={() => { changeQuery(''); onSelectPartition(null); }}>
            <span className="xh-dot" /> @{account.displayHandle} ⇄
          </button>
        ) : (
          <span className="xh-tag"><span className="xh-dot" /> @{account.displayHandle}</span>
        ))}
      </header>

      {unavailable ? (
        <div className="xh-empty" role="alert">
          <b>本地数据服务暂时不可读，无法执行检索</b>
          <p>请检查桌面服务状态后重试。</p>
        </div>
      ) : selecting ? (
        <div className="xh-palette-body xh-palette-accounts" data-testid="partition-gate">
          {partitions.length ? (
            <>
              <strong>选择要查看的本机账号</strong>
              <p>点击账号或按对应数字键，查看该账号的资料。</p>
              {partitions.map((p, index) => (
                <button key={p.partitionId} type="button" className="xh-palette-row" data-xh-account
                  data-testid={`select-partition-${p.partitionId}`} onClick={() => onSelectPartition(p.partitionId)}>
                  <span className="xh-avatar" aria-hidden="true">{avatarInitials(p.displayName, p.displayHandle)}</span>
                  <span className="xh-palette-row-main">
                    <span className="xh-palette-row-title">@{p.displayHandle}</span>
                    {p.displayName && p.displayName.replace(/^@/, '').toLowerCase() !== p.displayHandle.toLowerCase() &&
                      <span className="xh-palette-row-line2">{p.displayName}</span>}
                  </span>
                  {index < 9 && <span className="xh-kbd">{index + 1}</span>}
                </button>
              ))}
            </>
          ) : (
            <div className="xh-empty" role="status">
              <b>尚无共享资料</b>
              <p>在扩展工作台连接桌面端，完成资料同步后即可离线搜索。</p>
            </div>
          )}
        </div>
      ) : (
        <div className="xh-palette-body">
          {!query.trim() && (navEntries.length > 0 || digestExpanded) && (
            <div className="xh-section-label">
              <span>{digestExpanded ? '今日待阅 · 浏览不会标为已读' : '最近的资料'}</span>
              {(output.dailyDigest.length > 0 || digestExpanded) && (
                <button type="button" onClick={() => changeQuery('', !digestExpanded)}>
                  {digestExpanded ? '返回全部' : `今日待阅 (${output.dailyDigest.length})`}
                </button>
              )}
            </div>
          )}
          {navEntries.length > 0 && (
            <div id="xh-palette-results" role="listbox" aria-label="检索结果" aria-busy={output.loading}>
              {navEntries.map((entry, index) => (
                <div
                  key={entry.kind === 'row' ? entry.row.postId : entry.cmd.id}
                  id={`xh-result-${index}`}
                  role="option"
                  aria-selected={index === clampedIndex}
                  className="xh-palette-row"
                  data-testid={entry.kind === 'row' ? `result-row-${entry.row.postId}` : `palette-cmd-${entry.cmd.id}`}
                  onMouseMove={() => { if (!menuOpen && index !== clampedIndex) setSelectedIndex(index); }}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => {
                    if (menuOpen) return toggleMenu();
                    setSelectedIndex(index);
                    void executePrimaryEnter(entry);
                  }}
                >
                  {entry.kind === 'row' ? <ResultContent row={entry.row} /> : (
                    <>
                      <span className="xh-avatar xh-avatar-cmd"><CommandIcon size={14} /></span>
                      <div className="xh-palette-row-main">
                        <div className="xh-palette-row-line1">
                          <span className="xh-palette-row-title">{entry.cmd.title}</span>
                          <span className="xh-tag">命令</span>
                        </div>
                        <div className="xh-palette-row-line2">{entry.cmd.subtitle}</div>
                      </div>
                      <span className="xh-kbd">↵</span>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}

          {output.loading ? (
            <div role="status" className="xh-empty">正在检索本地资料…</div>
          ) : digestExpanded && !navEntries.length ? (
            <div role="status" className="xh-empty">
              {account?.dailyDigestEnabled ? '今天暂无待阅收藏' : '今日待阅已关闭'}
            </div>
          ) : output.emptyReason && (
            <div className="xh-empty" role="status" data-testid={`empty-${output.emptyReason}`}>
              {output.emptyReason === 'unmigrated_sample' ? (
                <>
                  <b>演示样本中未找到匹配</b>
                  <p>在扩展工作台连接桌面端并完成同步，即可搜索自己的资料。</p>
                </>
              ) : (
                <>
                  <b>@{account?.displayHandle}{query.trim() ? ' 的本机资料中未找到匹配' : ' 暂无可搜索的本机资料'}</b>
                  {account?.footprintState === 'off'
                    ? <p>浏览足迹已关闭。</p>
                    : output.emptyReason === 'sources_disabled'
                      ? <p>部分资料来源尚未启用。</p>
                      : query.trim() && <p>试试作者的 @用户名或 GitHub 仓库地址。</p>}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {menuOpen && (
        <div className="xh-action-panel" id="xh-palette-menu" role="menu" aria-label="结果操作菜单">
          <div className="xh-action-head">
            <span>{submenuMode === 'links' ? '选择要复制的外链'
              : activeEntry?.kind === 'row' ? `@${activeEntry.row.authorHandle} · 操作` : '操作'}</span>
            <span className="xh-kbd">Esc</span>
          </div>
          {submenuActions.map((action, index) => (
            <button key={action.id} type="button" id={`xh-action-${index}`} role="menuitem"
              tabIndex={-1} disabled={action.disabled} data-active={index === submenuIndex}
              className="xh-action-btn" title={action.label}
              onMouseDown={e => e.preventDefault()}
              onMouseMove={() => setSubmenuIndex(index)} onClick={() => void action.run()}>
              <span className="xh-action-label">{action.label}</span>
              {action.hint && <span className="xh-action-hint">{action.hint}</span>}
              {index < 9 && <span className="xh-kbd">{index + 1}</span>}
            </button>
          ))}
        </div>
      )}

      <footer className="xh-palette-foot">
        <div className="xh-palette-feedback">
          <BrandLogo size={16} />
          <span role="status" title={feedback || undefined}>{feedback || 'X-Helper'}</span>
        </div>
        <div className="xh-palette-hints">
          {activeEntry && (
            <button type="button" className="xh-btn-ghost" disabled={currentAction?.disabled}
              onClick={() => void executeSelection()}>
              {primaryLabel} <span className="xh-kbd">↵</span>
            </button>
          )}
          {activeEntry?.kind === 'row' && !menuOpen && (
            <>
              <button type="button" className="xh-btn-ghost" title="复制原帖地址（⌘/Ctrl + Enter）" onClick={() => void copyOriginal()}>
                原帖 <span className="xh-kbd">{shortcutLabel('CommandOrControl+↵')}</span>
              </button>
              <button type="button" className="xh-btn-ghost" aria-haspopup="menu" onClick={toggleMenu}>
                操作 <span className="xh-kbd">Tab</span>
              </button>
            </>
          )}
          {(!activeEntry || menuOpen) && (
            <button type="button" className="xh-btn-ghost" onClick={() => void back()}>
              {canGoBack ? '返回' : '收起'} <span className="xh-kbd">Esc</span>
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}
