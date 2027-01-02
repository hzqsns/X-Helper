import { bookmarkLabels, useBookmarkActions } from '../../../shared/useBookmarkActions';
import { useLibrarySearch } from '../../../shared/useLibrarySearch';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { classifyResultEnterAction, formatMarkdownCitation, searchSinglePartition } from '@xh/domain';
import { isValidSafeHttpsUrl, type MatchedCommand, type SearchResultRow } from '@xh/contracts';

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
  disabled?: boolean;
  run: () => Promise<void>;
}

function prepareLinks(row: SearchResultRow) {
  const links = new Map<string, SearchResultRow['externalLinks'][number]>();
  for (const link of row.externalLinks) {
    if (!isValidSafeHttpsUrl(link.url)) continue;
    const parsed = new URL(link.url);
    if (parsed.username || parsed.password) continue;
    const isShortLink = Boolean(links.get(link.url)?.isShortLink || link.isShortLink || /(^|\.)t\.co\.?$/.test(parsed.hostname));
    links.set(link.url, { url: link.url, label: link.url.replace(/^https:\/\//i, ''), isShortLink });
  }
  return { ...row, externalLinks: [...links.values()] };
}

function commandDescription(cmd: MatchedCommand, footprintsOff: boolean) {
  switch (cmd.id) {
    case 'jump_timeline_month': return '按月份筛选本机资料';
    case 'open_settings': return '调整外观和全局快捷键';
    case 'pause_footprint':
    case 'resume_footprint':
      return footprintsOff ? '当前浏览足迹已关闭' : '请在扩展工作台调整浏览足迹设置';
    default: return cmd.subtitle;
  }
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
  const accountId = selectedPartitionId ?? (partitions.length === 1 ? partitions[0]!.partitionId : null);
  const [queryOwner, setQueryOwner] = useState(accountId);
  // Discard a bound query before the new account's search effect can run.
  // A cold-start buffer typed before the first account selection is unbound.
  if (accountId !== queryOwner) {
    setQueryOwner(accountId);
    if (queryOwner !== null) setQuery('');
  }
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [submenuMode, setSubmenuMode] = useState<'none' | 'links' | 'actions'>('none');
  const [submenuIndex, setSubmenuIndex] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [digestExpanded, setDigestExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingCopy = useRef<symbol | null>(null);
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
      if (el.disabled) {
        const root = el.closest<HTMLElement>('.xh-palette');
        (root?.querySelector<HTMLElement>('[data-xh-account]') ?? root)?.focus();
        return;
      }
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
    setSubmenuMode('none');
    setSelectedIndex(0);
    setFeedback('');
    setDigestExpanded(false);
    focusInput();
    const onWindowKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.isComposing || ev.keyCode === 229 || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const el = inputRef.current;
      if (!el || el.disabled || document.activeElement === el || ev.target instanceof HTMLButtonElement) return;
      if (ev.key.length === 1) {
        ev.preventDefault();
        el.focus();
        setQuery(prev => prev + ev.key);
      }
    };
    window.addEventListener('focus', focusInput);
    window.addEventListener('keydown', onWindowKeyDown);
    return () => {
      pendingCopy.current = null;
      window.removeEventListener('focus', focusInput);
      window.removeEventListener('keydown', onWindowKeyDown);
    };
  }, [wakeupNonce, accountId]);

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
    for (const cmd of output.commands) {
      const subtitle = commandDescription(cmd, output.selectedPartition?.footprintState === 'off');
      list.push({ kind: 'command', cmd: { ...cmd, subtitle } });
    }
    const rowsToDisplay =
      digestExpanded && !query.trim() ? output.dailyDigest : output.items;
    for (const row of rowsToDisplay) list.push({ kind: 'row', row: prepareLinks(row) });
    return list;
  }, [output.status, output.commands, output.dailyDigest, output.items, output.selectedPartition,
    isExactRecallCommand, digestExpanded, query]);

  const clampedIndex = navEntries.length > 0 ? Math.min(selectedIndex, navEntries.length - 1) : 0;
  const activeEntry = navEntries[clampedIndex] ?? null;

  const activeRow = activeEntry?.kind === 'row' ? activeEntry.row : null;

  // A refresh can replace the selected row without moving the cursor.
  useEffect(() => {
    setSubmenuMode('none');
    setSubmenuIndex(0);
  }, [revision]);

  const bookmark = useBookmarkActions(
    activeRow, output, selectedPartitionId,
    storageStatus === 'ready' ? host.updateBookmarkStatus : undefined,
    status => {
      setFeedback(`收藏已更新为「${bookmarkLabels[status]}」`);
      setSubmenuMode('none');
    },
  );

  function closeMenu() {
    setSubmenuMode('none');
    setSubmenuIndex(0);
    setFeedback('');
    inputRef.current?.focus();
  }

  function changeQuery(next: string, digest = false) {
    closeMenu();
    setQuery(next);
    setSelectedIndex(0);
    setDigestExpanded(digest);
  }

  async function back() {
    if (submenuMode !== 'none') closeMenu();
    else if (query || digestExpanded) changeQuery('');
    else await host.dismissAndRestoreFocus('escape_cancel');
  }

  function toggleMenu() {
    if (submenuMode !== 'none') {
      closeMenu();
    } else if (activeRow) {
      setSubmenuMode('actions');
      setSubmenuIndex(0);
      setFeedback('');
      inputRef.current?.focus();
    }
  }

  async function copy(text: string, description: string) {
    if (!text || pendingCopy.current) return;
    const ticket = Symbol();
    pendingCopy.current = ticket;
    setFeedback('');
    try {
      await host.copyText(text);
    } catch {
      if (pendingCopy.current === ticket) {
        pendingCopy.current = null;
        setFeedback('复制失败，请检查剪贴板');
      }
      return;
    }
    if (pendingCopy.current !== ticket) return;
    closeMenu();
    setFeedback(`已复制${description}`);
    try {
      await host.dismissAndRestoreFocus('copy_complete');
    } catch {
      if (pendingCopy.current === ticket) setFeedback('已复制，未能收起浮窗');
    } finally {
      if (pendingCopy.current === ticket) pendingCopy.current = null;
    }
  }

  async function openPost(row: SearchResultRow) {
    closeMenu();
    try {
      const result = await host.openExternalHttps(row.postUrl);
      setFeedback(result.ok ? '已在浏览器打开原帖' : '未能打开原帖');
    } catch {
      setFeedback('未能打开原帖');
    }
  }

  function buildSubmenuActions(row: SearchResultRow, mode: 'links' | 'actions'): SubmenuAction[] {
    const safeLinks = row.externalLinks.filter(link => !link.isShortLink);
    const actions: SubmenuAction[] = safeLinks.map((link, index) => ({
      id: `link_${index}`,
      label: mode === 'links' ? link.label : `复制外链 ${link.label}`,
      hint: '',
      run: () => copy(link.url, '外链'),
    }));
    if (mode === 'links') return actions;
    actions.push({
      id: 'copy_post_url',
      label: '复制原帖地址',
      hint: '⌘/Ctrl ↵',
      run: () => copy(row.postUrl, '原帖地址'),
    });
    if (row.text.trim()) {
      actions.push({
        id: 'copy_text',
        label: row.isExcerpt ? '复制节选正文' : '复制正文',
        hint: '',
        run: () => copy(row.text, '正文'),
      });
    }
    actions.push(
      {
        id: 'copy_md',
        label: '复制 Markdown 引用',
        hint: '含出处',
        run: () => copy(formatMarkdownCitation(row), 'Markdown 引用'),
      },
      {
        id: 'open_post',
        label: '在浏览器中打开原帖',
        hint: '⌘/Ctrl O',
        run: () => openPost(row),
      },
    );
    const pin = host.pinToReferenceWindow;
    if (pin) {
      actions.push({
        id: 'pin_ref',
        label: '置顶参考窗',
        hint: '',
        run: async () => {
          closeMenu();
          try {
            await pin(row);
            setFeedback('已置顶到桌面参考窗');
          } catch {
            setFeedback('未能置顶，请重新选择帖子');
          }
        },
      });
    }
    for (const [index, action] of bookmark.actions.entries()) {
      actions.push({ ...action, hint: index === 0 ? '⌘/Ctrl M' : '' });
    }
    const month = row.memoryBadges.selfTimelineMonth;
    if (month) {
      actions.push({
        id: 'jump_month',
        label: `筛选 ${month} 的帖子`,
        hint: '',
        run: async () => changeQuery(month),
      });
    }
    return actions;
  }

  const submenuActions = activeRow && submenuMode !== 'none' ? buildSubmenuActions(activeRow, submenuMode) : [];
  const currentAction = submenuActions[submenuIndex];

  async function runCommand(cmd: PaletteCommandEntry) {
    if (cmd.id === 'open_recall') {
      await host.openWorkbenchSection?.('recall');
      setFeedback('已在工作台打开那年今日');
      return;
    }
    if (cmd.id === 'jump_timeline_month' && cmd.targetMonth) {
      changeQuery(cmd.targetMonth);
      setFeedback(`已定位月份 ${cmd.targetMonth}`);
      return;
    }
    if (cmd.id === 'open_daily_digest') {
      changeQuery('', true);
      return;
    }
    if (cmd.id === 'open_settings') {
      if (!host.openWorkbenchSection) return setFeedback('暂时无法打开设置');
      await host.openWorkbenchSection('settings');
      setFeedback('已在工作台打开设置');
      return;
    }
    setFeedback(cmd.subtitle);
  }

  async function executePrimaryEnter(entry: NavEntry) {
    inputRef.current?.focus();
    if (entry.kind === 'command') {
      try {
        await runCommand(entry.cmd);
      } catch {
        setFeedback('未能执行命令，请重试');
      }
      return;
    }
    const decision = classifyResultEnterAction(entry.row);
    if (decision.kind === 'copy_single_link') {
      await copy(decision.link.url, '外链');
      return;
    }
    setSubmenuMode(decision.kind === 'choose_multiple_links' ? 'links' : 'actions');
    setSubmenuIndex(0);
    setFeedback(decision.kind === 'choose_multiple_links' ? '选择要复制的外链'
      : decision.reason === 'short_link' ? '仅含短链，请选择操作'
      : decision.reason === 'excerpt_incomplete' ? '当前为节选，请选择操作'
      : '无外部链接，请选择操作');
  }

  async function executeSelection() {
    if (submenuMode !== 'none') {
      if (currentAction && !currentAction.disabled) await currentAction.run();
    } else if (activeEntry) {
      await executePrimaryEnter(activeEntry);
    }
  }

  async function handleKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const modifier = e.metaKey || e.ctrlKey;
    const digit = /^[1-9]$/.test(e.key) && !modifier && !e.altKey ? Number(e.key) - 1 : -1;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) await back();
      return;
    }

    if (output.status === 'partition_required') {
      const target = partitions[digit];
      if (target) {
        e.preventDefault();
        if (!e.repeat) onSelectPartition(target.partitionId);
      }
      return;
    }

    if (modifier && activeRow) {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (!e.repeat) await copy(activeRow.postUrl, '原帖地址');
      } else if (e.key.toLowerCase() === 'o') {
        e.preventDefault();
        if (!e.repeat) await openPost(activeRow);
      } else if (e.key.toLowerCase() === 'm' && bookmark.actions[0]) {
        e.preventDefault();
        if (!e.repeat) await bookmark.actions[0].run();
      }
      return;
    }

    if (e.target instanceof HTMLButtonElement || modifier || e.altKey) return;
    const input = inputRef.current;
    const atEnd = input && input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
    if (activeRow && !e.shiftKey && (e.key === 'Tab' || (e.key === 'ArrowRight' && atEnd))) {
      e.preventDefault();
      if (!e.repeat) toggleMenu();
      return;
    }
    if (submenuActions.length && digit !== -1) {
      e.preventDefault();
      const action = submenuActions[digit];
      if (!e.repeat && action && !action.disabled) await action.run();
      return;
    }

    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && navEntries.length) {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      if (submenuActions.length) {
        const count = submenuActions.length;
        setSubmenuIndex(index => (index + delta + count) % count);
      } else {
        const count = navEntries.length;
        setSelectedIndex(index => (Math.min(index, count - 1) + delta + count) % count);
        setFeedback('');
      }
      return;
    }

    if (e.key === 'Enter' && activeEntry) {
      e.preventDefault();
      if (!e.repeat) await executeSelection();
    }
  }

  return {
    query, changeQuery, inputRef, feedback: bookmark.error || feedback, setSelectedIndex,
    submenuMode, submenuIndex, setSubmenuIndex, digestExpanded, output, navEntries, clampedIndex,
    submenuActions, currentAction, executePrimaryEnter, executeSelection, toggleMenu, back, handleKeyDown,
    copyOriginal: () => activeRow && copy(activeRow.postUrl, '原帖地址'),
  };
}
