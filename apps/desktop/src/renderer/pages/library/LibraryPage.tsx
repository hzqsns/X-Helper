import { bookmarkLabels, useBookmarkActions } from '../../shared/useBookmarkActions';
import { useLibrarySearch } from '../../shared/useLibrarySearch';
import { useEffect, useMemo, useRef, useState } from 'react';
import { isValidNumericPostId, isValidSafeHttpsUrl, type ExternalLink, type SearchResultRow } from '@xh/contracts';
import { searchSinglePartition } from '@xh/domain';
import { ArrowLeftIcon, BookIcon, CheckIcon, CopyIcon, ExternalIcon, LinkIcon, PinIcon } from '../../shared/Icons';
import type { DesktopWorkbenchViewProps, LibraryCategory } from '../../shared/workbench';
import './library.css';

function author(row: SearchResultRow) {
  const name = row.authorName.trim();
  const handle = row.authorHandle.trim().replace(/^@/, '');
  const distinct = name && name.replace(/^@/, '').toLowerCase() !== handle.toLowerCase();
  const label = distinct ? name : handle ? `@${handle}` : `帖子 #${row.postId}`;
  const chars = Array.from(label.replace(/^@/, ''));
  const initials = /[a-z0-9]/i.test(chars[0] ?? '') ? chars.slice(0, 2).join('').toUpperCase() : chars[0];
  return { label, initials, secondary: distinct && handle ? `@${handle}` : '' };
}

