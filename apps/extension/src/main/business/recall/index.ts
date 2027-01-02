import {
  isRecallDeliveryOp,
  isValidRecallMutationId,
  isRecallRequest,
  isValidPartitionId,
  isValidPostId,
  isValidRecallAccountId,
  isValidRecallIsoDate,
  isValidSafeHttpsUrl,
  type AuthorityLedgerRecord,
  type RecallContext,
  type RecallDeliveryStatus,
  type RecallHostState,
  type RecallPartition,
  type RecallPlan,
  type RecallReply,
  type RecallRequest,
  type StoredTimelineRecord,
} from '@xh/contracts';
import type { Binding, binding } from '../../core/storage/bindings';
import { handleOf } from '@xh/domain';
import { classifySelfOriginalPost, recallMutationDigest } from '@xh/domain/timeline';

export interface ExtensionRecallPlanItem extends RecallPlan {
  readonly unconfirmed?: boolean;
  readonly deliveryUnconfirmed?: boolean;
  readonly deliveryState?: RecallDeliveryStatus | null;
}

export interface RecallSharedAccessSummary {
  readonly paired: boolean;
  readonly reachable: boolean;
  readonly code?: string;
  readonly recallSupported: boolean;
  readonly canRead: boolean;
  readonly canImport: boolean;
  readonly hasManageSettings: boolean;
  readonly recallManagementGranted: boolean;
  readonly authRev: number;
  readonly remoteAuthorityEpoch?: number;
}

export interface SharedRecallReconcileResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly error?: string;
  readonly recall?: {
    readonly mutationId: string;
    readonly recallRev: number;
    readonly superseded?: boolean;
    readonly op?: 'update' | 'import';
    readonly imported?: number;
  } | null;
}

export interface ExtensionRecallPartitionItem extends RecallPartition {
  readonly paired?: boolean;
  readonly recallManagementGranted?: boolean;
  readonly needsRecallGrant?: boolean;
  readonly hasManageSettings?: boolean;
  readonly canRequestRecallGrant?: boolean;
}

export interface ExtensionRecallServiceDeps {
  readonly bindingStore: typeof binding;
  readonly busyPartitions?: Set<string>;
  readonly migrating?: ReadonlySet<string>;
  readonly listLocalPartitions: () => Promise<readonly AuthorityLedgerRecord[]>;
  readonly getLocalLedger: (partitionId: string) => Promise<AuthorityLedgerRecord | null>;
  readonly hasLocalPairing?: (partitionId: string) => Promise<boolean>;
  readonly runLocalRecall: (request: RecallRequest, context: RecallContext) => Promise<RecallReply>;
  readonly runSharedRecall: (request: RecallRequest) => Promise<RecallReply>;
  readonly inspectPairingAccess: (partitionId: string) => Promise<RecallSharedAccessSummary>;
  readonly requestPairingRecallGrant: (
    partitionId: string,
  ) => Promise<{ ok: true } | { ok: false; code: string; error: string }>;
  readonly reconcileSharedRecallMutation: (
    partitionId: string,
    mutationId: string,
  ) => Promise<SharedRecallReconcileResult>;
  readonly hasNotificationPermission: () => Promise<boolean>;
  readonly isDeliveryReleaseEnabled?: () => boolean;
  readonly getLocalRecallHost?: () => Promise<RecallHostState | undefined>;
  readonly syncBeforePlan?: (partitionId: string) => Promise<void>;
  readonly queryTabViewer: (tabId: number) => Promise<string | null>;
  readonly verifyOwner: (viewer: string, tabId: number) => Promise<string | null>;
  readonly onLocalReply?: (reply: RecallReply) => Promise<void>;
  readonly onStateMutated?: (partitionId: string) => void;
  readonly now: () => number;
  readonly timeZone: () => string;
}

export interface PassiveTimelineIngestReply {
  readonly ok: boolean;
  readonly accepted: number;
  readonly error?: string;
}

