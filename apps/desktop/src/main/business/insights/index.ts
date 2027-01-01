import { isValidPartitionId } from '@xh/contracts';
import type { AuthorityLedgerRecord } from '@xh/contracts';
import type { BookmarkLiveInsightsSnapshotResult } from '@xh/data-service';
import { validateInsightsTimeZone } from '@xh/domain';

import type {
  DesktopBookmarkLiveInsightsErrorCode,
  DesktopBookmarkLiveInsightsOutput,
  DesktopInsightsQueryInput,
} from '../../../ipc/registry';

type CoreInsightsErrorCode = Extract<BookmarkLiveInsightsSnapshotResult, { ok: false }>['code'];

export interface DesktopInsightsHostDeps {
  readonly isCoreAvailable: () => boolean;
  readonly getSelectedPartitionId: () => string | null;
  readonly getPartitionRevision: (partitionId: string) => number;
  readonly getDesktopRevision?: () => number;
  readonly getNowMs: () => number;
  readonly getTimeZone: () => string;
  readonly getAuthorityState: (partitionId: string) => Promise<AuthorityLedgerRecord | null>;
  readonly queryCoreInsights: (input: {
    partitionId: string;
    nowMs: number;
    timeZone: string;
    expectedAuthorityEpoch: number;
  }) => Promise<BookmarkLiveInsightsSnapshotResult>;
}

function mapCoreErrorCode(code: CoreInsightsErrorCode): DesktopBookmarkLiveInsightsErrorCode {
  switch (code) {
    case 'CORE_UNAVAILABLE':
      return 'CORE_UNAVAILABLE';
    case 'PARTITION_REQUIRED':
      return 'PARTITION_REQUIRED';
    case 'INVALID_PARTITION':
      return 'INVALID_PARTITION';
    case 'UNMIGRATED_PARTITION':
      return 'UNMIGRATED_PARTITION';
    case 'MIGRATION_FROZEN':
      return 'MIGRATION_FROZEN';
    case 'EPOCH_MISMATCH':
      return 'EPOCH_MISMATCH';
    case 'INVALID_TIME_ZONE':
      return 'INVALID_TIME_ZONE';
    default:
      return 'INSIGHTS_ERROR';
  }
}

function fail(
  input: DesktopInsightsQueryInput,
  code: DesktopBookmarkLiveInsightsErrorCode,
  error: string,
): DesktopBookmarkLiveInsightsOutput {
  return {
    ok: false,
    partitionId: input.partitionId,
    querySeq: input.querySeq,
    code,
    error,
  };
}

/**
 * Orchestrates Desktop Workbench live bookmark insights queries (`F08-INSIGHTS.md §§3, 4.1`, `AC-F08-07/08/11`).
 *
 * Security & authority boundaries:
 * - Injects `nowMs` and host local IANA `timeZone` from Main; Renderer never supplies timestamps or timezones.
 * - Verifies active `selectedPartitionId`, `mode === 'SHARED_SQLITE'`, `migrationPhase === 'IDLE'`,
 *   `authorityEpoch`, and invalidation versions (`partitionRevision` & `desktopRevision`) BEFORE and AFTER
 *   the async Worker snapshot read so invalidated or switched-partition snapshots are never returned.
 */
