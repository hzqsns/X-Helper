import {
  isValidPartitionId,
  isValidRecallAccountId,
  type AuthorityLedgerRecord,
  type AuthorityMode,
  type StoredBookmarkRecord,
} from '@xh/contracts';
import {
  computeFixed30DayBookmarkRates,
  handleOf,
  validateInsightsTimeZone,
  type HistoryCommand,
  type HistoryReply,
} from '@xh/domain';
import {
  isInsightsHistoryErrorCode,
  sanitizeHistoryReportPayload,
  validInsightsBookmarkRatesMessage,
  validInsightsHistoryMessage,
  validInsightsListPartitionsMessage,
  type InsightsBookmarkRatesReply,
  type InsightsBookmarkRatesRequest,
  type InsightsHistoryErrorCode,
  type InsightsHistoryRequest,
  type InsightsListPartitionsReply,
  type InsightsListPartitionsRequest,
  type InsightsPartitionOption,
  localHistoryAvailable,
} from '../../../messaging/registry';
import { readInsightsTimeZone, runInsightsHistory } from '../../core/storage/insights-history';
import type { ExtensionDbBackend } from '../../core/storage/repositories';


export type RunInsightsHistoryFn = (
  backend: ExtensionDbBackend,
  command: HistoryCommand,
  context: {
    viewer: string;
    verifiedAccountId?: string;
    nowMs: number;
    timeZone: string;
  },
) => Promise<HistoryReply>;

export interface ExtensionInsightsDeps {
  readonly backend: ExtensionDbBackend;
  readonly activeTabFn: (viewer: string, explicitTabId?: number) => Promise<number>;
  readonly now: () => number;
  readonly timeZone: () => string;
  readonly verifyOwner?: (viewer: string, tabId: number) => Promise<string | null>;
  readonly runInsightsHistoryFn?: RunInsightsHistoryFn;
  readonly onHistoryMutated?: (partitionId: string) => void;
  readonly historyExperimentEnabled?: boolean;
}

export interface ExtensionInsightsService {
  readonly listPartitions: (
    input: InsightsListPartitionsRequest,
  ) => Promise<InsightsListPartitionsReply>;
  readonly readBookmarkRates: (
    input: InsightsBookmarkRatesRequest,
  ) => Promise<InsightsBookmarkRatesReply>;
  readonly runHistory: (
    input: InsightsHistoryRequest | unknown,
  ) => Promise<HistoryReply>;
}

const DESKTOP_SHARED_INSIGHTS_MESSAGE = '请在桌面工作台查看';
const STALE_CONTEXT_MESSAGE =
  '来源 X 标签页已关闭或已切换账号，请从已登录的 X 页面重新打开工作台';

function isKnownAuthorityMode(value: unknown): value is AuthorityMode {
  return value === 'EXT_IDB' || value === 'SHARED_SQLITE';
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

async function verifyLiveTabId(
  activeTabFn: ExtensionInsightsDeps['activeTabFn'],
  viewer: string,
  explicitTabId?: number,
): Promise<number | null> {
  try {
    const resolvedTabId = await activeTabFn(viewer, explicitTabId);
    if (typeof resolvedTabId !== 'number' || !Number.isSafeInteger(resolvedTabId) || resolvedTabId < 0) {
      return null;
    }
    if (explicitTabId !== undefined && resolvedTabId !== explicitTabId) {
      return null;
    }
    return resolvedTabId;
  } catch {
    return null;
  }
}

function checkLedgerGate(
  ledger: AuthorityLedgerRecord | undefined | null,
  viewer: string,
  expectedAuthorityEpoch: number | undefined,
  querySeq: number,
): InsightsBookmarkRatesReply | null {
  if (!ledger || ledger.displayHandle !== viewer) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: '无法访问该资料库，请重新选择',
      querySeq,
    };
  }
  if (!isKnownAuthorityMode(ledger.mode) || !isPositiveSafeInt(ledger.authorityEpoch)) {
    return {
      ok: false,
      code: 'STORAGE_ERROR',
      message: '无法识别当前资料库状态，请稍后重试',
      querySeq,
    };
  }
  if (ledger.migrationPhase !== 'IDLE') {
    return {
      ok: false,
      code: 'MIGRATION_FROZEN',
      message: '该资料库正在切换存储位置，请完成后再查看',
      querySeq,
    };
  }
  if (ledger.mode === 'SHARED_SQLITE') {
    return {
      ok: false,
      code: 'SHARED_DESKTOP_ONLY',
      message: DESKTOP_SHARED_INSIGHTS_MESSAGE,
      querySeq,
    };
  }
  if (expectedAuthorityEpoch !== undefined && ledger.authorityEpoch !== expectedAuthorityEpoch) {
    return {
      ok: false,
      code: 'EPOCH_MISMATCH',
      message: '资料库状态已更新，正在重新核对',
      querySeq,
    };
  }
  return null;
}