function showLink({ url, isShortLink }: ExternalLink) {
  if (isShortLink || !isValidSafeHttpsUrl(url)) return false;
  const parsed = new URL(url);
  return !parsed.username && !parsed.password && !/(^|\.)t\.co\.?$/.test(parsed.hostname);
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
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const actionSeq = useRef(0);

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
        return row.externalLinks.some(showLink);
      }
      return true;
    });
  }, [searchOut.items, category, segment]);

  const activeRow = filteredItems.find(r => r.postId === selectedPostId) ?? filteredItems[0] ?? null;
  const title = category === 'footprints' ? '浏览足迹' : category === 'timeline' ? '个人时间轴' : '我的收藏';

  async function runReaderAction(
    action: () => Promise<void | { ok: boolean }>,
    success: string,
    failure: string,
  ) {
    const seq = ++actionSeq.current;
    setNotice(undefined);
    try {
      const result = await action();
      if (seq !== actionSeq.current) return;
      if (result && !result.ok) setNotice({ text: failure, error: true });
      else if (success) setNotice({ text: success });
    } catch {
      if (seq === actionSeq.current) setNotice({ text: failure, error: true });
    }
  }

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    setNotice(undefined);
    return () => { actionSeq.current += 1; };
  }, [selectedPartitionId, activeRow?.postId, activeRow?.saveId]);

  const bookmark = useBookmarkActions(
    activeRow, searchOut, selectedPartitionId, storageStatus === 'ready' ? onUpdateBookmarkStatus : undefined,
    status => setNotice({ text: `收藏已更新为「${bookmarkLabels[status]}」` }),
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
        <section className="xh-empty xh-library-guide xh-connect-guide" aria-labelledby="xh-connect-title">
          <BookIcon size={28} />
          <h2 id="xh-connect-title">尚无共享资料</h2>
          <p>共享后，即使关闭 Chrome，也能在这里阅读和搜索收藏。</p>
          <ol aria-label="从浏览器扩展连接">
            <li>在已登录的 X 页面打开 X-Helper 扩展，点击「打开工作台」，进入「设置与存储」。</li>
            <li>选择或新建资料库，填写浏览器名称，点击「连接桌面」。在桌面弹窗核对账号、资料库尾号和权限，再确认配对。</li>
            <li>回到扩展，点击「切换到桌面共享」。核对共享范围后再确认切换。</li>
          </ol>
        </section>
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

  const safeLinks = [...new Set(activeRow?.externalLinks.filter(showLink).map(link => link.url))];
  const hasPostUrl = activeRow && isValidNumericPostId(activeRow.postId) &&
    /^[a-z0-9_]{1,15}$/i.test(activeRow.authorHandle) &&
    activeRow.postUrl === `https://x.com/${activeRow.authorHandle}/status/${activeRow.postId}`;
  const byline = activeRow && author(activeRow);
  const emptyBookmarks = category === 'bookmarks' && segment === 'all' && !searchOut.loading;
  const showDetail = mobileDetailOpen && !!activeRow;
  const current = activeRow?.memoryBadges.bookmarkStatus;

  return (
    <>
      <section
        className={`xh-wb-list-col xh-library-list ${showDetail ? 'is-detail-open' : ''}`}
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
                当前显示 {filteredItems.length} 条
              </span>
            </div>
          </div>

          {category === 'bookmarks' && (
            <div className="xh-segmented" role="group" aria-label="筛选收藏" style={{ width: '100%', display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)' }}>
              <button
                type="button"
                className="xh-seg-item"
                aria-pressed={segment === 'all'}
                onClick={() => setSegment('all')}
              >
                全部
              </button>
              <button
                type="button"
                className="xh-seg-item"
                aria-pressed={segment === 'unread'}
                onClick={() => setSegment('unread')}
              >
                未读
              </button>
              <button
                type="button"
                className="xh-seg-item"
                aria-pressed={segment === 'links'}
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
              <b>{searchOut.loading ? '正在读取本机资料…' : emptyBookmarks ? '还没有收藏' : '暂无记录'}</b>
              {!searchOut.loading && (
                <p>{emptyBookmarks ? '在 X 原帖页打开扩展，点击「保存当前原帖」。' : '当前筛选条件下没有内容。'}</p>
              )}
            </div>
          ) : (
            filteredItems.map(row => {
              const status = row.memoryBadges.bookmarkStatus;
              const { label, initials, secondary } = author(row);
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
                  <span className="xh-library-summary-head">
                    <span className="xh-avatar xh-avatar-sm" aria-hidden="true">{initials}</span>
                    <strong title={[label, secondary].filter(Boolean).join(' ')}>{label}</strong>
                    {status && (
                      <span className={status === 'unread' ? 'xh-dot' : 'xh-library-status'}
                        title={bookmarkLabels[status]} aria-label={bookmarkLabels[status]}>
                        {status === 'archived' && bookmarkLabels[status]}
                      </span>
                    )}
                    {row.publishedDate && <time className="xh-tabular">{row.publishedDate}</time>}
                  </span>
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
        className={`xh-wb-detail-col xh-library-reader ${!showDetail ? 'is-list-open' : ''}`}
        aria-label="阅读详情"
      >
        {activeRow && byline ? (
          <>
            <header className="xh-wb-toolbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                {mobileDetailOpen && (
                  <button
                    type="button"
                    className="xh-btn-ghost xh-library-back"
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

              <div className="xh-library-actions">
                <button
                  type="button"
                  className="xh-btn-ghost"
                  onClick={() => void runReaderAction(
                    () => onPinReferenceCard(activeRow), '已置顶到临时参考卡', '置顶失败，请重试',
                  )}
                >
                  <PinIcon size={14} /> 置顶参考窗
                </button>
                {onCopyText && hasPostUrl && (
                  <button
                    type="button"
                    className="xh-btn-ghost"
                    onClick={() => void runReaderAction(
                      () => onCopyText(activeRow.postUrl), '已复制原帖链接', '复制失败，请重试',
                    )}
                  >
                    <CopyIcon size={14} /> 复制链接
                  </button>
                )}
                {onOpenExternal && hasPostUrl && (
                  <button
                    type="button"
                    className="xh-btn-ghost"
                    onClick={() => void runReaderAction(
                      () => onOpenExternal(activeRow.postUrl), '', '无法打开原帖，请重试',
                    )}
                  >
                    <ExternalIcon size={14} /> 打开原帖
                  </button>
                )}
              </div>
            </header>

            <div className="xh-wb-detail-body" key={`${selectedPartitionId}:${activeRow.postId}`}>
              {shortcutAlert}
              <article className="xh-library-article">
                <header className="xh-library-byline">
                  <span className="xh-avatar" aria-hidden="true">{byline.initials}</span>
                  <div>
                    <strong>{byline.label}</strong>
                    <div className="xh-tabular">
                      {[byline.secondary, activeRow.publishedDate,
                        activeRow.memoryBadges.hasImageSnapshot === true && '含图片快照',
                      ].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  {activeRow.isExcerpt && <span className="xh-tag xh-tag-warn">[节选]</span>}
                </header>

                {activeRow.text && <p className="xh-wb-prose">{activeRow.text}</p>}
                {activeRow.codeSnippet && <pre className="xh-code">{activeRow.codeSnippet}</pre>}

                {safeLinks.length > 0 && (
                  <section className="xh-library-links" aria-label="相关外链">
                    <h3><LinkIcon size={14} /> 相关外链 ({safeLinks.length})</h3>
                    {safeLinks.map(url => (
                      <div key={url} className="xh-wb-link-row">
                        <span className="xh-wb-link-url">{url}</span>
                        {onCopyText && (
                          <button type="button" className="xh-btn"
                            onClick={() => void runReaderAction(
                              () => onCopyText(url), '已复制外链', '复制失败，请重试',
                            )}>
                            复制
                          </button>
                        )}
                      </div>
                    ))}
                  </section>
                )}
              </article>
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
                <div>
                  {bookmark.error && <div role="alert">{bookmark.error}</div>}
                  {notice ? <div role={notice.error ? 'alert' : 'status'}>{notice.text}</div>
                    : !bookmark.error && <span>{storageStatus === 'unmigrated_sample' ? '演示样本 · 本地预览' : '已保存到本机'}</span>}
                </div>
              </div>
              <div className="xh-library-actions">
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
                    onClick={() => { setNotice(undefined); void action.run(); }}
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
            <div className="xh-empty xh-library-guide">
              {emptyBookmarks ? (
                <>
                  <BookIcon size={28} />
                  <b>把想再读的帖子留在这里</b>
                  <p>收藏同步到桌面后，关闭浏览器也能在这里阅读。</p>
                </>
              ) : <b>{searchOut.loading ? '正在读取…' : '暂无可阅读的记录'}</b>}
            </div>
          </div>
        )}
      </section>
    </>
  );
}
