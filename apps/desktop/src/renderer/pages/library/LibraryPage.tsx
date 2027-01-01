import { bookmarkLabels, useBookmarkActions } from '../../shared/useBookmarkActions';
import { useLibrarySearch } from '../../shared/useLibrarySearch';
import { useEffect, useMemo, useState } from 'react';
import { isSafeHttpsUrl, searchSinglePartition } from '@xh/domain';
import { ArrowLeftIcon, CheckIcon, CopyIcon, ExternalIcon, LinkIcon, PinIcon } from '../../shared/Icons';
import type { DesktopWorkbenchViewProps, LibraryCategory } from '../../shared/workbench';

function avatarInitials(name: string, handle: string): string {
  const clean = name.replace(/^@/, '').trim();
  if (clean && /[\u4e00-\u9fa5]/.test(clean[0]!)) return clean[0]!;
  const src = clean || handle;
  return src.slice(0, 2).toUpperCase();
}

export function LibraryPage({
  prefs,
  partitions,
  storageStatus,
  onPinReferenceCard,
  onCopyText,
  onOpenExternal,
  onUpdateBookmarkStatus,
  onDeleteBookmark,
  records,
  selectedPartitionId,
  search,
  revision = 0,
  nowMs,
  category = 'bookmarks',
  onOpenSettings,
  onOpenRecall,
}: DesktopWorkbenchViewProps & {
  category?: LibraryCategory;
  onOpenSettings?: () => void;
  onOpenRecall?: () => void;
}) {
  const [segment, setSegment] = useState<'all' | 'unread' | 'links'>('all');
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [notice, setNotice] = useState('');

  const bookmarkFilter = category === 'bookmarks' ? segment : undefined;
  const localOutput = useMemo(
    () =>
      searchSinglePartition({
        partitionId: selectedPartitionId,
        partitions,
        records,
        query: '',
        scope: category,
        bookmarkFilter,
        nowMs: nowMs ?? Date.now(),
        storageStatus,
      }),
    [selectedPartitionId, partitions, records, category, bookmarkFilter, nowMs, storageStatus],
  );
  const searchOut = useLibrarySearch(localOutput, search, selectedPartitionId, '', revision, {
    scope: category,
    bookmarkFilter,
  });

  const filteredItems = useMemo(() => {
    return searchOut.items.filter(row => {
      if (category === 'footprints') {
        return Boolean(row.memoryBadges.footprintSeenLabel);
      }
      if (category === 'timeline') {
        return Boolean(row.memoryBadges.selfTimelineMonth);
      }
      if (!row.memoryBadges.bookmarkStatus) {
        return false;
      }
      if (segment === 'unread') {
        return row.memoryBadges.bookmarkStatus === 'unread';
      }
      if (segment === 'links') {
        return row.externalLinks.some(l => !l.isShortLink && isSafeHttpsUrl(l.url));
      }
      return true;
    });
  }, [searchOut.items, category, segment]);

  const activeRow = filteredItems.find(r => r.postId === selectedPostId) ?? filteredItems[0] ?? null;
  const title = category === 'footprints' ? '浏览足迹' : category === 'timeline' ? '个人时间轴' : '我的收藏';

  function flashNotice(msg: string) {
    setNotice(msg);
  }

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 2200);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => setNotice(''), [selectedPartitionId, activeRow?.postId, activeRow?.saveId]);

  const bookmark = useBookmarkActions(
    activeRow, searchOut, selectedPartitionId, storageStatus === 'ready' ? onUpdateBookmarkStatus : undefined,
    status => flashNotice(`收藏已更新为「${bookmarkLabels[status]}」`),
    category === 'bookmarks' ? onDeleteBookmark : undefined,
  );
  const { deletion } = bookmark;

  const shortcutAlert = (!prefs.shortcutRegistered || prefs.shortcutError) && (
    <div role="alert" className="xh-banner xh-banner-danger" style={{ marginBottom: 12 }}>
      <span>
        {!prefs.shortcutRegistered ? (
          <>
            快捷键 <b>{prefs.shortcut}</b> 注册失败
            {prefs.shortcutError ? `：${prefs.shortcutError}` : '（已被其他应用占用），仍可从菜单栏唤起搜索。'}
          </>
        ) : (
          prefs.shortcutError
        )}
      </span>
      {onOpenSettings && (
        <button type="button" className="xh-btn" style={{ height: 24, fontSize: 12 }} onClick={onOpenSettings}>
          立即改键
        </button>
      )}
    </div>
  );

  if (storageStatus === 'core_unavailable' || searchOut.status === 'core_unavailable') {
    return (
      <main className="xh-wb-full-pane">
        {shortcutAlert}
        <div className="xh-empty" role="alert">
          <b>本地数据服务暂时不可读，无法执行检索</b>
          <p style={{ fontSize: 12.5, margin: 0 }}>请检查本地服务状态后重试。</p>
        </div>
      </main>
    );
  }

  if (!partitions.length) {
    return (
      <main className="xh-wb-full-pane">
        {shortcutAlert}
        <div className="xh-empty">
          <b>尚无共享资料</b>
          <p style={{ fontSize: 12.5, margin: 0 }}>
            在浏览器扩展的工作台中连接桌面端后，即可在此同步阅读与离线搜索。
          </p>
        </div>
      </main>
    );
  }

  if (searchOut.status === 'partition_required') {
    return (
      <main className="xh-wb-full-pane">
        {shortcutAlert}
        <div className="xh-empty">
          <b>请先从左侧选择要查看的账号</b>
          <p style={{ fontSize: 12.5, margin: 0 }}>为保护多账号隐私，未选定账号前不默认读取上一活跃账号。</p>
        </div>
      </main>
    );
  }

  const safeLinks = activeRow?.externalLinks.filter(l => !l.isShortLink && isSafeHttpsUrl(l.url)) ?? [];
  const current = activeRow?.memoryBadges.bookmarkStatus;

  return (
    <>
      <section
        className={`xh-wb-list-col ${mobileDetailOpen ? 'is-detail-open' : ''}`}
        aria-label={`${title}列表`}
      >
        <div className="xh-wb-list-head">
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
            <h2 style={{ fontSize: 15, fontWeight: 600, margin: 0 }}>{title}</h2>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              {category === 'timeline' && onOpenRecall && (
                <button
                  type="button"
                  className="xh-btn-ghost"
                  style={{ height: 22, padding: '0 6px', fontSize: 12 }}
                  onClick={onOpenRecall}
                >
                  那年今日 ›
                </button>
              )}
              <span className="xh-tabular" style={{ fontSize: 12, color: 'var(--xh-text-muted)' }}>
                {filteredItems.length} 条
              </span>
            </div>
          </div>

          {category === 'bookmarks' && (
            <div className="xh-segmented" style={{ width: '100%', display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)' }}>
              <button
                type="button"
                className="xh-seg-item"
                aria-selected={segment === 'all'}
                onClick={() => setSegment('all')}
              >
                全部
              </button>
              <button
                type="button"
                className="xh-seg-item"
                aria-selected={segment === 'unread'}
                onClick={() => setSegment('unread')}
              >
                未读
              </button>
              <button
                type="button"
                className="xh-seg-item"
                aria-selected={segment === 'links'}
                onClick={() => setSegment('links')}
              >
                外链
              </button>
            </div>
          )}
        </div>

        <div className="xh-wb-list-scroll" role="listbox" aria-label="帖子列表">
          {filteredItems.length === 0 ? (
            <div className="xh-empty">
              <b>{searchOut.loading ? '正在读取本机资料…' : '暂无记录'}</b>
              <p style={{ fontSize: 12.5, margin: 0 }}>
                {searchOut.loading ? '请稍候…' : '当前筛选条件下没有内容。'}
              </p>
            </div>
          ) : (
            filteredItems.map(row => {
              const rowUnread = row.memoryBadges.bookmarkStatus === 'unread';
              return (
                <button
                  key={row.postId}
                  type="button"
                  role="option"
                  aria-selected={row.postId === activeRow?.postId}
                  className="xh-wb-item"
                  onClick={() => {
                    setSelectedPostId(row.postId);
                    setMobileDetailOpen(true);
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, width: '100%' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                      <span className="xh-avatar xh-avatar-sm">
                        {avatarInitials(row.authorName, row.authorHandle)}
                      </span>
                      <strong style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {row.authorName}
                      </strong>
                      <span style={{ fontSize: 12, color: 'var(--xh-text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        @{row.authorHandle}
                      </span>
                    </div>
                    <div className="xh-tabular" style={{ fontSize: 11.5, color: 'var(--xh-text-muted)', display: 'flex', alignItems: 'center', gap: 5, flex: 'none' }}>
                      {rowUnread && <span className="xh-dot" title="未读" />}
                      {row.memoryBadges.bookmarkStatus && <span>{bookmarkLabels[row.memoryBadges.bookmarkStatus]}</span>}
                      <span>{row.publishedDate}</span>
                    </div>
                  </div>
                  <p className="xh-wb-item-summary">
                    {row.isExcerpt ? '[节选] ' : ''}
                    {row.text}
                  </p>
                </button>
              );
            })
          )}
        </div>
      </section>

      <section
        className={`xh-wb-detail-col ${!mobileDetailOpen ? 'is-list-open' : ''}`}
        aria-label="阅读详情"
      >
        {activeRow ? (
          <>
            <header className="xh-wb-toolbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                {mobileDetailOpen && (
                  <button
                    type="button"
                    className="xh-btn-ghost"
                    onClick={() => setMobileDetailOpen(false)}
                  >
                    <ArrowLeftIcon size={14} /> 返回
                  </button>
                )}
                <span style={{ fontSize: 12.5, color: 'var(--xh-text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {activeRow.memoryBadges.bookmarkSavedDate
                    ? `收藏于 ${activeRow.memoryBadges.bookmarkSavedDate}`
                    : activeRow.memoryBadges.footprintSeenLabel ?? '本地记录'}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                <button
                  type="button"
                  className="xh-btn-ghost"
                  onClick={() => {
                    void onPinReferenceCard(activeRow);
                    void flashNotice('已置顶到临时参考卡');
                  }}
                >
                  <PinIcon size={14} /> 置顶参考窗
                </button>
                {onCopyText && (
                  <button
                    type="button"
                    className="xh-btn-ghost"
                    onClick={() => {
                      void onCopyText(activeRow.postUrl);
                      void flashNotice('已复制原帖链接');
                    }}
                  >
                    <CopyIcon size={14} /> 复制链接
                  </button>
                )}
                {onOpenExternal && (
                  <button
                    type="button"
                    className="xh-btn-ghost"
                    onClick={() => void onOpenExternal(activeRow.postUrl)}
                  >
                    <ExternalIcon size={14} /> 打开原帖
                  </button>
                )}
              </div>
            </header>

            <div className="xh-wb-detail-body">
              {shortcutAlert}

              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span className="xh-avatar" style={{ width: 34, height: 34, fontSize: 13 }}>
                  {avatarInitials(activeRow.authorName, activeRow.authorHandle)}
                </span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <strong style={{ fontSize: 14 }}>{activeRow.authorName}</strong>
                    {activeRow.isExcerpt && <span className="xh-tag xh-tag-warn">[节选]</span>}
                  </div>
                  <div className="xh-tabular" style={{ fontSize: 12, color: 'var(--xh-text-muted)' }}>
                    @{activeRow.authorHandle} · {activeRow.publishedDate}
                  </div>
                </div>
              </div>

              <p className="xh-wb-prose">{activeRow.text}</p>

              {activeRow.codeSnippet && (
                <div>
                  <pre className="xh-code" style={{ padding: '11px 14px' }}>
                    {activeRow.codeSnippet}
                  </pre>
                </div>
              )}

              {safeLinks.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--xh-text-muted)' }}>
                    相关外链 ({safeLinks.length})
                  </span>
                  {safeLinks.map(l => (
                    <div key={l.url} className="xh-wb-link-row">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        <LinkIcon size={14} style={{ color: 'var(--xh-text-muted)', flex: 'none' }} />
                        <span className="xh-wb-link-url">{l.url}</span>
                      </div>
                      {onCopyText && (
                        <button
                          type="button"
                          className="xh-btn"
                          style={{ height: 24, fontSize: 12 }}
                          onClick={() => {
                            void onCopyText(l.url);
                            void flashNotice(`已复制：${l.label}`);
                          }}
                        >
                          复制
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {deletion?.confirming ? (
              <div className="xh-wb-detail-foot xh-delete-confirm" role="group" aria-label="确认删除收藏">
                <span>删除后，桌面和扩展都将移除这条本机收藏，X 上的书签不受影响。</span>
                <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                  <button type="button" className="xh-btn" onClick={deletion.cancel}>取消</button>
                  <button type="button" className="xh-btn xh-btn-danger" disabled={deletion.disabled}
                    onClick={() => void deletion.confirm()}>确认删除</button>
                </div>
              </div>
            ) : (
            <footer className="xh-wb-detail-foot">
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                {current && (
                  <span className="xh-tag" data-testid="desktop-bookmark-status">{bookmarkLabels[current]}</span>
                )}
                <span role={bookmark.error ? 'alert' : 'status'} title={bookmark.error || undefined}
                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {bookmark.error || notice || (storageStatus === 'unmigrated_sample' ? '演示样本 · 本地预览' : '已保存到本机')}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                {deletion && (
                  <button type="button" className="xh-btn-ghost" style={{ height: 26 }}
                    disabled={deletion.disabled} onClick={deletion.begin}>删除收藏</button>
                )}
                {bookmark.actions.map(action => (
                  <button
                    key={action.id}
                    type="button"
                    className={action.id === 'read' ? 'xh-btn-primary' : 'xh-btn'}
                    style={{ height: 26 }}
                    disabled={action.disabled}
                    onClick={() => void action.run()}
                  >
                    {action.id === 'read' && <CheckIcon size={14} />} {action.label}
                  </button>
                ))}
              </div>
            </footer>
            )}
          </>
        ) : (
          <div className="xh-wb-detail-body">
            {shortcutAlert}
            <div className="xh-empty">
              <b>选择一条记录查看详情</b>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