function mapStorageError(error: unknown, querySeq?: number): {
  readonly ok: false;
  readonly code: 'STORAGE_ERROR';
  readonly message: string;
  readonly querySeq?: number;
} {
  const isIdbError = error instanceof Error && error.message.startsWith('IDB_');
  return {
    ok: false,
    code: 'STORAGE_ERROR',
    message: isIdbError
      ? '本机资料库打开失败，请关闭其他扩展页面后重试'
      : '读取本机资料库失败，请稍后重试',
    ...(querySeq !== undefined ? { querySeq } : {}),
  };
}

function checkHistoryLedgerGate(
  ledger: AuthorityLedgerRecord | undefined | null,
  viewer: string,
  expectedAuthorityEpoch: number,
): InsightsHistoryErrorCode | null {
  if (!ledger || ledger.displayHandle !== viewer) {
    return 'FORBIDDEN';
  }
  if (!isKnownAuthorityMode(ledger.mode) || !isPositiveSafeInt(ledger.authorityEpoch)) {
    return 'STORAGE_ERROR';
  }
  if (ledger.migrationPhase !== 'IDLE') {
    return 'MIGRATION_FROZEN';
  }
  if (ledger.mode === 'SHARED_SQLITE') {
    return 'SHARED_DESKTOP_ONLY';
  }
  if (ledger.authorityEpoch !== expectedAuthorityEpoch) {
    return 'EPOCH_MISMATCH';
  }
  return null;
}

function mapHistoryErrorCode(rawCode: unknown): InsightsHistoryErrorCode {
  if (isInsightsHistoryErrorCode(rawCode)) {
    return rawCode;
  }
  switch (rawCode) {
    case 'INSIGHTS_REV_CONFLICT':
    case 'STALE_INSIGHTS_REV':
      return 'REV_CONFLICT';
    case 'FROZEN_SEALED_BACKUP':
    case 'UNMIGRATED_PARTITION':
      return 'SHARED_DESKTOP_ONLY';
    case 'PARTITION_MISMATCH':
    case 'ACCOUNT_ID_CONFLICT':
    case 'UNPAIRED':
    case 'UNBOUND_PARTITION':
    case 'CONFIRMATION_REQUIRED':
      return 'FORBIDDEN';
    case 'STALE_CONTEXT_VERSION':
    case 'HANDLE_SESSION_EXPIRED':
    case 'IDENTITY_UNCERTAIN':
      return 'STALE_CONTEXT';
    case 'INVALID_WINDOW_DAYS':
    case 'INVALID_MUTATION_ID':
    case 'MUTATION_ID_CONFLICT':
    case 'INVALID_PAYLOAD_SHAPE':
    case 'FORBIDDEN_CONTENT_FIELD':
    case 'UNKNOWN_METRIC_CODE':
      return 'INVALID_INPUT';
    case 'CORE_UNAVAILABLE':
      return 'UNAVAILABLE';
    default:
      return 'STORAGE_ERROR';
  }
}

