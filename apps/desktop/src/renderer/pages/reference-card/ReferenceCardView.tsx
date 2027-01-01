import type { ReferenceCardData } from '../../../ipc/registry';
import { useEffect, useRef, useState } from 'react';
import { isSafeHttpsUrl } from '@xh/domain';
import { BookIcon, CheckIcon, CloseIcon, CopyIcon, LinkIcon, MinusIcon, PinIcon } from '../../shared/Icons';

export interface ReferenceCardViewProps {
  theme: 'light' | 'dark';
  card: ReferenceCardData | null;
  currentDesktopPartitionId: string | null;
  onCopyText: (text: string) => Promise<void>;
  onSaveCard?: (cardId: string, confirmCrossPartition?: boolean, restoreToken?: string) => Promise<{
    ok: boolean;
    requiresConfirm?: boolean;
    restoreToken?: string;
    savedHandle?: string;
    error?: string;
  }>;
  onCloseDestroy: (cardId: string) => Promise<void>;
}

export function ReferenceCardView({
  theme,
  card,
  currentDesktopPartitionId,
  onCopyText,
  onSaveCard,
  onCloseDestroy,
}: ReferenceCardViewProps) {
  const currentCardId = card?.cardId ?? null;
  const [foldedCardId, setFoldedCardId] = useState<string | null>(null);
  const [savedCardId, setSavedCardId] = useState<string | null>(null);
  const [confirmingCardId, setConfirmingCardId] = useState<string | null>(null);
  const [offer, setOffer] = useState<{
    cardId: string; selected: string | null; token: string; crossConfirmed: boolean;
  } | null>(null);
  const [savingCardId, setSavingCardId] = useState<string | null>(null);
  const [noticeState, setNoticeState] = useState<{ cardId: string; text: string } | null>(null);

  const activeCardIdRef = useRef<string | null>(currentCardId);
  activeCardIdRef.current = currentCardId;
  const mountedRef = useRef(true);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setOffer(null);
    setConfirmingCardId(null);
  }, [currentCardId, currentDesktopPartitionId]);

  if (!card) {
    return (
      <div className="xh-root xh-refcard" data-xh-theme={theme}>
        <div className="xh-empty">
          <b>暂无置顶参考卡</b>
          <p style={{ fontSize: 12 }}>可从搜索结果或工作台点置顶对照阅读，关闭即清除临时内容。</p>
        </div>
      </div>
    );
  }

  const folded = foldedCardId === card.cardId;
  const saved = savedCardId === card.cardId;
  const confirmingSave = confirmingCardId === card.cardId;
  const restore = offer?.cardId === card.cardId && offer.selected === currentDesktopPartitionId ? offer : null;
  const saving = savingCardId === card.cardId;
  const notice = noticeState?.cardId === card.cardId ? noticeState.text : '';

  const { row } = card;
  const safeLinks = row.externalLinks.filter(l => !l.isShortLink && isSafeHttpsUrl(l.url));
  const safeShortLinks = row.externalLinks.filter(l => Boolean(l.isShortLink) && isSafeHttpsUrl(l.url));
  const partitionMismatch =
    currentDesktopPartitionId !== null && currentDesktopPartitionId !== card.sourcePartitionId;

  function showScopedNotice(targetCardId: string, text: string, autoDismissMs?: number) {
    if (!mountedRef.current || activeCardIdRef.current !== targetCardId) return;
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setNoticeState({ cardId: targetCardId, text });
    if (autoDismissMs && autoDismissMs > 0) {
      toastTimerRef.current = setTimeout(() => {
        if (mountedRef.current) {
          setNoticeState(prev => (prev?.cardId === targetCardId && prev.text === text ? null : prev));
        }
      }, autoDismissMs);
    }
  }

  async function copyWithToast(text: string, label: string) {
    const targetCardId = card!.cardId;
    await onCopyText(text);
    showScopedNotice(targetCardId, label, 2200);
  }

  async function handleSave(confirmed = false, restoreToken?: string) {
    if (!onSaveCard || saving) return;
    const targetCard = card!;
    const targetCardId = targetCard.cardId;
    if (partitionMismatch && !confirmed) {
      setConfirmingCardId(targetCardId);
      return;
    }
    setOffer(null);
    setSavingCardId(targetCardId);
    try {
      const res = await onSaveCard(targetCardId, confirmed, restoreToken);
      if (!mountedRef.current || activeCardIdRef.current !== targetCardId) return;
      if (res.requiresConfirm) {
        setConfirmingCardId(targetCardId);
        return;
      }
      setConfirmingCardId(prev => (prev === targetCardId ? null : prev));
      if (!res.ok) setSavedCardId(null);
      if (!res.ok && res.restoreToken && !restoreToken) {
        setNoticeState(null);
        setOffer({ cardId: targetCardId, selected: currentDesktopPartitionId,
          token: res.restoreToken, crossConfirmed: confirmed });
        return;
      }
      if (res.ok) {
        setSavedCardId(targetCardId);
        showScopedNotice(targetCardId, `已保存到 @${targetCard.sourceDisplayHandle}`);
      } else if (res.error) {
        showScopedNotice(targetCardId, res.error);
      }
    } catch {
      if (mountedRef.current && activeCardIdRef.current === targetCardId) {
        setSavedCardId(null);
        showScopedNotice(targetCardId, '收藏结果待核对，请重新查看');
      }
    } finally {
      if (mountedRef.current) {
        setSavingCardId(prev => (prev === targetCardId ? null : prev));
      }
    }
  }

  return (
    <div className="xh-root xh-refcard" data-xh-theme={theme} data-xh-card-id={card.cardId}>
      <header className="xh-refcard-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <PinIcon size={14} style={{ color: 'var(--xh-accent)', flex: 'none' }} />
          <span className={`xh-tag ${partitionMismatch ? 'xh-tag-warn' : 'xh-tag-accent'}`}>
            来自 @{card.sourceDisplayHandle}
          </span>
          <span
            style={{
              fontSize: 11.5,
              color: 'var(--xh-text-muted)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {folded ? `@${row.authorHandle}` : '临时参考'}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, flex: 'none' }}>
          <button
            type="button"
            className="xh-icon-btn"
            aria-label={folded ? '展开参考卡' : '折叠参考卡'}
            title={folded ? '展开' : '折叠'}
            onClick={() => setFoldedCardId(prev => (prev === card.cardId ? null : card.cardId))}
          >
            <MinusIcon size={14} />
          </button>
          <button
            type="button"
            className="xh-icon-btn"
            aria-label="关闭并销毁参考卡"
            title="关闭并清除临时内容"
            onClick={() => void onCloseDestroy(card.cardId)}
          >
            <CloseIcon size={14} />
          </button>
        </div>
      </header>

      {!folded && (
        <>
          <div className="xh-refcard-body">
            {restore && (
              <div className="xh-banner xh-banner-warn" role="group" aria-label="确认重新收藏"
                style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
                <span>这条本机收藏已删除。重新保存将为 @{card.sourceDisplayHandle} 创建一条新收藏。</span>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                  <button type="button" className="xh-btn" onClick={() => setOffer(null)}>取消</button>
                  <button type="button" className="xh-btn-primary" disabled={saving}
                    onClick={() => void handleSave(restore.crossConfirmed, restore.token)}>重新保存到本机</button>
                </div>
              </div>
            )}
            {confirmingSave && (
              <div
                className="xh-banner xh-banner-warn"
                style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}
              >
                <span style={{ fontSize: 12 }}>
                  该卡片来自 <b>@{card.sourceDisplayHandle}</b>，将保存至{' '}
                  <b>@{card.sourceDisplayHandle}</b> 的收藏（不会混入其他账号）。
                </span>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                  <button
                    type="button"
                    className="xh-btn"
                    style={{ height: 24, fontSize: 12 }}
                    onClick={() => setConfirmingCardId(prev => (prev === card.cardId ? null : prev))}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="xh-btn-primary"
                    style={{ height: 24, fontSize: 12 }}
                    disabled={saving}
                    onClick={() => void handleSave(true)}
                  >
                    确认保存到 @{card.sourceDisplayHandle}
                  </button>
                </div>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
              <div style={{ minWidth: 0 }}>
                <b style={{ fontSize: 13.5 }}>{row.authorName}</b>{' '}
                <span style={{ color: 'var(--xh-text-muted)', fontSize: 12 }}>
                  @{row.authorHandle} · {row.publishedDate}
                </span>
              </div>
              {row.isExcerpt && <span className="xh-tag xh-tag-warn">[节选]</span>}
            </div>

            {row.text.trim().length > 0 && (
              <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.56, whiteSpace: 'pre-wrap' }}>{row.text}</p>
            )}

            {row.codeSnippet && (
              <div>
                <pre className="xh-code">{row.codeSnippet}</pre>
                <button
                  type="button"
                  className="xh-btn"
                  style={{ marginTop: 6, height: 24, fontSize: 12 }}
                  onClick={() => void copyWithToast(row.codeSnippet!, '已复制代码片段')}
                >
                  复制代码片段
                </button>
              </div>
            )}

            {safeLinks.map(l => (
              <div key={l.url} className="xh-wb-link-row" style={{ padding: '7px 10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <LinkIcon size={13} style={{ color: 'var(--xh-text-muted)', flex: 'none' }} />
                  <span className="xh-wb-link-url" style={{ fontSize: 12 }}>
                    {l.label}
                  </span>
                </div>
                <button
                  type="button"
                  className="xh-btn"
                  style={{ height: 22, padding: '0 8px', fontSize: 11.5 }}
                  onClick={() => void copyWithToast(l.url, `已复制链接：${l.label}`)}
                >
                  复制
                </button>
              </div>
            ))}

            {safeShortLinks.map(l => (
              <div key={l.url} className="xh-wb-link-row" style={{ padding: '7px 10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <LinkIcon size={13} style={{ color: 'var(--xh-text-muted)', flex: 'none' }} />
                  <span className="xh-tag xh-tag-warn" style={{ flex: 'none' }}>
                    [短链]
                  </span>
                  <span className="xh-wb-link-url" style={{ fontSize: 12 }}>
                    {l.label || l.url}
                  </span>
                </div>
                <button
                  type="button"
                  className="xh-btn"
                  style={{ height: 22, padding: '0 8px', fontSize: 11.5 }}
                  onClick={() => void copyWithToast(l.url, `已复制短链：${l.url}`)}
                >
                  复制
                </button>
              </div>
            ))}
          </div>

          <footer className="xh-refcard-foot">
            <button
              type="button"
              className="xh-btn-ghost"
              style={{ height: 26, fontSize: 12 }}
              onClick={() => void copyWithToast(row.postUrl, '已复制原帖地址')}
            >
              <CopyIcon size={13} /> {notice || '复制原帖'}
            </button>

            {onSaveCard && (
              <button
                type="button"
                className={saved ? 'xh-btn' : 'xh-btn-primary'}
                style={{ height: 26, fontSize: 12 }}
                disabled={saving || !!restore}
                onClick={() => void handleSave(false)}
              >
                {saved ? (
                  <>
                    <CheckIcon size={13} /> 已保存到 @{card.sourceDisplayHandle}
                  </>
                ) : (
                  <>
                    <BookIcon size={13} /> 保存收藏
                  </>
                )}
              </button>
            )}
          </footer>
        </>
      )}
    </div>
  );
}
