import {
  isValidPartitionId,
  type AuthorityLedgerRecord,
  type AuthorityMode,
  type StoredBookmarkRecord,
} from '@xh/contracts';
import { computeFixed30DayBookmarkRates, handleOf } from '@xh/domain';
import {
  validInsightsBookmarkRatesMessage,
  validInsightsListPartitionsMessage,
  type InsightsBookmarkRatesReply,
  type InsightsBookmarkRatesRequest,
  type InsightsListPartitionsReply,
  type InsightsListPartitionsRequest,
  type InsightsPartitionOption,
} from '../../../messaging/registry';
import type { ExtensionDbBackend } from '../../core/storage/repositories';

export interface ExtensionInsightsDeps {
  readonly backend: ExtensionDbBackend;
  readonly activeTabFn: (viewer: string, explicitTabId?: number) => Promise<number>;
  readonly now: () => number;
  readonly timeZone: () => string;
}

export interface ExtensionInsightsService {
  readonly listPartitions: (
    input: InsightsListPartitionsRequest,
  ) => Promise<InsightsListPartitionsReply>;
  readonly readBookmarkRates: (
    input: InsightsBookmarkRatesRequest,
  ) => Promise<InsightsBookmarkRatesReply>;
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

export function createExtensionInsightsService(
  deps: ExtensionInsightsDeps,
): ExtensionInsightsService {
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
      const readResult = await deps.backend.read<
        | { readonly ok: true; readonly partitions: readonly InsightsPartitionOption[] }
        | { readonly ok: false; readonly code: 'STORAGE_ERROR'; readonly message: string }
      >(
        state => {
          const partitions: InsightsPartitionOption[] = [];
          for (const ledger of state.ledgers.values()) {
            if (!ledger || ledger.displayHandle !== cleanViewer) {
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
      if (finalTabId !== initialTabId) {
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

      // 2. Single atomic read-only snapshot of `[ledgers, bookmarks]` scoped strictly to `rawPartitionId`.
      const snapshotResult = await deps.backend.read<InsightsBookmarkRatesReply>(
        state => {
          const snapshotLedger = state.ledgers.get(rawPartitionId);
          const gate = checkLedgerGate(snapshotLedger, cleanViewer, lockedEpoch, querySeq);
          if (gate) {
            return gate;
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
            timeZone: resolvedTimeZone,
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
        { partitionId: rawPartitionId, tables: ['ledgers', 'bookmarks'] },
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

      return snapshotResult;
    } catch (error) {
      return mapStorageError(error, querySeq);
    }
  }

  return {
    listPartitions,
    readBookmarkRates,
  };
}