export interface ExtensionRecallService {
  readonly listPartitions: () => Promise<ExtensionRecallPartitionItem[]>;
  readonly runWorkbenchCommand: (rawRequest: unknown) => Promise<RecallReply>;
  readonly grantRecallManagement: (partitionId: string) => Promise<boolean>;
  readonly readPassivePermission: (tabId: number, viewer: string) => Promise<string | null>;
  readonly ingestPassiveTimeline: (
    tabId: number,
    rawPosts: readonly StoredTimelineRecord[],
  ) => Promise<PassiveTimelineIngestReply>;
  readonly reconcilePendingSharedRecall: (
    partitionId: string,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
}

const INTERNAL_HOST_ONLY_OPS = new Set<string>(['tick', 'verify', 'settle', 'click']);
const MAX_PASSIVE_BATCH_SIZE = 50;

function hasUnsafeControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isSanitizablePassivePost(post: StoredTimelineRecord): boolean {
  if (!isValidPostId(post.postId)) return false;
  if (typeof post.text !== 'string' || post.text.includes('\u0000')) return false;
  if (!isValidRecallIsoDate(post.publishedDate)) return false;
  if (typeof post.authorName !== 'string' || post.authorName.length > 200 || post.authorName.includes('\u0000')) {
    return false;
  }
  if (post.codeSnippet !== undefined && (typeof post.codeSnippet !== 'string' || post.codeSnippet.includes('\u0000'))) {
    return false;
  }
  if (!Array.isArray(post.externalLinks) || post.externalLinks.length > 128) return false;
  for (const link of post.externalLinks) {
    if (!link || typeof link !== 'object') return false;
    if (!isValidSafeHttpsUrl(link.url)) return false;
    if (
      typeof link.label !== 'string' ||
      link.label.trim().length === 0 ||
      link.label.length > 512 ||
      hasUnsafeControlChars(link.label)
    ) {
      return false;
    }
  }
  if (
    post.publishedAtMs !== undefined &&
    post.publishedAtMs !== null &&
    (typeof post.publishedAtMs !== 'number' || !Number.isSafeInteger(post.publishedAtMs) || post.publishedAtMs < 0)
  ) {
    return false;
  }
  return true;
}

export function createExtensionRecallService(
  deps: ExtensionRecallServiceDeps,
): ExtensionRecallService {
  const busy = deps.busyPartitions ?? new Set<string>();

  async function resolveTimeZone(): Promise<string | null> {
    try {
      const tz = deps.timeZone().trim();
      if (!tz) return null;
      // Validate IANA timezone identifier
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch {
      return null;
    }
  }

  const unconfirmed = { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: 'TIMEOUT_UNCONFIRMED' } as const;

  // Called under the same partition lock as pairing, migration and media/binding writes.
  async function settle(partitionId: string, link: Binding): Promise<SharedRecallReconcileResult> {
    const pending = link.pendingRecall;
    if (!pending) return { ok: true };
    if (link.token.partitionId !== partitionId || pending.pairingId !== link.token.pairingId ||
        !isValidRecallMutationId(pending.mutationId)) return unconfirmed;
    const ledger = await deps.getLocalLedger(partitionId);
    if (ledger?.mode !== 'SHARED_SQLITE' || ledger.migrationPhase !== 'IDLE' ||
        ledger.authorityEpoch !== pending.authorityEpoch) return unconfirmed;
    // A null receipt can also mean lost access. Check the current grant and epoch first.
    const access = await deps.inspectPairingAccess(partitionId);
    if (!access.paired || !access.reachable || !access.canRead || !access.recallSupported ||
        access.remoteAuthorityEpoch !== pending.authorityEpoch ||
        (pending.op === 'update' && !access.recallManagementGranted) ||
        (pending.requiresImport && !access.canImport)) return unconfirmed;
    const check = await deps.reconcileSharedRecallMutation(partitionId, pending.mutationId);
    const receipt = check.recall;
    if (!check.ok || receipt === undefined || (receipt && (receipt.mutationId !== pending.mutationId ||
        (receipt.op !== undefined && receipt.op !== pending.op)))) return unconfirmed;
    if (receipt === null) {
      // A frozen or damaged remote ledger must not be mistaken for a definitive miss.
      const current = await deps.runSharedRecall({
        partitionId, authorityEpoch: pending.authorityEpoch, querySeq: 1, op: 'summary',
      });
      if (!current.ok || current.partitionId !== partitionId ||
          current.authorityEpoch !== pending.authorityEpoch) return unconfirmed;
    }
    const settled = { ...link };
    delete settled.pendingRecall;
    await deps.bindingStore(partitionId, settled);
    return check;
  }

  async function reconcilePendingSharedRecall(
    partitionId: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const link = await deps.bindingStore(partitionId);
    if (!link?.pendingRecall || (await settle(partitionId, link)).ok) return { ok: true };
    return { ok: false, error: '请先核对未完成的回顾操作（状态待核对）' };
  }

  async function runSharedCommand(request: RecallRequest): Promise<RecallReply> {
    const { op, partitionId, authorityEpoch, querySeq } = request;
    if (op !== 'update' && op !== 'import') return deps.runSharedRecall(request);
    const mutationId = request.mutationId ?? (op === 'import' ? crypto.randomUUID() : undefined);
    if (!isValidRecallMutationId(mutationId)) return { ok: false, code: 'INVALID_INPUT', error: 'INVALID_INPUT' };
    if (busy.has(partitionId)) return { ok: false, code: 'MIGRATION_FROZEN', error: 'MIGRATION_FROZEN' };
    busy.add(partitionId);
    try {
      const ledger = await deps.getLocalLedger(partitionId);
      if (ledger?.mode !== 'SHARED_SQLITE' || ledger.authorityEpoch !== authorityEpoch ||
          ledger.migrationPhase !== 'IDLE') return { ok: false, code: 'EPOCH_MISMATCH', error: 'EPOCH_MISMATCH' };
      const link = await deps.bindingStore(partitionId);
      if (!link || link.token.partitionId !== partitionId) return { ok: false, code: 'UNPAIRED', error: 'UNPAIRED' };
      const requestDigest = recallMutationDigest(request);
      if (link.pendingRecall?.mutationId === mutationId &&
          (link.pendingRecall.op !== op || link.pendingRecall.requestDigest !== requestDigest)) {
        return { ok: false, code: 'INVALID_INPUT', error: 'INVALID_INPUT' };
      }
      const check = await settle(partitionId, link);
      if (!check.ok) return unconfirmed;
      if (check.recall && mutationId === check.recall.mutationId) {
        const fresh = await deps.runSharedRecall({ partitionId, authorityEpoch, querySeq, op: 'summary' });
        if (!fresh.ok) return fresh;
        return {
          ...fresh,
          recallRev: Math.max(fresh.recallRev, check.recall.recallRev),
          ...(check.recall.superseded !== undefined ? { superseded: check.recall.superseded } : {}),
          ...(op === 'import' ? { imported: check.recall.superseded ? 0 : check.recall.imported ?? 0 } : {}),
        };
      }
      const clean = { ...link };
      delete clean.pendingRecall;
      await deps.bindingStore(partitionId, {
        ...clean, pendingRecall: {
          pairingId: link.token.pairingId, authorityEpoch, mutationId, op,
          requiresImport: op === 'import' || request.action === 'clear', requestDigest,
        },
      });
      const reply = await deps.runSharedRecall({ ...request, mutationId });
      if (reply.ok || (reply.error !== 'TIMEOUT_UNCONFIRMED' && reply.code !== 'TIMEOUT_UNCONFIRMED')) {
        await deps.bindingStore(partitionId, clean);
      }
      return reply;
    } catch {
      // Failed checkpoint writes never dispatch. Failed responses/cleanup leave recovery to a read-only check.
      return unconfirmed;
    } finally {
      busy.delete(partitionId);
    }
  }

  async function listPartitions(): Promise<ExtensionRecallPartitionItem[]> {
    const ledgers = await deps.listLocalPartitions();
    const deliveryEnabled = deps.isDeliveryReleaseEnabled ? deps.isDeliveryReleaseEnabled() : true;
    return Promise.all(
      ledgers.map(async ledger => {
        if (ledger.mode === 'EXT_IDB') {
          const idle = ledger.migrationPhase === 'IDLE';
          const baseExt: ExtensionRecallPartitionItem = {
            partitionId: ledger.partitionId,
            authorityEpoch: ledger.authorityEpoch,
            displayHandle: ledger.displayHandle,
            stableAccountId: ledger.stableAccountId,
            mode: 'EXT_IDB' as const,
            canManage: true,
            canImport: true,
            canNotify: idle && deliveryEnabled,
          };
          const locallyPaired = deps.hasLocalPairing
            ? await deps.hasLocalPairing(ledger.partitionId)
            : false;
          if (!locallyPaired) {
            return baseExt;
          }
          const access = await deps.inspectPairingAccess(ledger.partitionId);
          if (access.reachable) {
            const hasBase = access.canRead && access.hasManageSettings;
            return {
              ...baseExt,
              paired: true,
              hasManageSettings: hasBase,
              recallManagementGranted: access.recallManagementGranted,
              canRequestRecallGrant: hasBase && !access.recallManagementGranted,
            };
          }
          if (access.code === 'FORBIDDEN' || access.code === 'UNPAIRED') {
            return {
              ...baseExt,
              paired: true,
              hasManageSettings: false,
              recallManagementGranted: false,
              canRequestRecallGrant: false,
            };
          }
          return {
            ...baseExt,
            paired: true,
            needsRecallGrant: false,
          };
        }

        const access = await deps.inspectPairingAccess(ledger.partitionId);
        const baseShared: ExtensionRecallPartitionItem = {
          partitionId: ledger.partitionId,
          authorityEpoch: access.remoteAuthorityEpoch ?? ledger.authorityEpoch,
          displayHandle: ledger.displayHandle,
          stableAccountId: ledger.stableAccountId,
          mode: 'SHARED_SQLITE' as const,
          canManage: access.paired && access.recallManagementGranted,
          canImport: access.paired && access.canImport,
          // In `SHARED_SQLITE`, Desktop is the sole reminder delivery host (`DATA-AND-CONTRACTS.md §4.2.2`).
          canNotify: false,
        };
        if (!access.paired) {
          return {
            ...baseShared,
            paired: false,
            hasManageSettings: false,
            recallManagementGranted: false,
            canRequestRecallGrant: false,
          };
        }
        if (access.reachable) {
          const hasBase = access.canRead && access.hasManageSettings;
          return {
            ...baseShared,
            paired: true,
            hasManageSettings: hasBase,
            recallManagementGranted: access.recallManagementGranted,
            canRequestRecallGrant: hasBase && !access.recallManagementGranted,
          };
        }
        if (access.code === 'FORBIDDEN' || access.code === 'UNPAIRED') {
          return {
            ...baseShared,
            paired: true,
            hasManageSettings: false,
            recallManagementGranted: false,
            canRequestRecallGrant: false,
          };
        }
        return {
          ...baseShared,
          paired: true,
        };
      }),
    );
  }

  async function runWorkbenchCommand(rawRequest: unknown): Promise<RecallReply> {
    if (!isRecallRequest(rawRequest)) {
      return { ok: false, error: 'INVALID_INPUT', code: 'INVALID_INPUT' };
    }
    if (INTERNAL_HOST_ONLY_OPS.has(rawRequest.op)) {
      return { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
    }
    // Only the host may supply a notification token.
    const { token: _untrustedToken, ...request } = rawRequest;
    void _untrustedToken;

    const tz = await resolveTimeZone();
    if (!tz) {
      return { ok: false, error: 'INVALID_TIME_ZONE', code: 'INVALID_TIME_ZONE' };
    }

    const ledger = await deps.getLocalLedger(request.partitionId);
    if (!ledger) {
      return { ok: false, error: 'INVALID_PARTITION', code: 'INVALID_PARTITION' };
    }
    if (ledger.migrationPhase !== 'IDLE') {
      return { ok: false, error: 'MIGRATION_FROZEN', code: 'MIGRATION_FROZEN' };
    }

    if (ledger.mode === 'EXT_IDB') {
      const deliveryEnabled = deps.isDeliveryReleaseEnabled ? deps.isDeliveryReleaseEnabled() : true;
      if (!deliveryEnabled && isRecallDeliveryOp(request.op)) {
        // Per `QUALITY-AND-RELEASE.md §5.2`: keep formal reminder delivery disabled before platform real-device sign-off
        // and NEVER misreport notifications as enabled!
        return { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
      }
      const needsPerm = request.op === 'plan' || request.op === 'schedule';
      let permissionGranted = needsPerm ? await deps.hasNotificationPermission() : undefined;
      if (request.op === 'plan') {
        if (deps.syncBeforePlan) {
          await deps.syncBeforePlan(request.partitionId);
          permissionGranted = await deps.hasNotificationPermission();
        } else if (permissionGranted === false) {
          const retireReply = await deps.runLocalRecall(
            {
              partitionId: ledger.partitionId,
              authorityEpoch: ledger.authorityEpoch,
              querySeq: request.querySeq,
              op: 'tick',
            },
            {
              nowMs: deps.now(),
              timeZone: tz,
              canManage: true,
              canImport: true,
              canNotify: deliveryEnabled,
              permissionGranted: false,
              actorId: 'ext-plan-sync',
              authRev: ledger.authorityEpoch,
            },
          );
          await deps.onLocalReply?.(retireReply);
        }
      }
      const context: RecallContext = {
        nowMs: deps.now(),
        timeZone: tz,
        canManage: true,
        canImport: true,
        canNotify: deliveryEnabled,
        ...(permissionGranted !== undefined ? { permissionGranted } : {}),
        actorId: 'ext-workbench',
        authRev: ledger.authorityEpoch,
      };
      let reply = await deps.runLocalRecall(request, context);
      if (
        request.op === 'plan' &&
        !reply.ok &&
        reply.error === 'IDB_READONLY_MUTATION' &&
        deps.syncBeforePlan
      ) {
        await deps.syncBeforePlan(request.partitionId);
        const retryPerm = await deps.hasNotificationPermission();
        reply = await deps.runLocalRecall(request, {
          ...context,
          nowMs: deps.now(),
          permissionGranted: retryPerm,
        });
      }
      if (
        request.op === 'plan' ||
        request.op === 'schedule' ||
        request.op === 'update' ||
        request.op === 'import'
      ) {
        await deps.onLocalReply?.(reply);
      }
      if (
        reply.ok &&
        (request.op === 'update' || request.op === 'import' || request.op === 'schedule')
      ) {
        deps.onStateMutated?.(request.partitionId);
      }
      if (reply.ok && reply.plan && deps.getLocalRecallHost) {
        const host = await deps.getLocalRecallHost().catch(() => undefined);
        const activeDelivery =
          host?.delivery &&
          host.delivery.partitionId === ledger.partitionId &&
          host.delivery.authorityEpoch === ledger.authorityEpoch &&
          host.delivery.localDate === reply.localDate
            ? host.delivery
            : null;
        if (activeDelivery) {
          const enrichedPlan: ExtensionRecallPlanItem = {
            ...reply.plan,
            deliveryState: activeDelivery.state,
            ...(activeDelivery.state === 'delivering'
              ? { unconfirmed: true, deliveryUnconfirmed: true }
              : {}),
          };
          return {
            ...reply,
            plan: enrichedPlan,
          };
        }
      }
      return reply;
    }

    // `SHARED_SQLITE`: strictly forbid all local host delivery ops and sealed IDB fallbacks!
    if (isRecallDeliveryOp(request.op)) {
      return { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
    }

    const reply = await runSharedCommand(request);
    if (reply.ok && (request.op === 'update' || request.op === 'import')) {
      deps.onStateMutated?.(request.partitionId);
    }
    return reply;
  }

  async function grantRecallManagement(partitionId: string): Promise<boolean> {
    if (!isValidPartitionId(partitionId)) {
      return false;
    }
    const ledger = await deps.getLocalLedger(partitionId);
    if (!ledger) {
      return false;
    }
    if (busy.has(partitionId)) return false;
    busy.add(partitionId);
    try {
      if (!(await deps.requestPairingRecallGrant(partitionId)).ok) return false;
    } finally {
      busy.delete(partitionId);
    }
    deps.onStateMutated?.(partitionId);
    return true;
  }

  interface PassiveTarget {
    readonly partitionId: string;
    readonly mode: AuthorityLedgerRecord['mode'];
    readonly authorityEpoch: number;
    readonly ownerAccountId: string;
  }

  // Both the pre-scan permission and the eventual write resolve their own live tab
  // and authority. A content-supplied handle or an old page grant never authorizes a write.
  async function resolvePassiveTarget(tabId: number, requestedViewer?: string) {
    const cleanViewer = handleOf(await deps.queryTabViewer(tabId) ?? '');
    if (!cleanViewer || (requestedViewer !== undefined && requestedViewer !== cleanViewer)) {
      return { error: 'UNVERIFIED_VIEWER' };
    }
    const tz = await resolveTimeZone();
    if (!tz) return { error: 'INVALID_TIME_ZONE' };

    const eligible: PassiveTarget[] = [];
    for (const ledger of await deps.listLocalPartitions()) {
      if (deps.migrating?.has(ledger.partitionId) ||
          handleOf(ledger.displayHandle) !== cleanViewer || ledger.migrationPhase !== 'IDLE') continue;
      const epoch = ledger.authorityEpoch;
      if (ledger.mode === 'SHARED_SQLITE') {
        const access = await deps.inspectPairingAccess(ledger.partitionId);
        if (!access.paired || !access.reachable || !access.recallSupported || !access.canRead ||
            !access.canImport || access.remoteAuthorityEpoch !== epoch) continue;
      }
      const request: RecallRequest = {
        partitionId: ledger.partitionId, authorityEpoch: epoch, querySeq: 1, op: 'summary',
      };
      const summary = ledger.mode === 'EXT_IDB'
        ? await deps.runLocalRecall(request, {
            nowMs: deps.now(), timeZone: tz, canManage: false, canImport: false, canNotify: false,
            actorId: 'ext-passive-probe', authRev: epoch,
          })
        : await deps.runSharedRecall(request);
      if (!summary.ok || !summary.timelineEnabled || !summary.passiveEnabled ||
          summary.partitionId !== ledger.partitionId || summary.authorityEpoch !== epoch) continue;
      const ownerAccountId = summary.ownerAccountId ?? ledger.stableAccountId;
      if (!isValidRecallAccountId(ownerAccountId) ||
          (ledger.stableAccountId && ledger.stableAccountId !== ownerAccountId)) continue;
      eligible.push({
        partitionId: ledger.partitionId, mode: ledger.mode,
        authorityEpoch: summary.authorityEpoch, ownerAccountId,
      });
    }
    // Do not request structured identity evidence from the page while disabled.
    if (eligible.length === 0) return null;
    const liveOwner = await deps.verifyOwner(cleanViewer, tabId);
    if (!isValidRecallAccountId(liveOwner) ||
        handleOf(await deps.queryTabViewer(tabId) ?? '') !== cleanViewer) {
      return { error: 'STALE_CONTEXT' };
    }
    const matches = eligible.filter(item => item.ownerAccountId === liveOwner);
    if (matches.length > 1) return { error: 'AMBIGUOUS_PARTITION' };
    const target = matches[0];
    return target && !deps.migrating?.has(target.partitionId) ? { target, cleanViewer, tz } : null;
  }

  async function readPassivePermission(tabId: number, viewer: string): Promise<string | null> {
    const resolved = await resolvePassiveTarget(tabId, viewer);
    return resolved?.target?.ownerAccountId ?? null;
  }

  async function ingestPassiveTimeline(
    tabId: number,
    rawPosts: readonly StoredTimelineRecord[],
  ): Promise<PassiveTimelineIngestReply> {
    if (!Array.isArray(rawPosts) || rawPosts.length === 0 || rawPosts.length > MAX_PASSIVE_BATCH_SIZE) {
      return { ok: false, accepted: 0, error: 'INVALID_INPUT' };
    }
    const resolved = await resolvePassiveTarget(tabId);
    if (!resolved) return { ok: true, accepted: 0 };
    if (!resolved.target) return { ok: false, accepted: 0, error: resolved.error };
    const { target, cleanViewer, tz } = resolved;

    const acceptedPosts: StoredTimelineRecord[] = [];
    const confirmedBatchSelfIds = new Set<string>();
    const validPreFiltered: StoredTimelineRecord[] = [];
    for (const post of rawPosts) {
      if (!isSanitizablePassivePost(post)) continue;
      if (handleOf(post.authorHandle) !== cleanViewer) continue;
      if (!isValidRecallAccountId(post.authorAccountId)) continue;
      if (post.authorAccountId !== target.ownerAccountId) continue;
      validPreFiltered.push(post);
    }

    if (validPreFiltered.length === 0) {
      return { ok: true, accepted: 0 };
    }

    // Multi-pass thread resolution within the batch so self-thread replies to a root in the same batch are recognized
    let progressed = true;
    const acceptedPostIds = new Set<string>();
    while (progressed) {
      progressed = false;
      for (const post of validPreFiltered) {
        if (acceptedPostIds.has(post.postId)) continue;
        const ownerId = post.authorAccountId!;
        const verdict = classifySelfOriginalPost(
          {
            postId: post.postId,
            text: post.text,
            authorAccountId: ownerId,
            isRepost: post.isRepost,
            isQuote: post.isQuote,
            isReply: post.isReply,
            inReplyToPostId: post.inReplyToPostId,
            inReplyToAccountId: post.inReplyToAccountId,
            isConfirmedSelfThread: post.isConfirmedSelfThread,
          },
          {
            ownerAccountId: ownerId,
            confirmedSelfPostIds: confirmedBatchSelfIds,
          },
        );
        if (verdict.allowed) {
          acceptedPostIds.add(post.postId);
          confirmedBatchSelfIds.add(post.postId);
          progressed = true;
          acceptedPosts.push(post);
        }
      }
    }

    if (acceptedPosts.length === 0) return { ok: true, accepted: 0 };

    const nowMs = deps.now();
    const rewrittenPosts: StoredTimelineRecord[] = acceptedPosts.map(p => ({
      partitionId: target.partitionId,
      postId: p.postId,
      authorHandle: cleanViewer,
      authorName: p.authorName.trim() || `@${cleanViewer}`,
      authorAccountId: target.ownerAccountId,
      publishedDate: p.publishedDate,
      publishedMonth: p.publishedDate.slice(0, 7),
      publishedAtMs: p.publishedAtMs ?? null,
      text: p.text,
      isExcerpt: Boolean(p.isExcerpt),
      ...(p.codeSnippet !== undefined ? { codeSnippet: p.codeSnippet } : {}),
      externalLinks: p.externalLinks.map(l => ({
        url: l.url,
        label: l.label,
        ...(l.isShortLink !== undefined ? { isShortLink: l.isShortLink } : {}),
      })),
      source: 'web_passive',
      updatedAtMs: nowMs,
      ...(p.isRepost !== undefined ? { isRepost: p.isRepost } : {}),
      ...(p.isQuote !== undefined ? { isQuote: p.isQuote } : {}),
      ...(p.isReply !== undefined ? { isReply: p.isReply } : {}),
      ...(p.inReplyToPostId !== undefined ? { inReplyToPostId: p.inReplyToPostId } : {}),
      ...(p.inReplyToAccountId !== undefined ? { inReplyToAccountId: p.inReplyToAccountId } : {}),
      ...(p.isConfirmedSelfThread !== undefined ? { isConfirmedSelfThread: p.isConfirmedSelfThread } : {}),
    }));

    const importRequest: RecallRequest = {
      partitionId: target.partitionId,
      authorityEpoch: target.authorityEpoch,
      querySeq: 1,
      op: 'import',
      posts: rewrittenPosts,
    };

    const reply =
      target.mode === 'EXT_IDB'
        ? await deps.runLocalRecall(importRequest, {
            nowMs,
            timeZone: tz,
            canManage: false,
            canImport: true,
            canNotify: false,
            actorId: 'ext-passive',
            authRev: target.authorityEpoch,
          })
        : await runSharedCommand({ ...importRequest, mutationId: crypto.randomUUID() });

    if (target.mode === 'EXT_IDB') {
      await deps.onLocalReply?.(reply);
    }
    if (!reply.ok) {
      return { ok: false, accepted: 0, error: 'STORAGE_REJECTED' };
    }
    // Older Core builds and replayed receipts only prove the number changed.
    const { imported, accepted = imported } = reply;
    if (reply.superseded || reply.partitionId !== target.partitionId ||
        reply.authorityEpoch !== target.authorityEpoch || reply.querySeq !== importRequest.querySeq ||
        imported === undefined || !Number.isSafeInteger(imported) || imported < 0 ||
        accepted === undefined || !Number.isSafeInteger(accepted) || accepted < imported ||
        accepted > rewrittenPosts.length) {
      return { ok: false, accepted: 0 };
    }
    if (imported > 0) {
      deps.onStateMutated?.(target.partitionId);
    }
    return { ok: true, accepted };
  }

  return {
    listPartitions,
    runWorkbenchCommand,
    grantRecallManagement,
    readPassivePermission,
    ingestPassiveTimeline,
    reconcilePendingSharedRecall,
  };
}
