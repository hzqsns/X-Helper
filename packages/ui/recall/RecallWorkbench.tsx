import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { flushSync } from 'react-dom';
import {
  DEFAULT_RECALL_NOTIFY_TIME,
  isValidRecallNotifyTime,
  isValidRecallYearMonth,
  type RecallHiddenDateEntry,
  type RecallReplySuccess,
  type RecallUpdateAction,
  type StoredTimelineRecord,
} from '@xh/contracts';
import { parseOfficialXArchive, type ArchiveParseSuccess } from '@xh/domain/timeline';
import '../styles/recall.css';
import { readRecallArchive } from './archive-files';
import {
  REDACTED_NOTIFICATION_BODY,
  REDACTED_NOTIFICATION_TITLE,
  buildNeighborOrder,
  buildSafeXStatusUrl,
  chunkImportPostsForFrame,
  classifyRecallError,
  createRecallMutationId,
  extractCurrentYear,
  extractMonthDay,
  formatFullDateLabel,
  formatMonthDayLabel,
  formatRelativeYearLabel,
  formatSourceBadge,
  formatUserFacingArchiveError,
  formatYearMonthLabel,
  getLocalCivilDateAndZone,
  groupTimelineRecordsByYear,
  isConfirmedThreadRecord,
  isPlanDeliveryUnconfirmed,
  mergePaginatedRecallItems,
  parseInitialRecallGateNotice,
  partitionYearFilterOptions,
  resolvePartitionGrantUiMode,
  resolveReturnAnchorTarget,
  shiftYearMonth,
  shouldOfferTextExpand,
  type ClassifiedRecallError,
} from './model';
import type {
  RecallPartitionItem,
  RecallPlanItem,
  RecallWorkbenchProps,
  RecallWorkbenchReply,
} from './types';

type SubView = 'recall' | 'month' | 'settings' | 'hidden';

interface ReturnAnchor {
  partitionId: string;
  authorityEpoch: number;
  localDate: string;
  selectedYear: number | null;
  postId: string;
  anchorYear: number | null;
  anchorPublishedAtMs: number | null;
  neighborPostIds: string[];
  loadedItemCount: number;
  scrollTop: number;
}

interface PendingArchiveReview {
  partitionId: string;
  authorityEpoch: number;
  extractedHandle: string;
  parsed: ArchiveParseSuccess;
  chunks: StoredTimelineRecord[][];
  batchMutationIds: string[];
  nextBatchIndex: number;
  inFlightBatchExpectedRev: number | null;
  lastConfirmedRev: number | null;
  importedSoFar: number;
  isBindingNewOwner: boolean;
  handleDiffers: boolean;
}

interface PendingUpdateIntent {
  partitionId: string;
  authorityEpoch: number;
  action: RecallUpdateAction;
  postId?: string;
  monthDay?: string;
  localDate?: string;
  expectedRev: number;
  mutationId: string;
}

interface PendingSeenIntent {
  seenKey: string;
  expectedRev: number;
  localDate: string;
  mutationId: string;
}

interface UndoHideToast {
  partitionId: string;
  postId: string;
}

interface MonthSectionData {
  month: string;
  items: StoredTimelineRecord[];
  nextCursor: string | null;
  querySeq: number;
  localDate: string;
  recallRev: number;
  loading: boolean;
  loadingMore: boolean;
}

interface ExpandedHiddenDayState {
  items: StoredTimelineRecord[];
  nextCursor: string | null;
  querySeq: number;
  localDate: string;
  recallRev: number;
  loadingMore: boolean;
}

type RequiredRecallPerm = 'read' | 'manage' | 'import' | 'clear' | 'notify';

type ConfirmDialogState =
  | {
      kind: 'mute_date';
      monthDay: string;
      monthDayLabel: string;
    }
  | {
      kind: 'switch_notify_partition';
      time: string;
      planVersion: number;
    }
  | {
      kind: 'correct_clock';
      planVersion: number;
    }
  | {
      kind: 'clear_timeline';
    };

const MAX_AUTO_DRAIN_PAGES = 1000;
const MAX_DETAIL_CHUNKS = 64;

function matchesReplyEnvelope(
  reply: RecallReplySuccess,
  targetPartition: Pick<RecallPartitionItem, 'partitionId' | 'authorityEpoch'>,
  expectedQuerySeq: number,
): boolean {
  return (
    reply.partitionId === targetPartition.partitionId &&
    reply.authorityEpoch === targetPartition.authorityEpoch &&
    reply.querySeq === expectedQuerySeq
  );
}

function compareAsciiStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasRecallStreamPassedAnchor(
  items: readonly StoredTimelineRecord[],
  anchor: Pick<ReturnAnchor, 'postId' | 'anchorYear' | 'anchorPublishedAtMs'>,
): boolean {
  if (items.length === 0 || anchor.anchorYear === null) return false;
  const tail = items[items.length - 1]!;
  const tailYear = extractCurrentYear(tail.publishedDate);
  if (tailYear === null) return false;
  // Recall list is sorted by year DESC, then (publishedAtMs ASC, postId ASC) within the same year.
  if (tailYear !== anchor.anchorYear) {
    return tailYear < anchor.anchorYear;
  }
  const tailMs =
    typeof tail.publishedAtMs === 'number' && Number.isSafeInteger(tail.publishedAtMs)
      ? tail.publishedAtMs
      : null;
  const anchorMs = anchor.anchorPublishedAtMs;
  if (tailMs !== null && anchorMs !== null) {
    if (tailMs !== anchorMs) return tailMs > anchorMs;
    return compareAsciiStrings(tail.postId, anchor.postId) > 0;
  }
  if (tailMs !== null && anchorMs === null) {
    // Timestamped records sort before null-timestamp records in the same year
    return false;
  }
  if (tailMs === null && anchorMs !== null) {
    return true;
  }
  return compareAsciiStrings(tail.postId, anchor.postId) > 0;
}

function readInitialUrlGateNotice(): string {
  if (typeof window === 'undefined') return '';
  try {
    return parseInitialRecallGateNotice(window.location.search);
  } catch {
    return '';
  }
}

