import type { ChangeBookmark } from '../../shared/useBookmarkActions';
import { usePalette } from './model/usePalette';
import { type LibrarySearchProps } from '../../shared/useLibrarySearch';
import { classifyResultEnterAction, isSafeHttpsUrl } from '@xh/domain';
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

function avatarInitials(name: string, handle: string): string {
  const clean = name.replace(/^@/, '').trim();
  if (clean && /[\u4e00-\u9fa5]/.test(clean[0]!)) return clean[0]!;
  const src = clean || handle;
  return src.slice(0, 2).toUpperCase();
}

export function QuickPaletteView(props: QuickPaletteViewProps) {
  const { theme, partitions, host, onSelectPartition, storageStatus = 'unmigrated_sample' } = props;
  const {
    query,
    setQuery,
    inputRef,
    feedback,
    setSelectedIndex,
    submenuMode,
    setSubmenuMode,
    submenuIndex,
    setSubmenuIndex,
    digestExpanded,
    setDigestExpanded,
    output,
    navEntries,
    clampedIndex,
    submenuActions,
    executePrimaryEnter,
    handleKeyDown,
  } = usePalette(props);

  const activeEntry = navEntries[clampedIndex] ?? null;
  let primaryEnterLabel = '展开操作';
  if (activeEntry?.kind === 'command') {
    primaryEnterLabel = '执行命令';
  } else if (activeEntry?.kind === 'row') {
    const decision = classifyResultEnterAction(activeEntry.row);
    if (decision.kind === 'copy_single_link') primaryEnterLabel = '复制外链';
    else if (decision.kind === 'choose_multiple_links') primaryEnterLabel = `选择外链 (${decision.links.length})`;
    else primaryEnterLabel = '展开操作';
  }

  return (
    <div className="xh-root xh-palette" data-xh-theme={theme} onKeyDown={e => void handleKeyDown(e)}>
      <header className="xh-palette-header">
        <button
          type="button"
          className="xh-icon-btn"
          aria-label={query || submenuMode !== 'none' ? '返回上一级' : '收起搜索浮窗'}
          onClick={() => {
            if (submenuMode !== 'none') setSubmenuMode('none');
            else if (query) setQuery('');
            else void host.dismissAndRestoreFocus('escape_cancel');
          }}
        >
          {query || submenuMode !== 'none' ? <ArrowLeftIcon size={16} /> : <SearchIcon size={16} />}
        </button>

        <input
          ref={inputRef}
          type="text"
          data-xh-search-input="true"
          className="xh-search-input"
          aria-label="搜索当前分区资料或输入命令"
          disabled={output.status === 'partition_required' || output.status === 'core_unavailable'}
          placeholder={
            output.status === 'partition_required'
              ? '请先选择要查看的本机账号…'
              : '搜索帖子、作者或网址…'
          }
          value={query}
          onChange={e => {
            setQuery(e.target.value);
            setSelectedIndex(0);
            setSubmenuMode('none');
            setDigestExpanded(false);
          }}
        />

        {output.normalizedRepoQuery && (
          <span className="xh-tag xh-tag-accent">仓库: {output.normalizedRepoQuery}</span>
        )}

        {storageStatus === 'unmigrated_sample' && (
          <span className="xh-tag" data-testid="sample-watermark">
            演示样本
          </span>
        )}

        {output.selectedPartition ? (
          <button
            type="button"
            className="xh-tag"
            onClick={() => {
              if (partitions.length > 1) onSelectPartition(null);
            }}
          >
            <span className="xh-dot" />
            <span>
              @{output.selectedPartition.displayHandle}
              {partitions.length > 1 ? ' ⇄' : ''}
            </span>
          </button>
        ) : (
          <span className="xh-tag">
            <span className="xh-dot xh-dot-warn" />
            <span>未选账号</span>
          </span>
        )}
      </header>

      {output.status === 'partition_required' ? (
        <div className="xh-palette-body" style={{ padding: '24px 22px' }} data-testid="partition-gate">
          <div style={{ marginBottom: 14 }}>
            <strong style={{ fontSize: 15, display: 'block', marginBottom: 4 }}>
              选择要查看的本机账号
            </strong>
            <span style={{ fontSize: 12.5, color: 'var(--xh-text-muted)' }}>
              为保护多账号隐私，选择前不显示任何收藏、足迹或每日回顾（支持按数字键 1 / 2 选择）：
            </span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {partitions.map((p, idx) => (
              <button
                key={p.partitionId}
                type="button"
                className="xh-palette-row"
                style={{
                  border: '1px solid var(--xh-border)',
                  textAlign: 'left',
                  justifyContent: 'space-between',
                }}
                data-testid={`select-partition-${p.partitionId}`}
                onClick={() => onSelectPartition(p.partitionId)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="xh-avatar">{avatarInitials(p.displayName, p.displayHandle)}</span>
                  <div>
                    <b style={{ display: 'block', fontSize: 13.5 }}>@{p.displayHandle}</b>
                    <small style={{ color: 'var(--xh-text-muted)', fontSize: 12 }}>
                      {p.displayName}
                    </small>
                  </div>
                </div>
                <span className="xh-kbd">{idx + 1}</span>
              </button>
            ))}
          </div>
        </div>
      ) : output.status === 'core_unavailable' ? (
        <div className="xh-palette-body">
          <div className="xh-empty" role="alert">
            <b>本地数据服务暂时不可读，无法执行检索</b>
            <p style={{ fontSize: 12.5, margin: 0 }}>
              请检查 X-Helper 桌面服务状态后重试（不会伪装为 0 条匹配结果）。
            </p>
          </div>
        </div>
      ) : (
        <div className="xh-palette-body" role="listbox" aria-label="检索结果">
          {!query.trim() && (
            <div className="xh-section-label">
              <span>{digestExpanded ? '每日回顾（查看列表不会自动标为已读）' : '最近保存与浏览'}</span>
              {output.dailyDigest.length > 0 && (
                <button
                  type="button"
                  style={{ color: 'var(--xh-accent)', fontSize: 12, fontWeight: 500 }}
                  onClick={() => setDigestExpanded(d => !d)}
                >
                  {digestExpanded ? '返回全部' : `今日待阅 (${output.dailyDigest.length})`}
                </button>
              )}
            </div>
          )}

          {navEntries.map((entry, idx) => {
            const isSelected = idx === clampedIndex;
            if (entry.kind === 'command') {
              return (
                <div
                  key={entry.cmd.id}
                  role="option"
                  aria-selected={isSelected}
                  className="xh-palette-row"
                  data-testid={`palette-cmd-${entry.cmd.id}`}
                  onMouseEnter={() => {
                    if (submenuMode === 'none') setSelectedIndex(idx);
                  }}
                  onClick={() => void executePrimaryEnter(entry)}
                >
                  <span className="xh-avatar xh-avatar-cmd">
                    <CommandIcon size={14} />
                  </span>
                  <div className="xh-palette-row-main">
                    <div className="xh-palette-row-line1">
                      <span className="xh-palette-row-title">{entry.cmd.title}</span>
                      <span className="xh-tag">命令</span>
                    </div>
                    <div className="xh-palette-row-line2">{entry.cmd.subtitle}</div>
                  </div>
                  <div className="xh-palette-row-meta">
                    <span className="xh-kbd">↵</span>
                  </div>
                </div>
              );
            }

            const { row } = entry;
            const safeLinks = row.externalLinks.filter(l => !l.isShortLink && isSafeHttpsUrl(l.url));
            const shortOnly = safeLinks.length === 0 && row.externalLinks.some(l => l.isShortLink);

            const secondaryParts: string[] = [`@${row.authorHandle}`];
            if (safeLinks.length === 1) secondaryParts.push(safeLinks[0]!.label);
            else if (safeLinks.length > 1) secondaryParts.push(`${safeLinks[0]!.label} 等 ${safeLinks.length} 条外链`);
            else if (shortOnly) secondaryParts.push(row.externalLinks[0]!.label);

            if (row.memoryBadges.bookmarkSavedDate) {
              secondaryParts.push(
                row.memoryBadges.bookmarkStatus === 'read'
                  ? '我的收藏 · 已读'
                  : row.memoryBadges.bookmarkStatus === 'archived'
                    ? '我的收藏 · 已归档'
                    : '我的收藏 · 未读',
              );
            } else if (row.memoryBadges.selfTimelineMonth) {
              secondaryParts.push(`本人时间轴 · ${row.memoryBadges.selfTimelineMonth}`);
            } else if (row.memoryBadges.footprintSeenLabel) {
              secondaryParts.push(row.memoryBadges.footprintSeenLabel);
            }

            const isUnread = row.memoryBadges.bookmarkStatus === 'unread';
            const SourceGlyph = row.memoryBadges.bookmarkSavedDate
              ? BookIcon
              : row.memoryBadges.selfTimelineMonth
                ? CalendarIcon
                : ClockIcon;

            return (
              <div
                key={row.postId}
                role="option"
                aria-selected={isSelected}
                className="xh-palette-row"
                data-testid={`result-row-${row.postId}`}
                onMouseEnter={() => {
                  if (submenuMode === 'none') setSelectedIndex(idx);
                }}
                onClick={() => {
                  setSelectedIndex(idx);
                  void executePrimaryEnter(entry);
                }}
              >
                <span className="xh-avatar">{avatarInitials(row.authorName, row.authorHandle)}</span>
                <div className="xh-palette-row-main">
                  <div className="xh-palette-row-line1">
                    {isUnread && <span className="xh-dot" title="未读收藏" />}
                    <span className="xh-palette-row-title">{row.text}</span>
                    {row.isExcerpt && <span className="xh-tag xh-tag-warn">[节选]</span>}
                  </div>
                  <div className="xh-palette-row-line2">{secondaryParts.join(' · ')}</div>
                </div>
                <div className="xh-palette-row-meta">
                  <span>{row.publishedDate}</span>
                  <SourceGlyph size={13} style={{ opacity: 0.72 }} />
                </div>
              </div>
            );
          })}

          {output.loading && (
            <div role="status" className="xh-empty">
              正在检索本地资料…
            </div>
          )}

          {output.emptyReason && (
            <div className="xh-empty" data-testid={`empty-${output.emptyReason}`}>
              {output.emptyReason === 'unmigrated_sample' && (
                <>
                  <b>桌面库暂无匹配</b>
                  <p style={{ fontSize: 12.5, margin: 0 }}>
                    浏览器扩展内的已有收藏连接桌面后即可离线搜索。
                  </p>
                </>
              )}
              {output.emptyReason === 'sources_disabled' && (
                <>
                  <b>未找到匹配（当前浏览足迹已关闭）</b>
                  <p style={{ fontSize: 12.5, margin: 0 }}>
                    仅检索了 @{output.selectedPartition?.displayHandle} 的收藏与个人时间轴。
                  </p>
                </>
              )}
              {output.emptyReason === 'checked_no_match' && (
                <>
                  <b>已查 @{output.selectedPartition?.displayHandle}（收藏 · 时间轴 · 足迹），未找到匹配</b>
                  <p style={{ fontSize: 12.5, margin: 0 }}>可尝试输入作者 @用户名或 GitHub 仓库 owner/repo。</p>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {submenuMode !== 'none' && submenuActions.length > 0 && (
        <div className="xh-action-panel" role="menu" aria-label="结果操作菜单">
          <div className="xh-action-head">
            <span>
              {submenuMode === 'links'
                ? '选择要复制的外链'
                : activeEntry?.kind === 'row'
                  ? `@${activeEntry.row.authorHandle} · 操作`
                  : '操作'}
            </span>
            <span className="xh-kbd">Esc</span>
          </div>
          {submenuActions.map((act, aIdx) => (
            <button
              key={act.id}
              type="button"
              role="menuitem"
              disabled={act.disabled}
              aria-selected={aIdx === submenuIndex}
              className="xh-action-btn"
              onMouseEnter={() => setSubmenuIndex(aIdx)}
              onClick={() => void act.run()}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {act.label}
              </span>
              <span className="xh-kbd">{act.hint}</span>
            </button>
          ))}
        </div>
      )}

      <footer className="xh-palette-foot">
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <BrandLogo size={16} />
          <span role="status" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--xh-text-secondary)', fontWeight: 500 }}>
            {feedback || 'X-Helper'}
          </span>
        </div>

        {output.status === 'ok' ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
            <button
              type="button"
              className="xh-btn-ghost"
              style={{ height: 24, padding: '0 6px', fontSize: 12 }}
              onClick={() => {
                if (activeEntry) void executePrimaryEnter(activeEntry);
              }}
            >
              <span>{primaryEnterLabel}</span>
              <span className="xh-kbd">↵</span>
            </button>
            <span style={{ width: 1, height: 13, background: 'var(--xh-border-strong)' }} />
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span>原帖</span>
              <span className="xh-kbd">⌘↵</span>
            </span>
            <span style={{ width: 1, height: 13, background: 'var(--xh-border-strong)' }} />
            <button
              type="button"
              className="xh-btn-ghost"
              style={{ height: 24, padding: '0 6px', fontSize: 12 }}
              onClick={() => {
                if (activeEntry?.kind === 'row') {
                  setSubmenuMode(m => (m === 'none' ? 'actions' : 'none'));
                  setSubmenuIndex(0);
                }
              }}
            >
              <span>操作</span>
              <span className="xh-kbd">Tab</span>
            </button>
          </div>
        ) : (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span>收起</span>
            <span className="xh-kbd">Esc</span>
          </span>
        )}
      </footer>
    </div>
  );
}
