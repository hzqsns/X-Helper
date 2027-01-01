import {
  RECALL_OPS,
  cloneRecallState,
  isRecallDeliveryOp,
  isRecallRequest,
  isValidPartitionId,
  isValidPostId,
  isValidRecallAccountId,
  isValidRecallMonthDay,
  isValidRecallMutationId,
  isValidRecallState,
  isValidRecallYearMonth,
  type AuthorityLedgerRecord,
  type RecallContext,
  type RecallHostState,
  type RecallOp,
  type RecallPartition,
  type RecallReply,
  type RecallRequest,
  type StoredTimelineRecord,
} from '@xh/contracts';
import {
  parseGregorianDate,
  resolveRecallLocalDate,
  runRecallCommand,
} from '@xh/domain/timeline';
import {
  RECALL_HOST_SINGLETON_KEY,
  RECALL_HOST_STORE,
  TIMELINE_MDY_INDEX,
  TIMELINE_MONTH_INDEX,
  fromIndexedTimelineRow,
  hasCorruptRecallField,
  isStrictValidRecallHostState,
  notifyLocalIdbChanged,
  toIndexedTimelineRow,
  type IndexedTimelineRow,
} from './idb-backend';
import type { ExtensionDbBackend } from './repositories';

export type IndexedDbBackend = ExtensionDbBackend;

const READONLY_RECALL_OPS: ReadonlySet<RecallOp> = new Set<RecallOp>([
  'summary',
  'list',
  'hidden',
  'detail',
  'month',
  'plan',
]);

interface CivilTodayInfo {
  readonly isoDate: string;
  readonly year: number;
  readonly monthDay: string;
  readonly yearMonth: string;
}

type InspectedHostRow =
  | { readonly status: 'empty' }
  | { readonly status: 'valid'; readonly host: RecallHostState }
  | { readonly status: 'corrupt' };

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isKnownRecallOp(value: unknown): value is RecallOp {
  return typeof value === 'string' && (RECALL_OPS as readonly string[]).includes(value);
}

function isValidRecallContext(ctx: unknown): ctx is RecallContext {
  return (
    isObjectRecord(ctx) &&
    typeof ctx.nowMs === 'number' &&
    Number.isFinite(ctx.nowMs) &&
    typeof ctx.timeZone === 'string' &&
    ctx.timeZone.trim().length > 0 &&
    typeof ctx.canManage === 'boolean' &&
    typeof ctx.canImport === 'boolean' &&
    typeof ctx.canNotify === 'boolean' &&
    (ctx.permissionGranted === undefined || typeof ctx.permissionGranted === 'boolean') &&
    typeof ctx.actorId === 'string' &&
    ctx.actorId.trim().length > 0 &&
    typeof ctx.authRev === 'number' &&
    Number.isSafeInteger(ctx.authRev) &&
    ctx.authRev >= 0 &&
    (ctx.token === undefined ||
      (typeof ctx.token === 'string' && ctx.token.length > 0 && ctx.token.length <= 256))
  );
}

function inspectRawHostValue(raw: unknown): InspectedHostRow {
  if (raw === undefined) return { status: 'empty' };
  if (isStrictValidRecallHostState(raw)) return { status: 'valid', host: raw };
  return { status: 'corrupt' };
}

function resolveTodayInfo(nowMs: number, timeZone: string): CivilTodayInfo | null {
  const localDate = resolveRecallLocalDate(nowMs, timeZone);
  if (!localDate) return null;
  const parsed = parseGregorianDate(localDate);
  if (!parsed) return null;
  return {
    isoDate: parsed.isoDate,
    year: parsed.year,
    monthDay: parsed.monthDay,
    yearMonth: parsed.publishedMonth,
  };
}

function hasRenderableContent(post: StoredTimelineRecord): boolean {
  return (
    post.text.trim().length > 0 ||
    post.externalLinks.length > 0 ||
    Boolean(post.codeSnippet?.trim())
  );
}

function isStandaloneConfirmedSelfPost(
  post: StoredTimelineRecord,
  expectedOwnerId: string | null,
): boolean {
  if (expectedOwnerId === null || !post.authorAccountId || post.authorAccountId !== expectedOwnerId) {
    return false;
  }
  if (post.source !== 'official_archive' && post.source !== 'web_passive') return false;
  if (post.isRepost === true) return false;
  if (post.isReply === true || post.inReplyToPostId || post.inReplyToAccountId) return false;
  if (parseGregorianDate(post.publishedDate) === null) return false;
  return hasRenderableContent(post);
}

function isLedgerRecord(value: unknown): value is AuthorityLedgerRecord {
  return (
    isObjectRecord(value) &&
    isValidPartitionId(value.partitionId) &&
    (value.mode === 'EXT_IDB' || value.mode === 'SHARED_SQLITE') &&
    typeof value.authorityEpoch === 'number' &&
    Number.isSafeInteger(value.authorityEpoch) &&
    typeof value.migrationPhase === 'string'
  );
}

function isTimelineCandidateObject(value: unknown): value is IndexedTimelineRow {
  return (
    isObjectRecord(value) &&
    isValidPartitionId(value.partitionId) &&
    isValidPostId(value.postId) &&
    typeof value.publishedDate === 'string' &&
    typeof value.text === 'string'
  );
}