export function RecallWorkbench({
  port,
  readArchive,
  notice: externalNotice,
  onDismissNotice,
}: RecallWorkbenchProps) {
  const fileInputId = useId();
  const dialogTitleId = useId();
  const dialogDescId = useId();

  const [partitions, setPartitions] = useState<RecallPartitionItem[]>([]);
  const [partitionsLoading, setPartitionsLoading] = useState(true);
  const [partitionsError, setPartitionsError] = useState('');
  const [selectedPartitionId, setSelectedPartitionId] = useState<string | null>(null);
  const [gateNotice, setGateNotice] = useState<string>(() => readInitialUrlGateNotice());

  const [subView, setSubView] = useState<SubView>('recall');
  const [summaryReply, setSummaryReply] = useState<RecallReplySuccess | null>(null);
  const [listItems, setListItems] = useState<StoredTimelineRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selectedYear, setSelectedYear] = useState<number | null>(null);
  const [loadingView, setLoadingView] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [viewError, setViewError] = useState<ClassifiedRecallError | null>(null);
  const [statusBanner, setStatusBanner] = useState('');
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  // Read-only session seen state & grant request state (including paired EXT_IDB pre-migration grant)
  const [readOnlySeenNotice, setReadOnlySeenNotice] = useState(false);
  const [sessionSeenKey, setSessionSeenKey] = useState<string | null>(null);
  const [sessionGrantedKey, setSessionGrantedKey] = useState<string | null>(null);
  const [grantPending, setGrantPending] = useState(false);
  const [grantFeedback, setGrantFeedback] = useState<'idle' | 'denied_or_missing_base' | 'granted'>(
    'idle',
  );

  // Post detail expansion, unconfirmed writes, popover menu & undo toast
  const [expandedPostIds, setExpandedPostIds] = useState<Record<string, boolean>>({});
  const [expandedFullTexts, setExpandedFullTexts] = useState<Record<string, string>>({});
  const [expandingPostIds, setExpandingPostIds] = useState<Record<string, boolean>>({});
  const [unconfirmedPostIds, setUnconfirmedPostIds] = useState<Record<string, boolean>>({});
  const [openMenuPostId, setOpenMenuPostId] = useState<string | null>(null);
  const [undoToast, setUndoToast] = useState<UndoHideToast | null>(null);
  const [focusUndoOnMount, setFocusUndoOnMount] = useState(false);

  // Archive import state
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const [archiveProgress, setArchiveProgress] = useState('');
  const [pendingArchive, setPendingArchive] = useState<PendingArchiveReview | null>(null);

  // Month timeline bidirectional navigation & return anchor
  const [monthSections, setMonthSections] = useState<MonthSectionData[]>([]);
  const oldestLoadedMonth = monthSections[0]?.month ?? null;
  const [monthJumpDraft, setMonthJumpDraft] = useState('');
  const [highlightPostId, setHighlightPostId] = useState<string | null>(null);
  const [pendingMonthLocatePostId, setPendingMonthLocatePostId] = useState<string | null>(null);
  const [returnAnchor, setReturnAnchor] = useState<ReturnAnchor | null>(null);
  const [pendingReturnFocus, setPendingReturnFocus] = useState<{
    postId: string | null;
    scrollTop: number;
  } | null>(null);

  // Hidden content management
  const [hiddenDates, setHiddenDates] = useState<RecallHiddenDateEntry[]>([]);
  const [expandedHiddenDays, setExpandedHiddenDays] = useState<
    Record<string, ExpandedHiddenDayState>
  >({});
  const [hiddenLoading, setHiddenLoading] = useState(false);

  // Notification plan & preview state (Phase 5)
  const [plan, setPlan] = useState<RecallPlanItem | null>(null);
  const [notifyTimeDraft, setNotifyTimeDraft] = useState<string>(DEFAULT_RECALL_NOTIFY_TIME);
  const [notifyFeedback, setNotifyFeedback] = useState('');
  const [notifyPreviewOpen, setNotifyPreviewOpen] = useState(false);
  const [scheduleBusy, setScheduleBusy] = useState(false);

  // Modal confirmation dialog
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);

  // Concurrency, session, scroll & focus refs
  const sessionRef = useRef(0);
  const querySeqRef = useRef(0);
  const partitionsRefreshSeqRef = useRef(0);
  const listQuerySeqRef = useRef(0);
  const monthReplaceSeqRef = useRef(0);
  const monthSectionSeqMapRef = useRef<Map<string, number>>(new Map());
  const hiddenOverviewSeqRef = useRef(0);
  const hiddenDaySeqMapRef = useRef<Map<string, number>>(new Map());
  const detailSeqMapRef = useRef<Map<string, number>>(new Map());
  const planQuerySeqRef = useRef(0);
  const selectedPartitionIdRef = useRef<string | null>(null);
  selectedPartitionIdRef.current = selectedPartitionId;
  const seenConfirmedKeyRef = useRef<string | null>(null);
  const seenIntentRef = useRef<PendingSeenIntent | null>(null);
  const pendingUpdateIntentRef = useRef<PendingUpdateIntent | null>(null);
  const pendingArchiveRef = useRef<PendingArchiveReview | null>(null);
  const archiveBusyRef = useRef(false);
  archiveBusyRef.current = archiveBusy;
  const civilClockRef = useRef(getLocalCivilDateAndZone());
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const backgroundWrapRef = useRef<HTMLDivElement | null>(null);
  const modalConfirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const modalTriggerRef = useRef<HTMLElement | null>(null);
  const subViewTriggerRef = useRef<HTMLElement | null>(null);
  const undoBtnRef = useRef<HTMLButtonElement | null>(null);
  const monthJumpBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const menuTriggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const menuContainerRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const prependAnchorRef = useRef<{ postKey: string; prevTop: number } | null>(null);
  const planWasEnabledRef = useRef(false);

  const activePartition = useMemo(
    () => partitions.find(p => p.partitionId === selectedPartitionId) ?? null,
    [partitions, selectedPartitionId],
  );
  const activePartitionRef = useRef<RecallPartitionItem | null>(null);
  activePartitionRef.current = activePartition;

  const nextQuerySeq = useCallback(() => {
    querySeqRef.current += 1;
    return querySeqRef.current;
  }, []);

  const isLiveContextValid = useCallback(
    (
      expectedSession: number,
      targetPartition: Pick<RecallPartitionItem, 'partitionId' | 'authorityEpoch'>,
      requiredPerm: RequiredRecallPerm = 'read',
    ): boolean => {
      if (expectedSession !== sessionRef.current) return false;
      if (selectedPartitionIdRef.current !== targetPartition.partitionId) return false;
      const live = activePartitionRef.current;
      if (!live) return false;
      if (
        live.partitionId !== targetPartition.partitionId ||
        live.authorityEpoch !== targetPartition.authorityEpoch
      ) {
        return false;
      }
      if (requiredPerm === 'manage' && !live.canManage) return false;
      if (requiredPerm === 'import' && !live.canImport) return false;
      if (requiredPerm === 'clear' && (!live.canManage || !live.canImport)) return false;
      if (requiredPerm === 'notify' && !live.canNotify) return false;
      return true;
    },
    [],
  );

  const wipeReadContentOnly = useCallback(() => {
    listQuerySeqRef.current = 0;
    monthReplaceSeqRef.current += 1;
    monthSectionSeqMapRef.current.clear();
    hiddenOverviewSeqRef.current += 1;
    hiddenDaySeqMapRef.current.clear();
    detailSeqMapRef.current.clear();
    setSummaryReply(null);
    setListItems([]);
    setNextCursor(null);
    setMonthSections([]);
    setPendingMonthLocatePostId(null);
    setHiddenDates([]);
    setExpandedHiddenDays({});
    setExpandedPostIds({});
    setExpandedFullTexts({});
    setExpandingPostIds({});
    setUnconfirmedPostIds({});
    setOpenMenuPostId(null);
    setUndoToast(null);
  }, []);

  const wipeSensitivePartitionState = useCallback(() => {
    sessionRef.current += 1;
    querySeqRef.current += 1;
    listQuerySeqRef.current = 0;
    monthReplaceSeqRef.current += 1;
    monthSectionSeqMapRef.current.clear();
    hiddenOverviewSeqRef.current += 1;
    hiddenDaySeqMapRef.current.clear();
    detailSeqMapRef.current.clear();
    planQuerySeqRef.current += 1;
    seenConfirmedKeyRef.current = null;
    seenIntentRef.current = null;
    pendingUpdateIntentRef.current = null;
    pendingArchiveRef.current = null;
    archiveBusyRef.current = false;
    planWasEnabledRef.current = false;
    setSummaryReply(null);
    setListItems([]);
    setNextCursor(null);
    setSelectedYear(null);
    setLoadingView(false);
    setLoadingMore(false);
    setViewError(null);
    setStatusBanner('');
    setLiveAnnouncement('');
    setReadOnlySeenNotice(false);
    setSessionSeenKey(null);
    setSessionGrantedKey(null);
    setGrantPending(false);
    setGrantFeedback('idle');
    setExpandedPostIds({});
    setExpandedFullTexts({});
    setExpandingPostIds({});
    setUnconfirmedPostIds({});
    setOpenMenuPostId(null);
    setUndoToast(null);
    setFocusUndoOnMount(false);
    setArchiveBusy(false);
    setArchiveError('');
    setArchiveProgress('');
    setPendingArchive(null);
    setMonthSections([]);
    setMonthJumpDraft('');
    setHighlightPostId(null);
    setPendingMonthLocatePostId(null);
    setReturnAnchor(null);
    setPendingReturnFocus(null);
    setHiddenDates([]);
    setExpandedHiddenDays({});
    setHiddenLoading(false);
    setPlan(null);
    setNotifyTimeDraft(DEFAULT_RECALL_NOTIFY_TIME);
    setNotifyFeedback('');
    setNotifyPreviewOpen(false);
    setScheduleBusy(false);
    setConfirmDialog(null);
  }, []);

  const dropToPartitionGate = useCallback(
    (noticeText = '') => {
      selectedPartitionIdRef.current = null;
      activePartitionRef.current = null;
      wipeSensitivePartitionState();
      setSelectedPartitionId(null);
      setSubView('recall');
      setGateNotice(noticeText);
    },
    [wipeSensitivePartitionState],
  );

  // When host injects a notification-click notice (expired / reselect / frozen), enforce blank gate immediately
  useEffect(() => {
    const trimmed = externalNotice?.trim();
    if (!trimmed) return;
    dropToPartitionGate(trimmed);
  }, [dropToPartitionGate, externalNotice]);

  // Sync `inert` attribute on background container when modal dialog is open
  useEffect(() => {
    const el = backgroundWrapRef.current;
    if (!el) return;
    if (confirmDialog) {
      el.setAttribute('inert', '');
    } else {
      el.removeAttribute('inert');
    }
  }, [confirmDialog]);

  useEffect(() => {
    if (confirmDialog) {
      modalConfirmBtnRef.current?.focus();
    }
  }, [confirmDialog]);

  useEffect(() => {
    if (focusUndoOnMount && undoToast) {
      setFocusUndoOnMount(false);
      undoBtnRef.current?.focus();
    }
  }, [focusUndoOnMount, undoToast]);

  // Auto-focus first menuitem when a post's "更多 …" menu opens
  useEffect(() => {
    if (!openMenuPostId) return;
    const menuEl = menuContainerRefs.current.get(openMenuPostId);
    const firstItem = menuEl?.querySelector<HTMLElement>('[role="menuitem"]');
    firstItem?.focus();
  }, [openMenuPostId]);

  // Preserve viewport scroll anchor when prepending an older month above current content
  useLayoutEffect(() => {
    const pending = prependAnchorRef.current;
    const scroller = scrollContainerRef.current;
    if (!pending || !scroller) return;
    prependAnchorRef.current = null;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(pending.postKey)
        : pending.postKey.replaceAll('"', '\\"');
    const anchorNode = scroller.querySelector<HTMLElement>(`[data-month-anchor="${escaped}"]`);
    if (anchorNode) {
      const nextTop = anchorNode.getBoundingClientRect().top;
      const delta = nextTop - pending.prevTop;
      if (Math.abs(delta) > 0.5) {
        scroller.scrollTop += delta;
      }
    }
  }, [monthSections]);

  // Scroll located post card into view when jumping from Recall View to Month View (e.g. post #514 of 525)
  useLayoutEffect(() => {
    if (!pendingMonthLocatePostId || subView !== 'month' || loadingView) return;
    const targetId = pendingMonthLocatePostId;
    setPendingMonthLocatePostId(null);
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(`post:${targetId}`)
        : `post:${targetId}`.replaceAll('"', '\\"');
    const card = scroller.querySelector<HTMLElement>(`[data-month-anchor="${escaped}"]`);
    if (card && typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ block: 'center' });
    }
  }, [loadingView, monthSections, pendingMonthLocatePostId, subView]);

  // Restore scroll anchor and focus when returning from Month View back to Recall View
  useLayoutEffect(() => {
    if (!pendingReturnFocus || subView !== 'recall' || loadingView) return;
    const { postId, scrollTop } = pendingReturnFocus;
    setPendingReturnFocus(null);
    const scroller = scrollContainerRef.current;
    if (scroller) {
      scroller.scrollTop = scrollTop;
    }
    if (postId) {
      const btn = monthJumpBtnRefs.current.get(postId);
      if (btn) {
        if (scroller && scroller.clientHeight > 0) {
          const scrollerRect = scroller.getBoundingClientRect();
          const btnRect = btn.getBoundingClientRect();
          // In the extension the document itself can scroll. The column may then
          // contain the button while extending well beyond the browser viewport.
          const inViewport =
            btnRect.top >= Math.max(0, scrollerRect.top) &&
            btnRect.bottom <= Math.min(window.innerHeight, scrollerRect.bottom);
          if (!inViewport && typeof btn.scrollIntoView === 'function') {
            btn.scrollIntoView({ block: 'center' });
          }
          btn.focus({ preventScroll: true });
        } else {
          btn.focus();
        }
      }
    }
  }, [pendingReturnFocus, subView, loadingView, listItems]);

  const refreshPartitions = useCallback(
    async (preserveSelection = true): Promise<RecallPartitionItem[]> => {
      const refreshSeq = ++partitionsRefreshSeqRef.current;
      setPartitionsLoading(true);
      setPartitionsError('');
      try {
        const nextList = [...(await port.partitions())];
        if (refreshSeq !== partitionsRefreshSeqRef.current) {
          return nextList;
        }
        setPartitions(nextList);
        const curSelectedId = preserveSelection ? selectedPartitionIdRef.current : null;
        if (curSelectedId) {
          const updated = nextList.find(p => p.partitionId === curSelectedId);
          const prev = activePartitionRef.current;
          if (!updated) {
            dropToPartitionGate('请重新选择有权查看的本机账号');
          } else if (prev && updated.authorityEpoch !== prev.authorityEpoch) {
            // Authority epoch shifted (migration commit/rollback): clear stale cursors & reload
            activePartitionRef.current = updated;
            wipeSensitivePartitionState();
          } else {
            activePartitionRef.current = updated;
            if (
              !updated.canManage ||
              updated.recallManagementGranted === false ||
              updated.needsRecallGrant === true ||
              updated.requiresRecallGrant === true
            ) {
              setSessionGrantedKey(null);
            }
            if (prev && prev.canManage && !updated.canManage) {
              // Management sub-scope revoked live: clear management sub-views & transient edit state immediately
              hiddenOverviewSeqRef.current += 1;
              hiddenDaySeqMapRef.current.clear();
              pendingUpdateIntentRef.current = null;
              pendingArchiveRef.current = null;
              setHiddenDates([]);
              setExpandedHiddenDays({});
              setPendingArchive(null);
              setUndoToast(null);
              setConfirmDialog(null);
              setGrantFeedback('idle');
              setSubView(cur => (cur === 'hidden' ? 'recall' : cur));
            }
            if (prev && prev.canImport && !updated.canImport) {
              pendingArchiveRef.current = null;
              setPendingArchive(null);
              setArchiveBusy(false);
              setArchiveProgress('');
            }
            if (prev && prev.canNotify && !updated.canNotify) {
              planQuerySeqRef.current += 1;
              planWasEnabledRef.current = false;
              setPlan(null);
              setScheduleBusy(false);
            }
          }
        }
        return nextList;
      } catch (err) {
        if (refreshSeq === partitionsRefreshSeqRef.current) {
          if (selectedPartitionIdRef.current !== null) {
            wipeReadContentOnly();
          }
          const msg = err instanceof Error ? err.message : String(err);
          const classified = classifyRecallError(msg, 'read');
          setPartitionsError(classified.message);
        }
        return [];
      } finally {
        if (refreshSeq === partitionsRefreshSeqRef.current) {
          setPartitionsLoading(false);
        }
      }
    },
    [dropToPartitionGate, port, wipeReadContentOnly, wipeSensitivePartitionState],
  );

  useEffect(() => {
    void refreshPartitions(false);
  }, [refreshPartitions]);

  const loadMonthSection = useCallback(
    async (
      partition: RecallPartitionItem,
      targetMonth: string,
      mode: 'replace' | 'prepend' | 'append',
      focusPostId?: string | null,
    ) => {
      if (!isLiveContextValid(sessionRef.current, partition, 'read')) return;
      const activeSession = sessionRef.current;
      const seq = nextQuerySeq();
      const replaceToken =
        mode === 'replace' ? ++monthReplaceSeqRef.current : monthReplaceSeqRef.current;
      const monthKey = targetMonth || `post:${focusPostId ?? ''}`;
      monthSectionSeqMapRef.current.set(monthKey, seq);

      if (mode === 'prepend' && scrollContainerRef.current) {
        const firstAnchor =
          scrollContainerRef.current.querySelector<HTMLElement>('[data-month-anchor]');
        if (firstAnchor) {
          prependAnchorRef.current = {
            postKey: firstAnchor.getAttribute('data-month-anchor') ?? '',
            prevTop: firstAnchor.getBoundingClientRect().top,
          };
        }
      }

      if (mode === 'replace') {
        setLoadingView(true);
        setViewError(null);
      }

      try {
        const hasValidMonth = isValidRecallYearMonth(targetMonth);
        const accumulated: StoredTimelineRecord[] = [];
        const seenPostIds = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: string | undefined = undefined;
        let latestReply: RecallReplySuccess | null = null;
        let baselineDate: string | null = null;
        let baselineRev: number | null = null;
        const effectiveMonth = hasValidMonth ? targetMonth : undefined;

        for (let page = 0; page < MAX_AUTO_DRAIN_PAGES; page += 1) {
          // Never pass `postId` alongside a known `month`: `runRecallMonth` slices a mid-month window
          // when `postId` is beyond `MAX_RECALL_MONTH_LIMIT`, which would omit earlier posts of that month.
          const reply: RecallWorkbenchReply = await port.run({
            partitionId: partition.partitionId,
            authorityEpoch: partition.authorityEpoch,
            querySeq: seq,
            op: 'month',
            ...(effectiveMonth !== undefined ? { month: effectiveMonth } : {}),
            ...(effectiveMonth === undefined && focusPostId && !cursor
              ? { postId: focusPostId }
              : {}),
            ...(cursor ? { cursor } : {}),
          });
          if (
            !isLiveContextValid(activeSession, partition, 'read') ||
            replaceToken !== monthReplaceSeqRef.current ||
            monthSectionSeqMapRef.current.get(monthKey) !== seq
          ) {
            return;
          }
          if (!reply.ok) {
            const classified = classifyRecallError(reply.error, 'read');
            if (classified.kind === 'reselect_account') {
              dropToPartitionGate(classified.message);
              return;
            }
            wipeReadContentOnly();
            setViewError(classified);
            return;
          }
          if (!matchesReplyEnvelope(reply, partition, seq)) {
            wipeReadContentOnly();
            return;
          }

          if (effectiveMonth === undefined && reply.month && isValidRecallYearMonth(reply.month)) {
            // Fallback when caller had no valid YYYY-MM: restart cleanly from index 0 of resolved month
            await loadMonthSection(partition, reply.month, mode, focusPostId);
            return;
          }

          if (baselineDate === null || baselineRev === null) {
            baselineDate = reply.localDate;
            baselineRev = reply.recallRev;
          } else if (reply.localDate !== baselineDate || reply.recallRev !== baselineRev) {
            const restartMonth = reply.month ?? effectiveMonth ?? targetMonth;
            await loadMonthSection(partition, restartMonth, mode, focusPostId);
            return;
          }

          latestReply = reply;
          for (const item of reply.items) {
            if (!seenPostIds.has(item.postId)) {
              seenPostIds.add(item.postId);
              accumulated.push(item);
            }
          }
          if (!reply.nextCursor) {
            cursor = undefined;
            break;
          }
          if (seenCursors.has(reply.nextCursor)) {
            cursor = undefined;
            break;
          }
          seenCursors.add(reply.nextCursor);
          cursor = reply.nextCursor;
        }

        if (
          !latestReply ||
          !isLiveContextValid(activeSession, partition, 'read') ||
          replaceToken !== monthReplaceSeqRef.current ||
          monthSectionSeqMapRef.current.get(monthKey) !== seq
        ) {
          return;
        }

        const resolvedMonth = latestReply.month ?? targetMonth;
        monthSectionSeqMapRef.current.set(resolvedMonth, seq);
        setSummaryReply(prev =>
          prev && prev.localDate === latestReply.localDate
            ? {
                ...prev,
                recallRev: latestReply.recallRev,
                enabled: latestReply.enabled,
                timelineEnabled: latestReply.timelineEnabled,
                passiveEnabled: latestReply.passiveEnabled,
                ownerAccountId: latestReply.ownerAccountId,
                seen: latestReply.seen,
                dismissed: latestReply.dismissed,
                hasHistory: latestReply.hasHistory,
              }
            : latestReply,
        );
        setViewError(null);

        const nextSection: MonthSectionData = {
          month: resolvedMonth,
          items: accumulated,
          nextCursor: latestReply.nextCursor && cursor ? latestReply.nextCursor : null,
          querySeq: seq,
          localDate: latestReply.localDate,
          recallRev: latestReply.recallRev,
          loading: false,
          loadingMore: false,
        };

        setMonthSections(prev => {
          if (mode === 'replace') return [nextSection];
          const filtered = prev.filter(s => s.month !== resolvedMonth);
          return mode === 'prepend' ? [nextSection, ...filtered] : [...filtered, nextSection];
        });
        setMonthJumpDraft(resolvedMonth);
        if (focusPostId !== undefined) {
          setHighlightPostId(focusPostId);
          setPendingMonthLocatePostId(focusPostId);
        }
      } catch (err) {
        if (
          !isLiveContextValid(activeSession, partition, 'read') ||
          replaceToken !== monthReplaceSeqRef.current
        ) {
          return;
        }
        const classified = classifyRecallError(
          err instanceof Error ? err.message : String(err),
          'read',
        );
        if (classified.kind === 'reselect_account') {
          dropToPartitionGate(classified.message);
          return;
        }
        wipeReadContentOnly();
        setViewError(classified);
      } finally {
        if (
          activeSession === sessionRef.current &&
          mode === 'replace' &&
          replaceToken === monthReplaceSeqRef.current
        ) {
          setLoadingView(false);
        }
      }
    },
    [dropToPartitionGate, isLiveContextValid, nextQuerySeq, port, wipeReadContentOnly],
  );

  const loadMoreMonthItems = useCallback(
    async (sectionMonth: string) => {
      if (!activePartition) return;
      const section = monthSections.find(s => s.month === sectionMonth);
      if (!section || !section.nextCursor || section.loadingMore) return;

      const targetPartition = activePartition;
      if (!isLiveContextValid(sessionRef.current, targetPartition, 'read')) return;
      const activeSession = sessionRef.current;
      const seq = section.querySeq;
      const replaceToken = monthReplaceSeqRef.current;
      let cursor: string | null = section.nextCursor;

      setMonthSections(prev =>
        prev.map(s => (s.month === sectionMonth ? { ...s, loadingMore: true } : s)),
      );

      try {
        const seenCursors = new Set<string>();
        const merged = [...section.items];
        const seenIds = new Set(merged.map(i => i.postId));
        let latestNextCursor: string | null = null;

        for (let page = 0; page < MAX_AUTO_DRAIN_PAGES && cursor; page += 1) {
          if (seenCursors.has(cursor)) {
            latestNextCursor = null;
            break;
          }
          seenCursors.add(cursor);

          const reply: RecallWorkbenchReply = await port.run({
            partitionId: targetPartition.partitionId,
            authorityEpoch: targetPartition.authorityEpoch,
            querySeq: seq,
            op: 'month',
            month: sectionMonth,
            cursor,
          });
          if (
            !isLiveContextValid(activeSession, targetPartition, 'read') ||
            replaceToken !== monthReplaceSeqRef.current ||
            monthSectionSeqMapRef.current.get(sectionMonth) !== seq
          ) {
            return;
          }
          if (!reply.ok) {
            const classified = classifyRecallError(reply.error, 'read');
            if (classified.kind === 'reselect_account') {
              dropToPartitionGate(classified.message);
              return;
            }
            if (classified.kind === 'conflict') {
              await loadMonthSection(
                targetPartition,
                sectionMonth,
                monthSections.length <= 1 ? 'replace' : 'append',
                highlightPostId,
              );
              return;
            }
            wipeReadContentOnly();
            setViewError(classified);
            return;
          }
          if (!matchesReplyEnvelope(reply, targetPartition, seq)) {
            wipeReadContentOnly();
            return;
          }
          if (reply.localDate !== section.localDate || reply.recallRev !== section.recallRev) {
            await loadMonthSection(
              targetPartition,
              sectionMonth,
              monthSections.length <= 1 ? 'replace' : 'append',
              highlightPostId,
            );
            return;
          }
          for (const item of reply.items) {
            if (!seenIds.has(item.postId)) {
              seenIds.add(item.postId);
              merged.push(item);
            }
          }
          latestNextCursor = reply.nextCursor ?? null;
          cursor = latestNextCursor;
        }

        if (
          !isLiveContextValid(activeSession, targetPartition, 'read') ||
          replaceToken !== monthReplaceSeqRef.current ||
          monthSectionSeqMapRef.current.get(sectionMonth) !== seq
        ) {
          return;
        }

        setMonthSections(prev =>
          prev.map(s =>
            s.month === sectionMonth
              ? { ...s, items: merged, nextCursor: latestNextCursor, loadingMore: false }
              : s,
          ),
        );
      } catch (err) {
        if (
          !isLiveContextValid(activeSession, targetPartition, 'read') ||
          replaceToken !== monthReplaceSeqRef.current
        ) {
          return;
        }
        const classified = classifyRecallError(
          err instanceof Error ? err.message : String(err),
          'read',
        );
        if (classified.kind === 'reselect_account') {
          dropToPartitionGate(classified.message);
          return;
        }
        wipeReadContentOnly();
        setViewError(classified);
      }
    },
    [
      activePartition,
      dropToPartitionGate,
      highlightPostId,
      isLiveContextValid,
      loadMonthSection,
      monthSections,
      port,
      wipeReadContentOnly,
    ],
  );

  const loadRecallList = useCallback(
    async (
      partition: RecallPartitionItem,
      options?: {
        year?: number | null;
        cursor?: string | null;
        append?: boolean;
        afterReturnAnchor?: ReturnAnchor | null;
      },
    ) => {
      if (!isLiveContextValid(sessionRef.current, partition, 'read')) return;
      const activeSession = sessionRef.current;
      const yearFilter = options?.year !== undefined ? options.year : selectedYear;
      const isAppend = Boolean(options?.append && options?.cursor);
      if (isAppend && (archiveBusyRef.current || listQuerySeqRef.current <= 0)) {
        return;
      }

      const seq = isAppend ? listQuerySeqRef.current : nextQuerySeq();
      if (!isAppend) {
        listQuerySeqRef.current = seq;
        setLoadingView(true);
        setViewError(null);
      } else {
        setLoadingMore(true);
      }

      try {
        const reply = await port.run({
          partitionId: partition.partitionId,
          authorityEpoch: partition.authorityEpoch,
          querySeq: seq,
          op: 'list',
          ...(yearFilter !== null ? { year: yearFilter } : {}),
          ...(isAppend && options?.cursor ? { cursor: options.cursor } : {}),
        });
        if (
          !isLiveContextValid(activeSession, partition, 'read') ||
          listQuerySeqRef.current !== seq
        ) {
          return;
        }

        if (!reply.ok) {
          const classified = classifyRecallError(reply.error, 'read');
          if (classified.kind === 'reselect_account') {
            dropToPartitionGate(classified.message);
            return;
          }
          if (isAppend && classified.kind === 'conflict') {
            // Stale cursor or revision shift: clear stale page and reload from page 1
            wipeReadContentOnly();
            setLoadingMore(false);
            await loadRecallList(partition, { year: yearFilter, append: false });
            return;
          }
          // Wipe stale items/counts/dots so service errors or corrupted state never leave old prose on screen
          wipeReadContentOnly();
          setViewError(classified);
          return;
        }

        if (!matchesReplyEnvelope(reply, partition, seq)) {
          wipeReadContentOnly();
          return;
        }

        // Reject cross-midnight or cross-revision page appends (prevent stale page concatenation)
        if (
          isAppend &&
          summaryReply &&
          (reply.localDate !== summaryReply.localDate || reply.recallRev !== summaryReply.recallRev)
        ) {
          wipeReadContentOnly();
          setLoadingMore(false);
          setReturnAnchor(null);
          await loadRecallList(partition, { year: yearFilter, append: false });
          return;
        }

        // If today was dismissed and this is initial open without explicit override, show Month Timeline with restore bar
        if (
          !isAppend &&
          reply.timelineEnabled &&
          reply.enabled &&
          reply.dismissed &&
          !options?.afterReturnAnchor
        ) {
          setSummaryReply(reply);
          setViewError(null);
          setListItems([...reply.items]);
          setNextCursor(reply.nextCursor ?? null);
          const defaultMonth = reply.localDate.slice(0, 7);
          setSubView('month');
          await loadMonthSection(partition, defaultMonth, 'replace', null);
          return;
        }

        let currentSummary: RecallReplySuccess = reply;
        let accumulated: StoredTimelineRecord[] = isAppend
          ? mergePaginatedRecallItems(listItems, reply.items)
          : [...reply.items];
        let currentCursor: string | null = reply.nextCursor ?? null;

        // When returning from Month View after jumping from a deep page (e.g. Page 2 or Page 26 item #514),
        // restore previously loaded depth under the exact same `querySeq` while preserving `nextCursor` continuation!
        const anchor = !isAppend ? (options?.afterReturnAnchor ?? null) : null;
        const anchorMatchesContext =
          anchor !== null &&
          anchor.partitionId === reply.partitionId &&
          anchor.authorityEpoch === reply.authorityEpoch &&
          anchor.localDate === reply.localDate;

        if (anchor && anchorMatchesContext && currentCursor) {
          const seenCursors = new Set<string>();
          for (let page = 1; page < MAX_AUTO_DRAIN_PAGES && currentCursor; page += 1) {
            const needMoreDepth = accumulated.length < anchor.loadedItemCount;
            const foundAnchor = accumulated.some(i => i.postId === anchor.postId);
            const mayStillReachAnchor =
              !foundAnchor && !hasRecallStreamPassedAnchor(accumulated, anchor);
            if (!needMoreDepth && !mayStillReachAnchor) {
              break;
            }
            if (seenCursors.has(currentCursor)) {
              currentCursor = null;
              break;
            }
            seenCursors.add(currentCursor);

            const pageReply: RecallWorkbenchReply = await port.run({
              partitionId: partition.partitionId,
              authorityEpoch: partition.authorityEpoch,
              querySeq: seq,
              op: 'list',
              ...(yearFilter !== null ? { year: yearFilter } : {}),
              cursor: currentCursor,
            });
            if (
              !isLiveContextValid(activeSession, partition, 'read') ||
              listQuerySeqRef.current !== seq
            ) {
              return;
            }
            if (!pageReply.ok) {
              const classified = classifyRecallError(pageReply.error, 'read');
              if (classified.kind === 'reselect_account') {
                dropToPartitionGate(classified.message);
                return;
              }
              if (classified.kind === 'conflict') {
                wipeReadContentOnly();
                await loadRecallList(partition, {
                  year: yearFilter,
                  append: false,
                  afterReturnAnchor: anchor,
                });
                return;
              }
              wipeReadContentOnly();
              setViewError(classified);
              return;
            }
            if (!matchesReplyEnvelope(pageReply, partition, seq)) {
              wipeReadContentOnly();
              return;
            }
            if (
              pageReply.localDate !== currentSummary.localDate ||
              pageReply.recallRev !== currentSummary.recallRev
            ) {
              wipeReadContentOnly();
              await loadRecallList(partition, {
                year: yearFilter,
                append: false,
                afterReturnAnchor: anchor,
              });
              return;
            }

            currentSummary = pageReply;
            accumulated = mergePaginatedRecallItems(accumulated, pageReply.items);
            currentCursor = pageReply.nextCursor ?? null;
          }
        }

        // Commit the first page before acknowledging a view. Keep its cursor private
        // until the acknowledgement has rebound it to the new revision.
        const mayAcknowledge =
          !isAppend &&
          !currentSummary.seen &&
          document.visibilityState !== 'hidden' &&
          currentSummary.timelineEnabled &&
          currentSummary.enabled &&
          !currentSummary.dismissed &&
          currentSummary.totalCount > 0 &&
          accumulated.length > 0;
        if (mayAcknowledge) {
          flushSync(() => {
            setSummaryReply(currentSummary);
            setViewError(null);
            setListItems(accumulated);
            setNextCursor(null);
          });
          if (!isLiveContextValid(activeSession, partition, 'read') || listQuerySeqRef.current !== seq) {
            return;
          }
        }
        const livePermPart = activePartitionRef.current ?? partition;
        if (
          mayAcknowledge &&
          document.visibilityState !== 'hidden' &&
          scrollContainerRef.current?.querySelector('[data-testid="recall-list"] .xh-recall-post-text')?.isConnected
        ) {
          const seenKey = `${partition.partitionId}:${partition.authorityEpoch}:${currentSummary.localDate}`;
          if (!livePermPart.canManage) {
            setSessionSeenKey(seenKey);
            setReadOnlySeenNotice(true);
          } else if (!currentSummary.seen && seenConfirmedKeyRef.current !== seenKey) {
            let seenIntent = seenIntentRef.current;
            if (!seenIntent || seenIntent.seenKey !== seenKey) {
              seenIntent = {
                seenKey,
                expectedRev: currentSummary.recallRev,
                localDate: currentSummary.localDate,
                mutationId: createRecallMutationId('seen'),
              };
              seenIntentRef.current = seenIntent;
            }
            const seenSeq = nextQuerySeq();
            const seenReply = await port.run({
              partitionId: partition.partitionId,
              authorityEpoch: partition.authorityEpoch,
              querySeq: seenSeq,
              op: 'update',
              action: 'seen',
              localDate: seenIntent.localDate,
              expectedRev: seenIntent.expectedRev,
              mutationId: seenIntent.mutationId,
            });
            if (
              !isLiveContextValid(activeSession, partition, 'read') ||
              listQuerySeqRef.current !== seq
            ) {
              return;
            }
            if (
              seenReply.ok &&
              isLiveContextValid(activeSession, partition, 'manage') &&
              matchesReplyEnvelope(seenReply, partition, seenSeq)
            ) {
              seenConfirmedKeyRef.current = seenKey;
              seenIntentRef.current = null;
              if (currentCursor !== null && seenReply.recallRev !== currentSummary.recallRev) {
                // First `seen` bumped recallRev while a pagination cursor exists: re-fetch loaded depth once so cursor binds new rev
                const targetCount = accumulated.length;
                const refreshedSeq = nextQuerySeq();
                listQuerySeqRef.current = refreshedSeq;
                let reboundItems: StoredTimelineRecord[] = [];
                let reboundCursor: string | undefined = undefined;
                let reboundSummary: RecallReplySuccess | null = null;
                const reboundSeenCursors = new Set<string>();

                for (let page = 0; page < MAX_AUTO_DRAIN_PAGES; page += 1) {
                  const refreshed: RecallWorkbenchReply = await port.run({
                    partitionId: partition.partitionId,
                    authorityEpoch: partition.authorityEpoch,
                    querySeq: refreshedSeq,
                    op: 'list',
                    ...(yearFilter !== null ? { year: yearFilter } : {}),
                    ...(reboundCursor ? { cursor: reboundCursor } : {}),
                  });
                  if (
                    !isLiveContextValid(activeSession, partition, 'read') ||
                    listQuerySeqRef.current !== refreshedSeq
                  ) {
                    return;
                  }
                  if (!refreshed.ok) {
                    const classified = classifyRecallError(refreshed.error, 'read');
                    if (classified.kind === 'reselect_account') {
                      dropToPartitionGate(classified.message);
                      return;
                    }
                    wipeReadContentOnly();
                    setViewError(classified);
                    return;
                  }
                  if (!matchesReplyEnvelope(refreshed, partition, refreshedSeq)) {
                    wipeReadContentOnly();
                    return;
                  }
                  reboundSummary = refreshed;
                  reboundItems = mergePaginatedRecallItems(reboundItems, refreshed.items);
                  if (!refreshed.nextCursor || reboundItems.length >= targetCount) {
                    currentCursor = refreshed.nextCursor ?? null;
                    break;
                  }
                  if (reboundSeenCursors.has(refreshed.nextCursor)) {
                    currentCursor = null;
                    break;
                  }
                  reboundSeenCursors.add(refreshed.nextCursor);
                  reboundCursor = refreshed.nextCursor;
                }

                if (reboundSummary) {
                  currentSummary = reboundSummary;
                  accumulated = reboundItems;
                }
              } else {
                currentSummary = {
                  ...currentSummary,
                  seen: true,
                  recallRev: seenReply.recallRev,
                };
              }
            } else if (!seenReply.ok) {
              const seenErr = classifyRecallError(seenReply.error, 'write');
              if (seenErr.kind === 'conflict') {
                // Definitive revision conflict with no stored receipt: release intent so next load binds fresh rev
                seenIntentRef.current = null;
              }
            }
          }
        }

        if (!isLiveContextValid(activeSession, partition, 'read')) return;

        setSummaryReply(currentSummary);
        setViewError(null);
        setListItems(accumulated);
        setNextCursor(currentCursor);
        setLiveAnnouncement(
          currentSummary.totalCount > 0
            ? `那年今日共 ${currentSummary.yearCount} 个年份，${currentSummary.totalCount} 条记录`
            : '当前无匹配回顾记录',
        );

        if (options?.afterReturnAnchor) {
          if (anchor && anchorMatchesContext) {
            const visibleIds = accumulated.map(i => i.postId);
            const resolved = resolveReturnAnchorTarget(
              visibleIds,
              anchor.postId,
              anchor.neighborPostIds,
            );
            if (resolved.disappeared) {
              setStatusBanner('这条记录已不可用');
            }
            setPendingReturnFocus({
              postId: resolved.targetPostId,
              scrollTop: anchor.scrollTop,
            });
          }
          setReturnAnchor(null);
        }
      } catch (err) {
        if (!isLiveContextValid(activeSession, partition, 'read')) return;
        const classified = classifyRecallError(
          err instanceof Error ? err.message : String(err),
          'read',
        );
        if (classified.kind === 'reselect_account') {
          dropToPartitionGate(classified.message);
          return;
        }
        wipeReadContentOnly();
        setViewError(classified);
      } finally {
        if (activeSession === sessionRef.current) {
          setLoadingView(false);
          setLoadingMore(false);
        }
      }
    },
    [
      dropToPartitionGate,
      isLiveContextValid,
      listItems,
      loadMonthSection,
      nextQuerySeq,
      port,
      selectedYear,
      summaryReply,
      wipeReadContentOnly,
    ],
  );

  const loadHiddenOverview = useCallback(
    async (partition: RecallPartitionItem): Promise<RecallHiddenDateEntry[] | null> => {
      if (!isLiveContextValid(sessionRef.current, partition, 'manage')) return null;
      const activeSession = sessionRef.current;
      const seq = nextQuerySeq();
      hiddenOverviewSeqRef.current = seq;
      setHiddenLoading(true);
      setViewError(null);
      try {
        const reply = await port.run({
          partitionId: partition.partitionId,
          authorityEpoch: partition.authorityEpoch,
          querySeq: seq,
          op: 'hidden',
        });
        if (
          !isLiveContextValid(activeSession, partition, 'manage') ||
          hiddenOverviewSeqRef.current !== seq
        ) {
          return null;
        }
        if (!reply.ok) {
          const classified = classifyRecallError(reply.error, 'write');
          wipeReadContentOnly();
          if (classified.kind === 'reselect_account') {
            dropToPartitionGate(classified.message);
            return null;
          }
          if (classified.kind === 'forbidden_manage') {
            setSubView('recall');
            await refreshPartitions(true);
            return null;
          }
          setViewError(classified);
          return null;
        }
        if (!matchesReplyEnvelope(reply, partition, seq)) {
          wipeReadContentOnly();
          return null;
        }
        const nextDates = reply.hiddenDates ?? [];
        setSummaryReply(reply);
        setHiddenDates(nextDates);
        return nextDates;
      } catch (err) {
        if (
          !isLiveContextValid(activeSession, partition, 'manage') ||
          hiddenOverviewSeqRef.current !== seq
        ) {
          return null;
        }
        const classified = classifyRecallError(
          err instanceof Error ? err.message : String(err),
          'write',
        );
        wipeReadContentOnly();
        if (classified.kind === 'reselect_account') {
          dropToPartitionGate(classified.message);
          return null;
        }
        setViewError(classified);
        return null;
      } finally {
        if (activeSession === sessionRef.current && hiddenOverviewSeqRef.current === seq) {
          setHiddenLoading(false);
        }
      }
    },
    [
      dropToPartitionGate,
      isLiveContextValid,
      nextQuerySeq,
      port,
      refreshPartitions,
      wipeReadContentOnly,
    ],
  );

  const loadHiddenDayDetail = useCallback(
    async (partition: RecallPartitionItem, monthDay: string): Promise<boolean> => {
      if (!isLiveContextValid(sessionRef.current, partition, 'manage')) return false;
      const activeSession = sessionRef.current;
      const seq = nextQuerySeq();
      const dayKey = `${partition.partitionId}:${partition.authorityEpoch}:${monthDay}`;
      hiddenDaySeqMapRef.current.set(dayKey, seq);

      try {
        const collected: StoredTimelineRecord[] = [];
        const seenIds = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: string | undefined = undefined;
        let latestReply: RecallReplySuccess | null = null;
        let baselineDate: string | null = null;
        let baselineRev: number | null = null;

        for (let page = 0; page < MAX_AUTO_DRAIN_PAGES; page += 1) {
          const reply: RecallWorkbenchReply = await port.run({
            partitionId: partition.partitionId,
            authorityEpoch: partition.authorityEpoch,
            querySeq: seq,
            op: 'hidden',
            monthDay,
            ...(cursor ? { cursor } : {}),
          });
          if (
            !isLiveContextValid(activeSession, partition, 'manage') ||
            hiddenDaySeqMapRef.current.get(dayKey) !== seq
          ) {
            return false;
          }
          if (!reply.ok) {
            const classified = classifyRecallError(reply.error, 'write');
            wipeReadContentOnly();
            if (classified.kind === 'reselect_account') {
              dropToPartitionGate(classified.message);
              return false;
            }
            if (classified.kind === 'forbidden_manage') {
              setSubView('recall');
              await refreshPartitions(true);
              return false;
            }
            setViewError(classified);
            return false;
          }
          if (!matchesReplyEnvelope(reply, partition, seq)) {
            wipeReadContentOnly();
            return false;
          }
          if (baselineDate === null || baselineRev === null) {
            baselineDate = reply.localDate;
            baselineRev = reply.recallRev;
          } else if (reply.localDate !== baselineDate || reply.recallRev !== baselineRev) {
            return await loadHiddenDayDetail(partition, monthDay);
          }

          latestReply = reply;
          for (const item of reply.items) {
            if (!seenIds.has(item.postId)) {
              seenIds.add(item.postId);
              collected.push(item);
            }
          }
          if (!reply.nextCursor) {
            cursor = undefined;
            break;
          }
          if (seenCursors.has(reply.nextCursor)) {
            cursor = undefined;
            break;
          }
          seenCursors.add(reply.nextCursor);
          cursor = reply.nextCursor;
        }

        if (
          !latestReply ||
          !isLiveContextValid(activeSession, partition, 'manage') ||
          hiddenDaySeqMapRef.current.get(dayKey) !== seq
        ) {
          return false;
        }

        if (collected.length === 0) {
          setExpandedHiddenDays(prev => {
            if (!prev[monthDay]) return prev;
            const copy = { ...prev };
            delete copy[monthDay];
            return copy;
          });
        } else {
          setExpandedHiddenDays(prev => ({
            ...prev,
            [monthDay]: {
              items: collected,
              nextCursor: latestReply.nextCursor && cursor ? latestReply.nextCursor : null,
              querySeq: seq,
              localDate: latestReply.localDate,
              recallRev: latestReply.recallRev,
              loadingMore: false,
            },
          }));
        }
        return true;
      } catch (err) {
        if (
          !isLiveContextValid(activeSession, partition, 'manage') ||
          hiddenDaySeqMapRef.current.get(dayKey) !== seq
        ) {
          return false;
        }
        const classified = classifyRecallError(
          err instanceof Error ? err.message : String(err),
          'write',
        );
        wipeReadContentOnly();
        if (classified.kind === 'reselect_account') {
          dropToPartitionGate(classified.message);
          return false;
        }
        setViewError(classified);
        return false;
      }
    },
    [
      dropToPartitionGate,
      isLiveContextValid,
      nextQuerySeq,
      port,
      refreshPartitions,
      wipeReadContentOnly,
    ],
  );

  const loadMoreHiddenDayItems = useCallback(
    async (monthDay: string) => {
      if (!activePartition) return;
      const dayState = expandedHiddenDays[monthDay];
      if (!dayState || !dayState.nextCursor || dayState.loadingMore) return;

      const targetPartition = activePartition;
      if (!isLiveContextValid(sessionRef.current, targetPartition, 'manage')) return;
      const activeSession = sessionRef.current;
      const seq = dayState.querySeq;
      const dayKey = `${targetPartition.partitionId}:${targetPartition.authorityEpoch}:${monthDay}`;
      let cursor: string | null = dayState.nextCursor;

      setExpandedHiddenDays(prev => {
        const cur = prev[monthDay];
        return cur ? { ...prev, [monthDay]: { ...cur, loadingMore: true } } : prev;
      });

      try {
        const seenCursors = new Set<string>();
        const merged = [...dayState.items];
        const seenIds = new Set(merged.map(i => i.postId));
        let latestNextCursor: string | null = null;

        for (let page = 0; page < MAX_AUTO_DRAIN_PAGES && cursor; page += 1) {
          if (seenCursors.has(cursor)) {
            latestNextCursor = null;
            break;
          }
          seenCursors.add(cursor);

          const reply: RecallWorkbenchReply = await port.run({
            partitionId: targetPartition.partitionId,
            authorityEpoch: targetPartition.authorityEpoch,
            querySeq: seq,
            op: 'hidden',
            monthDay,
            cursor,
          });
          if (
            !isLiveContextValid(activeSession, targetPartition, 'manage') ||
            hiddenDaySeqMapRef.current.get(dayKey) !== seq
          ) {
            return;
          }
          if (!reply.ok) {
            const classified = classifyRecallError(reply.error, 'write');
            if (classified.kind === 'conflict') {
              await loadHiddenDayDetail(targetPartition, monthDay);
              return;
            }
            wipeReadContentOnly();
            if (classified.kind === 'reselect_account') {
              dropToPartitionGate(classified.message);
              return;
            }
            if (classified.kind === 'forbidden_manage') {
              setSubView('recall');
              await refreshPartitions(true);
              return;
            }
            setViewError(classified);
            return;
          }
          if (!matchesReplyEnvelope(reply, targetPartition, seq)) {
            wipeReadContentOnly();
            return;
          }
          if (reply.localDate !== dayState.localDate || reply.recallRev !== dayState.recallRev) {
            await loadHiddenDayDetail(targetPartition, monthDay);
            return;
          }
          for (const item of reply.items) {
            if (!seenIds.has(item.postId)) {
              seenIds.add(item.postId);
              merged.push(item);
            }
          }
          latestNextCursor = reply.nextCursor ?? null;
          cursor = latestNextCursor;
        }

        if (
          !isLiveContextValid(activeSession, targetPartition, 'manage') ||
          hiddenDaySeqMapRef.current.get(dayKey) !== seq
        ) {
          return;
        }

        setExpandedHiddenDays(prev => {
          const cur = prev[monthDay];
          if (!cur) return prev;
          return {
            ...prev,
            [monthDay]: {
              ...cur,
              items: merged,
              nextCursor: latestNextCursor,
              loadingMore: false,
            },
          };
        });
      } catch (err) {
        if (
          !isLiveContextValid(activeSession, targetPartition, 'manage') ||
          hiddenDaySeqMapRef.current.get(dayKey) !== seq
        ) {
          return;
        }
        const classified = classifyRecallError(
          err instanceof Error ? err.message : String(err),
          'write',
        );
        wipeReadContentOnly();
        if (classified.kind === 'reselect_account') {
          dropToPartitionGate(classified.message);
          return;
        }
        setViewError(classified);
      }
    },
    [
      activePartition,
      dropToPartitionGate,
      expandedHiddenDays,
      isLiveContextValid,
      loadHiddenDayDetail,
      port,
      refreshPartitions,
      wipeReadContentOnly,
    ],
  );

  const loadPlanState = useCallback(
    async (partition: RecallPartitionItem) => {
      if (!isLiveContextValid(sessionRef.current, partition, 'notify')) return;
      const activeSession = sessionRef.current;
      const seq = nextQuerySeq();
      planQuerySeqRef.current = seq;
      try {
        const reply = await port.run({
          partitionId: partition.partitionId,
          authorityEpoch: partition.authorityEpoch,
          querySeq: seq,
          op: 'plan',
        });
        if (
          !isLiveContextValid(activeSession, partition, 'notify') ||
          planQuerySeqRef.current !== seq
        ) {
          return;
        }
        if (!reply.ok) {
          planWasEnabledRef.current = false;
          setPlan(null);
          const classified = classifyRecallError(reply.error, 'read');
          if (classified.kind === 'reselect_account') {
            dropToPartitionGate(classified.message);
          }
          return;
        }
        if (!matchesReplyEnvelope(reply, partition, seq) || !reply.plan) {
          planWasEnabledRef.current = false;
          setPlan(null);
          return;
        }
        const wasEnabled = planWasEnabledRef.current;
        planWasEnabledRef.current = reply.plan.enabled;
        setPlan(reply.plan);
        if (isValidRecallNotifyTime(reply.plan.time)) {
          setNotifyTimeDraft(reply.plan.time);
        }
        // If OS/browser notification permission was revoked while enabled, reflect honestly without re-prompting
        if (wasEnabled && !reply.plan.enabled) {
          setNotifyFeedback('通知未开启，仍可在工作台查看');
        }
      } catch {
        if (
          isLiveContextValid(activeSession, partition, 'notify') &&
          planQuerySeqRef.current === seq
        ) {
          planWasEnabledRef.current = false;
          setPlan(null);
        }
      }
    },
    [dropToPartitionGate, isLiveContextValid, nextQuerySeq, port],
  );

  // Select partition explicitly from Partition Gate
  const handleSelectPartition = useCallback(
    (partition: RecallPartitionItem) => {
      wipeSensitivePartitionState();
      selectedPartitionIdRef.current = partition.partitionId;
      activePartitionRef.current = partition;
      setGateNotice('');
      onDismissNotice?.();
      setSelectedPartitionId(partition.partitionId);
      setSubView('recall');
      void loadRecallList(partition, { year: null, append: false });
    },
    [loadRecallList, onDismissNotice, wipeSensitivePartitionState],
  );

  // Subscribe to host invalidation signals, focus/visibility wakeups, and midnight/timezone changes
  const revalidateActiveSession = useCallback(async () => {
    const nowClock = getLocalCivilDateAndZone();
    const prevClock = civilClockRef.current;
    const clockShifted =
      nowClock.localDate !== prevClock.localDate || nowClock.timeZone !== prevClock.timeZone;
    civilClockRef.current = nowClock;

    const currentPart = activePartitionRef.current;
    if (clockShifted && currentPart) {
      // Midnight or timezone shift: wipe sensitive view immediately before re-verifying
      wipeSensitivePartitionState();
    }

    const updatedPartitions = await refreshPartitions(true);
    const activeId = activePartitionRef.current?.partitionId;
    if (!activeId) return;
    const matched = updatedPartitions.find(p => p.partitionId === activeId);
    if (!matched) return;

    if (
      clockShifted ||
      (summaryReply && summaryReply.localDate && summaryReply.localDate !== nowClock.localDate)
    ) {
      setSubView('recall');
      await loadRecallList(matched, { year: null, append: false });
      return;
    }

    // Each committed part can signal through both the storage channel and the host.
    // Recheck access above, but let the import refresh its list once after the last part.
    // Reading a partial list can write "seen" against the next part's expected revision.
    if (archiveBusy || archiveBusyRef.current) return;
    if (subView === 'recall') {
      await loadRecallList(matched, { year: selectedYear, append: false });
    } else if (subView === 'hidden' && matched.canManage) {
      const expandedKeys = Object.keys(expandedHiddenDays);
      const nextDates = await loadHiddenOverview(matched);
      if (nextDates) {
        const activeDays = new Set(
          nextDates.filter(d => d.count > 0).map(d => d.monthDay),
        );
        for (const md of expandedKeys) {
          if (activeDays.has(md)) {
            const ok = await loadHiddenDayDetail(matched, md);
            if (!ok) break;
          }
        }
      }
    } else if (subView === 'month') {
      const targetMonth = monthSections[0]?.month ?? nowClock.localDate.slice(0, 7);
      await loadMonthSection(matched, targetMonth, 'replace', highlightPostId);
    } else if (subView === 'settings') {
      await loadRecallList(matched, { year: selectedYear, append: false });
      if (matched.canNotify) {
        await loadPlanState(matched);
      }
    }
  }, [
    archiveBusy,
    expandedHiddenDays,
    highlightPostId,
    loadHiddenDayDetail,
    loadHiddenOverview,
    loadMonthSection,
    loadPlanState,
    loadRecallList,
    monthSections,
    refreshPartitions,
    selectedYear,
    subView,
    summaryReply,
    wipeSensitivePartitionState,
  ]);

  useEffect(() => {
    const unsub = port.subscribe?.(() => {
      void revalidateActiveSession();
    });
    return () => {
      unsub?.();
    };
  }, [port, revalidateActiveSession]);

  const localDate = summaryReply?.localDate ?? '';
  const effectiveSeen =
    Boolean(summaryReply?.seen) ||
    (activePartition !== null &&
      localDate !== '' &&
      sessionSeenKey ===
        `${activePartition.partitionId}:${activePartition.authorityEpoch}:${localDate}`);
  const hasUnreadRecallDot =
    Boolean(summaryReply?.timelineEnabled) &&
    Boolean(summaryReply?.enabled) &&
    !summaryReply?.dismissed &&
    (summaryReply?.totalCount ?? 0) > 0 &&
    !effectiveSeen;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const onFocusOrWake = () => {
      const next = getLocalCivilDateAndZone();
      const clockChanged =
        next.localDate !== civilClockRef.current.localDate ||
        next.timeZone !== civilClockRef.current.timeZone;
      if (clockChanged) {
        void revalidateActiveSession();
        return;
      }
      const curPart = activePartitionRef.current;
      if (curPart && subView === 'settings' && curPart.canNotify) {
        void loadPlanState(curPart);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (subView === 'recall' && hasUnreadRecallDot && !loadingView && !archiveBusyRef.current) {
          // A list fetched in the background is not a view. Recheck access and
          // today's records when it becomes visible before recording a view.
          void revalidateActiveSession();
          return;
        }
        onFocusOrWake();
      }
    };
    const timer = window.setInterval(onFocusOrWake, 30_000);
    window.addEventListener('focus', onFocusOrWake);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocusOrWake);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hasUnreadRecallDot, loadingView, loadPlanState, revalidateActiveSession, subView]);

  // Keyboard shortcuts: 1-9 in partition gate, progressive Esc dismissal
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const target = event.target;
      const isFormField =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable);

      if (!selectedPartitionId && !isFormField && /^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1;
        const chosen = partitions[idx];
        if (chosen) {
          event.preventDefault();
          handleSelectPartition(chosen);
        }
        return;
      }

      if (event.key === 'Escape') {
        if (confirmDialog) {
          event.preventDefault();
          setConfirmDialog(null);
          const trigger = modalTriggerRef.current;
          modalTriggerRef.current = null;
          requestAnimationFrame(() => trigger?.focus());
          return;
        }
        if (openMenuPostId) {
          event.preventDefault();
          const closedId = openMenuPostId;
          setOpenMenuPostId(null);
          requestAnimationFrame(() => menuTriggerRefs.current.get(closedId)?.focus());
          return;
        }
        if (notifyPreviewOpen) {
          event.preventDefault();
          setNotifyPreviewOpen(false);
          return;
        }
        if (pendingArchive) {
          event.preventDefault();
          pendingArchiveRef.current = null;
          setPendingArchive(null);
          return;
        }
        if (subView === 'hidden' || subView === 'settings') {
          event.preventDefault();
          setSubView('recall');
          if (activePartition) {
            void loadRecallList(activePartition, { year: selectedYear, append: false });
          }
          const trigger = subViewTriggerRef.current;
          subViewTriggerRef.current = null;
          requestAnimationFrame(() => trigger?.focus());
          return;
        }
        if (subView === 'month' && returnAnchor && activePartition) {
          event.preventDefault();
          const anchor = returnAnchor;
          setSelectedYear(anchor.selectedYear);
          setSubView('recall');
          void loadRecallList(activePartition, {
            year: anchor.selectedYear,
            append: false,
            afterReturnAnchor: anchor,
          });
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activePartition,
    confirmDialog,
    handleSelectPartition,
    loadRecallList,
    notifyPreviewOpen,
    openMenuPostId,
    partitions,
    pendingArchive,
    returnAnchor,
    selectedPartitionId,
    selectedYear,
    subView,
  ]);

  const handleMenuKeyDown = useCallback(
    (postId: string, event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const menuEl = menuContainerRefs.current.get(postId);
      if (!menuEl) return;
      const items = Array.from(menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]'));
      if (items.length === 0) return;
      event.preventDefault();
      const activeIdx =
        document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
      const nextIdx =
        event.key === 'ArrowDown'
          ? (activeIdx + 1) % items.length
          : (activeIdx - 1 + items.length) % items.length;
      items[nextIdx]?.focus();
    },
    [],
  );

  // Execute recall update mutations: each distinct user intent gets its own `crypto.randomUUID()`,
  // and retries of an unsettled/unconfirmed intent reuse the exact original `mutationId` & `expectedRev`.
  const runUpdateMutation = useCallback(
    async (
      action: RecallUpdateAction,
      extra?: {
        postId?: string;
        monthDay?: string;
      },
    ): Promise<boolean> => {
      if (!activePartition) return false;
      const targetPartition = activePartition;
      const requiredPerm: RequiredRecallPerm = action === 'clear' ? 'clear' : 'manage';
      if (!isLiveContextValid(sessionRef.current, targetPartition, requiredPerm)) return false;
      const activeSession = sessionRef.current;

      const existingPending = pendingUpdateIntentRef.current;
      let intent: PendingUpdateIntent;

      if (
        existingPending &&
        existingPending.partitionId === targetPartition.partitionId &&
        existingPending.authorityEpoch === targetPartition.authorityEpoch &&
        existingPending.action === action &&
        existingPending.postId === extra?.postId &&
        existingPending.monthDay === extra?.monthDay
      ) {
        intent = existingPending;
      } else {
        let currentRev =
          summaryReply &&
          summaryReply.partitionId === targetPartition.partitionId &&
          summaryReply.authorityEpoch === targetPartition.authorityEpoch
            ? summaryReply.recallRev
            : undefined;
        let currentLocalDate =
          summaryReply &&
          summaryReply.partitionId === targetPartition.partitionId &&
          summaryReply.authorityEpoch === targetPartition.authorityEpoch
            ? summaryReply.localDate
            : undefined;

        if (currentRev === undefined) {
          const probeSeq = nextQuerySeq();
          const probe = await port.run({
            partitionId: targetPartition.partitionId,
            authorityEpoch: targetPartition.authorityEpoch,
            querySeq: probeSeq,
            op: 'summary',
          });
          if (!isLiveContextValid(activeSession, targetPartition, requiredPerm)) return false;
          if (!probe.ok) {
            const classified = classifyRecallError(probe.error, 'read');
            wipeReadContentOnly();
            if (classified.kind === 'reselect_account') {
              dropToPartitionGate(classified.message);
            } else {
              setViewError(classified);
            }
            return false;
          }
          if (!matchesReplyEnvelope(probe, targetPartition, probeSeq)) {
            wipeReadContentOnly();
            return false;
          }
          currentRev = probe.recallRev;
          currentLocalDate = probe.localDate;
          setSummaryReply(probe);
        }

        intent = {
          partitionId: targetPartition.partitionId,
          authorityEpoch: targetPartition.authorityEpoch,
          action,
          ...(extra?.postId !== undefined ? { postId: extra.postId } : {}),
          ...(extra?.monthDay !== undefined ? { monthDay: extra.monthDay } : {}),
          ...(currentLocalDate ? { localDate: currentLocalDate } : {}),
          expectedRev: currentRev,
          mutationId: createRecallMutationId(action),
        };
        pendingUpdateIntentRef.current = intent;
      }

      try {
        const writeSeq = nextQuerySeq();
        const reply = await port.run({
          partitionId: intent.partitionId,
          authorityEpoch: intent.authorityEpoch,
          querySeq: writeSeq,
          op: 'update',
          action: intent.action,
          expectedRev: intent.expectedRev,
          ...(intent.localDate ? { localDate: intent.localDate } : {}),
          ...(intent.postId ? { postId: intent.postId } : {}),
          ...(intent.monthDay ? { monthDay: intent.monthDay } : {}),
          mutationId: intent.mutationId,
        });
        if (!isLiveContextValid(activeSession, targetPartition, requiredPerm)) return false;

        if (!reply.ok) {
          const classified = classifyRecallError(reply.error, 'write');
          if (classified.kind === 'reselect_account') {
            dropToPartitionGate(classified.message);
            return false;
          }
          if (classified.kind === 'timeout_unconfirmed') {
            // Keep `pendingUpdateIntentRef.current = intent` so retry/reconcile reuses original `mutationId`!
            if (intent.postId) {
              setUnconfirmedPostIds(prev => ({ ...prev, [intent.postId!]: true }));
            }
            setStatusBanner('状态待核对');
            return false;
          }
          if (
            classified.kind === 'forbidden_manage' ||
            classified.kind === 'corrupt_state' ||
            classified.kind === 'mode_mismatch'
          ) {
            pendingUpdateIntentRef.current = null;
            wipeReadContentOnly();
            await refreshPartitions(true);
            if (activeSession === sessionRef.current && selectedPartitionIdRef.current !== null) {
              setViewError(classified);
            }
            return false;
          }
          if (classified.kind === 'conflict') {
            // Definitive conflict (no matching receipt on server): clear pending intent and resync latest rev
            pendingUpdateIntentRef.current = null;
            if (intent.postId) {
              setUnconfirmedPostIds(prev => {
                if (!prev[intent.postId!]) return prev;
                const copy = { ...prev };
                delete copy[intent.postId!];
                return copy;
              });
            }
            await loadRecallList(targetPartition, { year: selectedYear, append: false });
            return false;
          }
          // Transient errors (`CORE_UNAVAILABLE`, `MIGRATION_FROZEN`, etc.) keep `pendingUpdateIntentRef` for retry!
          setStatusBanner('');
          setViewError(classified);
          return false;
        }

        if (!matchesReplyEnvelope(reply, targetPartition, writeSeq)) {
          return false;
        }

        // Intent settled on authoritative storage (either fresh commit or idempotent receipt replay)
        pendingUpdateIntentRef.current = null;

        if (intent.postId) {
          setUnconfirmedPostIds(prev => {
            if (!prev[intent.postId!]) return prev;
            const copy = { ...prev };
            delete copy[intent.postId!];
            return copy;
          });
        }
        setViewError(null);
        setStatusBanner('');

        if (reply.superseded) {
          await loadRecallList(targetPartition, { year: selectedYear, append: false });
          return false;
        }

        setSummaryReply(reply);
        return true;
      } catch (err) {
        if (!isLiveContextValid(activeSession, targetPartition, requiredPerm)) return false;
        const classified = classifyRecallError(
          err instanceof Error ? err.message : String(err),
          'write',
        );
        if (classified.kind === 'timeout_unconfirmed') {
          if (intent.postId) {
            setUnconfirmedPostIds(prev => ({ ...prev, [intent.postId!]: true }));
          }
          setStatusBanner('状态待核对');
          return false;
        }
        setViewError(classified);
        return false;
      }
    },
    [
      activePartition,
      dropToPartitionGate,
      isLiveContextValid,
      loadRecallList,
      nextQuerySeq,
      port,
      refreshPartitions,
      selectedYear,
      summaryReply,
      wipeReadContentOnly,
    ],
  );

  // Expand post full local text via chunked `op: 'detail'` when `isPreviewTruncated` is true
  const handleToggleExpandPost = useCallback(
    async (item: StoredTimelineRecord) => {
      if (!activePartition) return;
      const targetPartition = activePartition;
      if (!isLiveContextValid(sessionRef.current, targetPartition, 'read')) return;
      const postId = item.postId;
      if (expandedPostIds[postId]) {
        setExpandedPostIds(prev => ({ ...prev, [postId]: false }));
        return;
      }
      if (!item.isPreviewTruncated || expandedFullTexts[postId] !== undefined) {
        setExpandedPostIds(prev => ({ ...prev, [postId]: true }));
        return;
      }

      const activeSession = sessionRef.current;
      const seq = nextQuerySeq();
      const detailKey = `${targetPartition.partitionId}:${targetPartition.authorityEpoch}:${postId}`;
      detailSeqMapRef.current.set(detailKey, seq);
      setExpandingPostIds(prev => ({ ...prev, [postId]: true }));

      try {
        let fullText = '';
        let cursor: string | undefined = undefined;
        let expectedRev: number | null = null;
        let expectedDate: string | null = null;
        const seenCursors = new Set<string>();

        for (let chunkIdx = 0; chunkIdx < MAX_DETAIL_CHUNKS; chunkIdx += 1) {
          const reply: RecallWorkbenchReply = await port.run({
            partitionId: targetPartition.partitionId,
            authorityEpoch: targetPartition.authorityEpoch,
            querySeq: seq,
            op: 'detail',
            postId,
            ...(cursor ? { cursor } : {}),
          });
          if (
            !isLiveContextValid(activeSession, targetPartition, 'read') ||
            detailSeqMapRef.current.get(detailKey) !== seq
          ) {
            return;
          }
          if (!reply.ok) {
            const classified = classifyRecallError(reply.error, 'read');
            if (classified.kind === 'reselect_account') {
              dropToPartitionGate(classified.message);
              return;
            }
            wipeReadContentOnly();
            setViewError(classified);
            return;
          }
          if (!matchesReplyEnvelope(reply, targetPartition, seq)) {
            wipeReadContentOnly();
            return;
          }
          if (expectedRev === null) {
            expectedRev = reply.recallRev;
            expectedDate = reply.localDate;
          } else if (reply.recallRev !== expectedRev || reply.localDate !== expectedDate) {
            await loadRecallList(targetPartition, { year: selectedYear, append: false });
            return;
          }
          const seg = reply.items[0]?.text ?? '';
          fullText += seg;
          if (!reply.nextCursor) break;
          if (seenCursors.has(reply.nextCursor) || chunkIdx + 1 === MAX_DETAIL_CHUNKS) {
            // A partial reply must never be rendered as the full text.
            setStatusBanner('长文未读取完整，请重试');
            return;
          }
          seenCursors.add(reply.nextCursor);
          cursor = reply.nextCursor;
        }

        if (
          !isLiveContextValid(activeSession, targetPartition, 'read') ||
          detailSeqMapRef.current.get(detailKey) !== seq
        ) {
          return;
        }
        setExpandedFullTexts(prev => ({ ...prev, [postId]: fullText || item.text }));
        setExpandedPostIds(prev => ({ ...prev, [postId]: true }));
      } catch (err) {
        if (
          isLiveContextValid(activeSession, targetPartition, 'read') &&
          detailSeqMapRef.current.get(detailKey) === seq
        ) {
          const classified = classifyRecallError(
            err instanceof Error ? err.message : String(err),
            'read',
          );
          if (classified.kind === 'reselect_account') {
            dropToPartitionGate(classified.message);
          } else {
            wipeReadContentOnly();
            setViewError(classified);
          }
        }
      } finally {
        if (
          activeSession === sessionRef.current &&
          detailSeqMapRef.current.get(detailKey) === seq
        ) {
          setExpandingPostIds(prev => ({ ...prev, [postId]: false }));
        }
      }
    },
    [
      activePartition,
      dropToPartitionGate,
      expandedFullTexts,
      expandedPostIds,
      isLiveContextValid,
      loadRecallList,
      nextQuerySeq,
      port,
      selectedYear,
      wipeReadContentOnly,
    ],
  );

  // Hide a single post from recall + show Undo toast (focuses Undo when last post is hidden)
  const handleHidePost = useCallback(
    async (postId: string) => {
      if (!activePartition) return;
      const targetPartition = activePartition;
      if (!isLiveContextValid(sessionRef.current, targetPartition, 'manage')) return;
      const activeSession = sessionRef.current;
      setOpenMenuPostId(null);
      const remainingBefore = listItems.filter(i => i.postId !== postId).length;
      const ok = await runUpdateMutation('hidePost', { postId });
      if (!ok || !isLiveContextValid(activeSession, targetPartition, 'manage')) return;
      setUndoToast({ partitionId: targetPartition.partitionId, postId });
      if (remainingBefore === 0) {
        setFocusUndoOnMount(true);
      }
      await loadRecallList(targetPartition, { year: selectedYear, append: false });
    },
    [
      activePartition,
      isLiveContextValid,
      listItems,
      loadRecallList,
      runUpdateMutation,
      selectedYear,
    ],
  );

  const handleRestorePost = useCallback(
    async (postId: string, fromHiddenManager = false) => {
      if (!activePartition) return;
      const targetPartition = activePartition;
      if (!isLiveContextValid(sessionRef.current, targetPartition, 'manage')) return;
      const activeSession = sessionRef.current;
      const expandedKeysSnapshot = Object.keys(expandedHiddenDays);

      const ok = await runUpdateMutation('showPost', { postId });
      if (!ok || !isLiveContextValid(activeSession, targetPartition, 'manage')) return;

      setUndoToast(prev =>
        prev && prev.partitionId === targetPartition.partitionId && prev.postId === postId
          ? null
          : prev,
      );

      if (fromHiddenManager) {
        const nextDates = await loadHiddenOverview(targetPartition);
        if (!nextDates || !isLiveContextValid(activeSession, targetPartition, 'manage')) {
          return;
        }
        const daysWithHiddenPosts = new Set(
          nextDates.filter(entry => entry.count > 0).map(entry => entry.monthDay),
        );
        setExpandedHiddenDays(prev => {
          let changed = false;
          const next: Record<string, ExpandedHiddenDayState> = {};
          for (const [md, state] of Object.entries(prev)) {
            if (daysWithHiddenPosts.has(md)) {
              next[md] = state;
            } else {
              changed = true;
            }
          }
          return changed ? next : prev;
        });

        for (const md of expandedKeysSnapshot) {
          if (!daysWithHiddenPosts.has(md)) continue;
          if (!isLiveContextValid(activeSession, targetPartition, 'manage')) return;
          const dayOk = await loadHiddenDayDetail(targetPartition, md);
          if (!dayOk || !isLiveContextValid(activeSession, targetPartition, 'manage')) {
            return;
          }
        }
      } else {
        await loadRecallList(targetPartition, { year: selectedYear, append: false });
      }
    },
    [
      activePartition,
      expandedHiddenDays,
      isLiveContextValid,
      loadHiddenDayDetail,
      loadHiddenOverview,
      loadRecallList,
      runUpdateMutation,
      selectedYear,
    ],
  );

  const handleRetryOrReconcile = useCallback(async () => {
    if (!activePartition) return;
    const targetPartition = activePartition;
    const activeSession = sessionRef.current;
    const pending = pendingUpdateIntentRef.current;
    if (
      pending &&
      pending.partitionId === targetPartition.partitionId &&
      pending.authorityEpoch === targetPartition.authorityEpoch
    ) {
      if (pending.action === 'hidePost' && pending.postId) {
        await handleHidePost(pending.postId);
        return;
      }
      if (pending.action === 'showPost' && pending.postId) {
        await handleRestorePost(pending.postId, subView === 'hidden');
        return;
      }
      const ok = await runUpdateMutation(pending.action, {
        ...(pending.postId !== undefined ? { postId: pending.postId } : {}),
        ...(pending.monthDay !== undefined ? { monthDay: pending.monthDay } : {}),
      });
      if (ok && isLiveContextValid(activeSession, targetPartition, 'read')) {
        if (pending.action === 'dismiss') {
          const targetMonth = (
            summaryReply?.localDate || getLocalCivilDateAndZone().localDate
          ).slice(0, 7);
          setSubView('month');
          await loadMonthSection(targetPartition, targetMonth, 'replace', null);
        } else if (pending.action === 'restoreToday') {
          setSubView('recall');
          await loadRecallList(targetPartition, { year: selectedYear, append: false });
        } else if (subView === 'hidden') {
          await loadHiddenOverview(targetPartition);
        } else {
          await loadRecallList(targetPartition, { year: selectedYear, append: false });
        }
      }
      return;
    }

    const currentOldestMonth = monthSections[0]?.month ?? null;
    if (subView === 'hidden') {
      await loadHiddenOverview(targetPartition);
    } else if (subView === 'month' && currentOldestMonth) {
      await loadMonthSection(targetPartition, currentOldestMonth, 'replace', highlightPostId);
    } else {
      await loadRecallList(targetPartition, { year: selectedYear, append: false });
    }
  }, [
    activePartition,
    handleHidePost,
    handleRestorePost,
    highlightPostId,
    isLiveContextValid,
    loadHiddenOverview,
    loadMonthSection,
    loadRecallList,
    monthSections,
    runUpdateMutation,
    selectedYear,
    subView,
    summaryReply?.localDate,
  ]);

  // Jump to Month View with saved ReturnAnchor (preserving loaded pagination depth & original post position)
  const handleJumpToPostMonth = useCallback(
    async (item: StoredTimelineRecord) => {
      if (!activePartition || !summaryReply) return;
      const visibleIds = listItems.map(i => i.postId);
      const idx = visibleIds.indexOf(item.postId);
      const anchorPublishedAtMs =
        typeof item.publishedAtMs === 'number' && Number.isSafeInteger(item.publishedAtMs)
          ? item.publishedAtMs
          : null;
      const anchor: ReturnAnchor = {
        partitionId: activePartition.partitionId,
        authorityEpoch: activePartition.authorityEpoch,
        localDate: summaryReply.localDate,
        selectedYear,
        postId: item.postId,
        anchorYear: extractCurrentYear(item.publishedDate),
        anchorPublishedAtMs,
        neighborPostIds: buildNeighborOrder(visibleIds, idx >= 0 ? idx : 0),
        loadedItemCount: listItems.length,
        scrollTop: scrollContainerRef.current?.scrollTop ?? 0,
      };
      setReturnAnchor(anchor);
      setOpenMenuPostId(null);
      setSubView('month');
      const targetMonth = item.publishedMonth || item.publishedDate.slice(0, 7);
      await loadMonthSection(activePartition, targetMonth, 'replace', item.postId);
    },
    [activePartition, listItems, loadMonthSection, selectedYear, summaryReply],
  );

  const handleReturnFromMonth = useCallback(async () => {
    if (!activePartition) return;
    const anchor = returnAnchor;
    const targetYear = anchor ? anchor.selectedYear : selectedYear;
    setSelectedYear(targetYear);
    setSubView('recall');
    await loadRecallList(activePartition, {
      year: targetYear,
      append: false,
      afterReturnAnchor: anchor,
    });
  }, [activePartition, loadRecallList, returnAnchor, selectedYear]);

  // Archive selection -> local extraction -> pure parseOfficialXArchive -> explicit ownership review
  const handleFilesSelected = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const fileList = event.currentTarget.files;
      const selectedFiles = fileList ? Array.from(fileList) : [];
      event.currentTarget.value = '';
      if (!selectedFiles.length || !activePartition) return;
      const targetPartition = activePartition;
      if (!targetPartition.canImport) {
        setArchiveError('当前配对缺少档案导入权限，请在桌面配对管理中检查权限');
        return;
      }
      if (!isLiveContextValid(sessionRef.current, targetPartition, 'import')) return;

      const activeSession = sessionRef.current;
      archiveBusyRef.current = true;
      setArchiveBusy(true);
      setArchiveError('');
      setArchiveProgress('正在本地读取并核验官方档案…');
      pendingArchiveRef.current = null;
      setPendingArchive(null);

      try {
        const reader = readArchive ?? readRecallArchive;
        const extracted = await reader(selectedFiles);
        if (!isLiveContextValid(activeSession, targetPartition, 'import')) return;

        const livePartition = activePartitionRef.current ?? targetPartition;
        const boundOwnerId =
          livePartition.stableAccountId ??
          (summaryReply && summaryReply.partitionId === targetPartition.partitionId
            ? summaryReply.ownerAccountId
            : null) ??
          null;
        if (boundOwnerId && extracted.ownerAccountId !== boundOwnerId) {
          setArchiveError('所选档案的账号与当前本机账号不一致，已拒绝导入。');
          return;
        }

        const { timeZone } = getLocalCivilDateAndZone();
        const parsed = parseOfficialXArchive({
          partitionId: targetPartition.partitionId,
          ownerAccountId: boundOwnerId ?? extracted.ownerAccountId,
          files: extracted.files,
          dateNormalizer: { kind: 'iana_time_zone', timeZone },
        });
        if (!parsed.ok) {
          setArchiveError(formatUserFacingArchiveError(parsed.error));
          return;
        }

        const chunks = chunkImportPostsForFrame(parsed.posts);
        const batchMutationIds = chunks.map(() => createRecallMutationId('import'));
        const handleDiffers =
          parsed.archiveAccount.username.toLowerCase() !==
          livePartition.displayHandle.toLowerCase();

        const reviewState: PendingArchiveReview = {
          partitionId: targetPartition.partitionId,
          authorityEpoch: targetPartition.authorityEpoch,
          extractedHandle: extracted.displayHandle,
          parsed,
          chunks,
          batchMutationIds,
          nextBatchIndex: 0,
          inFlightBatchExpectedRev: null,
          lastConfirmedRev: null,
          importedSoFar: 0,
          isBindingNewOwner: boundOwnerId === null,
          handleDiffers,
        };
        pendingArchiveRef.current = reviewState;
        setPendingArchive(reviewState);
      } catch (err) {
        if (isLiveContextValid(activeSession, targetPartition, 'import')) {
          setArchiveError(
            formatUserFacingArchiveError(err instanceof Error ? err.message : String(err)),
          );
        }
      } finally {
        if (activeSession === sessionRef.current) {
          archiveBusyRef.current = false;
          setArchiveBusy(false);
          setArchiveProgress('');
        }
      }
    },
    [activePartition, isLiveContextValid, readArchive, summaryReply],
  );

  // Confirm archive ownership -> send frame-safe chunked `op: 'import'` serially:
  // every batch carries an explicit `expectedRev` (updated serially from the previous batch reply)
  // and its own `crypto.randomUUID()`, reused verbatim on retry of an interrupted batch.
  const handleConfirmArchiveImport = useCallback(async () => {
    const progress = pendingArchiveRef.current ?? pendingArchive;
    if (!activePartition || !progress) return;
    const targetPartition = activePartition;
    if (
      progress.partitionId !== targetPartition.partitionId ||
      progress.authorityEpoch !== targetPartition.authorityEpoch ||
      !isLiveContextValid(sessionRef.current, targetPartition, 'import')
    ) {
      pendingArchiveRef.current = null;
      setPendingArchive(null);
      return;
    }

    const activeSession = sessionRef.current;
    const { parsed, chunks } = progress;
    archiveBusyRef.current = true;
    setArchiveBusy(true);
    setArchiveError('');

    let currentRev: number | undefined =
      progress.lastConfirmedRev !== null
        ? progress.lastConfirmedRev
        : summaryReply &&
            summaryReply.partitionId === targetPartition.partitionId &&
            summaryReply.authorityEpoch === targetPartition.authorityEpoch
          ? summaryReply.recallRev
          : undefined;

    try {
      if (currentRev === undefined && progress.inFlightBatchExpectedRev === null) {
        const probeSeq = nextQuerySeq();
        const probe = await port.run({
          partitionId: targetPartition.partitionId,
          authorityEpoch: targetPartition.authorityEpoch,
          querySeq: probeSeq,
          op: 'summary',
        });
        if (!isLiveContextValid(activeSession, targetPartition, 'import')) return;
        if (!probe.ok) {
          const classified = classifyRecallError(probe.error, 'read');
          if (classified.kind === 'reselect_account') {
            dropToPartitionGate(classified.message);
            return;
          }
          wipeReadContentOnly();
          setArchiveError(classified.message);
          return;
        }
        if (!matchesReplyEnvelope(probe, targetPartition, probeSeq)) {
          wipeReadContentOnly();
          return;
        }
        currentRev = probe.recallRev;
        setSummaryReply(probe);
      }

      let importedTotal = progress.importedSoFar;
      const batchMutationIds = [...progress.batchMutationIds];
      let inFlightRev = progress.inFlightBatchExpectedRev;

      for (let idx = progress.nextBatchIndex; idx < chunks.length; idx += 1) {
        if (!isLiveContextValid(activeSession, targetPartition, 'import')) return;
        setArchiveProgress(`正在安全导入第 ${idx + 1} / ${chunks.length} 批…`);
        const chunk = chunks[idx]!;
        const batchExpectedRev =
          idx === progress.nextBatchIndex && inFlightRev !== null ? inFlightRev : (currentRev ?? 0);
        const batchMutationId = batchMutationIds[idx] ?? createRecallMutationId('import');
        batchMutationIds[idx] = batchMutationId;

        const inFlightSnapshot: PendingArchiveReview = {
          ...progress,
          batchMutationIds,
          nextBatchIndex: idx,
          inFlightBatchExpectedRev: batchExpectedRev,
          lastConfirmedRev: currentRev ?? null,
          importedSoFar: importedTotal,
        };
        pendingArchiveRef.current = inFlightSnapshot;
        setPendingArchive(inFlightSnapshot);

        const batchSeq = nextQuerySeq();
        const reply = await port.run({
          partitionId: targetPartition.partitionId,
          authorityEpoch: targetPartition.authorityEpoch,
          querySeq: batchSeq,
          op: 'import',
          posts: chunk,
          ownerAccountId: parsed.ownerAccountId,
          confirmOwner: true,
          expectedRev: batchExpectedRev,
          mutationId: batchMutationId,
        });
        if (!isLiveContextValid(activeSession, targetPartition, 'import')) return;
        if (!reply.ok) {
          const classified = classifyRecallError(reply.error, 'write');
          if (classified.kind === 'reselect_account') {
            dropToPartitionGate(classified.message);
            return;
          }
          if (classified.kind === 'conflict') {
            // Definitive REV_CONFLICT (no receipt committed for `batchMutationId`): refresh baseline rev & rotate batch UUID for clean retry
            const freshSeq = nextQuerySeq();
            const fresh = await port.run({
              partitionId: targetPartition.partitionId,
              authorityEpoch: targetPartition.authorityEpoch,
              querySeq: freshSeq,
              op: 'summary',
            });
            if (!isLiveContextValid(activeSession, targetPartition, 'import')) return;
            const validFresh = fresh.ok && matchesReplyEnvelope(fresh, targetPartition, freshSeq);
            const syncedRev = validFresh ? fresh.recallRev : null;
            if (validFresh) {
              setSummaryReply(fresh);
            } else {
              wipeReadContentOnly();
            }
            batchMutationIds[idx] = createRecallMutationId('import');
            const conflictSnapshot: PendingArchiveReview = {
              ...inFlightSnapshot,
              batchMutationIds,
              inFlightBatchExpectedRev: null,
              lastConfirmedRev: syncedRev,
            };
            pendingArchiveRef.current = conflictSnapshot;
            setPendingArchive(conflictSnapshot);
          }
          setArchiveError(`第 ${idx + 1}/${chunks.length} 批导入中止：${classified.message}`);
          return;
        }
        if (!matchesReplyEnvelope(reply, targetPartition, batchSeq)) {
          return;
        }

        // Batch `idx` committed (or idempotently replayed): advance `currentRev` serially for batch `idx + 1`!
        currentRev = reply.recallRev;
        inFlightRev = null;
        importedTotal += reply.imported ?? chunk.length;

        const afterBatchSnapshot: PendingArchiveReview = {
          ...inFlightSnapshot,
          nextBatchIndex: idx + 1,
          inFlightBatchExpectedRev: null,
          lastConfirmedRev: currentRev,
          importedSoFar: importedTotal,
        };
        pendingArchiveRef.current = afterBatchSnapshot;
        setPendingArchive(afterBatchSnapshot);
        setSummaryReply(reply);
      }

      if (!isLiveContextValid(activeSession, targetPartition, 'import')) return;
      pendingArchiveRef.current = null;
      setPendingArchive(null);
      setStatusBanner(`已核对并合入官方档案（共处理 ${importedTotal} 条本人原创记录）`);
      seenConfirmedKeyRef.current = null;
      seenIntentRef.current = null;
      setSelectedYear(null);
      setSubView('recall');
      const refreshedPartitions = await refreshPartitions(true);
      if (!isLiveContextValid(activeSession, targetPartition, 'read')) return;
      const liveAfterImport =
        refreshedPartitions.find(p => p.partitionId === targetPartition.partitionId) ??
        activePartitionRef.current ??
        targetPartition;
      await loadRecallList(liveAfterImport, { year: null, append: false });
    } catch (err) {
      if (isLiveContextValid(activeSession, targetPartition, 'import')) {
        setArchiveError(
          formatUserFacingArchiveError(err instanceof Error ? err.message : String(err)),
        );
      }
    } finally {
      if (activeSession === sessionRef.current) {
        archiveBusyRef.current = false;
        setArchiveBusy(false);
        setArchiveProgress('');
      }
    }
  }, [
    activePartition,
    dropToPartitionGate,
    isLiveContextValid,
    loadRecallList,
    nextQuerySeq,
    pendingArchive,
    port,
    refreshPartitions,
    summaryReply,
    wipeReadContentOnly,
  ]);

  // Request recall management sub-scope grant from Desktop (works in both paired EXT_IDB pre-migration & SHARED_SQLITE)
  const handleRequestGrant = useCallback(async () => {
    if (!activePartition || grantPending) return;
    const targetPartition = activePartition;
    if (!isLiveContextValid(sessionRef.current, targetPartition, 'read')) return;
    const activeSession = sessionRef.current;
    setGrantPending(true);
    setGrantFeedback('idle');
    try {
      const granted = await port.grant(targetPartition.partitionId);
      if (!isLiveContextValid(activeSession, targetPartition, 'read')) return;
      const refreshed = await refreshPartitions(true);
      if (!isLiveContextValid(activeSession, targetPartition, 'read')) return;
      const updated =
        refreshed.find(p => p.partitionId === targetPartition.partitionId) ??
        activePartitionRef.current ??
        targetPartition;
      if (granted && (updated.canManage || updated.recallManagementGranted === true)) {
        setSessionGrantedKey(`${updated.partitionId}:${updated.authorityEpoch}`);
        setGrantFeedback('granted');
        setReadOnlySeenNotice(false);
        if (updated.mode === 'EXT_IDB') {
          setStatusBanner('已获得共享回顾管理权限，可前往设置与存储完成迁移');
        } else {
          seenConfirmedKeyRef.current = null;
          seenIntentRef.current = null;
          await loadRecallList(updated, { year: selectedYear, append: false });
        }
      } else {
        setGrantFeedback('denied_or_missing_base');
      }
    } catch {
      if (isLiveContextValid(activeSession, targetPartition, 'read')) {
        setGrantFeedback('denied_or_missing_base');
      }
    } finally {
      if (activeSession === sessionRef.current) {
        setGrantPending(false);
      }
    }
  }, [
    activePartition,
    grantPending,
    isLiveContextValid,
    loadRecallList,
    port,
    refreshPartitions,
    selectedYear,
  ]);

  // Schedule or update local desensitized notification
  const executeSchedule = useCallback(
    async (params: {
      enabled?: boolean;
      time?: string;
      confirmSwitch?: boolean;
      correctClock?: boolean;
    }) => {
      if (!activePartition || !activePartition.canNotify) return;
      const targetPartition = activePartition;
      if (!isLiveContextValid(sessionRef.current, targetPartition, 'notify')) return;
      const activeSession = sessionRef.current;
      const currentVersion = plan?.version ?? 0;
      const scheduleSeq = nextQuerySeq();
      setScheduleBusy(true);
      setNotifyFeedback('');
      try {
        const reply = await port.run({
          partitionId: targetPartition.partitionId,
          authorityEpoch: targetPartition.authorityEpoch,
          querySeq: scheduleSeq,
          op: 'schedule',
          planVersion: currentVersion,
          ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
          ...(params.time !== undefined ? { time: params.time } : {}),
          ...(params.confirmSwitch ? { confirmSwitch: true } : {}),
          ...(params.correctClock ? { correctClock: true } : {}),
        });
        if (!isLiveContextValid(activeSession, targetPartition, 'notify')) return;
        if (!reply.ok) {
          const classified = classifyRecallError(reply.error, 'write');
          if (classified.kind === 'reselect_account') {
            dropToPartitionGate(classified.message);
            return;
          }
          setNotifyFeedback(classified.message);
          await loadPlanState(targetPartition);
          return;
        }
        if (!matchesReplyEnvelope(reply, targetPartition, scheduleSeq)) {
          await loadPlanState(targetPartition);
          return;
        }
        if (reply.plan) {
          planWasEnabledRef.current = reply.plan.enabled;
          setPlan(reply.plan);
          if (isValidRecallNotifyTime(reply.plan.time)) {
            setNotifyTimeDraft(reply.plan.time);
          }
        }
        if (params.correctClock) {
          setNotifyFeedback('已按今天校正提醒日期，最早明天恢复提醒');
        } else if (params.enabled === true && reply.plan?.enabled) {
          setNotifyFeedback(`已开启本机通知（约在本地时间 ${reply.plan.time}）`);
        } else if (params.enabled === false) {
          setNotifyFeedback('已关闭本机通知');
        } else if (params.time) {
          setNotifyFeedback(`已更新提醒时间为 ${params.time}`);
        }
      } catch (err) {
        if (isLiveContextValid(activeSession, targetPartition, 'notify')) {
          setNotifyFeedback(
            classifyRecallError(err instanceof Error ? err.message : String(err), 'write').message,
          );
          await loadPlanState(targetPartition);
        }
      } finally {
        if (activeSession === sessionRef.current) {
          setScheduleBusy(false);
        }
      }
    },
    [
      activePartition,
      dropToPartitionGate,
      isLiveContextValid,
      loadPlanState,
      nextQuerySeq,
      plan?.version,
      port,
    ],
  );

  const handleToggleNotification = useCallback(
    async (triggerEl: HTMLElement | null) => {
      if (!activePartition || !activePartition.canNotify || scheduleBusy) return;
      const targetPartition = activePartition;
      if (!isLiveContextValid(sessionRef.current, targetPartition, 'notify')) return;
      const activeSession = sessionRef.current;
      const currentlyEnabled = Boolean(plan?.enabled);
      if (currentlyEnabled) {
        await executeSchedule({ enabled: false, time: notifyTimeDraft });
        return;
      }
      if (!isValidRecallNotifyTime(notifyTimeDraft)) {
        setNotifyFeedback('请输入有效的 24 小时制时间（HH:mm）');
        return;
      }
      // Explicit user action only: request OS/browser notification permission
      const permitted = await port.requestPermission();
      if (!isLiveContextValid(activeSession, targetPartition, 'notify')) return;
      if (!permitted) {
        setNotifyFeedback('通知未开启，仍可在工作台查看');
        return;
      }
      if (plan?.otherPartition) {
        modalTriggerRef.current = triggerEl;
        setConfirmDialog({
          kind: 'switch_notify_partition',
          time: notifyTimeDraft,
          planVersion: plan.version,
        });
        return;
      }
      await executeSchedule({ enabled: true, time: notifyTimeDraft });
    },
    [
      activePartition,
      executeSchedule,
      isLiveContextValid,
      notifyTimeDraft,
      plan,
      port,
      scheduleBusy,
    ],
  );

  const handleToggleHiddenDayDetail = useCallback(
    async (monthDay: string) => {
      if (!activePartition || !activePartition.canManage) return;
      const targetPartition = activePartition;
      if (!isLiveContextValid(sessionRef.current, targetPartition, 'manage')) return;
      const dayKey = `${targetPartition.partitionId}:${targetPartition.authorityEpoch}:${monthDay}`;
      if (expandedHiddenDays[monthDay]) {
        hiddenDaySeqMapRef.current.delete(dayKey);
        setExpandedHiddenDays(prev => {
          const copy = { ...prev };
          delete copy[monthDay];
          return copy;
        });
        return;
      }
      await loadHiddenDayDetail(targetPartition, monthDay);
    },
    [activePartition, expandedHiddenDays, isLiveContextValid, loadHiddenDayDetail],
  );

  // Derived view values
  const currentYear = localDate ? extractCurrentYear(localDate) : null;
  const monthDayCode = localDate ? extractMonthDay(localDate) : null;
  const monthDayLabel = localDate ? formatMonthDayLabel(localDate) : '';

  const yearGroups = useMemo(
    () => groupTimelineRecordsByYear(listItems, summaryReply?.years ?? [], localDate),
    [listItems, localDate, summaryReply?.years],
  );

  const { inlineYears, overflowYears } = useMemo(
    () => partitionYearFilterOptions(summaryReply?.years ?? [], selectedYear, 4),
    [selectedYear, summaryReply?.years],
  );

  const grantUiMode = useMemo(() => {
    if (!activePartition) return { kind: 'none' as const };
    const grantedInSession =
      sessionGrantedKey === `${activePartition.partitionId}:${activePartition.authorityEpoch}`;
    return resolvePartitionGrantUiMode(activePartition, summaryReply, grantedInSession);
  }, [activePartition, sessionGrantedKey, summaryReply]);

  const deliveryUnconfirmed = useMemo(
    () => isPlanDeliveryUnconfirmed(summaryReply, plan),
    [plan, summaryReply],
  );

  const newestLoadedMonth = monthSections[monthSections.length - 1]?.month ?? null;
  const prevMonthTarget = oldestLoadedMonth ? shiftYearMonth(oldestLoadedMonth, -1) : null;
  const nextMonthTarget = newestLoadedMonth ? shiftYearMonth(newestLoadedMonth, 1) : null;

  // =========================================================================
  // Render 1: Blank Partition Selection Gate (Zero Post / Count / Dot Exposure)
  // =========================================================================
  if (!activePartition) {
    const handleSummary =
      partitions.length > 0 ? `（${partitions.map(p => `@${p.displayHandle}`).join(' / ')}）` : '';

    return (
      <div className="xh-recall-root">
        <div className="xh-recall-hero">
          <svg
            className="xh-recall-hero-mist"
            aria-hidden="true"
            viewBox="0 0 680 96"
            preserveAspectRatio="none"
          >
            <path
              d="M0 72 Q170 36 340 62 T680 48 L680 96 L0 96 Z"
              fill="currentColor"
              fillOpacity="0.12"
            />
          </svg>
          <div className="xh-recall-hero-inner">
            <div className="xh-recall-head-row">
              <h1 className="xh-recall-title">那年今日</h1>
              <button
                type="button"
                className="xh-recall-btn xh-recall-btn-ghost"
                onClick={() => void refreshPartitions(false)}
              >
                刷新账号列表
              </button>
            </div>
            <div className="xh-recall-date-meta">个人发帖时间轴 · 本机账号独立阅读</div>
          </div>
        </div>

        <section className="xh-recall-column" aria-label="那年今日账号选择">
          {gateNotice && (
            <div role="status" className="xh-recall-banner xh-recall-banner-warn">
              <span>{gateNotice}</span>
              <button
                type="button"
                className="xh-recall-btn xh-recall-btn-ghost"
                onClick={() => {
                  setGateNotice('');
                  onDismissNotice?.();
                }}
              >
                知道了
              </button>
            </div>
          )}

          {partitionsError ? (
            <div role="alert" className="xh-recall-banner xh-recall-banner-danger">
              <span>{partitionsError}</span>
              <button
                type="button"
                className="xh-recall-btn"
                onClick={() => void refreshPartitions(false)}
              >
                重试
              </button>
            </div>
          ) : partitionsLoading ? (
            <div className="xh-recall-empty" role="status">
              <p className="xh-recall-empty-title">正在读取本机账号列表…</p>
            </div>
          ) : partitions.length === 0 ? (
            <div className="xh-recall-empty">
              <p className="xh-recall-empty-title">尚未添加本机账号</p>
              <p className="xh-recall-empty-desc">
                请先在浏览器已登录的 X 页面开启 X-Helper，或完成桌面配对迁移后再选择本机账号查看回顾。
              </p>
            </div>
          ) : (
            <div className="xh-recall-panel">
              <div>
                <h2 className="xh-recall-empty-title">
                  请先选择要查看的本机账号{handleSummary}
                </h2>
                <p className="xh-recall-empty-desc" style={{ marginTop: 4 }}>
                  选定单个本机账号前不会读取任何帖子、数量或提醒状态；可按数字键 1–
                  {Math.min(9, partitions.length)} 快速选择。
                </p>
              </div>

              <div className="xh-recall-partition-list">
                {partitions.map((p, index) => {
                  const pairedIndependent = p.mode === 'EXT_IDB' && p.paired === true;
                  return (
                    <button
                      key={p.partitionId}
                      type="button"
                      data-testid="recall-partition"
                      data-partition-id={p.partitionId}
                      className="xh-recall-partition-btn"
                      onClick={() => handleSelectPartition(p)}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                        {index < 9 && <span className="xh-recall-kbd">{index + 1}</span>}
                        <strong style={{ fontFamily: 'var(--xh-font-mono)', fontSize: 14 }}>
                          @{p.displayHandle}
                        </strong>
                      </span>
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          flexWrap: 'wrap',
                        }}
                      >
                        <span className="xh-recall-badge">
                          {p.mode === 'SHARED_SQLITE'
                            ? '共享存储'
                            : pairedIndependent
                              ? '已配对 · 独立存储'
                              : '独立存储'}
                        </span>
                        <span className="xh-recall-badge">
                          {p.canManage ? '可管理回顾' : '仅读取'}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      </div>
    );
  }

  // =========================================================================
  // Render 2: Authenticated Single-Partition Recall / Timeline / Settings / Hidden
  // =========================================================================
  const renderGrantNotice = () => {
    if (grantUiMode.kind === 'none') {
      return null;
    }

    if (grantUiMode.kind === 'desktop_unmigrated_ext') {
      return (
        <div className="xh-recall-banner xh-recall-banner-warn" role="status">
          <span>该账号当前由浏览器扩展独立管理，完成配对迁移后方可在桌面端离线查看与管理回顾</span>
        </div>
      );
    }

    if (grantUiMode.kind === 'missing_base_permission' || grantFeedback === 'denied_or_missing_base') {
      return (
        <div className="xh-recall-banner xh-recall-banner-warn" role="status">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            {!activePartition.canManage && readOnlySeenNotice && (
              <span>仅本次查看，不会取消已设置的提醒</span>
            )}
            <span>请在桌面配对管理中检查权限</span>
          </div>
        </div>
      );
    }

    if (grantUiMode.kind === 'paired_ext_needs_grant') {
      return (
        <div className="xh-recall-banner" role="status">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <span>
              {grantUiMode.hasStatefulRecall
                ? '已连接桌面端 · 当前本机账号包含回顾状态，迁移至桌面共享前需先获得回顾管理授权'
                : '已连接桌面端 · 如需将回顾设置与隐藏记录迁移至桌面共享，请先申请回顾管理授权'}
            </span>
            {grantPending && (
              <span style={{ fontSize: 12, color: 'var(--xh-text-muted)' }}>
                正在等待桌面端确认回顾管理权限…
              </span>
            )}
          </div>
          <button
            type="button"
            className="xh-recall-btn"
            disabled={grantPending}
            onClick={() => void handleRequestGrant()}
          >
            {grantPending ? '等待桌面确认…' : '申请管理回顾'}
          </button>
        </div>
      );
    }

    // `readonly_needs_grant`: shared read-only partition lacking recall management sub-scope
    return (
      <div className="xh-recall-banner" role="status">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <span>
            {readOnlySeenNotice
              ? '仅本次查看，不会取消已设置的提醒'
              : '当前配对为只读查看模式，无法修改回顾开关或屏蔽项'}
          </span>
          {grantPending && (
            <span style={{ fontSize: 12, color: 'var(--xh-text-muted)' }}>
              正在等待桌面端确认回顾管理权限…
            </span>
          )}
        </div>
        <button
          type="button"
          className="xh-recall-btn"
          disabled={grantPending}
          onClick={() => void handleRequestGrant()}
        >
          {grantPending ? '等待桌面确认…' : '申请管理回顾'}
        </button>
      </div>
    );
  };

  const renderArchiveImportControls = (buttonLabel = '导入 X 档案') => {
    if (!activePartition.canImport) return null;
    return (
      <label
        htmlFor={fileInputId}
        className="xh-recall-btn"
        style={{ cursor: archiveBusy ? 'wait' : 'pointer' }}
      >
        <span>{archiveBusy ? '正在处理档案…' : buttonLabel}</span>
      </label>
    );
  };

  const renderArchiveReviewPanel = () => {
    if (!pendingArchive) return null;
    const { parsed, chunks, isBindingNewOwner, handleDiffers } = pendingArchive;
    return (
      <section className="xh-recall-panel" aria-label="核对官方档案归属">
        <h2 className="xh-recall-empty-title">请核对官方档案账号归属</h2>
        <p className="xh-recall-empty-desc">
          当前本机账号：<strong>@{activePartition.displayHandle}</strong> · 档案账号：
          <strong>@{parsed.archiveAccount.username}</strong>（{parsed.archiveAccount.displayName}，账号编号{' '}
          <code>{parsed.ownerAccountId}</code>）
        </p>
        {isBindingNewOwner && (
          <div className="xh-recall-banner xh-recall-banner-warn">
            <span>
              当前本机账号尚未记录账号编号，确认导入后将绑定编号{' '}
              <code>{parsed.ownerAccountId}</code>。
              {handleDiffers
                ? ` 档案用户名 @${parsed.archiveAccount.username} 与当前显示名 @${activePartition.displayHandle} 不同，请确认确属同一本人账号。`
                : ''}
            </span>
          </div>
        )}
        <p className="xh-recall-empty-desc">
          共识别 {parsed.stats.acceptedCount} 条本人原创与自串推（扫描 {parsed.stats.rawTweetCount}{' '}
          条，已排除纯转发与回复他人等 {parsed.stats.rejectedTotal} 条），将分{' '}
          {chunks.length} 批安全合入本机，不会删除已有的网页增量记录。
        </p>
        {archiveProgress && (
          <div role="status" className="xh-recall-date-meta">
            {archiveProgress}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            data-testid="recall-import"
            className="xh-recall-btn xh-recall-btn-primary"
            disabled={archiveBusy}
            onClick={() => void handleConfirmArchiveImport()}
          >
            {archiveBusy ? '正在导入…' : '确认归属并导入'}
          </button>
          <button
            type="button"
            className="xh-recall-btn"
            disabled={archiveBusy}
            onClick={() => {
              pendingArchiveRef.current = null;
              setPendingArchive(null);
            }}
          >
            取消
          </button>
        </div>
      </section>
    );
  };

  const activeSectionLabel =
    subView === 'month'
      ? '个人时间轴内容'
      : subView === 'settings'
        ? '那年今日回顾设置'
        : subView === 'hidden'
          ? '已隐藏的回顾内容'
          : '那年今日回顾内容';

  return (
    <div className="xh-recall-root">
      {/* Single persistent visually-hidden file input for Playwright / keyboard / label activation */}
      <input
        id={fileInputId}
        data-testid="recall-files"
        className="xh-recall-sr-only"
        type="file"
        multiple
        accept=".zip,.js,application/zip,application/javascript,text/javascript"
        disabled={!activePartition.canImport || archiveBusy}
        onChange={e => void handleFilesSelected(e)}
      />

      {/* Polite screen-reader live region for dynamic count updates */}
      <div className="xh-recall-sr-only" role="status" aria-live="polite">
        {liveAnnouncement}
      </div>

      <div ref={backgroundWrapRef}>
        {/* Header: Row 1 (Navigation, Account, Settings) + Row 2 (Title, Date/Counts, Collapse Today) */}
        <div className="xh-recall-hero">
          <svg
            className="xh-recall-hero-mist"
            aria-hidden="true"
            viewBox="0 0 680 96"
            preserveAspectRatio="none"
          >
            <path
              d="M0 72 Q170 36 340 62 T680 48 L680 96 L0 96 Z"
              fill="currentColor"
              fillOpacity="0.12"
            />
          </svg>
          <div className="xh-recall-hero-inner">
            <div className="xh-recall-head-row">
              <div className="xh-recall-head-left">
                {subView === 'recall' && summaryReply?.timelineEnabled && (
                  <button
                    type="button"
                    className="xh-recall-btn xh-recall-btn-ghost"
                    onClick={() => {
                      setReturnAnchor(null);
                      setSubView('month');
                      const targetMonth = (
                        summaryReply?.localDate ?? getLocalCivilDateAndZone().localDate
                      ).slice(0, 7);
                      void loadMonthSection(activePartition, targetMonth, 'replace', null);
                    }}
                  >
                    ‹ 个人时间轴
                  </button>
                )}
                {subView === 'month' && returnAnchor && (
                  <button
                    type="button"
                    className="xh-recall-btn xh-recall-btn-ghost"
                    onClick={() => void handleReturnFromMonth()}
                  >
                    ‹ 返回那年今日
                  </button>
                )}
                {(subView === 'settings' || subView === 'hidden') && (
                  <button
                    type="button"
                    className="xh-recall-btn xh-recall-btn-ghost"
                    onClick={() => {
                      setSubView('recall');
                      void loadRecallList(activePartition, { year: selectedYear, append: false });
                      const trigger = subViewTriggerRef.current;
                      subViewTriggerRef.current = null;
                      requestAnimationFrame(() => trigger?.focus());
                    }}
                  >
                    ‹ 返回那年今日
                  </button>
                )}
                <span
                  className="xh-recall-badge xh-recall-badge-mono"
                  aria-label={hasUnreadRecallDot ? '个人时间轴，今天有回顾' : undefined}
                >
                  {hasUnreadRecallDot && <span className="xh-recall-dot" aria-hidden="true" />}
                  @{activePartition.displayHandle}
                </span>
                <button
                  type="button"
                  className="xh-recall-btn xh-recall-btn-ghost"
                  onClick={() => dropToPartitionGate('')}
                >
                  切换账号
                </button>
              </div>

              <div className="xh-recall-head-right">
                {subView === 'month' && (
                  <button
                    type="button"
                    className="xh-recall-btn xh-recall-btn-ghost"
                    onClick={() => {
                      if (returnAnchor) {
                        void handleReturnFromMonth();
                      } else {
                        setSubView('recall');
                        void loadRecallList(activePartition, {
                          year: selectedYear,
                          append: false,
                        });
                      }
                    }}
                  >
                    那年今日
                  </button>
                )}
                {renderArchiveImportControls('导入 X 档案')}
                <button
                  type="button"
                  className="xh-recall-btn xh-recall-btn-ghost"
                  aria-pressed={subView === 'settings'}
                  onClick={e => {
                    subViewTriggerRef.current = e.currentTarget;
                    setSubView('settings');
                    if (activePartition.canNotify) {
                      void loadPlanState(activePartition);
                    }
                  }}
                >
                  回顾设置
                </button>
              </div>
            </div>

            <div className="xh-recall-head-row">
              <div className="xh-recall-title-group">
                <h1 className="xh-recall-title">
                  {subView === 'month'
                    ? '个人时间轴'
                    : subView === 'settings'
                      ? '回顾设置'
                      : subView === 'hidden'
                        ? '管理隐藏内容'
                        : '那年今日'}
                </h1>
                {monthDayLabel && subView === 'recall' && !viewError && (
                  <span className="xh-recall-date-meta">{monthDayLabel}</span>
                )}
                {subView === 'recall' &&
                  !viewError &&
                  summaryReply &&
                  summaryReply.totalCount > 0 && (
                    <span className="xh-recall-date-meta">
                      {summaryReply.yearCount} 个年份，{summaryReply.totalCount} 条记录
                    </span>
                  )}
              </div>

              {subView === 'recall' &&
                !viewError &&
                activePartition.canManage &&
                summaryReply?.timelineEnabled &&
                summaryReply?.enabled &&
                !summaryReply?.dismissed &&
                summaryReply.totalCount > 0 && (
                  <button
                    type="button"
                    className="xh-recall-btn xh-recall-btn-ghost"
                    onClick={async () => {
                      const targetPartition = activePartition;
                      const activeSession = sessionRef.current;
                      const targetMonth = (
                        summaryReply.localDate || getLocalCivilDateAndZone().localDate
                      ).slice(0, 7);
                      const ok = await runUpdateMutation('dismiss');
                      if (ok && isLiveContextValid(activeSession, targetPartition, 'read')) {
                        setReturnAnchor(null);
                        setSubView('month');
                        await loadMonthSection(targetPartition, targetMonth, 'replace', null);
                      }
                    }}
                  >
                    今天收起
                  </button>
                )}
            </div>
          </div>
        </div>

        <div ref={scrollContainerRef} className="xh-recall-scroll">
          <section className="xh-recall-column" aria-label={activeSectionLabel}>
            {/* Archive parse / import errors & explicit ownership verification card */}
            {archiveError && (
              <div role="alert" className="xh-recall-banner xh-recall-banner-danger">
                <span>{archiveError}</span>
                <button
                  type="button"
                  className="xh-recall-btn"
                  onClick={() => setArchiveError('')}
                >
                  关闭
                </button>
              </div>
            )}
            {archiveProgress && !pendingArchive && (
              <div role="status" className="xh-recall-banner">
                <span>{archiveProgress}</span>
              </div>
            )}
            {renderArchiveReviewPanel()}

            {/* Transient status / unconfirmed / disappeared item notice */}
            {statusBanner && (
              <div
                role="status"
                className={`xh-recall-banner ${
                  statusBanner.includes('状态待核对') ? 'xh-recall-banner-warn' : ''
                }`}
              >
                <span>{statusBanner}</span>
                {statusBanner.includes('状态待核对') ? (
                  <button
                    type="button"
                    className="xh-recall-btn"
                    onClick={() => void handleRetryOrReconcile()}
                  >
                    重新核对
                  </button>
                ) : (
                  <button
                    type="button"
                    className="xh-recall-btn xh-recall-btn-ghost"
                    onClick={() => setStatusBanner('')}
                  >
                    知道了
                  </button>
                )}
              </div>
            )}

            {/* Undo toast after hiding a single post (suppressed inside Hidden Manager to avoid duplicate testid) */}
            {undoToast &&
              undoToast.partitionId === activePartition.partitionId &&
              subView !== 'hidden' && (
                <div role="status" className="xh-recall-banner">
                  <span>已从回顾中隐藏，原帖仍保留</span>
                  <button
                    ref={undoBtnRef}
                    type="button"
                    data-testid="recall-restore"
                    className="xh-recall-btn"
                    onClick={() => void handleRestorePost(undoToast.postId, false)}
                  >
                    撤销
                  </button>
                </div>
              )}

            {/* Service unavailable / migration frozen / corrupt state error (never rendered as 0 items!) */}
            {viewError && (
              <div
                role="alert"
                className={`xh-recall-banner ${
                  viewError.kind === 'frozen' || viewError.kind === 'timeout_unconfirmed'
                    ? 'xh-recall-banner-warn'
                    : 'xh-recall-banner-danger'
                }`}
              >
                <span>{viewError.message}</span>
                {viewError.canRetry && (
                  <button
                    type="button"
                    className="xh-recall-btn"
                    onClick={() => void handleRetryOrReconcile()}
                  >
                    重试
                  </button>
                )}
              </div>
            )}

            {renderGrantNotice()}

            {/* =============================================================
                SUBVIEW A: On-This-Day Cross-Year Reading View (`recall`)
                ============================================================= */}
            {subView === 'recall' && !viewError && (
              <>
                {loadingView && !summaryReply ? (
                  <div className="xh-recall-empty" role="status">
                    <p className="xh-recall-empty-title">正在读取本机回顾记录…</p>
                  </div>
                ) : summaryReply && !summaryReply.timelineEnabled ? (
                  <div className="xh-recall-empty">
                    <p className="xh-recall-empty-title">个人时间轴尚未开启</p>
                    <p className="xh-recall-empty-desc">
                      开启当前账号的个人时间轴后，方可导入 X 官方档案并查看那年今日回顾。
                    </p>
                    {activePartition.canManage && (
                      <button
                        type="button"
                        className="xh-recall-btn xh-recall-btn-primary"
                        onClick={async () => {
                          const targetPartition = activePartition;
                          const activeSession = sessionRef.current;
                          const ok = await runUpdateMutation('enableTimeline');
                          if (ok && isLiveContextValid(activeSession, targetPartition, 'read')) {
                            await loadRecallList(targetPartition, { year: null, append: false });
                          }
                        }}
                      >
                        开启个人时间轴
                      </button>
                    )}
                  </div>
                ) : summaryReply && !summaryReply.enabled ? (
                  <div className="xh-recall-empty">
                    <p className="xh-recall-empty-title">那年今日已关闭</p>
                    <p className="xh-recall-empty-desc">
                      关闭回顾不影响普通个人时间轴查阅，你可以随时重新开启。
                    </p>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {activePartition.canManage && (
                        <button
                          type="button"
                          className="xh-recall-btn xh-recall-btn-primary"
                          onClick={async () => {
                            const targetPartition = activePartition;
                            const activeSession = sessionRef.current;
                            const ok = await runUpdateMutation('enable');
                            if (ok && isLiveContextValid(activeSession, targetPartition, 'read')) {
                              await loadRecallList(targetPartition, { year: null, append: false });
                            }
                          }}
                        >
                          开启那年今日
                        </button>
                      )}
                      <button
                        type="button"
                        className="xh-recall-btn"
                        onClick={() => {
                          setReturnAnchor(null);
                          setSubView('month');
                          void loadMonthSection(
                            activePartition,
                            summaryReply.localDate.slice(0, 7),
                            'replace',
                            null,
                          );
                        }}
                      >
                        查看当月时间轴
                      </button>
                    </div>
                  </div>
                ) : summaryReply && summaryReply.totalCount > 0 ? (
                  <>
                    {/* Year Filter Bar: All + Inline Relative Years + Overflow Year Select */}
                    <nav className="xh-recall-years" aria-label="按年份筛选回顾">
                      <button
                        type="button"
                        className="xh-recall-year-pill"
                        aria-pressed={selectedYear === null}
                        onClick={() => {
                          setSelectedYear(null);
                          void loadRecallList(activePartition, { year: null, append: false });
                        }}
                      >
                        {selectedYear === null ? '✓ 全部' : '全部'}
                      </button>
                      {inlineYears.map(y => {
                        const active = selectedYear === y.year;
                        const label = formatRelativeYearLabel(currentYear, y.year);
                        return (
                          <button
                            key={y.year}
                            type="button"
                            className="xh-recall-year-pill"
                            aria-pressed={active}
                            title={`${y.year} 年（${y.count} 条）`}
                            onClick={() => {
                              setSelectedYear(y.year);
                              void loadRecallList(activePartition, { year: y.year, append: false });
                            }}
                          >
                            {active ? `✓ ${label}` : label}
                          </button>
                        );
                      })}
                      {overflowYears.length > 0 && (
                        <select
                          className="xh-recall-year-select"
                          aria-label="选择年份"
                          value={
                            selectedYear !== null &&
                            overflowYears.some(y => y.year === selectedYear)
                              ? String(selectedYear)
                              : ''
                          }
                          onChange={e => {
                            const val = e.currentTarget.value;
                            if (!val) return;
                            const yr = Number(val);
                            setSelectedYear(yr);
                            void loadRecallList(activePartition, { year: yr, append: false });
                          }}
                        >
                          <option value="">选择年份</option>
                          {overflowYears.map(y => (
                            <option key={y.year} value={String(y.year)}>
                              {formatRelativeYearLabel(currentYear, y.year)}（{y.year} 年 ·{' '}
                              {y.count} 条）
                            </option>
                          ))}
                        </select>
                      )}
                      {activePartition.canManage && monthDayCode && (
                        <button
                          type="button"
                          className="xh-recall-btn xh-recall-btn-ghost"
                          style={{ marginLeft: 'auto' }}
                          onClick={e => {
                            modalTriggerRef.current = e.currentTarget;
                            setConfirmDialog({
                              kind: 'mute_date',
                              monthDay: monthDayCode,
                              monthDayLabel,
                            });
                          }}
                        >
                          每年都跳过 {monthDayLabel}
                        </button>
                      )}
                    </nav>

                    {listItems.length === 0 && selectedYear !== null ? (
                      <div className="xh-recall-empty">
                        <p className="xh-recall-empty-title">该年份暂无可回顾的记录</p>
                        <button
                          type="button"
                          className="xh-recall-btn"
                          onClick={() => {
                            setSelectedYear(null);
                            void loadRecallList(activePartition, { year: null, append: false });
                          }}
                        >
                          查看全部年份
                        </button>
                      </div>
                    ) : (
                      <div data-testid="recall-list" className="xh-recall-timeline">
                        {yearGroups.map(group => (
                          <section
                            key={group.year}
                            className="xh-recall-year-group"
                            aria-label={`${group.fullDateLabel}，${group.totalCount} 条`}
                          >
                            <div className="xh-recall-year-head">
                              <span className="xh-recall-year-node" aria-hidden="true" />
                              <h2 className="xh-recall-year-title">{group.fullDateLabel}</h2>
                              <span className="xh-recall-year-count">{group.totalCount} 条</span>
                            </div>

                            {group.items.map(item => {
                              const isUnconfirmed = Boolean(unconfirmedPostIds[item.postId]);
                              const isExpanded = Boolean(expandedPostIds[item.postId]);
                              const isExpanding = Boolean(expandingPostIds[item.postId]);
                              const canExpand = shouldOfferTextExpand(item);
                              const displayText =
                                isExpanded && expandedFullTexts[item.postId] !== undefined
                                  ? expandedFullTexts[item.postId]!
                                  : item.text;
                              const safeXUrl = buildSafeXStatusUrl(item.authorHandle, item.postId);
                              const confirmedThread = isConfirmedThreadRecord(
                                item,
                                summaryReply.ownerAccountId,
                              );
                              const isMenuOpen = openMenuPostId === item.postId;

                              if (isUnconfirmed) {
                                return (
                                  <article
                                    key={item.postId}
                                    data-post-id={item.postId}
                                    className="xh-recall-card"
                                    aria-label="写入状态待核对"
                                  >
                                    <div className="xh-recall-banner xh-recall-banner-warn">
                                      <span className="xh-recall-badge xh-recall-badge-warn">
                                        状态待核对
                                      </span>
                                      <span>操作回执尚未确认，已暂遮该条内容</span>
                                      <button
                                        type="button"
                                        className="xh-recall-btn"
                                        onClick={() => void handleRetryOrReconcile()}
                                      >
                                        重新核对
                                      </button>
                                    </div>
                                  </article>
                                );
                              }

                              return (
                                <article
                                  key={item.postId}
                                  data-post-id={item.postId}
                                  className="xh-recall-card"
                                >
                                  <p
                                    className={`xh-recall-post-text ${
                                      !isExpanded ? 'is-clamped' : ''
                                    }`}
                                  >
                                    {displayText}
                                  </p>

                                  {isExpanded && item.codeSnippet && (
                                    <pre className="xh-recall-code">{item.codeSnippet}</pre>
                                  )}

                                  <div className="xh-recall-card-foot">
                                    <div className="xh-recall-card-meta">
                                      <span className="xh-recall-badge">
                                        {formatSourceBadge(item.source)}
                                      </span>
                                      {item.isExcerpt && (
                                        <span className="xh-recall-badge xh-recall-badge-warn">
                                          节选
                                        </span>
                                      )}
                                      {confirmedThread && (
                                        <span className="xh-recall-badge xh-recall-badge-accent">
                                          同串
                                        </span>
                                      )}
                                    </div>

                                    <div className="xh-recall-card-actions">
                                      {(canExpand || isExpanded) && (
                                        <button
                                          type="button"
                                          className="xh-recall-btn xh-recall-btn-ghost"
                                          disabled={isExpanding}
                                          onClick={() => void handleToggleExpandPost(item)}
                                        >
                                          {isExpanding
                                            ? '读取中…'
                                            : isExpanded
                                              ? '收起正文'
                                              : '展开'}
                                        </button>
                                      )}

                                      <button
                                        ref={el => {
                                          if (el) monthJumpBtnRefs.current.set(item.postId, el);
                                          else monthJumpBtnRefs.current.delete(item.postId);
                                        }}
                                        type="button"
                                        className="xh-recall-btn xh-recall-btn-ghost"
                                        onClick={() => void handleJumpToPostMonth(item)}
                                      >
                                        查看当月
                                      </button>

                                      {activePartition.canManage && !isMenuOpen && (
                                        <button
                                          type="button"
                                          data-testid="recall-hide"
                                          className="xh-recall-btn xh-recall-btn-ghost"
                                          onClick={() => void handleHidePost(item.postId)}
                                        >
                                          不再回顾这条
                                        </button>
                                      )}

                                      <div className="xh-recall-menu-wrap">
                                        <button
                                          ref={el => {
                                            if (el) menuTriggerRefs.current.set(item.postId, el);
                                            else menuTriggerRefs.current.delete(item.postId);
                                          }}
                                          type="button"
                                          className="xh-recall-btn xh-recall-btn-ghost"
                                          aria-haspopup="menu"
                                          aria-expanded={isMenuOpen}
                                          onClick={() =>
                                            setOpenMenuPostId(cur =>
                                              cur === item.postId ? null : item.postId,
                                            )
                                          }
                                        >
                                          更多 …
                                        </button>

                                        {isMenuOpen && (
                                          <div
                                            ref={el => {
                                              if (el)
                                                menuContainerRefs.current.set(item.postId, el);
                                              else menuContainerRefs.current.delete(item.postId);
                                            }}
                                            className="xh-recall-menu"
                                            role="menu"
                                            onKeyDown={ev => handleMenuKeyDown(item.postId, ev)}
                                          >
                                            {activePartition.canManage && (
                                              <button
                                                type="button"
                                                role="menuitem"
                                                data-testid="recall-hide"
                                                className="xh-recall-menu-item"
                                                onClick={() => void handleHidePost(item.postId)}
                                              >
                                                不再回顾这条
                                              </button>
                                            )}
                                            {activePartition.canManage && monthDayCode && (
                                              <button
                                                type="button"
                                                role="menuitem"
                                                className="xh-recall-menu-item"
                                                onClick={() => {
                                                  modalTriggerRef.current =
                                                    menuTriggerRefs.current.get(item.postId) ??
                                                    null;
                                                  setOpenMenuPostId(null);
                                                  setConfirmDialog({
                                                    kind: 'mute_date',
                                                    monthDay: monthDayCode,
                                                    monthDayLabel,
                                                  });
                                                }}
                                              >
                                                每年都跳过 {monthDayLabel}
                                              </button>
                                            )}
                                            {safeXUrl && (
                                              <a
                                                role="menuitem"
                                                className="xh-recall-menu-item"
                                                href={safeXUrl}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                onClick={() => setOpenMenuPostId(null)}
                                              >
                                                <span>在 X 查看</span>
                                                <span aria-hidden="true">↗</span>
                                              </a>
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                </article>
                              );
                            })}
                          </section>
                        ))}
                      </div>
                    )}

                    {nextCursor && (
                      <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 4 }}>
                        <button
                          type="button"
                          className="xh-recall-btn"
                          disabled={archiveBusy || loadingView || loadingMore}
                          onClick={() =>
                            void loadRecallList(activePartition, {
                              year: selectedYear,
                              cursor: nextCursor,
                              append: true,
                            })
                          }
                        >
                          {loadingMore ? '正在加载…' : '加载更多'}
                        </button>
                      </div>
                    )}
                  </>
                ) : summaryReply && !summaryReply.hasHistory ? (
                  <div className="xh-recall-empty">
                    <p className="xh-recall-empty-title">尚无往年可回顾记录</p>
                    <p className="xh-recall-empty-desc">
                      仅展示本机收录的本人发帖，手机发帖可能有缺口。导入 X 官方导出档案后即可在往年同日静默重逢。
                    </p>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {renderArchiveImportControls('导入 X 档案')}
                      <button
                        type="button"
                        className="xh-recall-btn"
                        onClick={() => {
                          setSubView('month');
                          void loadMonthSection(
                            activePartition,
                            summaryReply.localDate.slice(0, 7),
                            'replace',
                            null,
                          );
                        }}
                      >
                        查看当月时间轴
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="xh-recall-empty">
                    <p className="xh-recall-empty-title">往年今日暂无可回顾的记录</p>
                    <p className="xh-recall-empty-desc">
                      仅展示本机收录的本人发帖，手机发帖可能有缺口。你可以返回当月时间轴浏览其他日期。
                    </p>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="xh-recall-btn"
                        onClick={() => {
                          setSubView('month');
                          const targetMonth = (
                            summaryReply?.localDate ?? getLocalCivilDateAndZone().localDate
                          ).slice(0, 7);
                          void loadMonthSection(activePartition, targetMonth, 'replace', null);
                        }}
                      >
                        返回当月
                      </button>
                      {activePartition.canManage && (
                        <button
                          type="button"
                          data-testid="recall-hidden"
                          className="xh-recall-btn"
                          onClick={e => {
                            subViewTriggerRef.current = e.currentTarget;
                            setUndoToast(null);
                            setSubView('hidden');
                            void loadHiddenOverview(activePartition);
                          }}
                        >
                          管理隐藏内容
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}

            {/* =============================================================
                SUBVIEW B: Month Timeline Bidirectional View (`month`)
                ============================================================= */}
            {subView === 'month' && !viewError && (
              <>
                {summaryReply?.enabled && summaryReply.dismissed ? (
                  <div className="xh-recall-banner">
                    <span>今天已收起</span>
                    {activePartition.canManage && (
                      <button
                        type="button"
                        className="xh-recall-btn"
                        onClick={async () => {
                          const targetPartition = activePartition;
                          const activeSession = sessionRef.current;
                          const ok = await runUpdateMutation('restoreToday');
                          if (ok && isLiveContextValid(activeSession, targetPartition, 'read')) {
                            setSubView('recall');
                            await loadRecallList(targetPartition, {
                              year: selectedYear,
                              append: false,
                            });
                          }
                        }}
                      >
                        重新查看
                      </button>
                    )}
                  </div>
                ) : summaryReply?.enabled && summaryReply.totalCount > 0 ? (
                  <button
                    type="button"
                    className="xh-recall-entry-strip"
                    onClick={() => {
                      if (returnAnchor) {
                        void handleReturnFromMonth();
                      } else {
                        setSubView('recall');
                        void loadRecallList(activePartition, {
                          year: selectedYear,
                          append: false,
                        });
                      }
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      {hasUnreadRecallDot && (
                        <span className="xh-recall-dot" aria-label="个人时间轴，今天有回顾" />
                      )}
                      <span>
                        那年今日 · {summaryReply.yearCount} 个年份，{summaryReply.totalCount} 条记录
                      </span>
                    </span>
                    <span aria-hidden="true">›</span>
                  </button>
                ) : null}

                <div className="xh-recall-panel">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div
                      style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
                    >
                      <label
                        htmlFor="xh-recall-month-input"
                        style={{ fontSize: 13, fontWeight: 550 }}
                      >
                        按月定位
                      </label>
                      <input
                        id="xh-recall-month-input"
                        aria-label="跳转年月"
                        type="month"
                        className="xh-recall-input"
                        value={monthJumpDraft}
                        onChange={e => setMonthJumpDraft(e.currentTarget.value)}
                      />
                      <button
                        type="button"
                        className="xh-recall-btn"
                        disabled={!isValidRecallYearMonth(monthJumpDraft)}
                        onClick={() =>
                          void loadMonthSection(activePartition, monthJumpDraft, 'replace', null)
                        }
                      >
                        跳转
                      </button>
                    </div>
                    <span className="xh-recall-date-meta">
                      仅展示本机收录的本人发帖，手机发帖可能有缺口
                    </span>
                  </div>
                </div>

                {prevMonthTarget && (
                  <button
                    type="button"
                    className="xh-recall-btn"
                    onClick={() =>
                      void loadMonthSection(activePartition, prevMonthTarget, 'prepend', undefined)
                    }
                  >
                    ↑ 加载上一月（{formatYearMonthLabel(prevMonthTarget)}）
                  </button>
                )}

                {loadingView && monthSections.length === 0 ? (
                  <div className="xh-recall-empty" role="status">
                    <p className="xh-recall-empty-title">正在读取当月发帖时间轴…</p>
                  </div>
                ) : (
                  <div className="xh-recall-timeline">
                    {monthSections.map(section => (
                      <section
                        key={section.month}
                        data-month-anchor={`month:${section.month}`}
                        className="xh-recall-year-group"
                        aria-label={formatYearMonthLabel(section.month)}
                      >
                        <div className="xh-recall-year-head">
                          <span className="xh-recall-year-node" aria-hidden="true" />
                          <h2 className="xh-recall-year-title">
                            {formatYearMonthLabel(section.month)}
                          </h2>
                          <span className="xh-recall-year-count">{section.items.length} 条</span>
                        </div>

                        {section.items.length === 0 ? (
                          <div className="xh-recall-empty">
                            <p className="xh-recall-empty-title">该月暂无本机收录的发帖记录</p>
                            <p className="xh-recall-empty-desc">
                              仅展示本机收录的本人发帖，手机发帖可能有缺口。
                            </p>
                          </div>
                        ) : (
                          section.items.map(item => {
                            const isTarget = highlightPostId === item.postId;
                            const safeXUrl = buildSafeXStatusUrl(item.authorHandle, item.postId);
                            return (
                              <article
                                key={item.postId}
                                data-month-anchor={`post:${item.postId}`}
                                data-post-id={item.postId}
                                aria-current={isTarget ? 'true' : undefined}
                                className="xh-recall-card"
                              >
                                <p className="xh-recall-post-text">{item.text}</p>
                                <div className="xh-recall-card-foot">
                                  <div className="xh-recall-card-meta">
                                    <span className="xh-recall-date-meta">
                                      {formatFullDateLabel(item.publishedDate)}
                                    </span>
                                    <span className="xh-recall-badge">
                                      {formatSourceBadge(item.source)}
                                    </span>
                                    {item.isExcerpt && (
                                      <span className="xh-recall-badge xh-recall-badge-warn">
                                        节选
                                      </span>
                                    )}
                                  </div>
                                  {safeXUrl && (
                                    <a
                                      className="xh-recall-btn xh-recall-btn-ghost"
                                      href={safeXUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                    >
                                      在 X 查看 ↗
                                    </a>
                                  )}
                                </div>
                              </article>
                            );
                          })
                        )}

                        {section.nextCursor && (
                          <div
                            style={{ display: 'flex', justifyContent: 'center', paddingTop: 4 }}
                          >
                            <button
                              type="button"
                              className="xh-recall-btn"
                              disabled={section.loadingMore}
                              onClick={() => void loadMoreMonthItems(section.month)}
                            >
                              {section.loadingMore ? '正在加载…' : '加载更多'}
                            </button>
                          </div>
                        )}
                      </section>
                    ))}
                  </div>
                )}

                {nextMonthTarget && (
                  <button
                    type="button"
                    className="xh-recall-btn"
                    onClick={() =>
                      void loadMonthSection(activePartition, nextMonthTarget, 'append', undefined)
                    }
                  >
                    ↓ 加载下一月（{formatYearMonthLabel(nextMonthTarget)}）
                  </button>
                )}
              </>
            )}

            {/* =============================================================
                SUBVIEW C: Recall Settings & Desensitized Local Notifications
                ============================================================= */}
            {subView === 'settings' && (
              <>
                <section className="xh-recall-panel" aria-label="回顾与时间轴开关">
                  <div className="xh-recall-setting-row">
                    <div>
                      <strong>显示那年今日</strong>
                      <p className="xh-recall-empty-desc">
                        关闭后工作台不再展示那年今日入口并同时停用提醒，不影响正常时间轴阅读。
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label="显示那年今日"
                      aria-checked={Boolean(summaryReply?.enabled)}
                      disabled={!activePartition.canManage}
                      className="xh-recall-switch"
                      onClick={async () => {
                        const targetPartition = activePartition;
                        const activeSession = sessionRef.current;
                        const nextAction = summaryReply?.enabled ? 'disable' : 'enable';
                        const ok = await runUpdateMutation(nextAction);
                        if (
                          ok &&
                          isLiveContextValid(activeSession, targetPartition, 'notify')
                        ) {
                          await loadPlanState(targetPartition);
                        }
                      }}
                    >
                      <span className="xh-recall-switch-thumb" />
                    </button>
                  </div>

                  <div className="xh-recall-setting-row">
                    <div>
                      <strong>个人时间轴</strong>
                      <p className="xh-recall-empty-desc">
                        控制当前账号本机时间轴与回顾总开关；关闭后同时停用本机通知。
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label="个人时间轴"
                      aria-checked={Boolean(summaryReply?.timelineEnabled)}
                      disabled={!activePartition.canManage}
                      className="xh-recall-switch"
                      onClick={async () => {
                        const targetPartition = activePartition;
                        const activeSession = sessionRef.current;
                        const nextAction = summaryReply?.timelineEnabled
                          ? 'disableTimeline'
                          : 'enableTimeline';
                        const ok = await runUpdateMutation(nextAction);
                        if (
                          ok &&
                          isLiveContextValid(activeSession, targetPartition, 'notify')
                        ) {
                          await loadPlanState(targetPartition);
                        }
                      }}
                    >
                      <span className="xh-recall-switch-thumb" />
                    </button>
                  </div>

                  <div className="xh-recall-setting-row">
                    <div>
                      <strong>网页被动收录本人新帖</strong>
                      <p className="xh-recall-empty-desc">关闭网页被动增量不影响已导入帖。</p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label="网页被动收录本人新帖"
                      aria-checked={Boolean(summaryReply?.passiveEnabled)}
                      disabled={!activePartition.canManage}
                      className="xh-recall-switch"
                      onClick={() =>
                        void runUpdateMutation(
                          summaryReply?.passiveEnabled ? 'disablePassive' : 'enablePassive',
                        )
                      }
                    >
                      <span className="xh-recall-switch-thumb" />
                    </button>
                  </div>

                  {activePartition.canManage && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                        paddingTop: 6,
                      }}
                    >
                      <button
                        type="button"
                        data-testid="recall-hidden"
                        className="xh-recall-btn"
                        onClick={e => {
                          subViewTriggerRef.current = e.currentTarget;
                          setUndoToast(null);
                          setSubView('hidden');
                          void loadHiddenOverview(activePartition);
                        }}
                      >
                        管理隐藏内容
                      </button>

                      {activePartition.canImport && (
                        <button
                          type="button"
                          className="xh-recall-btn xh-recall-btn-danger"
                          onClick={e => {
                            modalTriggerRef.current = e.currentTarget;
                            setConfirmDialog({ kind: 'clear_timeline' });
                          }}
                        >
                          清空个人时间轴
                        </button>
                      )}
                    </div>
                  )}
                </section>

                {/* Phase 5: Local Desensitized Notification Plan */}
                <section className="xh-recall-panel" aria-label="本机通知设置">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <strong>本机通知</strong>
                    <span className="xh-recall-badge">
                      投递端：{activePartition.mode === 'SHARED_SQLITE' ? '桌面端' : '此浏览器'}
                    </span>
                  </div>

                  {activePartition.mode === 'SHARED_SQLITE' && !activePartition.canNotify ? (
                    <div className="xh-recall-banner">
                      <span>在桌面端设置通知</span>
                    </div>
                  ) : !activePartition.canNotify ? (
                    <div className="xh-recall-banner">
                      <span>请在当前设备确认通知设置</span>
                    </div>
                  ) : (
                    <>
                      <p className="xh-recall-empty-desc">
                        有记录的日子，约在本地时间 {notifyTimeDraft} 提醒我。每天最多一次，通知不显示帖文。
                      </p>
                      <p className="xh-recall-empty-desc">
                        系统可能在锁屏或镜像设备上展示这条通用提醒。
                      </p>

                      {plan?.clockError && (
                        <div role="alert" className="xh-recall-banner xh-recall-banner-warn">
                          <span>系统日期有变，提醒已暂停</span>
                          <button
                            type="button"
                            className="xh-recall-btn"
                            onClick={e => {
                              modalTriggerRef.current = e.currentTarget;
                              setConfirmDialog({
                                kind: 'correct_clock',
                                planVersion: plan.version,
                              });
                            }}
                          >
                            校正提醒日期
                          </button>
                        </div>
                      )}

                      {deliveryUnconfirmed && (
                        <div role="status" className="xh-recall-banner xh-recall-banner-warn">
                          <span>今天的通知未能确认，可在这里查看</span>
                        </div>
                      )}

                      {notifyFeedback && (
                        <div role="status" className="xh-recall-banner">
                          <span>{notifyFeedback}</span>
                        </div>
                      )}

                      <div className="xh-recall-setting-row">
                        <div>
                          <strong>开启本机通知</strong>
                          <p className="xh-recall-empty-desc">
                            仅在选定账号有可回顾内容且今天尚未查看或收起时提醒。
                          </p>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-label="本机通知"
                          aria-checked={Boolean(plan?.enabled)}
                          disabled={
                            scheduleBusy ||
                            !summaryReply?.timelineEnabled ||
                            !summaryReply?.enabled
                          }
                          className="xh-recall-switch"
                          onClick={e => void handleToggleNotification(e.currentTarget)}
                        >
                          <span className="xh-recall-switch-thumb" />
                        </button>
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          flexWrap: 'wrap',
                        }}
                      >
                        <label htmlFor="xh-recall-notify-time" style={{ fontSize: 13 }}>
                          当地提醒时间
                        </label>
                        <input
                          id="xh-recall-notify-time"
                          aria-label="提醒时间"
                          type="time"
                          className="xh-recall-input"
                          value={notifyTimeDraft}
                          onChange={e => setNotifyTimeDraft(e.currentTarget.value)}
                        />
                        {plan?.enabled && notifyTimeDraft !== plan.time && (
                          <button
                            type="button"
                            className="xh-recall-btn"
                            disabled={scheduleBusy || !isValidRecallNotifyTime(notifyTimeDraft)}
                            onClick={() =>
                              void executeSchedule({ enabled: true, time: notifyTimeDraft })
                            }
                          >
                            保存时间
                          </button>
                        )}
                        <button
                          type="button"
                          className="xh-recall-btn xh-recall-btn-ghost"
                          aria-expanded={notifyPreviewOpen}
                          onClick={() => setNotifyPreviewOpen(v => !v)}
                        >
                          {notifyPreviewOpen ? '收起预览' : '预览通知'}
                        </button>
                      </div>

                      {notifyPreviewOpen && (
                        <div className="xh-recall-card" aria-label="本机通知脱敏预览">
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                            }}
                          >
                            <span className="xh-recall-badge xh-recall-badge-accent">
                              仅预览，不会发送
                            </span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                            <span
                              aria-hidden="true"
                              style={{
                                width: 32,
                                height: 32,
                                borderRadius: 8,
                                background: 'var(--xh-accent-surface)',
                                color: 'var(--xh-accent)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontWeight: 700,
                                flex: 'none',
                              }}
                            >
                              X
                            </span>
                            <div>
                              <strong style={{ display: 'block', fontSize: 13.5 }}>
                                {REDACTED_NOTIFICATION_TITLE}
                              </strong>
                              <p className="xh-recall-empty-desc" style={{ marginTop: 2 }}>
                                {REDACTED_NOTIFICATION_BODY}
                              </p>
                            </div>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </section>
              </>
            )}

            {/* =============================================================
                SUBVIEW D: Manage Hidden Content (`hidden`, `canManage` only)
                ============================================================= */}
            {subView === 'hidden' && !viewError && activePartition.canManage && (
              <section className="xh-recall-panel" aria-label="已隐藏的帖子与跳过日期">
                <div>
                  <h2 className="xh-recall-empty-title">管理隐藏内容</h2>
                  <p className="xh-recall-empty-desc" style={{ marginTop: 4 }}>
                    默认仅展示存在隐藏项的月日与数量，点击「展开详情」后才读取该日隐藏的具体帖子。
                  </p>
                </div>

                {hiddenLoading ? (
                  <p className="xh-recall-empty-desc" role="status">
                    正在读取隐藏记录摘要…
                  </p>
                ) : hiddenDates.length === 0 ? (
                  <p className="xh-recall-empty-desc">当前没有已隐藏的帖子或跳过的日期。</p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {hiddenDates.map(entry => {
                      const dayState = expandedHiddenDays[entry.monthDay];
                      const isDayExpanded = Boolean(dayState);
                      return (
                        <div key={entry.monthDay} className="xh-recall-card">
                          <div className="xh-recall-card-foot">
                            <div className="xh-recall-card-meta">
                              <strong>{formatMonthDayLabel(entry.monthDay)}</strong>
                              {entry.count > 0 && (
                                <span className="xh-recall-badge">{entry.count} 条已隐藏</span>
                              )}
                              {entry.muted && (
                                <span className="xh-recall-badge xh-recall-badge-warn">
                                  每年跳过
                                </span>
                              )}
                            </div>

                            <div className="xh-recall-card-actions">
                              {entry.muted && (
                                <button
                                  type="button"
                                  data-testid="recall-restore"
                                  className="xh-recall-btn"
                                  onClick={async () => {
                                    const targetPartition = activePartition;
                                    const activeSession = sessionRef.current;
                                    const ok = await runUpdateMutation('unmuteDate', {
                                      monthDay: entry.monthDay,
                                    });
                                    if (
                                      ok &&
                                      isLiveContextValid(
                                        activeSession,
                                        targetPartition,
                                        'manage',
                                      )
                                    ) {
                                      await loadHiddenOverview(targetPartition);
                                    }
                                  }}
                                >
                                  取消每年跳过
                                </button>
                              )}
                              {entry.count > 0 && (
                                <button
                                  type="button"
                                  className="xh-recall-btn xh-recall-btn-ghost"
                                  aria-expanded={isDayExpanded}
                                  onClick={() => void handleToggleHiddenDayDetail(entry.monthDay)}
                                >
                                  {isDayExpanded ? '收起详情' : '展开详情'}
                                </button>
                              )}
                            </div>
                          </div>

                          {isDayExpanded && dayState && (
                            <div
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 8,
                                paddingTop: 8,
                                borderTop: '1px solid var(--xh-border-subtle)',
                              }}
                            >
                              {dayState.items.map(post => (
                                <div key={post.postId} className="xh-recall-banner">
                                  <div
                                    style={{
                                      display: 'flex',
                                      flexDirection: 'column',
                                      gap: 3,
                                      minWidth: 0,
                                    }}
                                  >
                                    <span className="xh-recall-date-meta">
                                      {formatFullDateLabel(post.publishedDate)} ·{' '}
                                      {formatSourceBadge(post.source)}
                                    </span>
                                    <p className="xh-recall-post-text is-clamped">{post.text}</p>
                                  </div>
                                  <button
                                    type="button"
                                    data-testid="recall-restore"
                                    className="xh-recall-btn"
                                    onClick={() => void handleRestorePost(post.postId, true)}
                                  >
                                    恢复显示
                                  </button>
                                </div>
                              ))}

                              {dayState.nextCursor && (
                                <div
                                  style={{
                                    display: 'flex',
                                    justifyContent: 'center',
                                    paddingTop: 4,
                                  }}
                                >
                                  <button
                                    type="button"
                                    className="xh-recall-btn"
                                    disabled={dayState.loadingMore}
                                    onClick={() => void loadMoreHiddenDayItems(entry.monthDay)}
                                  >
                                    {dayState.loadingMore ? '正在加载…' : '加载更多'}
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}
          </section>
        </div>
      </div>

      {/* Modal Confirmation Dialog (`role="dialog" aria-modal="true"`) */}
      {confirmDialog && (
        <div className="xh-recall-modal-backdrop">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={dialogTitleId}
            aria-describedby={dialogDescId}
            className="xh-recall-modal"
          >
            {confirmDialog.kind === 'mute_date' && (
              <>
                <h2 id={dialogTitleId} className="xh-recall-modal-title">
                  每年都跳过 {confirmDialog.monthDayLabel}？
                </h2>
                <p id={dialogDescId} className="xh-recall-modal-body">
                  确认后将跳过所有年份在 {confirmDialog.monthDayLabel}{' '}
                  的那年今日回顾；原帖在个人时间轴中仍完整保留，之后也可在「管理隐藏内容」中恢复。
                </p>
                <div className="xh-recall-modal-actions">
                  <button
                    type="button"
                    className="xh-recall-btn"
                    onClick={() => {
                      setConfirmDialog(null);
                      const trigger = modalTriggerRef.current;
                      modalTriggerRef.current = null;
                      requestAnimationFrame(() => trigger?.focus());
                    }}
                  >
                    取消
                  </button>
                  <button
                    ref={modalConfirmBtnRef}
                    type="button"
                    className="xh-recall-btn xh-recall-btn-primary"
                    onClick={async () => {
                      const targetPartition = activePartition;
                      const activeSession = sessionRef.current;
                      const md = confirmDialog.monthDay;
                      setConfirmDialog(null);
                      modalTriggerRef.current = null;
                      const ok = await runUpdateMutation('muteDate', { monthDay: md });
                      if (ok && isLiveContextValid(activeSession, targetPartition, 'read')) {
                        await loadRecallList(targetPartition, {
                          year: selectedYear,
                          append: false,
                        });
                      }
                    }}
                  >
                    确认跳过该日期
                  </button>
                </div>
              </>
            )}

            {confirmDialog.kind === 'switch_notify_partition' && (
              <>
                <h2 id={dialogTitleId} className="xh-recall-modal-title">
                  改为提醒当前账号？原账号仍可手动回顾。
                </h2>
                <p id={dialogDescId} className="xh-recall-modal-body">
                  每个投递端同一时间仅为一个本机账号发送那年今日提醒。切换后，原账号将停止自动提醒，仍可在工作台手动查看。
                </p>
                <div className="xh-recall-modal-actions">
                  <button
                    type="button"
                    className="xh-recall-btn"
                    onClick={() => {
                      setConfirmDialog(null);
                      const trigger = modalTriggerRef.current;
                      modalTriggerRef.current = null;
                      requestAnimationFrame(() => trigger?.focus());
                    }}
                  >
                    取消
                  </button>
                  <button
                    ref={modalConfirmBtnRef}
                    type="button"
                    className="xh-recall-btn xh-recall-btn-primary"
                    onClick={async () => {
                      const { time } = confirmDialog;
                      setConfirmDialog(null);
                      modalTriggerRef.current = null;
                      await executeSchedule({ enabled: true, time, confirmSwitch: true });
                    }}
                  >
                    确认切换提醒账号
                  </button>
                </div>
              </>
            )}

            {confirmDialog.kind === 'correct_clock' && (
              <>
                <h2 id={dialogTitleId} className="xh-recall-modal-title">
                  校正提醒日期
                </h2>
                <p id={dialogDescId} className="xh-recall-modal-body">
                  按今天校正，最早明天恢复。今天不会再提醒。
                </p>
                <div className="xh-recall-modal-actions">
                  <button
                    type="button"
                    className="xh-recall-btn"
                    onClick={() => {
                      setConfirmDialog(null);
                      const trigger = modalTriggerRef.current;
                      modalTriggerRef.current = null;
                      requestAnimationFrame(() => trigger?.focus());
                    }}
                  >
                    取消
                  </button>
                  <button
                    ref={modalConfirmBtnRef}
                    type="button"
                    className="xh-recall-btn xh-recall-btn-primary"
                    onClick={async () => {
                      setConfirmDialog(null);
                      modalTriggerRef.current = null;
                      await executeSchedule({ correctClock: true });
                    }}
                  >
                    确认按今天校正
                  </button>
                </div>
              </>
            )}

            {confirmDialog.kind === 'clear_timeline' && (
              <>
                <h2 id={dialogTitleId} className="xh-recall-modal-title">
                  确认清空 @{activePartition.displayHandle} 的个人时间轴？
                </h2>
                <p id={dialogDescId} className="xh-recall-modal-body">
                  将清除当前账号本机保存的个人发帖时间轴、那年今日偏好与隐藏设置，并停止本账号提醒（不影响收藏与浏览足迹）。
                </p>
                <div className="xh-recall-modal-actions">
                  <button
                    type="button"
                    className="xh-recall-btn"
                    onClick={() => {
                      setConfirmDialog(null);
                      const trigger = modalTriggerRef.current;
                      modalTriggerRef.current = null;
                      requestAnimationFrame(() => trigger?.focus());
                    }}
                  >
                    取消
                  </button>
                  <button
                    ref={modalConfirmBtnRef}
                    type="button"
                    className="xh-recall-btn xh-recall-btn-danger"
                    onClick={async () => {
                      const targetPartition = activePartition;
                      const activeSession = sessionRef.current;
                      setConfirmDialog(null);
                      modalTriggerRef.current = null;
                      const ok = await runUpdateMutation('clear');
                      if (ok && isLiveContextValid(activeSession, targetPartition, 'read')) {
                        setSubView('recall');
                        await loadRecallList(targetPartition, { year: null, append: false });
                      }
                    }}
                  >
                    确认清空
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
