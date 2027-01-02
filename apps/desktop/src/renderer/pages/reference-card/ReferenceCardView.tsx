import { useEffect, useRef, useState } from 'react';
import { isValidSafeHttpsUrl } from '@xh/contracts';
import type { ReferenceCardData } from '../../../ipc/registry';
import { BookIcon, CheckIcon, CloseIcon, CopyIcon, LinkIcon, MinusIcon, PinIcon } from '../../shared/Icons';
import './reference-card.css';

export interface ReferenceCardViewProps {
  theme: 'light' | 'dark';
  card: ReferenceCardData | null;
  currentDesktopPartitionId: string | null;
  revision?: number;
  onCopyText: (text: string) => Promise<void>;
  onSaveCard?: (cardId: string, confirmCrossPartition?: boolean, restoreToken?: string) => Promise<{
    ok: boolean;
    requiresConfirm?: boolean;
    restoreToken?: string;
    savedHandle?: string;
    error?: string;
    state?: { revision?: number };
  }>;
  onCloseDestroy: (cardId: string) => Promise<void>;
}

type SaveState =
  | { kind: 'idle' | 'saving' | 'uncertain' }
  | { kind: 'error'; message: string }
  | { kind: 'confirm'; selected: string | null }
  | { kind: 'restore'; selected: string | null; token: string; crossConfirmed: boolean }
  | { kind: 'saved'; revision: number; fromSnapshot: boolean };