export function createExtensionInsightsService(
  deps: ExtensionInsightsDeps,
): ExtensionInsightsService {
  const isHistoryEnabled = localHistoryAvailable && (deps.historyExperimentEnabled ?? true);
  const runHistoryStorage: RunInsightsHistoryFn =
    deps.runInsightsHistoryFn ?? runInsightsHistory;
  async function listPartitions(
    input: InsightsListPartitionsRequest,
  ): Promise<InsightsListPartitionsReply> {
    if (!validInsightsListPartitionsMessage(input)) {
      return { ok: false, code: 'INVALID_INPUT', message: '请求参数无效' };
    }
    const cleanViewer = handleOf(input.viewer);
    if (!cleanViewer || cleanViewer !== input.viewer) {
      return { ok: false, code: 'INVALID_INPUT', message: '请求参数无效' };
    }

    const initialTabId = await verifyLiveTabId(deps.activeTabFn, cleanViewer, input.sourceTabId);
    if (initialTabId === null) {
      return { ok: false, code: 'STALE_CONTEXT', message: STALE_CONTEXT_MESSAGE };
    }

    try {
      const liveOwner = await deps.verifyOwner?.(cleanViewer, initialTabId);
      const readResult = await deps.backend.read<
        | { readonly ok: true; readonly partitions: readonly InsightsPartitionOption[] }
        | { readonly ok: false; readonly code: 'STORAGE_ERROR'; readonly message: string }
      >(
        state => {
          const partitions: InsightsPartitionOption[] = [];
          for (const ledger of state.ledgers.values()) {
            const owner = ledger?.stableAccountId ?? ledger?.recall?.ownerAccountId;
            if (!ledger || ledger.displayHandle !== cleanViewer ||
                (owner != null && (!liveOwner || !isValidRecallAccountId(liveOwner) || owner !== liveOwner ||
                  (ledger.recall?.ownerAccountId && ledger.recall.ownerAccountId !== liveOwner)))) {
              continue;
            }
            if (
              !isValidPartitionId(ledger.partitionId) ||
              !isKnownAuthorityMode(ledger.mode) ||
              !isPositiveSafeInt(ledger.authorityEpoch)
            ) {
              return {
                ok: false,
                code: 'STORAGE_ERROR',
                message: '无法识别当前资料库状态，请稍后重试',
              };
            }
            partitions.push({
              partitionId: ledger.partitionId,
              mode: ledger.mode,
              authorityEpoch: ledger.authorityEpoch,
            });
          }
          return { ok: true, partitions };
        },
        { tables: ['ledgers'] },
      );
      if (!readResult.ok) {
        return readResult;
      }

      // Re-verify the exact original `(cleanViewer, initialTabId)` after awaiting IndexedDB.
      const finalTabId = await verifyLiveTabId(deps.activeTabFn, cleanViewer, initialTabId);
      if (finalTabId !== initialTabId ||
          (liveOwner && await deps.verifyOwner?.(cleanViewer, initialTabId) !== liveOwner)) {
        return { ok: false, code: 'STALE_CONTEXT', message: STALE_CONTEXT_MESSAGE };
      }

      return readResult;
    } catch (error) {
      return mapStorageError(error);
    }
  }

  async function readBookmarkRates(
    input: InsightsBookmarkRatesRequest,
  ): Promise<InsightsBookmarkRatesReply> {
    const rawSeq =
      input && typeof input === 'object' && 'querySeq' in input && isPositiveSafeInt(input.querySeq)
        ? input.querySeq
        : undefined;
    if (!validInsightsBookmarkRatesMessage(input) || rawSeq === undefined) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: '请求参数无效',
        ...(rawSeq !== undefined ? { querySeq: rawSeq } : {}),
      };
    }
    const querySeq = rawSeq;
    const cleanViewer = handleOf(input.viewer);
    if (!cleanViewer || cleanViewer !== input.viewer) {
      return { ok: false, code: 'INVALID_INPUT', message: '请求参数无效', querySeq };
    }

    const initialTabId = await verifyLiveTabId(deps.activeTabFn, cleanViewer, input.sourceTabId);
    if (initialTabId === null) {
      return {
        ok: false,
        code: 'STALE_CONTEXT',
        message: STALE_CONTEXT_MESSAGE,
        querySeq,
      };
    }

    const rawPartitionId = typeof input.partitionId === 'string' ? input.partitionId.trim() : '';
    if (!rawPartitionId) {
      return {
        ok: false,
        code: 'PARTITION_REQUIRED',
        message: '请先选择账号资料库',
        querySeq,
      };
    }
    if (!isValidPartitionId(rawPartitionId)) {
      return {
        ok: false,
        code: 'INVALID_PARTITION',
        message: '资料库标识无效',
        querySeq,
      };
    }

    let resolvedTimeZone: string;
    let resolvedNowMs: number;
    try {
      resolvedTimeZone = deps.timeZone();
      resolvedNowMs = deps.now();
    } catch {
      return {
        ok: false,
        code: 'INVALID_TIME_ZONE',
        message: '无法识别本机时区，请检查系统时区设置后重试',
        querySeq,
      };
    }

    try {
      // 1. Pre-verify scoped ledger without touching `bookmarks` (protects sealed backups & cross-account data).
      const preLedger = await deps.backend.read(
        state => state.ledgers.get(rawPartitionId) ?? null,
        { partitionId: rawPartitionId, tables: ['ledgers'] },
      );
      const preGate = checkLedgerGate(
        preLedger,
        cleanViewer,
        input.expectedAuthorityEpoch,
        querySeq,
      );
      if (preGate) {
        return preGate;
      }
      const lockedEpoch = preLedger!.authorityEpoch;
      const owner = preLedger!.stableAccountId;
      const knownOwner = owner ?? preLedger!.recall?.ownerAccountId;
      const unauthorized = {
        ok: false, code: 'FORBIDDEN', message: '无法核实当前账号，请重新选择资料库', querySeq,
      } as const;
      if (knownOwner != null && (!isValidRecallAccountId(knownOwner) || await deps.verifyOwner?.(cleanViewer, initialTabId) !== knownOwner ||
          (preLedger!.recall?.ownerAccountId && preLedger!.recall.ownerAccountId !== knownOwner))) return unauthorized;

      // Use the same snapshot for the calendar and bookmarks, only after owner verification.
      const historyEligible = Boolean(owner && isHistoryEnabled);
      const snapshotResult = await deps.backend.read<InsightsBookmarkRatesReply>(
        state => {
          const snapshotLedger = state.ledgers.get(rawPartitionId);
          const gate = checkLedgerGate(snapshotLedger, cleanViewer, lockedEpoch, querySeq);
          if (gate) {
            return gate;
          }

          if (snapshotLedger?.stableAccountId !== owner ||
              snapshotLedger?.recall?.ownerAccountId !== preLedger?.recall?.ownerAccountId) return unauthorized;

          const calendar = historyEligible
            ? readInsightsTimeZone(state, rawPartitionId, lockedEpoch, resolvedTimeZone)
            : { ok: true, timeZone: resolvedTimeZone } as const;
          if (!calendar.ok) {
            return {
              ok: false, code: calendar.code, querySeq,
              message: calendar.code === 'INVALID_TIME_ZONE'
                ? '无法识别资料库统计时区，请核对时区设置'
                : '无法读取资料库统计设置，请重试',
            };
          }

          const activeBookmarks: Pick<StoredBookmarkRecord, 'savedAtMs' | 'status'>[] = [];
          const keyPrefix = `${rawPartitionId}:`;
          for (const [key, bm] of state.bookmarks.entries()) {
            if (!key.startsWith(keyPrefix) || bm.partitionId !== rawPartitionId) {
              continue;
            }
            activeBookmarks.push({
              savedAtMs: bm.savedAtMs,
              status: bm.status,
            });
          }

          const computed = computeFixed30DayBookmarkRates({
            bookmarks: activeBookmarks,
            nowMs: resolvedNowMs,
            timeZone: calendar.timeZone,
          });
          if (!computed.ok) {
            if (computed.code === 'INVALID_TIME_ZONE') {
              return {
                ok: false,
                code: 'INVALID_TIME_ZONE',
                message: '无法识别本机时区，请检查系统时区设置后重试',
                querySeq,
              };
            }
            return {
              ok: false,
              code: 'STORAGE_ERROR',
              message: '无法计算当前资料库的近 30 天收藏状态，请检查系统时间后重试',
              querySeq,
            };
          }

          const { summary } = computed;
          return {
            ok: true,
            querySeq,
            authorityEpoch: lockedEpoch,
            summary: {
              timeZone: summary.range.timeZone,
              startDate: summary.range.startDate,
              endDate: summary.range.endDate,
              totalActiveCount: summary.totalActiveCount,
              readCount: summary.readCount,
              archivedCount: summary.archivedCount,
              unreadCount: summary.unreadCount,
              processedCount: summary.processedCount,
              readingCompletionRate: {
                fractionText: summary.readingCompletionRate.fractionText,
                percentageText: summary.readingCompletionRate.percentageText,
              },
              processedRate: {
                fractionText: summary.processedRate.fractionText,
                percentageText: summary.processedRate.percentageText,
              },
            },
          };
        },
        { partitionId: rawPartitionId, tables: historyEligible
          ? ['ledgers', 'bookmarks', 'insightsAcceptance']
          : ['ledgers', 'bookmarks'] },
      );
      if (!snapshotResult.ok) {
        return snapshotResult;
      }

      // 3. Post-read scoped ledger re-verification: confirm original epoch, EXT_IDB mode, and IDLE freeze state held.
      const postLedger = await deps.backend.read(
        state => state.ledgers.get(rawPartitionId) ?? null,
        { partitionId: rawPartitionId, tables: ['ledgers'] },
      );
      const postGate = checkLedgerGate(postLedger, cleanViewer, lockedEpoch, querySeq);
      if (postGate) {
        return postGate;
      }

      // 4. Post-IDB live tab & viewer re-verification: confirm original `(cleanViewer, initialTabId)` did not switch.
      const finalTabId = await verifyLiveTabId(deps.activeTabFn, cleanViewer, initialTabId);
      if (finalTabId !== initialTabId) {
        return {
          ok: false,
          code: 'STALE_CONTEXT',
          message: STALE_CONTEXT_MESSAGE,
          querySeq,
        };
      }

      if (postLedger?.stableAccountId !== owner ||
          postLedger?.recall?.ownerAccountId !== preLedger?.recall?.ownerAccountId ||
          (knownOwner && await deps.verifyOwner?.(cleanViewer, finalTabId) !== knownOwner)) return unauthorized;
      return { ...snapshotResult, historyEligible };
    } catch (error) {
      return mapStorageError(error, querySeq);
    }
  }

  async function runHistory(input: InsightsHistoryRequest | unknown): Promise<HistoryReply> {
    if (!isHistoryEnabled) {
      return { ok: false, code: 'UNAVAILABLE' };
    }
    if (!validInsightsHistoryMessage(input)) {
      return { ok: false, code: 'INVALID_INPUT' };
    }
    const cleanViewer = handleOf(input.viewer);
    if (!cleanViewer || cleanViewer !== input.viewer) {
      return { ok: false, code: 'INVALID_INPUT' };
    }

    const initialTabId = await verifyLiveTabId(deps.activeTabFn, cleanViewer, input.sourceTabId);
    if (initialTabId === null) {
      return { ok: false, code: 'STALE_CONTEXT' };
    }

    const rawPartitionId = input.command.partitionId;
    const trimmedPartitionId = rawPartitionId.trim();
    if (!trimmedPartitionId) {
      return { ok: false, code: 'PARTITION_REQUIRED' };
    }
    if (trimmedPartitionId !== rawPartitionId || !isValidPartitionId(trimmedPartitionId)) {
      return { ok: false, code: 'INVALID_PARTITION' };
    }

    let resolvedTimeZone: string;
    let resolvedNowMs: number;
    try {
      resolvedTimeZone = deps.timeZone();
      resolvedNowMs = deps.now();
    } catch {
      return { ok: false, code: 'INVALID_TIME_ZONE' };
    }
    if (!validateInsightsTimeZone(resolvedTimeZone).ok) {
      return { ok: false, code: 'INVALID_TIME_ZONE' };
    }
    if (
      typeof resolvedNowMs !== 'number' ||
      !Number.isSafeInteger(resolvedNowMs) ||
      resolvedNowMs < 0
    ) {
      return { ok: false, code: 'STORAGE_ERROR' };
    }

    try {
      const preLedger = await deps.backend.read(
        state => state.ledgers.get(trimmedPartitionId) ?? null,
        { partitionId: trimmedPartitionId, tables: ['ledgers'] },
      );
      const preGate = checkHistoryLedgerGate(
        preLedger,
        cleanViewer,
        input.command.authorityEpoch,
      );
      if (preGate) {
        return { ok: false, code: preGate };
      }
      const lockedEpoch = preLedger!.authorityEpoch;

      if (input.command.op !== 'read') {
        const preMutTabId = await verifyLiveTabId(deps.activeTabFn, cleanViewer, initialTabId);
        if (preMutTabId !== initialTabId) {
          return { ok: false, code: 'STALE_CONTEXT' };
        }
      }

      const cleanCommand: HistoryCommand =
        input.command.op === 'read'
          ? {
              partitionId: trimmedPartitionId,
              authorityEpoch: lockedEpoch,
              querySeq: input.command.querySeq,
              windowDays: input.command.windowDays,
              op: 'read',
            }
          : input.command.op === 'setEnabled'
            ? {
                partitionId: trimmedPartitionId,
                authorityEpoch: lockedEpoch,
                querySeq: input.command.querySeq,
                windowDays: input.command.windowDays,
                op: 'setEnabled',
                expectedRev: input.command.expectedRev!,
                enabled: input.command.enabled!,
                mutationId: input.command.mutationId!,
              }
            : {
                partitionId: trimmedPartitionId,
                authorityEpoch: lockedEpoch,
                querySeq: input.command.querySeq,
                windowDays: input.command.windowDays,
                op: 'clear',
                expectedRev: input.command.expectedRev!,
                mutationId: input.command.mutationId!,
              };

      const verifiedAccountId = await deps.verifyOwner?.(cleanViewer, initialTabId);
      if (!verifiedAccountId || verifiedAccountId !== preLedger?.stableAccountId) {
        return { ok: false, code: 'FORBIDDEN' };
      }
      const rawReply = await runHistoryStorage(deps.backend, cleanCommand, {
        verifiedAccountId,
        viewer: cleanViewer,
        nowMs: resolvedNowMs,
        timeZone: resolvedTimeZone,
      });

      if (!rawReply || typeof rawReply !== 'object') {
        return { ok: false, code: 'STORAGE_ERROR' };
      }

      if (rawReply.ok && cleanCommand.op !== 'read') {
        deps.onHistoryMutated?.(trimmedPartitionId);
      }

      const postLedger = await deps.backend.read(
        state => state.ledgers.get(trimmedPartitionId) ?? null,
        { partitionId: trimmedPartitionId, tables: ['ledgers'] },
      );
      const postGate = checkHistoryLedgerGate(postLedger, cleanViewer, lockedEpoch);

      const finalTabId = await verifyLiveTabId(deps.activeTabFn, cleanViewer, initialTabId);
      if (finalTabId !== initialTabId) {
        return { ok: false, code: 'STALE_CONTEXT' };
      }
      if (postGate) {
        return { ok: false, code: postGate };
      }

      if (postLedger?.stableAccountId !== verifiedAccountId ||
          await deps.verifyOwner?.(cleanViewer, initialTabId) !== verifiedAccountId) {
        return { ok: false, code: 'STALE_CONTEXT' };
      }
      if (!rawReply.ok) {
        return { ok: false, code: mapHistoryErrorCode(rawReply.code) };
      }

      const cleanReport = sanitizeHistoryReportPayload(rawReply.report, cleanCommand);
      if (!cleanReport) {
        return { ok: false, code: 'STORAGE_ERROR' };
      }

      return { ok: true, report: cleanReport };
    } catch {
      return { ok: false, code: 'STORAGE_ERROR' };
    }
  }

  return {
    listPartitions,
    readBookmarkRates,
    runHistory,
  };
}
