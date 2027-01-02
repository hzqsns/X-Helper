import { isValidNumericPostId, isValidSafeHttpsUrl } from '@xh/contracts';
import type { LibraryReply } from '../../messaging/registry';
import './library-reader.css';

type Item = NonNullable<LibraryReply['items']>[number];

function author(item: Item) {
  const name = item.authorName?.trim();
  const handle = item.authorHandle?.trim().replace(/^@/, '');
  const distinct = name && name.replace(/^@/, '').toLowerCase() !== handle?.toLowerCase();
  const label = distinct ? name : handle ? `@${handle}` : `帖子 #${item.postId}`;
  return { label, secondary: distinct && handle ? `@${handle}` : '' };
}

export function LibrarySummary({ item }: { item: Item }) {
  const { label, secondary } = author(item);
  return (
    <>
      <span className="xh-ext-library-line">
        <strong title={[label, secondary].filter(Boolean).join(' ')}>{label}</strong>
        {item.bookmarkStatus === 'unread' && <span className="xh-status-dot" aria-label="未读" title="未读" />}
        {item.bookmarkStatus === 'archived' && <span>已归档</span>}
        {item.publishedDate && <time>{item.publishedDate}</time>}
      </span>
      <span className="xh-ext-library-summary">{item.isExcerpt && '[节选] '}{item.text}</span>
    </>
  );
}

export function OriginalPostLink({ item }: { item: Item }) {
  if (!item.authorHandle || !/^[a-z0-9_]{1,15}$/i.test(item.authorHandle) ||
    !isValidNumericPostId(item.postId) ||
    item.postUrl !== `https://x.com/${item.authorHandle}/status/${item.postId}`) return null;
  return (
    <a href={item.postUrl} target="_blank" rel="noopener noreferrer" className="xh-ext-link-btn">
      打开原帖 ↗
    </a>
  );
}

export function LibraryReader({ item }: { item: Item }) {
  const { label, secondary } = author(item);
  const links = [...new Set(item.externalLinks?.filter(({ url, isShortLink }) => {
    if (isShortLink || !isValidSafeHttpsUrl(url)) return false;
    const parsed = new URL(url);
    return !parsed.username && !parsed.password && !/(^|\.)t\.co\.?$/.test(parsed.hostname);
  }).map(link => link.url))];
  return (
    <div className="xh-ext-library-body">
      <article>
        <header>
          <strong>{label}</strong>
          <span>{[secondary, item.publishedDate, item.hasImageSnapshot === true && '含图片快照'].filter(Boolean).join(' · ')}</span>
          {item.isExcerpt && <span title="仅保存了当时已展开的可见正文" className="xh-ext-excerpt">[节选]</span>}
        </header>
        {item.text && <p>{item.text}</p>}
        {links.length > 0 && (
          <section aria-label="相关外链">
            <h3>相关外链 ({links.length})</h3>
            {links.map(url => <span key={url}>{url}</span>)}
          </section>
        )}
      </article>
    </div>
  );
}
