import type { AuthorityLedgerRecord, StoredBookmarkRecord, StoredFootprintRecord, StoredTimelineRecord, SearchPartitionResult, PartitionSummary, ExternalLink, SyntheticKnowledgeRecord, SearchResultRow, MatchedCommand, EmptyStateReason, PartitionSearchOutput, EnterKeyDecision, SearchBookmarkFilter, SearchScope } from '@xh/contracts';

// WHATWG URL is available in both hosts. Only require its platform-neutral parser shape.
declare const URL: new (input: string) => { protocol: string; hostname: string };

export function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function normalizeRepoKey(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const urlMatch = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(
    trimmed,
  );
  if (urlMatch) {
    const owner = urlMatch[1]!.toLowerCase();
    const repo = urlMatch[2]!.toLowerCase();
    if (owner !== 'topics' && owner !== 'orgs' && owner !== 'settings' && owner !== 'search') {
      return `${owner}/${repo}`;
    }
  }
  const bareMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed);
  if (bareMatch && !/^\d{4}\/\d{1,2}$/.test(trimmed)) {
    return `${bareMatch[1]!.toLowerCase()}/${bareMatch[2]!.toLowerCase()}`;
  }
  return null;
}

export function classifyResultEnterAction(row: SearchResultRow): EnterKeyDecision {
  const safeClearLinks = row.externalLinks.filter(l => !l.isShortLink && isSafeHttpsUrl(l.url));
  const hasShortLink = row.externalLinks.some(l => l.isShortLink);

  if (safeClearLinks.length > 1) {
    return { kind: 'choose_multiple_links', links: safeClearLinks };
  }
  if (safeClearLinks.length === 1 && !row.isExcerpt) {
    return { kind: 'copy_single_link', link: safeClearLinks[0]! };
  }
  if (row.isExcerpt) {
    return { kind: 'open_action_menu', reason: 'excerpt_incomplete' };
  }
  if (hasShortLink) {
    return { kind: 'open_action_menu', reason: 'short_link' };
  }
  return { kind: 'open_action_menu', reason: 'no_external_link' };
}

const CN_MONTHS: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6,
  七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12,
};

export function parseMonthQuery(raw: string, currentYear = 2026): string | null {
  const q = raw.trim();
  const iso = /^(\d{4})[-/.年](\d{1,2})月?$/.exec(q);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    if (y >= 2006 && y <= 2100 && m >= 1 && m <= 12) {
      return `${y}-${String(m).padStart(2, '0')}`;
    }
  }
  const rel = /^(今年|去年)?\s*(1[0-2]|[1-9]|十一|十二|[一二三四五六七八九十])月$/.exec(q);
  if (rel) {
    const y = rel[1] === '去年' ? currentYear - 1 : currentYear;
    const mRaw = rel[2]!;
    const m = /^\d+$/.test(mRaw) ? Number(mRaw) : CN_MONTHS[mRaw];
    if (m && m >= 1 && m <= 12) {
      return `${y}-${String(m).padStart(2, '0')}`;
    }
  }
  return null;
}

export function matchDeterministicCommands(
  rawQuery: string,
  partition: PartitionSummary | null,
  currentYear = 2026,
): MatchedCommand[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const cmds: MatchedCommand[] = [];

  const month = parseMonthQuery(rawQuery, currentYear);
  if (month) {
    cmds.push({
      id: 'jump_timeline_month',
      title: `定位本人时间轴至 ${month}`,
      subtitle: 'Phase 1 演示：筛选该月份样本帖子（完整跨月档案将在 Phase 4 交付）',
      targetMonth: month,
      availableInPhase1: true,
    });
  }
  if (['暂停', '暂停记录', '暂停足迹', 'pause'].some(k => k.includes(q) || q.includes(k))) {
    cmds.push({
      id: 'pause_footprint',
      title: '暂停记录浏览足迹',
      subtitle:
        partition?.footprintState === 'off'
          ? '当前浏览足迹模块未开启（Phase 3 接入真实采样）'
          : '停止新采样，保留已有有效记录可查',
      availableInPhase1: false,
    });
  }
  if (['恢复记录', '恢复足迹', '开启足迹', 'resume'].some(k => k.includes(q) || q.includes(k))) {
    cmds.push({
      id: 'resume_footprint',
      title: '恢复浏览足迹记录',
      subtitle: '浏览足迹真实采样将在 Phase 3 开放',
      availableInPhase1: false,
    });
  }
  if (['今日待阅', '每日回顾', '待读', 'digest', 'todo'].some(k => k.includes(q) || q.includes(k))) {
    cmds.push({
      id: 'open_daily_digest',
      title: '查看今日待阅（最多 3 条未读收藏）',
      subtitle: '打开回顾列表不会自动标为已读',
      availableInPhase1: true,
    });
  }
  if (['设置', '偏好', '快捷键', 'settings', 'preferences'].some(k => k.includes(q) || q.includes(k))) {
    cmds.push({
      id: 'open_settings',
      title: '打开 X-Helper 设置与窗口偏好',
      subtitle: '调整明暗外观、全局唤起快捷键与配对状态预览',
      availableInPhase1: true,
    });
  }
  return cmds;
}

