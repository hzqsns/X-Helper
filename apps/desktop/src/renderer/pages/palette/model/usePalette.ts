import { useLibrarySearch } from '../../../shared/useLibrarySearch';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { classifyResultEnterAction, formatMarkdownCitation, isSafeHttpsUrl, searchSinglePartition } from '@xh/domain';
import type { MatchedCommand, SearchResultRow } from '@xh/contracts';

import type { QuickPaletteViewProps } from '../PalettePage';

type PaletteCommandEntry =
  | MatchedCommand
  | {
      readonly id: 'open_recall';
      readonly title: string;
      readonly subtitle: string;
    };

const RECALL_EXACT_COMMAND_TEXT = '那年今日';
interface SubmenuAction {
  id: string;
  label: string;
  hint: string;
  run: () => Promise<void>;
}

export function usePalette({
  partitions,
  records,
  search,
  revision = 0,
  selectedPartitionId,
  onSelectPartition,
  storageStatus = 'unmigrated_sample',
  nowMs,
  wakeupNonce = 0,
  initialQueryBuffer = '',
  host,
}: QuickPaletteViewProps) {
  const [query, setQuery] = useState(() => initialQueryBuffer);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [submenuMode, setSubmenuMode] = useState<'none' | 'links' | 'actions'>('none');
  const [submenuIndex, setSubmenuIndex] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [digestExpanded, setDigestExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const consumedBufferRef = useRef<string>(initialQueryBuffer);

  useEffect(() => {
    if (initialQueryBuffer && initialQueryBuffer !== consumedBufferRef.current) {
      consumedBufferRef.current = initialQueryBuffer;
      setQuery(prev => prev + initialQueryBuffer);
    }
  }, [initialQueryBuffer]);

  useEffect(() => {
    const focusInput = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      if (len > 0) {
        try {
          el.setSelectionRange(len, len);
        } catch {
          /* ignore non-selectable state */
        }
      }
    };
    focusInput();
    const onWindowKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const el = inputRef.current;
      if (!el || document.activeElement === el) return;
      if (ev.key.length === 1) {
        ev.preventDefault();
        el.focus();
        setQuery(prev => prev + ev.key);
      }
    };
    window.addEventListener('focus', focusInput);
    window.addEventListener('keydown', onWindowKeyDown);
    return () => {
      window.removeEventListener('focus', focusInput);
      window.removeEventListener('keydown', onWindowKeyDown);
    };
  }, [wakeupNonce, selectedPartitionId]);

  const isExactRecallCommand = query.trim() === RECALL_EXACT_COMMAND_TEXT;

  const localOutput = useMemo(
    () =>
      searchSinglePartition({
        partitionId: selectedPartitionId,
        partitions,
        records: isExactRecallCommand ? [] : records,
        query: isExactRecallCommand ? '' : query,
        nowMs: nowMs ?? Date.now(),
        storageStatus,
      }),
    [selectedPartitionId, partitions, records, query, isExactRecallCommand, nowMs, storageStatus],
  );
  const rawOutput = useLibrarySearch(
    localOutput,
    isExactRecallCommand ? undefined : search,
    selectedPartitionId,
    isExactRecallCommand ? '' : query,
    revision,
  );
  const output = useMemo(() => {
    if (!isExactRecallCommand || rawOutput.status !== 'ok') {
      return rawOutput;
    }
    // DESIGN-SYSTEM.md §2.3: exact input "那年今日" renders 1 local command row and NEVER searches post text.
    return {
      ...rawOutput,
      loading: false,
      normalizedRepoQuery: null,
      commands: [],
      dailyDigest: [],
      items: [],
      emptyReason: null,
    };
  }, [isExactRecallCommand, rawOutput]);

  type NavEntry =
    | { kind: 'command'; cmd: PaletteCommandEntry }
    | { kind: 'row'; row: SearchResultRow };

  const navEntries: NavEntry[] = useMemo(() => {
    if (output.status !== 'ok') return [];
    if (isExactRecallCommand) {
      return [
        {
          kind: 'command',
          cmd: {
            id: 'open_recall',
            title: '那年今日',
            subtitle: '在桌面工作台打开往年今日回顾',
          },
        },
      ];
    }
    const list: NavEntry[] = [];
    for (const cmd of output.commands) list.push({ kind: 'command', cmd });
    const rowsToDisplay =
      digestExpanded && !query.trim() ? output.dailyDigest : output.items;
    for (const row of rowsToDisplay) list.push({ kind: 'row', row });
    return list;
  }, [output, isExactRecallCommand, digestExpanded, query]);

  const clampedIndex = navEntries.length > 0 ? Math.min(selectedIndex, navEntries.length - 1) : 0;
  const activeEntry = navEntries[clampedIndex] ?? null;

  function buildSubmenuActions(row: SearchResultRow, mode: 'links' | 'actions'): SubmenuAction[] {
    const safeLinks = row.externalLinks.filter(l => !l.isShortLink && isSafeHttpsUrl(l.url));
    if (mode === 'links') {
      return safeLinks.map((l, idx) => ({
        id: `link_${idx}`,
        label: `复制外链 ${idx + 1}：${l.label}`,
        hint: 'Enter',
        run: async () => {
          await host.copyText(l.url);
          setFeedback(`已复制外链：${l.label}`);
          setSubmenuMode('none');
          await host.dismissAndRestoreFocus('copy_complete');
        },
      }));
    }

    const actions: SubmenuAction[] = [];
    for (const [idx, l] of safeLinks.entries()) {
      actions.push({
        id: `copy_ext_${idx}`,
        label: safeLinks.length === 1 ? `复制外链（${l.label}）` : `复制外链 ${idx + 1}（${l.label}）`,
        hint: '外链',
        run: async () => {
          await host.copyText(l.url);
          setFeedback('已复制外链');
          setSubmenuMode('none');
          await host.dismissAndRestoreFocus('copy_complete');
        },
      });
    }
    actions.push(
      {
        id: 'copy_post_url',
        label: '复制 X 原帖地址',
        hint: '⌘/Ctrl+Enter',
        run: async () => {
          await host.copyText(row.postUrl);
          setFeedback('已复制原帖地址');
          setSubmenuMode('none');
          await host.dismissAndRestoreFocus('copy_complete');
        },
      },
      {
        id: 'copy_text',
        label: row.isExcerpt ? '复制当前可见节选正文' : '复制帖子正文',
        hint: '纯文本',
        run: async () => {
          await host.copyText(row.text);
          setFeedback('已复制正文');
          setSubmenuMode('none');
          await host.dismissAndRestoreFocus('copy_complete');
        },
      },
      {
        id: 'copy_md',
        label: '复制为带出处 Markdown 引用',
        hint: 'Markdown',
        run: async () => {
          await host.copyText(formatMarkdownCitation(row));
          setFeedback('已复制 Markdown 引用');
          setSubmenuMode('none');
          await host.dismissAndRestoreFocus('copy_complete');
        },
      },
      {
        id: 'open_post',
        label: '在浏览器中打开原帖',
        hint: '⌘/Ctrl+O',
        run: async () => {
          const res = await host.openExternalHttps(row.postUrl);
          setFeedback(res.ok ? '已在浏览器打开原帖' : res.error ?? '链接协议被安全拦截');
          setSubmenuMode('none');
        },
      },
    );
    if (host.pinToReferenceWindow) {
      actions.push({
        id: 'pin_ref',
        label: '置顶到桌面参考窗（不抢焦点）',
        hint: 'DT-01',
        run: async () => {
          await host.pinToReferenceWindow!(row);
          setFeedback('已置顶到桌面参考窗');
          setSubmenuMode('none');
        },
      });
    }
    if (host.updateBookmarkStatus && row.memoryBadges.bookmarkSavedDate) {
      const nextStatus = row.memoryBadges.bookmarkStatus === 'read' ? 'unread' : 'read';
      actions.push({
        id: 'toggle_read_status',
        label: nextStatus === 'read' ? '标为已读' : '标为未读',
        hint: '⌘/Ctrl+M',
        run: async () => {
          try { await host.updateBookmarkStatus!(row, nextStatus); }
          catch { setFeedback('收藏状态未更新，请检查本地服务'); return; }
          setFeedback(nextStatus === 'read' ? '已将该收藏标为已读' : '已恢复为未读');
          setSubmenuMode('none');
        },
      });
    }
    if (row.memoryBadges.selfTimelineMonth) {
      actions.push({
        id: 'jump_month',
        label: `定位到本人时间轴 ${row.memoryBadges.selfTimelineMonth}`,
        hint: '时间轴',
        run: async () => {
          setQuery(row.memoryBadges.selfTimelineMonth!);
          setSubmenuMode('none');
          setFeedback(`已筛选 ${row.memoryBadges.selfTimelineMonth}`);
        },
      });
    }
    return actions;
  }

  const submenuActions =
    activeEntry?.kind === 'row' && submenuMode !== 'none'
      ? buildSubmenuActions(activeEntry.row, submenuMode)
      : [];

  async function runCommand(cmd: PaletteCommandEntry) {
    if (cmd.id === 'open_recall') {
      await host.openWorkbenchSection?.('recall');
      setFeedback('已在工作台打开那年今日');
      return;
    }
    if (cmd.id === 'jump_timeline_month' && cmd.targetMonth) {
      setQuery(cmd.targetMonth);
      setFeedback(`已定位月份 ${cmd.targetMonth}`);
      return;
    }
    if (cmd.id === 'open_daily_digest') {
      setQuery('');
      setDigestExpanded(true);
      setFeedback('已展开今日待阅（浏览列表不会自动标为已读）');
      return;
    }
    if (cmd.id === 'open_settings') {
      await host.openWorkbenchSection?.('settings');
      setFeedback('已在工作台打开设置');
      return;
    }
    setFeedback(cmd.subtitle);
  }

  async function executePrimaryEnter(entry: NavEntry) {
    if (entry.kind === 'command') {
      await runCommand(entry.cmd);
      return;
    }
    const decision = classifyResultEnterAction(entry.row);
    if (decision.kind === 'copy_single_link') {
      await host.copyText(decision.link.url);
      setFeedback(`已复制外链：${decision.link.label}`);
      await host.dismissAndRestoreFocus('copy_complete');
      return;
    }
    if (decision.kind === 'choose_multiple_links') {
      setSubmenuMode('links');
      setSubmenuIndex(0);
      setFeedback('该帖包含多条外链，请选择要复制的一条');
      return;
    }
    setSubmenuMode('actions');
    setSubmenuIndex(0);
    setFeedback(
      decision.reason === 'short_link'
        ? '仅含短链（不自动联网跳转），请选择操作'
        : decision.reason === 'excerpt_incomplete'
          ? '当前为未展开节选，请选择操作'
          : '无外部链接，请选择复制原帖或正文',
    );
  }

  async function handleKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    // Strictly protect Chinese/Japanese IME candidate composition!
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      // 3-level progressive Escape contract
      if (submenuMode !== 'none') {
        setSubmenuMode('none');
        inputRef.current?.focus();
        return;
      }
      if (query.length > 0 || digestExpanded) {
        setQuery('');
        setDigestExpanded(false);
        setSelectedIndex(0);
        setFeedback('');
        return;
      }
      await host.dismissAndRestoreFocus('escape_cancel');
      return;
    }

    // Partition selector numeric shortcuts when unselected
    if (output.status === 'partition_required') {
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < partitions.length) {
        e.preventDefault();
        onSelectPartition(partitions[idx]!.partitionId);
      }
      return;
    }

    if (submenuMode !== 'none' && submenuActions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSubmenuIndex(i => (i + 1) % submenuActions.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSubmenuIndex(i => (i - 1 + submenuActions.length) % submenuActions.length);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        await submenuActions[Math.min(submenuIndex, submenuActions.length - 1)]?.run();
      }
      return;
    }

    if (e.key === 'ArrowDown' && navEntries.length > 0) {
      e.preventDefault();
      setSelectedIndex(i => (i + 1) % navEntries.length);
      return;
    }
    if (e.key === 'ArrowUp' && navEntries.length > 0) {
      e.preventDefault();
      setSelectedIndex(i => (i - 1 + navEntries.length) % navEntries.length);
      return;
    }

    if (activeEntry?.kind === 'row' && e.key === 'Tab') {
      e.preventDefault();
      setSubmenuMode(m => (m === 'none' ? 'actions' : 'none'));
      setSubmenuIndex(0);
      return;
    }

    // Unified shortcut: Cmd/Ctrl + O -> Open Original Post in Browser
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o' && activeEntry?.kind === 'row') {
      e.preventDefault();
      const res = await host.openExternalHttps(activeEntry.row.postUrl);
      setFeedback(res.ok ? '已在浏览器打开原帖' : res.error ?? '已拦截非安全协议');
      return;
    }

    // Unified shortcut: Cmd/Ctrl + M -> Toggle Bookmark Read / Unread Status
    if (
      (e.metaKey || e.ctrlKey) &&
      e.key.toLowerCase() === 'm' &&
      activeEntry?.kind === 'row' &&
      host.updateBookmarkStatus &&
      activeEntry.row.memoryBadges.bookmarkSavedDate
    ) {
      e.preventDefault();
      const nextStatus =
        activeEntry.row.memoryBadges.bookmarkStatus === 'read' ? 'unread' : 'read';
      try { await host.updateBookmarkStatus(activeEntry.row, nextStatus); }
      catch { setFeedback('收藏状态未更新，请检查本地服务'); return; }
      setFeedback(nextStatus === 'read' ? '已将该收藏标为已读' : '已恢复为未读');
      return;
    }

    // Unified shortcut: Cmd/Ctrl + Enter -> Copy Original Post URL
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && activeEntry?.kind === 'row') {
      e.preventDefault();
      await host.copyText(activeEntry.row.postUrl);
      setFeedback('已复制 X 原帖地址');
      await host.dismissAndRestoreFocus('copy_complete');
      return;
    }

    if (e.key === 'Enter' && activeEntry) {
      e.preventDefault();
      await executePrimaryEnter(activeEntry);
    }
  }

  return { query, setQuery, inputRef, feedback, setFeedback, setSelectedIndex, submenuMode, setSubmenuMode,
    submenuIndex, setSubmenuIndex, digestExpanded, setDigestExpanded, output, navEntries, clampedIndex,
    submenuActions, executePrimaryEnter, handleKeyDown };
}