function visibleLinks(card: ReferenceCardData) {
  const seen = new Set<string>();
  return card.row.externalLinks.flatMap(link => {
    if (seen.has(link.url) || !isValidSafeHttpsUrl(link.url)) return [];
    const parsed = new URL(link.url);
    if (parsed.username || parsed.password) return [];
    seen.add(link.url);
    const short = link.isShortLink || /(^|\.)t\.co\.?$/.test(parsed.hostname);
    return [{ url: link.url, label: link.url.replace(/^https:\/\//i, ''), short }];
  });
}

export function ReferenceCardView(props: ReferenceCardViewProps) {
  if (!props.card) {
    return (
      <div className="xh-root xh-refcard" data-xh-theme={props.theme}>
        <div className="xh-empty">
          <b>暂无置顶参考卡</b>
          <p>从搜索结果或工作台置顶一条帖子，关闭后清除临时内容。</p>
        </div>
      </div>
    );
  }

  // Each card owns its transient UI. Late replies cannot affect its replacement.
  return <ActiveReferenceCard key={props.card.cardId} {...props} card={props.card} />;
}

function ActiveReferenceCard({
  theme,
  card,
  currentDesktopPartitionId,
  revision = 0,
  onCopyText,
  onSaveCard,
  onCloseDestroy,
}: ReferenceCardViewProps & { card: ReferenceCardData }) {
  const { row, sourceDisplayHandle, cardId } = card;
  const [folded, setFolded] = useState(false);
  const [save, setSave] = useState<SaveState>(() =>
    (row.saveId || row.memoryBadges.bookmarkStatus || row.memoryBadges.bookmarkSavedDate) &&
      row.partitionId === card.sourcePartitionId
      ? { kind: 'saved', revision, fromSnapshot: true }
      : { kind: 'idle' },
  );
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const copySequence = useRef(0);
  const pendingSave = useRef(false);
  const latestRevision = useRef(revision);
  latestRevision.current = revision;
  const selection = useRef(currentDesktopPartitionId);
  selection.current = currentDesktopPartitionId;

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 2400);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    setSave(prev => prev.kind === 'restore' || prev.kind === 'confirm' ? { kind: 'idle' } : prev);
  }, [currentDesktopPartitionId]);

  const mismatch = currentDesktopPartitionId !== null && currentDesktopPartitionId !== card.sourcePartitionId;
  const confirmation = (save.kind === 'restore' || save.kind === 'confirm') &&
    save.selected === currentDesktopPartitionId ? save : null;
  // A new library revision may mean the bookmark was removed elsewhere. It is
  // not proof of deletion. Only a new explicit action can request a restore.
  const saved = save.kind === 'saved' && revision <= save.revision;
  const blocked = saved || save.kind === 'saving' || save.kind === 'uncertain';
  const authorHandle = row.authorHandle.trim().replace(/^@/, '');
  const name = row.authorName.trim();
  const distinctName = name && name.replace(/^@/, '').toLowerCase() !== authorHandle.toLowerCase();
  const links = visibleLinks(card);

  async function copy(text: string, message: string) {
    const seq = ++copySequence.current;
    setNotice(undefined);
    try {
      await onCopyText(text);
      if (seq === copySequence.current) setNotice({ text: message });
    } catch {
      if (seq === copySequence.current) setNotice({ text: '复制失败，请重试', error: true });
    }
  }

  async function handleSave(confirmed = false, restoreToken?: string) {
    if (!onSaveCard || blocked || pendingSave.current) return;
    const selected = currentDesktopPartitionId;
    if (mismatch && !confirmed) {
      setSave({ kind: 'confirm', selected });
      return;
    }
    pendingSave.current = true;
    setSave({ kind: 'saving' });
    try {
      const result = await onSaveCard(cardId, confirmed, restoreToken);
      if (result.requiresConfirm || (!result.ok && result.restoreToken && !restoreToken)) {
        if (selection.current !== selected) {
          setSave({ kind: 'idle' });
        } else if (result.requiresConfirm) {
          setSave({ kind: 'confirm', selected });
        } else if (result.restoreToken) {
          setSave({ kind: 'restore', selected, token: result.restoreToken, crossConfirmed: confirmed });
        }
      } else if (result.ok && (!result.savedHandle || result.savedHandle === sourceDisplayHandle)) {
        setSave({ kind: 'saved', revision: result.state?.revision ?? latestRevision.current, fromSnapshot: false });
      } else if (!result.ok && result.error && !/待核对|超时|TIMEOUT_UNCONFIRMED/.test(result.error)) {
        setSave({ kind: 'error', message: result.error });
      } else {
        setSave({ kind: 'uncertain' });
      }
    } catch {
      setSave({ kind: 'uncertain' });
    } finally {
      pendingSave.current = false;
    }
  }

  function saveLabel() {
    if (save.kind === 'saving') return '保存中…';
    if (save.kind === 'uncertain') return '待核对';
    if (save.kind !== 'saved') return '保存收藏';
    if (!saved) return '重新保存';
    return save.fromSnapshot ? '置顶时已收藏' : `已保存到 @${sourceDisplayHandle}`;
  }

  return (
    <div className="xh-root xh-refcard" data-xh-theme={theme} data-xh-card-id={cardId}>
      <header className="xh-refcard-head">
        <div className="xh-ref-owner">
          <PinIcon size={14} />
          <span className={`xh-tag ${mismatch ? 'xh-tag-warn' : 'xh-tag-accent'}`}>
            来自 @{sourceDisplayHandle}
          </span>
          <span>{folded ? `@${authorHandle}` : row.isSyntheticSample ? '演示样本' : '临时参考'}</span>
        </div>
        <div className="xh-ref-controls">
          <button type="button" className="xh-icon-btn" aria-expanded={!folded}
            aria-label={folded ? '展开参考卡' : '折叠参考卡'}
            title={folded ? '展开' : '折叠'} onClick={() => setFolded(value => !value)}>
            <MinusIcon size={14} />
          </button>
          <button type="button" className="xh-icon-btn" aria-label="关闭并销毁参考卡"
            title="关闭并清除临时内容" onClick={() => void onCloseDestroy(cardId)}>
            <CloseIcon size={14} />
          </button>
        </div>
      </header>

      {!folded && (
        <>
          <div className="xh-refcard-body">
            <div className="xh-ref-byline">
              <b>{distinctName ? name : `@${authorHandle}`}</b>
              {distinctName && <span>@{authorHandle}</span>}
              <time>{row.publishedDate}</time>
              {row.isExcerpt && <span className="xh-tag xh-tag-warn">[节选]</span>}
            </div>
            {row.text.trim() && <p dir="auto">{row.text}</p>}

            {row.codeSnippet && (
              <div className="xh-ref-code">
                <pre className="xh-code">{row.codeSnippet}</pre>
                <button type="button" className="xh-btn"
                  onClick={() => void copy(row.codeSnippet!, '已复制代码片段')}>
                  <CopyIcon size={13} /> 复制代码片段
                </button>
              </div>
            )}

            {links.map(link => (
              <div key={link.url} className="xh-wb-link-row">
                <LinkIcon size={13} />
                {link.short && <span className="xh-tag xh-tag-warn">[短链]</span>}
                <span className="xh-wb-link-url" title={link.url}>{link.label}</span>
                <button type="button" className="xh-btn" aria-label={`复制链接 ${link.label}`}
                  onClick={() => void copy(link.url, link.short ? '已复制短链' : '已复制外链')}>
                  复制
                </button>
              </div>
            ))}
          </div>

          {confirmation && (
            <div className="xh-ref-confirm" role="group"
              aria-label={confirmation.kind === 'restore' ? '确认重新收藏' : '确认保存账号'}>
              {confirmation.kind === 'restore'
                ? <span>这条本机收藏已删除。重新保存将为 @{sourceDisplayHandle} 创建一条新收藏。</span>
                : <span>该卡片来自 <b>@{sourceDisplayHandle}</b>，将保存至该账号的收藏，不会混入其他账号。</span>}
              <div>
                <button type="button" className="xh-btn" onClick={() => setSave({ kind: 'idle' })}>取消</button>
                <button type="button" className="xh-btn-primary"
                  onClick={() => void (confirmation.kind === 'restore'
                    ? handleSave(confirmation.crossConfirmed, confirmation.token)
                    : handleSave(true))}>
                  {confirmation.kind === 'restore' ? '重新保存到本机' : `确认保存到 @${sourceDisplayHandle}`}
                </button>
              </div>
            </div>
          )}
          {(save.kind === 'error' || save.kind === 'uncertain') && (
            <div className="xh-ref-notice" role="alert" data-tone={save.kind}>
              {save.kind === 'error' ? save.message : '保存状态待核对，请在工作台查看收藏'}
            </div>
          )}
          {notice && <div className="xh-ref-notice" role="status" data-tone={notice.error ? 'error' : 'copy'}>
            {notice.text}
          </div>}
          <footer className="xh-refcard-foot">
            <button type="button" className="xh-btn-ghost"
              onClick={() => void copy(row.postUrl, '已复制原帖地址')}>
              <CopyIcon size={13} /> 复制原帖
            </button>
            {onSaveCard && (
              <button type="button" className={saved || save.kind === 'uncertain' ? 'xh-btn' : 'xh-btn-primary'}
                disabled={blocked || !!confirmation} aria-live="polite"
                title={save.kind === 'saved' && !saved ? '资料库有更新。如已删除该收藏，可重新保存。' : undefined}
                onClick={() => void handleSave()}>
                {saved ? <CheckIcon size={13} /> : <BookIcon size={13} />}
                <span>{saveLabel()}</span>
              </button>
            )}
          </footer>
        </>
      )}
    </div>
  );
}