function materializeRow(
  rec: SyntheticKnowledgeRecord,
  partition: PartitionSummary,
  nowMs: number,
): SearchResultRow | null {
  const footprintValid =
    partition.footprintState !== 'off' &&
    !!rec.footprintSnapshot &&
    rec.footprintSnapshot.expiresAtMs > nowMs;

  const p = rec.persistentSnapshot;
  const f = footprintValid ? rec.footprintSnapshot : undefined;
  if (!p && !f) return null;

  // Choose non-excerpt or longer text; strictly strip expired footprint-only links!
  const usePersistentText =
    !!p && (!f || (!p.isExcerpt && f.isExcerpt) || p.text.length >= f.text.length);
  const text = usePersistentText ? p!.text : f!.text;
  const isExcerpt = usePersistentText ? !!p!.isExcerpt : !!f!.isExcerpt;

  const linkMap = new Map<string, ExternalLink>();
  for (const l of p?.externalLinks ?? []) linkMap.set(l.url, l);
  if (f) {
    for (const l of f.externalLinks) if (!linkMap.has(l.url)) linkMap.set(l.url, l);
  }
  const externalLinks = [...linkMap.values()];
  const matchedRepoKeys = externalLinks
    .map(l => normalizeRepoKey(l.url))
    .filter((k): k is string => k !== null);

  return {
    partitionId: rec.partitionId,
    postId: rec.postId,
    postUrl: `https://x.com/${rec.authorHandle}/status/${rec.postId}`,
    authorHandle: rec.authorHandle,
    authorName: rec.authorName,
    publishedDate: rec.publishedDate,
    text,
    isExcerpt,
    codeSnippet: p?.codeSnippet,
    externalLinks,
    matchedRepoKeys,
    memoryBadges: {
      footprintSeenLabel: f?.seenLabel,
      bookmarkSavedDate: p?.bookmark?.savedDate,
      bookmarkStatus: p?.bookmark?.status,
      hasImageSnapshot: p?.bookmark?.hasImageSnapshot,
      selfTimelineMonth: p?.selfTimelineMonth,
    },
    isSyntheticSample: true,
  };
}

function matchesScopeAndBookmarkFilter(
  row: SearchResultRow,
  scope: SearchScope,
  bookmarkFilter: SearchBookmarkFilter,
): boolean {
  if (scope === 'footprints') {
    return Boolean(row.memoryBadges.footprintSeenLabel);
  }
  if (scope === 'timeline') {
    return Boolean(row.memoryBadges.selfTimelineMonth);
  }
  if (scope === 'bookmarks') {
    if (!row.memoryBadges.bookmarkStatus) return false;
    if (bookmarkFilter === 'unread') {
      return row.memoryBadges.bookmarkStatus === 'unread';
    }
    if (bookmarkFilter === 'links') {
      return row.externalLinks.some(l => !l.isShortLink && isSafeHttpsUrl(l.url));
    }
    return true;
  }
  return true;
}