export async function queryDesktopBookmarkInsights(
  input: DesktopInsightsQueryInput,
  deps: DesktopInsightsHostDeps,
): Promise<DesktopBookmarkLiveInsightsOutput> {
  if (!input.partitionId) {
    return fail(input, 'PARTITION_REQUIRED', '请先选择资料库后查看使用洞察');
  }
  if (!isValidPartitionId(input.partitionId)) {
    return fail(input, 'INVALID_PARTITION', '资料库分区标识无效');
  }
  if (!deps.isCoreAvailable()) {
    return fail(input, 'CORE_UNAVAILABLE', '本地数据服务不可用，暂时无法读取或修改统计');
  }

  const selectedBefore = deps.getSelectedPartitionId();
  if (!selectedBefore) {
    return fail(input, 'PARTITION_REQUIRED', '请先选择资料库后查看使用洞察');
  }
  if (selectedBefore !== input.partitionId) {
    return fail(input, 'STALE_CONTEXT', '当前激活资料库已切换，已拒绝跨分区读取');
  }

  const rawTimeZone = deps.getTimeZone();
  const tzCheck = validateInsightsTimeZone(rawTimeZone);
  if (!tzCheck.ok) {
    return fail(
      input,
      'INVALID_TIME_ZONE',
      '本机时区标识无效，无法按本地自然日计算近 30 天收藏状态',
    );
  }

  const partitionRevBefore = deps.getPartitionRevision(input.partitionId);
  const desktopRevBefore = deps.getDesktopRevision?.() ?? 0;

  let ledgerBefore: AuthorityLedgerRecord | null;
  try {
    ledgerBefore = await deps.getAuthorityState(input.partitionId);
  } catch {
    return fail(input, 'CORE_UNAVAILABLE', '本地数据服务不可用，暂时无法读取或修改统计');
  }

  if (!deps.isCoreAvailable()) {
    return fail(input, 'CORE_UNAVAILABLE', '本地数据服务不可用，暂时无法读取或修改统计');
  }
  if (deps.getSelectedPartitionId() !== input.partitionId) {
    return fail(input, 'STALE_CONTEXT', '当前激活资料库已切换，已放弃过期查询');
  }
  if (
    deps.getPartitionRevision(input.partitionId) !== partitionRevBefore ||
    (deps.getDesktopRevision?.() ?? 0) !== desktopRevBefore
  ) {
    return fail(input, 'STALE_CONTEXT', '资料库内容已更新，请刷新后重试');
  }
  if (!ledgerBefore) {
    return fail(input, 'INVALID_PARTITION', '资料库分区不存在');
  }
  if (ledgerBefore.mode !== 'SHARED_SQLITE') {
    return fail(input, 'UNMIGRATED_PARTITION', '当前账号尚未同步至桌面资料库');
  }
  if (ledgerBefore.migrationPhase !== 'IDLE') {
    return fail(input, 'MIGRATION_FROZEN', '资料库正在同步迁移中，暂时无法读取统计');
  }

  const expectedAuthorityEpoch = ledgerBefore.authorityEpoch;
  const nowMs = deps.getNowMs();
  let snap: BookmarkLiveInsightsSnapshotResult;
  try {
    snap = await deps.queryCoreInsights({
      partitionId: input.partitionId,
      nowMs,
      timeZone: tzCheck.timeZone,
      expectedAuthorityEpoch,
    });
  } catch {
    return fail(input, 'CORE_UNAVAILABLE', '本地数据服务不可用，暂时无法读取或修改统计');
  }

  if (!deps.isCoreAvailable()) {
    return fail(input, 'CORE_UNAVAILABLE', '本地数据服务不可用，暂时无法读取或修改统计');
  }
  if (deps.getSelectedPartitionId() !== input.partitionId) {
    return fail(input, 'STALE_CONTEXT', '当前激活资料库已切换，已放弃过期查询');
  }

  let ledgerAfter: AuthorityLedgerRecord | null;
  try {
    ledgerAfter = await deps.getAuthorityState(input.partitionId);
  } catch {
    return fail(input, 'CORE_UNAVAILABLE', '本地数据服务不可用，暂时无法读取或修改统计');
  }

  if (!deps.isCoreAvailable()) {
    return fail(input, 'CORE_UNAVAILABLE', '本地数据服务不可用，暂时无法读取或修改统计');
  }
  if (deps.getSelectedPartitionId() !== input.partitionId) {
    return fail(input, 'STALE_CONTEXT', '当前激活资料库已切换，已放弃过期查询');
  }
  if (!ledgerAfter || ledgerAfter.mode !== 'SHARED_SQLITE') {
    return fail(input, 'UNMIGRATED_PARTITION', '当前账号已切回浏览器独立存储或尚未完成迁移');
  }
  if (ledgerAfter.migrationPhase !== 'IDLE') {
    return fail(input, 'MIGRATION_FROZEN', '资料库正在同步迁移中，暂时无法读取统计');
  }
  if (ledgerAfter.authorityEpoch !== expectedAuthorityEpoch) {
    return fail(input, 'EPOCH_MISMATCH', '资料库状态已更新，请刷新后重试');
  }

  if (!snap.ok) {
    return fail(input, mapCoreErrorCode(snap.code), snap.error);
  }
  if (snap.authorityEpoch !== expectedAuthorityEpoch) {
    return fail(input, 'EPOCH_MISMATCH', '资料库状态已更新，请刷新后重试');
  }
  if (
    snap.partitionRevision !== partitionRevBefore ||
    deps.getPartitionRevision(input.partitionId) !== partitionRevBefore ||
    (deps.getDesktopRevision?.() ?? 0) !== desktopRevBefore
  ) {
    return fail(input, 'STALE_CONTEXT', '资料库内容已更新，请刷新后重试');
  }

  return {
    ok: true,
    partitionId: snap.partitionId,
    querySeq: input.querySeq,
    authorityEpoch: snap.authorityEpoch,
    partitionRevision: snap.partitionRevision,
    summary: snap.summary,
  };
}