function mapStorageExceptionToReply(error: unknown): RecallReply {
  if (error instanceof Error && error.message.startsWith('IDB_')) {
    return { ok: false, error: error.message, code: error.message };
  }
  return {
    ok: false,
    error: error instanceof Error && error.message ? error.message : 'IDB_ABORTED',
  };
}

function hasOtherActiveExtPartitionWithOwner(
  allLedgers: Iterable<unknown>,
  currentPartitionId: string,
  ownerAccountId: string,
): boolean {
  for (const item of allLedgers) {
    if (!isLedgerRecord(item)) continue;
    if (item.partitionId === currentPartitionId || item.mode !== 'EXT_IDB') continue;
    if (item.stableAccountId === ownerAccountId) return true;
    if (isValidRecallState(item.recall) && item.recall.ownerAccountId === ownerAccountId) {
      return true;
    }
  }
  return false;
}

function checkOperationContextPermission(
  request: RecallRequest,
  context: RecallContext,
): RecallReply | null {
  if (request.op === 'hidden') {
    if (!context.canManage) {
      return { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
    }
  } else if (request.op === 'update') {
    if (!context.canManage || (request.action === 'clear' && !context.canImport)) {
      return { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
    }
  } else if (request.op === 'import') {
    if (!context.canImport) {
      return { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
    }
  } else if (isRecallDeliveryOp(request.op)) {
    if (!context.canNotify) {
      return request.op === 'click'
        ? { ok: false, error: '请重新选择有权查看的本机账号', code: 'FORBIDDEN' }
        : { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
    }
  }
  return null;
}

function checkLedgerGateForRecall(
  ledger: AuthorityLedgerRecord | undefined,
  request: RecallRequest,
): RecallReply | null {
  if (!ledger) {
    return request.op === 'click'
      ? { ok: false, error: '这条提醒已过期', code: 'INVALID_PARTITION' }
      : { ok: false, error: 'INVALID_PARTITION', code: 'INVALID_PARTITION' };
  }
  // Corrupt or incompatible non-empty `ledger.recall` or malformed `stableAccountId` MUST fail closed immediately
  // before any mode/read/delivery/write path could default to enabled or expose hidden posts.
  if (
    hasCorruptRecallField(ledger) ||
    (ledger.stableAccountId !== null &&
      ledger.stableAccountId !== undefined &&
      !isValidRecallAccountId(ledger.stableAccountId))
  ) {
    return { ok: false, error: 'CORRUPT_RECALL_STATE', code: 'CORRUPT_RECALL_STATE' };
  }
  if (ledger.mode !== 'EXT_IDB') {
    return { ok: false, error: 'FROZEN_SEALED_BACKUP', code: 'FROZEN_SEALED_BACKUP' };
  }
  if (ledger.migrationPhase !== 'IDLE') {
    return { ok: false, error: 'MIGRATION_FROZEN', code: 'MIGRATION_FROZEN' };
  }
  if (request.op !== 'click' && request.authorityEpoch !== ledger.authorityEpoch) {
    return { ok: false, error: 'EPOCH_MISMATCH', code: 'EPOCH_MISMATCH' };
  }
  return null;
}

async function runNativeIdbRecall(
  openDb: () => Promise<IDBDatabase>,
  request: RecallRequest,
  context: RecallContext,
  todayInfo: CivilTodayInfo,
): Promise<RecallReply> {
  const mode: IDBTransactionMode = READONLY_RECALL_OPS.has(request.op) ? 'readonly' : 'readwrite';
  const db = await openDb();

  try {
    return await new Promise<RecallReply>((resolve, reject) => {
      const tx = db.transaction(
        ['ledgers', 'timelines', 'appliedMutations', RECALL_HOST_STORE],
        mode,
      );
      const ledgersStore = tx.objectStore('ledgers');
      const timelinesStore = tx.objectStore('timelines');
      const appliedMutationsStore = tx.objectStore('appliedMutations');
      const recallHostStore = tx.objectStore(RECALL_HOST_STORE);
      const mdyIndex = timelinesStore.index(TIMELINE_MDY_INDEX);
      const monthIndex = timelinesStore.index(TIMELINE_MONTH_INDEX);

      let replyOutcome: RecallReply = { ok: false, error: 'IDB_ABORTED' };
      let didMutate = false;

      tx.oncomplete = () => {
        if (didMutate) {
          notifyLocalIdbChanged();
        }
        resolve(replyOutcome);
      };
      tx.onabort = () => {
        reject(tx.error ?? new Error('IDB_ABORTED'));
      };

      const failAndAbort = (err: unknown) => {
        try {
          tx.abort();
        } catch {
          /* transaction may already be aborting */
        }
        reject(err instanceof Error ? err : new Error('IDB_ABORTED'));
      };

      const executeWithCandidatePosts = (
        targetPartitionId: string,
        effectiveRequest: RecallRequest,
        ledger: AuthorityLedgerRecord,
        allLedgers: readonly unknown[],
        inspectedHost: InspectedHostRow,
        hasBookmarkMutationConflict: boolean,
        postsById: Map<string, StoredTimelineRecord>,
      ) => {
        try {
          for (const candidate of postsById.values()) {
            if (
              candidate.authorAccountId !== undefined &&
              candidate.authorAccountId !== null &&
              !isValidRecallAccountId(candidate.authorAccountId)
            ) {
              replyOutcome = {
                ok: false,
                error: 'CORRUPT_RECALL_STATE',
                code: 'CORRUPT_RECALL_STATE',
              };
              return;
            }
          }

          const host = inspectedHost.status === 'valid' ? inspectedHost.host : undefined;
          const usedMutationIds =
            hasBookmarkMutationConflict && effectiveRequest.mutationId
              ? new Set<string>([effectiveRequest.mutationId])
              : undefined;
          const cmdResult = runRecallCommand({
            request: effectiveRequest,
            ledger,
            posts: [...postsById.values()],
            host,
            context,
            ...(usedMutationIds ? { usedMutationIds } : {}),
          });

          if (
            cmdResult.reply.ok &&
            cmdResult.state?.ownerAccountId &&
            hasOtherActiveExtPartitionWithOwner(
              allLedgers,
              targetPartitionId,
              cmdResult.state.ownerAccountId,
            )
          ) {
            replyOutcome = { ok: false, error: 'ACCOUNT_MISMATCH', code: 'ACCOUNT_MISMATCH' };
            return;
          }

          replyOutcome = cmdResult.reply;

          const shouldWriteHost =
            cmdResult.host !== undefined && inspectedHost.status !== 'corrupt';
          const wantsWrite =
            cmdResult.clear === true ||
            (cmdResult.upserts !== undefined && cmdResult.upserts.length > 0) ||
            cmdResult.state !== undefined ||
            shouldWriteHost;

          if (!wantsWrite) return;
          if (mode !== 'readwrite') {
            throw new Error('IDB_READONLY_MUTATION');
          }

          if (cmdResult.clear === true) {
            timelinesStore.delete(
              IDBKeyRange.bound(`${targetPartitionId}:`, `${targetPartitionId}:\uffff`),
            );
            didMutate = true;
          }
          if (cmdResult.upserts && cmdResult.upserts.length > 0) {
            for (const item of cmdResult.upserts) {
              const normalizedItem: StoredTimelineRecord = {
                ...item,
                partitionId: targetPartitionId,
              };
              timelinesStore.put(
                toIndexedTimelineRow(normalizedItem),
                `${targetPartitionId}:${normalizedItem.postId}`,
              );
            }
            didMutate = true;
          }
          if (cmdResult.state !== undefined) {
            const nextLedger: AuthorityLedgerRecord = {
              ...ledger,
              recall: cloneRecallState(cmdResult.state),
              updatedAtMs: context.nowMs,
            };
            ledgersStore.put(nextLedger, targetPartitionId);
            didMutate = true;
          }
          // Never overwrite a corrupted `recallHost` row during non-delivery mutations!
          if (shouldWriteHost && cmdResult.host !== undefined) {
            recallHostStore.put(cmdResult.host, RECALL_HOST_SINGLETON_KEY);
            didMutate = true;
          }
        } catch (err) {
          failAndAbort(err);
        }
      };

      const startHistoryProbeIfNeeded = (
        targetPartitionId: string,
        effectiveRequest: RecallRequest,
        ledger: AuthorityLedgerRecord,
        allLedgers: readonly unknown[],
        inspectedHost: InspectedHostRow,
        hasBookmarkMutationConflict: boolean,
        postsById: Map<string, StoredTimelineRecord>,
        checkedMissingIds: Set<string>,
      ) => {
        const expectedOwnerId =
          ledger.recall?.ownerAccountId ??
          ledger.stableAccountId ??
          effectiveRequest.ownerAccountId ??
          null;
        let alreadyHasQualifiedSelfPost = false;
        for (const p of postsById.values()) {
          if (isStandaloneConfirmedSelfPost(p, expectedOwnerId)) {
            alreadyHasQualifiedSelfPost = true;
            break;
          }
        }

        const resolveRemainingParentsThenExecute = (depth = 0) => {
          const missingParentIds: string[] = [];
          if (depth < 32) {
            for (const p of postsById.values()) {
              const parentId = p.inReplyToPostId;
              if (
                typeof parentId === 'string' &&
                isValidPostId(parentId) &&
                !postsById.has(parentId) &&
                !checkedMissingIds.has(parentId)
              ) {
                checkedMissingIds.add(parentId);
                missingParentIds.push(parentId);
              }
            }
          }
          if (missingParentIds.length === 0) {
            executeWithCandidatePosts(
              targetPartitionId,
              effectiveRequest,
              ledger,
              allLedgers,
              inspectedHost,
              hasBookmarkMutationConflict,
              postsById,
            );
            return;
          }
          let pendingParents = missingParentIds.length;
          for (const parentId of missingParentIds) {
            const parentReq = timelinesStore.get(`${targetPartitionId}:${parentId}`);
            parentReq.onsuccess = () => {
              try {
                const rawParent: unknown = parentReq.result;
                if (isTimelineCandidateObject(rawParent) && rawParent.partitionId === targetPartitionId) {
                  postsById.set(rawParent.postId, fromIndexedTimelineRow(rawParent));
                }
                if (--pendingParents === 0) {
                  resolveRemainingParentsThenExecute(depth + 1);
                }
              } catch (err) {
                failAndAbort(err);
              }
            };
            parentReq.onerror = () => failAndAbort(parentReq.error);
          }
        };

        if (alreadyHasQualifiedSelfPost || expectedOwnerId === null) {
          resolveRemainingParentsThenExecute();
          return;
        }

        let scannedCandidates = 0;
        const probeReq = timelinesStore.openCursor(
          IDBKeyRange.bound(`${targetPartitionId}:`, `${targetPartitionId}:\uffff`),
        );
        probeReq.onsuccess = () => {
          try {
            const cursor = probeReq.result;
            if (!cursor) {
              resolveRemainingParentsThenExecute();
              return;
            }
            const rawVal: unknown = cursor.value;
            if (isTimelineCandidateObject(rawVal) && rawVal.partitionId === targetPartitionId) {
              const clean = fromIndexedTimelineRow(rawVal);
              postsById.set(clean.postId, clean);
              scannedCandidates += 1;
              if (
                isStandaloneConfirmedSelfPost(clean, expectedOwnerId) ||
                scannedCandidates >= 32
              ) {
                resolveRemainingParentsThenExecute();
                return;
              }
            }
            cursor.continue();
          } catch (err) {
            failAndAbort(err);
          }
        };
        probeReq.onerror = () => failAndAbort(probeReq.error);
      };

      const scheduleMonthAndNeighborReads = (
        targetPartitionId: string,
        resolvedTargetMonth: string,
        expectedOwnerId: string | null,
        postsById: Map<string, StoredTimelineRecord>,
        onDone: () => void,
      ) => {
        let pendingMonthOps = 3;
        const finishMonthOp = () => {
          if (--pendingMonthOps === 0) onDone();
        };

        const reqYm = monthIndex.getAll(IDBKeyRange.only([targetPartitionId, resolvedTargetMonth]));
        reqYm.onsuccess = () => {
          try {
            const list: unknown = reqYm.result;
            if (Array.isArray(list)) {
              for (const raw of list) {
                if (isTimelineCandidateObject(raw) && raw.partitionId === targetPartitionId) {
                  postsById.set(raw.postId, fromIndexedTimelineRow(raw));
                }
              }
            }
            finishMonthOp();
          } catch (err) {
            failAndAbort(err);
          }
        };
        reqYm.onerror = () => failAndAbort(reqYm.error);

        let prevTargetMonth: string | null = null;
        let prevQualified = false;
        const prevCursorReq = monthIndex.openCursor(
          IDBKeyRange.bound([targetPartitionId, ''], [targetPartitionId, resolvedTargetMonth], false, true),
          'prev',
        );
        prevCursorReq.onsuccess = () => {
          try {
            const cursor = prevCursorReq.result;
            if (!cursor) {
              finishMonthOp();
              return;
            }
            const rawVal: unknown = cursor.value;
            if (isTimelineCandidateObject(rawVal) && rawVal.partitionId === targetPartitionId) {
              const clean = fromIndexedTimelineRow(rawVal);
              if (prevTargetMonth !== null && clean.publishedMonth !== prevTargetMonth && prevQualified) {
                finishMonthOp();
                return;
              }
              prevTargetMonth = clean.publishedMonth;
              postsById.set(clean.postId, clean);
              if (
                expectedOwnerId === null ||
                isStandaloneConfirmedSelfPost(clean, expectedOwnerId)
              ) {
                prevQualified = true;
                finishMonthOp();
                return;
              }
            }
            cursor.continue();
          } catch (err) {
            failAndAbort(err);
          }
        };
        prevCursorReq.onerror = () => failAndAbort(prevCursorReq.error);

        let nextTargetMonth: string | null = null;
        let nextQualified = false;
        const nextCursorReq = monthIndex.openCursor(
          IDBKeyRange.bound([targetPartitionId, resolvedTargetMonth], [targetPartitionId, '\uffff'], true, false),
          'next',
        );
        nextCursorReq.onsuccess = () => {
          try {
            const cursor = nextCursorReq.result;
            if (!cursor) {
              finishMonthOp();
              return;
            }
            const rawVal: unknown = cursor.value;
            if (isTimelineCandidateObject(rawVal) && rawVal.partitionId === targetPartitionId) {
              const clean = fromIndexedTimelineRow(rawVal);
              if (nextTargetMonth !== null && clean.publishedMonth !== nextTargetMonth && nextQualified) {
                finishMonthOp();
                return;
              }
              nextTargetMonth = clean.publishedMonth;
              postsById.set(clean.postId, clean);
              if (
                expectedOwnerId === null ||
                isStandaloneConfirmedSelfPost(clean, expectedOwnerId)
              ) {
                nextQualified = true;
                finishMonthOp();
                return;
              }
            }
            cursor.continue();
          } catch (err) {
            failAndAbort(err);
          }
        };
        nextCursorReq.onerror = () => failAndAbort(nextCursorReq.error);
      };

      const loadIndexedCandidatesForPartition = (
        targetPartitionId: string,
        effectiveRequest: RecallRequest,
        ledger: AuthorityLedgerRecord | undefined,
        allLedgers: readonly unknown[],
        inspectedHost: InspectedHostRow,
        hasBookmarkMutationConflict: boolean,
      ) => {
        if (!isRecallRequest(effectiveRequest)) {
          replyOutcome = { ok: false, error: 'INVALID_INPUT', code: 'INVALID_INPUT' };
          return;
        }
        const gateFailure = checkLedgerGateForRecall(ledger, effectiveRequest);
        if (gateFailure !== null) {
          replyOutcome = gateFailure;
          return;
        }
        const validLedger = ledger!;

        // Check operation-level permissions BEFORE reading any timeline posts from IDB!
        const permFailure = checkOperationContextPermission(effectiveRequest, context);
        if (permFailure !== null) {
          replyOutcome = permFailure;
          return;
        }

        if (
          hasBookmarkMutationConflict &&
          (effectiveRequest.op === 'update' || effectiveRequest.op === 'import')
        ) {
          replyOutcome = { ok: false, error: 'INVALID_INPUT', code: 'INVALID_INPUT' };
          return;
        }

        const postsById = new Map<string, StoredTimelineRecord>();
        const checkedMissingIds = new Set<string>();
        const monthDaysToQuery = new Set<string>();
        const pointPostIdsToQuery = new Set<string>();

        monthDaysToQuery.add(todayInfo.monthDay);
        if (typeof effectiveRequest.localDate === 'string') {
          const parsedReqDate = parseGregorianDate(effectiveRequest.localDate);
          if (parsedReqDate) monthDaysToQuery.add(parsedReqDate.monthDay);
        }

        if (effectiveRequest.op === 'detail' || effectiveRequest.op === 'update') {
          if (typeof effectiveRequest.postId === 'string' && isValidPostId(effectiveRequest.postId)) {
            pointPostIdsToQuery.add(effectiveRequest.postId);
          }
          if (
            typeof effectiveRequest.monthDay === 'string' &&
            isValidRecallMonthDay(effectiveRequest.monthDay)
          ) {
            monthDaysToQuery.add(effectiveRequest.monthDay);
          }
          for (const id of validLedger.recall?.hiddenPostIds ?? []) {
            if (isValidPostId(id)) pointPostIdsToQuery.add(id);
          }
        } else if (effectiveRequest.op === 'hidden') {
          for (const id of validLedger.recall?.hiddenPostIds ?? []) {
            if (isValidPostId(id)) pointPostIdsToQuery.add(id);
          }
          for (const md of validLedger.recall?.mutedMonthDays ?? []) {
            if (isValidRecallMonthDay(md)) monthDaysToQuery.add(md);
          }
          if (
            typeof effectiveRequest.monthDay === 'string' &&
            isValidRecallMonthDay(effectiveRequest.monthDay)
          ) {
            monthDaysToQuery.add(effectiveRequest.monthDay);
          }
          if (typeof effectiveRequest.postId === 'string' && isValidPostId(effectiveRequest.postId)) {
            pointPostIdsToQuery.add(effectiveRequest.postId);
          }
        } else if (effectiveRequest.op === 'import') {
          for (const incoming of effectiveRequest.posts ?? []) {
            if (incoming && isValidPostId(incoming.postId)) {
              pointPostIdsToQuery.add(incoming.postId);
              if (
                typeof incoming.inReplyToPostId === 'string' &&
                isValidPostId(incoming.inReplyToPostId)
              ) {
                pointPostIdsToQuery.add(incoming.inReplyToPostId);
              }
            }
          }
        }

        const recordCandidate = (raw: unknown) => {
          if (isTimelineCandidateObject(raw) && raw.partitionId === targetPartitionId) {
            postsById.set(raw.postId, fromIndexedTimelineRow(raw));
          }
        };

        let pendingReads = 0;
        const finishOneRead = () => {
          if (--pendingReads === 0) {
            startHistoryProbeIfNeeded(
              targetPartitionId,
              effectiveRequest,
              validLedger,
              allLedgers,
              inspectedHost,
              hasBookmarkMutationConflict,
              postsById,
              checkedMissingIds,
            );
          }
        };

        for (const md of monthDaysToQuery) {
          pendingReads += 1;
          const reqMdy = mdyIndex.getAll(
            IDBKeyRange.bound([targetPartitionId, md, 0], [targetPartitionId, md, 9999]),
          );
          reqMdy.onsuccess = () => {
            try {
              const list: unknown = reqMdy.result;
              if (Array.isArray(list)) {
                for (const item of list) recordCandidate(item);
              }
              finishOneRead();
            } catch (err) {
              failAndAbort(err);
            }
          };
          reqMdy.onerror = () => failAndAbort(reqMdy.error);
        }

        if (effectiveRequest.op === 'month') {
          const expectedOwnerId =
            validLedger.recall?.ownerAccountId ?? validLedger.stableAccountId ?? null;
          if (
            typeof effectiveRequest.month === 'string' &&
            isValidRecallYearMonth(effectiveRequest.month)
          ) {
            pendingReads += 1;
            scheduleMonthAndNeighborReads(
              targetPartitionId,
              effectiveRequest.month,
              expectedOwnerId,
              postsById,
              finishOneRead,
            );
          } else if (
            effectiveRequest.month === undefined &&
            typeof effectiveRequest.postId === 'string' &&
            isValidPostId(effectiveRequest.postId)
          ) {
            pendingReads += 1;
            const anchorReq = timelinesStore.get(`${targetPartitionId}:${effectiveRequest.postId}`);
            anchorReq.onsuccess = () => {
              try {
                const rawAnchor: unknown = anchorReq.result;
                let resolvedMonth = todayInfo.yearMonth;
                if (isTimelineCandidateObject(rawAnchor) && rawAnchor.partitionId === targetPartitionId) {
                  const cleanAnchor = fromIndexedTimelineRow(rawAnchor);
                  postsById.set(cleanAnchor.postId, cleanAnchor);
                  if (isValidRecallYearMonth(cleanAnchor.publishedMonth)) {
                    resolvedMonth = cleanAnchor.publishedMonth;
                  }
                } else {
                  checkedMissingIds.add(effectiveRequest.postId!);
                }
                scheduleMonthAndNeighborReads(
                  targetPartitionId,
                  resolvedMonth,
                  expectedOwnerId,
                  postsById,
                  finishOneRead,
                );
              } catch (err) {
                failAndAbort(err);
              }
            };
            anchorReq.onerror = () => failAndAbort(anchorReq.error);
          } else {
            pendingReads += 1;
            scheduleMonthAndNeighborReads(
              targetPartitionId,
              todayInfo.yearMonth,
              expectedOwnerId,
              postsById,
              finishOneRead,
            );
          }
        }

        for (const pid of pointPostIdsToQuery) {
          pendingReads += 1;
          const reqPoint = timelinesStore.get(`${targetPartitionId}:${pid}`);
          reqPoint.onsuccess = () => {
            try {
              const rawPoint: unknown = reqPoint.result;
              if (rawPoint === undefined) {
                checkedMissingIds.add(pid);
              } else {
                recordCandidate(rawPoint);
              }
              finishOneRead();
            } catch (err) {
              failAndAbort(err);
            }
          };
          reqPoint.onerror = () => failAndAbort(reqPoint.error);
        }

        if (pendingReads === 0) {
          startHistoryProbeIfNeeded(
            targetPartitionId,
            effectiveRequest,
            validLedger,
            allLedgers,
            inspectedHost,
            hasBookmarkMutationConflict,
            postsById,
            checkedMissingIds,
          );
        }
      };

      const hasDirectValidPartition = isValidPartitionId(request.partitionId);
      const hasMutationCheck =
        hasDirectValidPartition &&
        typeof request.mutationId === 'string' &&
        isValidRecallMutationId(request.mutationId);

      // Read host singleton, all partition ledgers (1-N lightweight rows), and optional bookmark mutation receipt.
      let pendingPhaseA = 2 + (hasMutationCheck ? 1 : 0);
      let inspectedHost: InspectedHostRow = { status: 'empty' };
      let allLedgers: unknown[] = [];
      let loadedLedger: AuthorityLedgerRecord | undefined;
      let hasBookmarkMutationConflict = false;

      const onPhaseADone = () => {
        if (--pendingPhaseA !== 0) return;
        try {
          // If partition `ledger.recall` itself is corrupt, fail closed with `CORRUPT_RECALL_STATE` first;
          // if `recallHost` (occupancy marker / schedule) is corrupt, fail closed on ALL delivery ops (`CORRUPT_RECALL_HOST`).
          if (hasDirectValidPartition && loadedLedger && hasCorruptRecallField(loadedLedger)) {
            replyOutcome = {
              ok: false,
              error: 'CORRUPT_RECALL_STATE',
              code: 'CORRUPT_RECALL_STATE',
            };
            return;
          }
          if (inspectedHost.status === 'corrupt' && isRecallDeliveryOp(request.op)) {
            replyOutcome = {
              ok: false,
              error: 'CORRUPT_RECALL_HOST',
              code: 'CORRUPT_RECALL_HOST',
            };
            return;
          }

          if (hasDirectValidPartition) {
            loadIndexedCandidatesForPartition(
              request.partitionId,
              request,
              loadedLedger,
              allLedgers,
              inspectedHost,
              hasBookmarkMutationConflict,
            );
            return;
          }

          const clickMapping =
            inspectedHost.status === 'valid' ? inspectedHost.host.clickToken : null;
          if (
            request.op === 'click' &&
            clickMapping &&
            typeof request.token === 'string' &&
            clickMapping.token === request.token &&
            isValidPartitionId(clickMapping.partitionId)
          ) {
            const targetId = clickMapping.partitionId;
            const foundRaw = allLedgers.find(
              item => isLedgerRecord(item) && item.partitionId === targetId,
            );
            const resolvedLedger = isLedgerRecord(foundRaw) ? foundRaw : undefined;
            if (!resolvedLedger) {
              replyOutcome = { ok: false, error: '这条提醒已过期', code: 'INVALID_PARTITION' };
              return;
            }
            const effectiveClickReq: RecallRequest = {
              ...request,
              partitionId: targetId,
              authorityEpoch:
                request.authorityEpoch > 0 ? request.authorityEpoch : resolvedLedger.authorityEpoch,
            };
            loadIndexedCandidatesForPartition(
              targetId,
              effectiveClickReq,
              resolvedLedger,
              allLedgers,
              inspectedHost,
              false,
            );
            return;
          }
          replyOutcome = { ok: false, error: '这条提醒已过期', code: 'EXPIRED_TOKEN' };
        } catch (err) {
          failAndAbort(err);
        }
      };

      const hostReq = recallHostStore.get(RECALL_HOST_SINGLETON_KEY);
      hostReq.onsuccess = () => {
        inspectedHost = inspectRawHostValue(hostReq.result);
        onPhaseADone();
      };
      hostReq.onerror = () => failAndAbort(hostReq.error);

      const ledgersReq = ledgersStore.getAll();
      ledgersReq.onsuccess = () => {
        const rawList: unknown = ledgersReq.result;
        allLedgers = Array.isArray(rawList) ? rawList : [];
        if (hasDirectValidPartition) {
          const matched = allLedgers.find(
            item => isLedgerRecord(item) && item.partitionId === request.partitionId,
          );
          loadedLedger = isLedgerRecord(matched) ? matched : undefined;
        }
        onPhaseADone();
      };
      ledgersReq.onerror = () => failAndAbort(ledgersReq.error);

      if (hasMutationCheck) {
        const mutReq = appliedMutationsStore.get(`${request.partitionId}:${request.mutationId}`);
        mutReq.onsuccess = () => {
          hasBookmarkMutationConflict = mutReq.result !== undefined;
          onPhaseADone();
        };
        mutReq.onerror = () => failAndAbort(mutReq.error);
      }
    });
  } finally {
    db.close();
  }
}

async function runSnapshotFallbackRecall(
  backend: ExtensionDbBackend,
  request: RecallRequest,
  context: RecallContext,
): Promise<RecallReply> {
  const isReadOnly = READONLY_RECALL_OPS.has(request.op);
  const execute = (state: import('./repositories').ExtensionStoreSnapshot): RecallReply => {
    const hostStore = state.recallHost;
    const rawHost: unknown = hostStore?.get(RECALL_HOST_SINGLETON_KEY);
    const inspectedHost = inspectRawHostValue(rawHost);

    if (isValidPartitionId(request.partitionId)) {
      const directLedger = state.ledgers.get(request.partitionId);
      if (directLedger && hasCorruptRecallField(directLedger)) {
        return { ok: false, error: 'CORRUPT_RECALL_STATE', code: 'CORRUPT_RECALL_STATE' };
      }
    }
    if (inspectedHost.status === 'corrupt' && isRecallDeliveryOp(request.op)) {
      return { ok: false, error: 'CORRUPT_RECALL_HOST', code: 'CORRUPT_RECALL_HOST' };
    }

    const host = inspectedHost.status === 'valid' ? inspectedHost.host : undefined;

    let targetPartitionId = request.partitionId;
    let effectiveRequest = request;
    if (!isValidPartitionId(targetPartitionId)) {
      if (
        request.op === 'click' &&
        host?.clickToken &&
        typeof request.token === 'string' &&
        host.clickToken.token === request.token &&
        isValidPartitionId(host.clickToken.partitionId)
      ) {
        targetPartitionId = host.clickToken.partitionId;
        const clickLedger = state.ledgers.get(targetPartitionId);
        if (!clickLedger) {
          return { ok: false, error: '这条提醒已过期', code: 'INVALID_PARTITION' };
        }
        effectiveRequest = {
          ...request,
          partitionId: targetPartitionId,
          authorityEpoch:
            request.authorityEpoch > 0 ? request.authorityEpoch : clickLedger.authorityEpoch,
        };
      } else {
        return { ok: false, error: '这条提醒已过期', code: 'EXPIRED_TOKEN' };
      }
    }

    if (!isRecallRequest(effectiveRequest)) {
      return { ok: false, error: 'INVALID_INPUT', code: 'INVALID_INPUT' };
    }

    const ledger = state.ledgers.get(targetPartitionId);
    const gateFailure = checkLedgerGateForRecall(ledger, effectiveRequest);
    if (gateFailure !== null) return gateFailure;
    const validLedger = ledger!;

    const permFailure = checkOperationContextPermission(effectiveRequest, context);
    if (permFailure !== null) return permFailure;

    const hasBookmarkConflict =
      typeof effectiveRequest.mutationId === 'string' &&
      state.appliedMutations.has(`${targetPartitionId}:${effectiveRequest.mutationId}`);
    if (
      hasBookmarkConflict &&
      (effectiveRequest.op === 'update' || effectiveRequest.op === 'import')
    ) {
      return { ok: false, error: 'INVALID_INPUT', code: 'INVALID_INPUT' };
    }

    const partitionPosts: StoredTimelineRecord[] = [];
    for (const row of state.timelines.values()) {
      if (row.partitionId === targetPartitionId) {
        if (
          row.authorAccountId !== undefined &&
          row.authorAccountId !== null &&
          !isValidRecallAccountId(row.authorAccountId)
        ) {
          return { ok: false, error: 'CORRUPT_RECALL_STATE', code: 'CORRUPT_RECALL_STATE' };
        }
        partitionPosts.push({ ...row, publishedAtMs: row.publishedAtMs ?? null });
      }
    }

    const cmdResult = runRecallCommand({
      request: effectiveRequest,
      ledger: validLedger,
      posts: partitionPosts,
      host,
      context,
      ...(hasBookmarkConflict && effectiveRequest.mutationId
        ? { usedMutationIds: new Set([effectiveRequest.mutationId]) }
        : {}),
    });

    if (
      cmdResult.reply.ok &&
      cmdResult.state?.ownerAccountId &&
      hasOtherActiveExtPartitionWithOwner(
        state.ledgers.values(),
        targetPartitionId,
        cmdResult.state.ownerAccountId,
      )
    ) {
      return { ok: false, error: 'ACCOUNT_MISMATCH', code: 'ACCOUNT_MISMATCH' };
    }

    if (!isReadOnly) {
      if (cmdResult.clear === true) {
        for (const [key, row] of state.timelines.entries()) {
          if (row.partitionId === targetPartitionId) state.timelines.delete(key);
        }
      }
      if (cmdResult.upserts && cmdResult.upserts.length > 0) {
        for (const item of cmdResult.upserts) {
          state.timelines.set(`${targetPartitionId}:${item.postId}`, {
            ...item,
            partitionId: targetPartitionId,
            publishedAtMs: item.publishedAtMs ?? null,
          });
        }
      }
      if (cmdResult.state !== undefined) {
        state.ledgers.set(targetPartitionId, {
          ...validLedger,
          recall: cloneRecallState(cmdResult.state),
          updatedAtMs: context.nowMs,
        });
      }
      if (cmdResult.host !== undefined && inspectedHost.status !== 'corrupt') {
        const writableHostStore = (state.recallHost ??= new Map<string, RecallHostState>());
        writableHostStore.set(RECALL_HOST_SINGLETON_KEY, cmdResult.host);
      }
    }
    return cmdResult.reply;
  };

  if (isReadOnly) {
    return backend.read(s => execute({ ...s }), {
      partitionId: isValidPartitionId(request.partitionId) ? request.partitionId : undefined,
      allLedgers: true,
      tables: ['ledgers', 'timelines', 'appliedMutations', 'recallHost'],
    });
  }
  return backend.transact(execute, {
    partitionId: isValidPartitionId(request.partitionId) ? request.partitionId : undefined,
    allLedgers: true,
    tables: ['ledgers', 'timelines', 'appliedMutations', 'recallHost'],
  });
}

export async function runIdbRecall(
  backend: IndexedDbBackend,
  request: RecallRequest,
  context: RecallContext,
): Promise<RecallReply> {
  if (!isObjectRecord(request) || !isKnownRecallOp(request.op)) {
    return { ok: false, error: 'INVALID_INPUT', code: 'INVALID_INPUT' };
  }
  if (!isValidRecallContext(context)) {
    return { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
  }
  const todayInfo = resolveTodayInfo(context.nowMs, context.timeZone);
  if (todayInfo === null) {
    return { ok: false, error: 'INVALID_LOCAL_DATE', code: 'INVALID_LOCAL_DATE' };
  }

  if (request.op !== 'click') {
    if (typeof request.partitionId !== 'string' || request.partitionId.trim().length === 0) {
      return { ok: false, error: 'PARTITION_REQUIRED', code: 'PARTITION_REQUIRED' };
    }
    if (!isValidPartitionId(request.partitionId)) {
      return { ok: false, error: 'INVALID_PARTITION', code: 'INVALID_PARTITION' };
    }
  } else if (
    typeof request.partitionId === 'string' &&
    request.partitionId.trim().length > 0 &&
    !isValidPartitionId(request.partitionId)
  ) {
    return { ok: false, error: '这条提醒已过期', code: 'INVALID_PARTITION' };
  }

  try {
    if (backend.openNativeDatabase) {
      return await runNativeIdbRecall(backend.openNativeDatabase, request, context, todayInfo);
    }
    return await runSnapshotFallbackRecall(backend, request, context);
  } catch (error) {
    return mapStorageExceptionToReply(error);
  }
}

export async function getIdbRecallHost(
  backend: IndexedDbBackend,
): Promise<RecallHostState | undefined> {
  if (backend.openNativeDatabase) {
    const db = await backend.openNativeDatabase();
    try {
      return await new Promise<RecallHostState | undefined>((resolve, reject) => {
        const tx = db.transaction([RECALL_HOST_STORE], 'readonly');
        const req = tx.objectStore(RECALL_HOST_STORE).get(RECALL_HOST_SINGLETON_KEY);
        let inspected: InspectedHostRow = { status: 'empty' };
        req.onsuccess = () => {
          inspected = inspectRawHostValue(req.result);
        };
        tx.oncomplete = () => {
          if (inspected.status === 'corrupt') {
            reject(new Error('CORRUPT_RECALL_HOST'));
            return;
          }
          resolve(inspected.status === 'valid' ? inspected.host : undefined);
        };
        tx.onabort = () => reject(tx.error ?? new Error('IDB_ABORTED'));
      });
    } finally {
      db.close();
    }
  }
  return backend.read(
    state => {
      const raw: unknown = state.recallHost?.get(RECALL_HOST_SINGLETON_KEY);
      const inspected = inspectRawHostValue(raw);
      if (inspected.status === 'corrupt') {
        throw new Error('CORRUPT_RECALL_HOST');
      }
      return inspected.status === 'valid' ? inspected.host : undefined;
    },
    { tables: ['recallHost'] },
  );
}

export async function listIdbRecallPartitions(
  backend: IndexedDbBackend,
): Promise<RecallPartition[]> {
  const ledgers = await backend.read(s => [...s.ledgers.values()], { tables: ['ledgers'] });
  return ledgers.map(ledger => {
    const healthy = !hasCorruptRecallField(ledger);
    const localWritable = healthy && ledger.mode === 'EXT_IDB' && ledger.migrationPhase === 'IDLE';
    return {
      partitionId: ledger.partitionId,
      authorityEpoch: ledger.authorityEpoch,
      displayHandle: ledger.displayHandle,
      stableAccountId: ledger.stableAccountId,
      mode: ledger.mode,
      canManage: localWritable,
      canImport: localWritable,
      canNotify: localWritable,
    };
  });
}