export function searchSinglePartition(params: {
  partitionId: string | null;
  partitions: readonly PartitionSummary[];
  records: readonly SyntheticKnowledgeRecord[];
  query: string;
  scope?: SearchScope;
  bookmarkFilter?: SearchBookmarkFilter;
  nowMs: number;
  storageStatus?: 'ready' | 'unmigrated_sample' | 'core_unavailable';
  currentYear?: number;
}): PartitionSearchOutput {
  const nowMs = params.nowMs;
  const scope: SearchScope = params.scope ?? 'all';
  const bookmarkFilter: SearchBookmarkFilter = params.bookmarkFilter ?? 'all';
  const storageStatus = params.storageStatus ?? 'unmigrated_sample';

  if (storageStatus === 'core_unavailable') {
    return {
      status: 'core_unavailable',
      selectedPartition: null,
      normalizedRepoQuery: null,
      commands: [],
      dailyDigest: [],
      items: [],
      emptyReason: 'core_unavailable',
    };
  }

  // Multi-partition privacy gate: NEVER fall back to lastActiveViewer!
  let selected: PartitionSummary | null = null;
  if (params.partitionId) {
    selected = params.partitions.find(p => p.partitionId === params.partitionId) ?? null;
  } else if (params.partitions.length === 1) {
    selected = params.partitions[0]!;
  }

  if (!selected) {
    return {
      status: 'partition_required',
      selectedPartition: null,
      normalizedRepoQuery: null,
      commands: [],
      dailyDigest: [],
      items: [],
      emptyReason: null,
    };
  }

  const allPartitionRows = params.records
    .filter(r => r.partitionId === selected!.partitionId)
    .map(r => materializeRow(r, selected!, nowMs))
    .filter((r): r is SearchResultRow => r !== null);

  const dailyDigest = selected.dailyDigestEnabled
    ? allPartitionRows
        .filter(r => r.memoryBadges.bookmarkStatus === 'unread')
        .slice(0, 3)
    : [];

  const partitionRows = allPartitionRows.filter(row =>
    matchesScopeAndBookmarkFilter(row, scope, bookmarkFilter),
  );

  const q = params.query.trim();
  const commands = matchDeterministicCommands(q, selected, params.currentYear ?? new Date(nowMs).getUTCFullYear());
  const repoKey = normalizeRepoKey(q);
  const monthFilter = parseMonthQuery(q, params.currentYear ?? new Date(nowMs).getUTCFullYear());

  if (!q) {
    return {
      status: 'ok',
      selectedPartition: selected,
      normalizedRepoQuery: null,
      commands: [],
      dailyDigest,
      items: partitionRows.slice(0, scope === 'all' ? 12 : 50),
      emptyReason: null,
    };
  }

  const lower = q.toLowerCase().replace(/^@/, '');
  const matched = partitionRows.filter(row => {
    if (repoKey) {
      return (
        row.matchedRepoKeys.includes(repoKey) ||
        row.text.toLowerCase().includes(repoKey)
      );
    }
    if (monthFilter && row.memoryBadges.selfTimelineMonth === monthFilter) {
      return true;
    }
    return (
      row.text.toLowerCase().includes(lower) ||
      row.authorHandle.toLowerCase().includes(lower) ||
      row.authorName.toLowerCase().includes(lower) ||
      row.publishedDate.includes(lower) ||
      row.externalLinks.some(l => l.url.toLowerCase().includes(lower) || l.label.toLowerCase().includes(lower))
    );
  });

  let emptyReason: EmptyStateReason | null = null;
  if (matched.length === 0 && commands.length === 0) {
    if (storageStatus === 'unmigrated_sample') {
      emptyReason = 'unmigrated_sample';
    } else if ((scope === 'all' || scope === 'footprints') && selected.footprintState === 'off') {
      emptyReason = 'sources_disabled';
    } else {
      emptyReason = 'checked_no_match';
    }
  }

  return {
    status: 'ok',
    selectedPartition: selected,
    normalizedRepoQuery: repoKey,
    commands,
    dailyDigest,
    items: matched,
    emptyReason,
  };
}

export function formatMarkdownCitation(row: SearchResultRow): string {
  const excerptTag = row.isExcerpt ? ' `[节选]`' : '';
  const links = row.externalLinks
    .filter(l => isSafeHttpsUrl(l.url))
    .map(l => `- 外链：${l.url}`)
    .join('\n');
  return [
    `> ${row.text.replace(/\n/g, '\n> ')}${excerptTag}`,
    `>`,
    `> — **${row.authorName}** (@${row.authorHandle}) · ${row.publishedDate} · 原帖：${row.postUrl}`,
    links,
  ]
    .filter(Boolean)
    .join('\n');
}

export function formatSeenRelativeLabel(seenAtMs: number, nowMs: number): string {
  const diffDays = Math.max(0, (nowMs - seenAtMs) / (24 * 60 * 60 * 1000));
  if (diffDays < 1) return '今天看过';
  return `${Math.max(1, Math.round(diffDays))} 天前看过`;
}

/**
 * Shared single-source row materializer & partition search evaluator used identically by
 * `ExtensionIdbProvider` (standalone extension) and `SQLiteCoreWorker` (shared local Core)!
 */
export function evaluateUnifiedPartitionSearch(params: {
  ledger: AuthorityLedgerRecord;
  bookmarks: readonly StoredBookmarkRecord[];
  footprints: readonly StoredFootprintRecord[];
  timelines: readonly StoredTimelineRecord[];
  querySeq: number;
  query: string;
  scope?: SearchScope;
  bookmarkFilter?: SearchBookmarkFilter;
  nowMs: number;
  currentYear?: number;
}): SearchPartitionResult {
  const { ledger, nowMs } = params;
  const scope: SearchScope = params.scope ?? 'all';
  const bookmarkFilter: SearchBookmarkFilter = params.bookmarkFilter ?? 'all';
  const summary: PartitionSummary = {
    partitionId: ledger.partitionId,
    displayHandle: ledger.displayHandle,
    displayName: ledger.displayName,
    footprintState: ledger.footprintState,
    dailyDigestEnabled: ledger.dailyDigestEnabled,
  };

  // Real-time 5th-point expiry & module-disable stripping (`DATA-AND-CONTRACTS.md §4.2`)
  const validFootprints =
    ledger.footprintState === 'off'
      ? []
      : params.footprints.filter(
          fp =>
            fp.partitionId === ledger.partitionId &&
            fp.clearEpoch === ledger.clearEpoch &&
            fp.expiresAtMs > nowMs,
        );

  const bmByPost = new Map<string, StoredBookmarkRecord>();
  for (const bm of params.bookmarks) {
    if (bm.partitionId === ledger.partitionId) bmByPost.set(bm.postId, bm);
  }
  const fpByPost = new Map<string, StoredFootprintRecord>();
  for (const fp of validFootprints) {
    fpByPost.set(fp.postId, fp);
  }
  const tmByPost = new Map<string, StoredTimelineRecord>();
  // Legacy partitions have no recall settings. Only an explicit timeline opt-out hides this source.
  const showTimeline = ledger.recall?.timelineEnabled !== false;
  if (showTimeline) {
    for (const tm of params.timelines) {
      if (tm.partitionId === ledger.partitionId) tmByPost.set(tm.postId, tm);
    }
  }

  const digestPostIds = summary.dailyDigestEnabled
    ? [...bmByPost.values()]
        .filter(b => b.status === 'unread')
        .sort((a, b) => {
          const tsA = Math.max(a.savedAtMs, fpByPost.get(a.postId)?.seenAtMs ?? 0, tmByPost.get(a.postId)?.updatedAtMs ?? 0);
          const tsB = Math.max(b.savedAtMs, fpByPost.get(b.postId)?.seenAtMs ?? 0, tmByPost.get(b.postId)?.updatedAtMs ?? 0);
          return tsB - tsA || b.postId.localeCompare(a.postId);
        })
        .slice(0, 3)
        .map(b => b.postId)
    : [];

  const primaryPostIds =
    scope === 'bookmarks'
      ? [...bmByPost.keys()]
      : scope === 'footprints'
        ? [...fpByPost.keys()]
        : scope === 'timeline'
          ? [...tmByPost.keys()]
          : [...bmByPost.keys(), ...tmByPost.keys(), ...fpByPost.keys()];

  const allPostIds = new Set<string>([...primaryPostIds, ...digestPostIds]);

  const rowsByPost = new Map<string, SearchResultRow>();
  const rows: Array<{ sortTs: number; row: SearchResultRow }> = [];
  for (const postId of allPostIds) {
    const bm = bmByPost.get(postId);
    const tm = tmByPost.get(postId);
    const fp = fpByPost.get(postId);
    if (!bm && !tm && !fp) continue;

    // Choose non-excerpt or longest persistent text; strip expired footprint-only text/links!
    const candidates = [tm, bm, fp].filter(Boolean) as Array<{
      authorHandle: string;
      authorName: string;
      publishedDate: string;
      text: string;
      isExcerpt: boolean;
      codeSnippet?: string;
      externalLinks: readonly ExternalLink[];
    }>;

    let bestText = candidates[0]!;
    for (const c of candidates.slice(1)) {
      if ((!c.isExcerpt && bestText.isExcerpt) || (c.isExcerpt === bestText.isExcerpt && c.text.length > bestText.text.length)) {
        bestText = c;
      }
    }

    const linkMap = new Map<string, ExternalLink>();
    for (const src of [bm, tm, fp]) {
      if (!src) continue;
      for (const l of src.externalLinks) {
        if (!linkMap.has(l.url)) linkMap.set(l.url, l);
      }
    }
    const externalLinks = [...linkMap.values()];
    const matchedRepoKeys = externalLinks
      .filter(l => isSafeHttpsUrl(l.url))
      .map(l => normalizeRepoKey(l.url))
      .filter((k): k is string => k !== null);

    const row: SearchResultRow = {
      partitionId: ledger.partitionId,
      postId,
      postUrl: `https://x.com/${bestText.authorHandle}/status/${postId}`,
      authorHandle: bestText.authorHandle,
      authorName: bestText.authorName,
      publishedDate: bestText.publishedDate,
      text: bestText.text,
      isExcerpt: bestText.isExcerpt,
      codeSnippet: bm?.codeSnippet ?? tm?.codeSnippet,
      externalLinks,
      matchedRepoKeys,
      memoryBadges: {
        footprintSeenLabel: fp ? formatSeenRelativeLabel(fp.seenAtMs, nowMs) : undefined,
        bookmarkSavedDate: bm?.savedDate,
        bookmarkStatus: bm?.status,
        hasImageSnapshot: bm ? Boolean(bm.verifiedMedia?.length) : undefined,
        selfTimelineMonth: tm?.publishedMonth,
      },
      isSyntheticSample: false,
      saveId: bm?.saveId,
    };
    rowsByPost.set(postId, row);

    if (!matchesScopeAndBookmarkFilter(row, scope, bookmarkFilter)) continue;

    const sortTs =
      scope === 'bookmarks'
        ? (bm?.savedAtMs ?? 0)
        : scope === 'footprints'
          ? (fp?.seenAtMs ?? 0)
          : scope === 'timeline'
            ? (tm?.updatedAtMs ?? 0)
            : Math.max(bm?.savedAtMs ?? 0, fp?.seenAtMs ?? 0, tm?.updatedAtMs ?? 0);

    rows.push({ sortTs, row });
  }

  rows.sort((a, b) => b.sortTs - a.sortTs || b.row.postId.localeCompare(a.row.postId));
  const orderedRows = rows.map(r => r.row);

  const dailyDigest = digestPostIds
    .map(id => rowsByPost.get(id))
    .filter((r): r is SearchResultRow => r !== undefined);

  const q = params.query.trim();
  const currentYear = params.currentYear ?? new Date(nowMs).getUTCFullYear();
  const commands = matchDeterministicCommands(q, summary, currentYear)
    .filter(cmd => showTimeline || cmd.id !== 'jump_timeline_month');
  const timelineDisabled = scope === 'timeline' && !showTimeline;
  const repoKey = normalizeRepoKey(q);
  const monthFilter = parseMonthQuery(q, currentYear);

  if (!q) {
    return {
      partitionId: ledger.partitionId,
      selectedPartition: summary,
      querySeq: params.querySeq,
      sourceEpochSnapshot: {
        authorityEpoch: ledger.authorityEpoch,
        clearEpoch: ledger.clearEpoch,
        footprintMutationRev: ledger.footprintMutationRev,
      },
      normalizedRepoQuery: null,
      commands: [],
      dailyDigest,
      items: orderedRows.slice(0, 50),
      emptyReason: timelineDisabled ? 'sources_disabled' : orderedRows.length === 0 ? 'checked_no_match' : null,
    };
  }

  const lower = q.toLowerCase().replace(/^@/, '');
  const matched = orderedRows.filter(row => {
    if (repoKey) {
      return row.matchedRepoKeys.includes(repoKey) || row.text.toLowerCase().includes(repoKey);
    }
    if (monthFilter && row.memoryBadges.selfTimelineMonth === monthFilter) {
      return true;
    }
    return (
      row.text.toLowerCase().includes(lower) ||
      row.authorHandle.toLowerCase().includes(lower) ||
      row.authorName.toLowerCase().includes(lower) ||
      row.publishedDate.includes(lower) ||
      row.externalLinks.some(
        l => l.url.toLowerCase().includes(lower) || l.label.toLowerCase().includes(lower),
      )
    );
  });

  let emptyReason: EmptyStateReason | null = null;
  if (matched.length === 0 && commands.length === 0) {
    if (timelineDisabled) {
      emptyReason = 'sources_disabled';
    } else if (scope === 'bookmarks' || scope === 'timeline') {
      emptyReason = 'checked_no_match';
    } else {
      emptyReason = ledger.footprintState === 'off' ? 'sources_disabled' : 'checked_no_match';
    }
  }

  return {
    partitionId: ledger.partitionId,
    selectedPartition: summary,
    querySeq: params.querySeq,
    sourceEpochSnapshot: {
      authorityEpoch: ledger.authorityEpoch,
      clearEpoch: ledger.clearEpoch,
      footprintMutationRev: ledger.footprintMutationRev,
    },
    normalizedRepoQuery: repoKey,
    commands,
    dailyDigest,
    items: matched,
    emptyReason,
  };
}
