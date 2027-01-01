import { upload, download } from './transfer';
import { computeBundleSha256Async } from '../../core/storage/digest';
import {
  hasRecallState,
  type AuthRequestToken,
  type AuthorityLedgerRecord,
  type StorageErrorCode,
  type StorageResult,
} from '@xh/contracts';
import { parseAuthorityInspectionResponse } from '../../core/native-messaging/core-rpc-client';
import type { ExtensionStorageRouterOptions } from '../../core/ports';

export type MigrationFaultStep =
  | 'after_source_freeze'
  | 'corrupt_sha256'
  | 'before_core_commit'
  | 'drop_commit_receipt';

declare const __XH_TEST__: boolean;

export function createMigrations(
  {
    extIdb,
    sharedRpc,
    cache,
    loadPairingAuth,
    beforeMigrationFreeze,
    afterMigrationSettled,
  }: ExtensionStorageRouterOptions,
  authTokens: Map<string, AuthRequestToken>,
) {
  async function resolveAuth(partitionId: string): Promise<AuthRequestToken | undefined> {
    if (loadPairingAuth) {
      const persisted = await loadPairingAuth(partitionId);
      if (persisted) {
        authTokens.set(partitionId, persisted);
        return persisted;
      }
      authTokens.delete(partitionId);
      return undefined;
    }
    return authTokens.get(partitionId);
  }

  /**
   * Pre-freeze capability and protocol compatibility preflight (`DATA-AND-CONTRACTS.md §4.2.1` & `engine-notes.md`).
   * Relies strictly on top-level `recallSupported`, `hasRecallState`, and `grant` returned by `core.getAuthorityState`
   * (never reads redacted `ledger.recall` and never probes `core.migrationStatus`).
   */
  async function preflightMigrationAccess(
    partitionId: string,
    auth: AuthRequestToken,
    localLedger: AuthorityLedgerRecord | null,
  ): Promise<{ ok: true } | { ok: false; code: StorageErrorCode; error: string }> {
    const localHasRecall = hasRecallState(localLedger?.recall);
    const remote = parseAuthorityInspectionResponse(
      await sharedRpc.invokeRaw('core.getAuthorityState', { partitionId }, auth),
    );

    if (!remote.ok) {
      if (remote.code === 'FORBIDDEN') {
        return {
          ok: false,
          code: 'FORBIDDEN',
          error: '请在桌面配对管理中检查权限',
        };
      }
      return {
        ok: false,
        code: remote.code,
        error: remote.error,
      };
    }

    // Reject legacy or incompatible peers lacking explicit protocol proof before freezing
    if (
      !remote.recallSupported ||
      typeof remote.hasRecallState !== 'boolean' ||
      !remote.grant
    ) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: '桌面服务版本暂不支持当前资料格式或未返回完整权限证明，请先升级桌面端',
      };
    }

    const caps = remote.grant.capabilities;
    if (!caps.includes('read_search') || !caps.includes('import_delete')) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: '请在桌面配对管理中检查权限',
      };
    }

    const involvesRecall = localHasRecall || remote.hasRecallState === true;
    if (involvesRecall) {
      if (!caps.includes('manage_settings')) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          error: '请在桌面配对管理中检查权限',
        };
      }
      if (!remote.grant.recallManagementGranted) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          error: '迁移涉及回顾设置或隐藏记录，请先申请管理回顾并在桌面端确认',
        };
      }
    }

    return { ok: true };
  }

  /**
   * Reconciles a partition stuck in `FWD_COMMITTING` or `REV_COMMITTING` after a lost receipt or crash!
   */
  async function reconcilePendingMigration(
    partitionId: string,
    nowMs = Date.now(),
  ): Promise<
    StorageResult<{
      reconciledMode: 'EXT_IDB' | 'SHARED_SQLITE';
      authorityEpoch: number;
      purgedFootprintCount: number;
    }>
  > {
    const localLedger = await extIdb.getAuthorityState(partitionId);
    if (!localLedger) {
      return { ok: false, code: 'INVALID_PARTITION', error: '本地未找到待对账分区' };
    }
    const auth = await resolveAuth(partitionId);
    let coreLedger = await sharedRpc.getAuthorityState(partitionId, auth);
    if (!coreLedger) {
      await afterMigrationSettled?.(partitionId, 'frozen_unknown');
      return {
        ok: false,
        code: 'CORE_UNAVAILABLE',
        error: '桌面本地服务未就绪，保持冻结态等待下次握手对账',
      };
    }

    if (localLedger.activeMigrationId) {
      const status = await sharedRpc.invokeRaw(
        'core.migrationStatus',
        {
          partitionId,
          migrationId: localLedger.activeMigrationId,
        },
        auth,
      );
      let receipt = status.data as { epoch: number | null; direction: string } | undefined;
      const direction = localLedger.mode === 'EXT_IDB' ? 'forward' : 'reverse';
      // A suspended worker may have persisted COMMITTING just before sending commit.
      // Resume only a matching verified session. Never unfreeze an unknown outcome.
      if (
        status.ok &&
        receipt?.epoch === null &&
        receipt.direction === direction &&
        coreLedger.activeMigrationId === localLedger.activeMigrationId &&
        localLedger.migrationPhase === (direction === 'forward' ? 'FWD_COMMITTING' : 'REV_COMMITTING') &&
        coreLedger.migrationPhase === (direction === 'forward' ? 'FWD_COPY_VERIFY' : 'REV_FREEZING')
      ) {
        const session = { partitionId, migrationId: localLedger.activeMigrationId };
        const retry = await sharedRpc.invokeRaw(
          direction === 'forward' ? 'core.migrateCommitForward' : 'core.reverseMigrateCommit',
          session,
          auth,
        );
        if (!retry.ok) {
          await afterMigrationSettled?.(partitionId, 'frozen_unknown');
          return { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '提交尚未核实，保持冻结' };
        }
        const check = await sharedRpc.invokeRaw('core.migrationStatus', session, auth);
        const updated = await sharedRpc.getAuthorityState(partitionId, auth);
        if (!check.ok || !updated) {
          await afterMigrationSettled?.(partitionId, 'frozen_unknown');
          return { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '回执待核实' };
        }
        coreLedger = updated;
        receipt = check.data as { epoch: number | null; direction: string };
      }
      if (
        !status.ok ||
        !receipt ||
        receipt.direction !== direction ||
        receipt.epoch !== coreLedger.authorityEpoch ||
        receipt.epoch <= localLedger.authorityEpoch ||
        coreLedger.migrationPhase !== 'IDLE' ||
        coreLedger.mode === localLedger.mode
      ) {
        await afterMigrationSettled?.(partitionId, 'frozen_unknown');
        return { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '迁移提交尚未核实，保持冻结' };
      }
    }

    if (
      localLedger.migrationPhase === 'FWD_COMMITTING' &&
      localLedger.activeMigrationId &&
      coreLedger.mode === 'SHARED_SQLITE'
    ) {
      const confirmed = await extIdb.confirmForwardMigrationCommitted({
        partitionId,
        migrationId: localLedger.activeMigrationId,
        newAuthorityEpoch: coreLedger.authorityEpoch,
        nowMs,
      });
      if (!confirmed.ok) return confirmed;
      await afterMigrationSettled?.(partitionId, 'committed_shared');
      return {
        ok: true,
        reconciledMode: 'SHARED_SQLITE',
        authorityEpoch: confirmed.ledger.authorityEpoch,
        purgedFootprintCount: confirmed.purgedFootprintCount,
      };
    }

    if (
      localLedger.activeMigrationId &&
      coreLedger.mode === 'EXT_IDB' &&
      coreLedger.migrationPhase === 'IDLE'
    ) {
      if (localLedger.mode === 'SHARED_SQLITE') {
        const revDone = await extIdb.commitReverseMigration({
          partitionId,
          migrationId: localLedger.activeMigrationId,
          newAuthorityEpoch: coreLedger.authorityEpoch,
          nowMs,
        });
        if (!revDone.ok) return revDone;
        await afterMigrationSettled?.(partitionId, 'committed_ext');
        return {
          ok: true,
          reconciledMode: 'EXT_IDB',
          authorityEpoch: revDone.ledger.authorityEpoch,
          purgedFootprintCount: 0,
        };
      }
      const aborted = await extIdb.abortForwardMigration({
        partitionId,
        migrationId: localLedger.activeMigrationId,
        nowMs,
      });
      if (!aborted.ok) return aborted;
      await afterMigrationSettled?.(partitionId, 'aborted_ext');
      return {
        ok: true,
        reconciledMode: 'EXT_IDB',
        authorityEpoch: aborted.ledger.authorityEpoch,
        purgedFootprintCount: 0,
      };
    }

    return {
      ok: true,
      reconciledMode: localLedger.mode,
      authorityEpoch: localLedger.authorityEpoch,
      purgedFootprintCount: 0,
    };
  }

  /**
   * Executes 4-phase Forward Migration (`EXT_IDB -> SHARED_SQLITE`) with pre-freeze recall capability preflight
   * and immediate old footprint purge!
   */
  async function migratePartitionToSharedCore(params: {
    partitionId: string;
    migrationId: string;
    stableAccountId?: string | null;
    nowMs?: number;
    faultStep?: MigrationFaultStep;
  }): Promise<
    StorageResult<{
      authorityEpoch: number;
      purgedFootprintCount: number;
      mergedStats: { bookmarks: number; validFootprints: number; activeReminders: number };
    }>
  > {
    const nowMs = params.nowMs ?? Date.now();
    const auth = await resolveAuth(params.partitionId);
    if (!auth) {
      return { ok: false, code: 'UNPAIRED', error: '迁移前必须先完成 Profile 令牌配对' };
    }

    const preLedger = await extIdb.getAuthorityState(params.partitionId);
    if (!preLedger) {
      return { ok: false, code: 'INVALID_PARTITION', error: '分区不存在' };
    }
    if (preLedger.migrationPhase === 'IDLE') {
      const precheck = await preflightMigrationAccess(params.partitionId, auth, preLedger);
      if (!precheck.ok) {
        return precheck;
      }
    }

    await beforeMigrationFreeze?.(params.partitionId);

    // Phase 1: Freeze `EXT_IDB` writes & export non-expired bundle
    const frozen = await extIdb.freezeForForwardMigration({
      partitionId: params.partitionId,
      migrationId: params.migrationId,
      nowMs,
    });
    if (!frozen.ok) {
      await afterMigrationSettled?.(params.partitionId, 'aborted_ext');
      return frozen;
    }

    // Re-check bundle settings in case recall state changed right before freeze transaction
    if (hasRecallState(frozen.bundle.settings.recall)) {
      const postFreezeCheck = await preflightMigrationAccess(params.partitionId, auth, frozen.ledger);
      if (!postFreezeCheck.ok) {
        await extIdb.abortForwardMigration({
          partitionId: params.partitionId,
          migrationId: params.migrationId,
          nowMs,
        });
        await afterMigrationSettled?.(params.partitionId, 'aborted_ext');
        return postFreezeCheck;
      }
    }

    if (__XH_TEST__ && params.faultStep === 'after_source_freeze') {
      await extIdb.abortForwardMigration({
        partitionId: params.partitionId,
        migrationId: params.migrationId,
        nowMs,
      });
      await afterMigrationSettled?.(params.partitionId, 'aborted_ext');
      return {
        ok: false,
        code: 'CORE_UNAVAILABLE',
        error: '拷贝阶段中断：已自动解除源端写冻结并保留原 EXT_IDB 数据',
      };
    }

    // Phase 2: Compute SHA-256 & stage in Core SQLite
    const bundleSha =
      __XH_TEST__ && params.faultStep === 'corrupt_sha256'
        ? '0000000000000000000000000000000000000000000000000000000000000000'
        : await computeBundleSha256Async(frozen.bundle);

    const stageRes = await upload(sharedRpc, auth, frozen.bundle, bundleSha, nowMs);
    if (
      !stageRes.ok &&
      stageRes.code !== 'INVALID_INPUT' &&
      stageRes.code !== 'FORBIDDEN' &&
      stageRes.code !== 'UNPAIRED'
    ) {
      await afterMigrationSettled?.(params.partitionId, 'frozen_unknown');
      return { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '迁移中断，保持冻结，请使用原迁移编号续传' };
    }
    if (!stageRes.ok || (__XH_TEST__ && params.faultStep === 'before_core_commit')) {
      const aborted = await sharedRpc.invokeRaw(
        'core.migrateAbortForward',
        { partitionId: params.partitionId, migrationId: params.migrationId, nowMs },
        auth,
      );
      if (!aborted.ok && stageRes.code !== 'FORBIDDEN' && stageRes.code !== 'UNPAIRED') {
        await afterMigrationSettled?.(params.partitionId, 'frozen_unknown');
        return { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '撤销状态待核对' };
      }
      await extIdb.abortForwardMigration({
        partitionId: params.partitionId,
        migrationId: params.migrationId,
        nowMs,
      });
      await afterMigrationSettled?.(params.partitionId, 'aborted_ext');
      const code: StorageErrorCode =
        stageRes.code === 'FORBIDDEN'
          ? 'FORBIDDEN'
          : stageRes.code === 'UNPAIRED'
            ? 'UNPAIRED'
            : 'INVALID_INPUT';
      return {
        ok: false,
        code,
        error: String(stageRes.error ?? '提交前中断：已清理 SQLite 暂存表并回滚回 EXT_IDB'),
      };
    }

    // Phase 3: Persist `FWD_COMMITTING` locally BEFORE sending commit RPC so lost receipt keeps freeze intact!
    const committing = await extIdb.markForwardCommitting({
      partitionId: params.partitionId,
      migrationId: params.migrationId,
      nowMs,
    });
    if (!committing.ok) return committing;

    // Phase 4: Commit in Core SQLite
    const commitRes = await sharedRpc.invokeRaw(
      'core.migrateCommitForward',
      { partitionId: params.partitionId, migrationId: params.migrationId, nowMs },
      auth,
    );

    if (__XH_TEST__ && params.faultStep === 'drop_commit_receipt') {
      await afterMigrationSettled?.(params.partitionId, 'frozen_unknown');
      return {
        ok: false,
        code: 'TIMEOUT_UNCONFIRMED',
        error: '切换回执丢失：本地保持 FWD_COMMITTING 写冻结，等待重连对账',
      };
    }

    if (!commitRes.ok) {
      await afterMigrationSettled?.(params.partitionId, 'frozen_unknown');
      return {
        ok: false,
        code: 'TIMEOUT_UNCONFIRMED',
        error: String(commitRes.error ?? 'Core 提交未确认，保持写冻结等待对账'),
      };
    }

    const commitData = commitRes.data as {
      ledger: AuthorityLedgerRecord;
      mergedStats: { bookmarks: number; validFootprints: number; activeReminders: number };
    };

    const confirmed = await extIdb.confirmForwardMigrationCommitted({
      partitionId: params.partitionId,
      migrationId: params.migrationId,
      newAuthorityEpoch: commitData.ledger.authorityEpoch,
      nowMs,
    });
    if (!confirmed.ok) return confirmed;

    await afterMigrationSettled?.(params.partitionId, 'committed_shared');

    return {
      ok: true,
      authorityEpoch: confirmed.ledger.authorityEpoch,
      purgedFootprintCount: confirmed.purgedFootprintCount,
      mergedStats: commitData.mergedStats,
    };
  }

  /**
   * Executes symmetric 4-phase Reverse Migration (`SHARED_SQLITE -> EXT_IDB`) with pre-freeze capability preflight.
   */
  async function reverseMigratePartitionToExtensionIdb(params: {
    partitionId: string;
    migrationId: string;
    nowMs?: number;
    faultStep?: MigrationFaultStep;
    onDuringSourceFreeze?: () => Promise<void>;
  }): Promise<StorageResult<{ authorityEpoch: number; restoredBookmarks: number; restoredFootprints: number }>> {
    const nowMs = params.nowMs ?? Date.now();
    const auth = await resolveAuth(params.partitionId);
    if (!auth) {
      return { ok: false, code: 'UNPAIRED', error: '回迁前需要有效配对令牌' };
    }

    const preLedger = await extIdb.getAuthorityState(params.partitionId);
    if (!preLedger || preLedger.migrationPhase === 'IDLE') {
      const precheck = await preflightMigrationAccess(params.partitionId, auth, preLedger);
      if (!precheck.ok) {
        return precheck;
      }
    }

    await beforeMigrationFreeze?.(params.partitionId);

    // Phase 1: Freeze Core SQLite (`REV_FREEZING`) and export full snapshot
    const exportRes = await sharedRpc.invokeRaw(
      'core.reverseMigrateFreezeAndExport',
      { partitionId: params.partitionId, migrationId: params.migrationId, nowMs },
      auth,
    );
    if (!exportRes.ok) {
      const errCode: StorageErrorCode =
        exportRes.code === 'FORBIDDEN'
          ? 'FORBIDDEN'
          : exportRes.code === 'UNPAIRED'
            ? 'UNPAIRED'
            : exportRes.code === 'MIGRATION_FROZEN'
              ? 'MIGRATION_FROZEN'
              : 'CORE_UNAVAILABLE';
      return {
        ok: false,
        code: errCode,
        error: String(exportRes.error ?? '无法冻结并导出桌面共享库'),
      };
    }

    if (__XH_TEST__ && params.onDuringSourceFreeze) {
      await params.onDuringSourceFreeze();
    }

    const header = exportRes.data as { total: number; sha256: string };
    const bundle = await download(sharedRpc, auth, params.migrationId, header, cache);
    if (!bundle) {
      await afterMigrationSettled?.(params.partitionId, 'frozen_unknown');
      return { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '回迁中断，保持冻结等待续传' };
    }
    const exportData = { bundle, bundleSha256: header.sha256 };
    const verifiedSha =
      __XH_TEST__ && params.faultStep === 'corrupt_sha256'
        ? 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'
        : await computeBundleSha256Async(exportData.bundle);

    if (
      verifiedSha !== exportData.bundleSha256 ||
      (__XH_TEST__ && params.faultStep === 'after_source_freeze') ||
      (__XH_TEST__ && params.faultStep === 'before_core_commit')
    ) {
      await extIdb.abortReverseMigration({
        partitionId: params.partitionId,
        migrationId: params.migrationId,
        nowMs,
      });
      await sharedRpc.invokeRaw(
        'core.reverseMigrateAbort',
        { partitionId: params.partitionId, migrationId: params.migrationId, nowMs },
        auth,
      );
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: '回迁校验或拷贝中断：已清理扩展暂存区并恢复桌面 SHARED_SQLITE 权威',
      };
    }

    // Phase 2: Stage into `extIdb`
    const staged = await extIdb.stageReverseMigrationBundle({
      bundle: exportData.bundle,
      nowMs,
    });
    if (!staged.ok) {
      await sharedRpc.invokeRaw(
        'core.reverseMigrateAbort',
        { partitionId: params.partitionId, migrationId: params.migrationId, nowMs },
        auth,
      );
      return staged;
    }

    // Phase 3: Commit in Core SQLite (`mode = 'EXT_IDB'`, `authorityEpoch + 1`)
    const coreCommit = await sharedRpc.invokeRaw(
      'core.reverseMigrateCommit',
      { partitionId: params.partitionId, migrationId: params.migrationId, nowMs },
      auth,
    );

    if (__XH_TEST__ && params.faultStep === 'drop_commit_receipt') {
      await afterMigrationSettled?.(params.partitionId, 'frozen_unknown');
      return {
        ok: false,
        code: 'TIMEOUT_UNCONFIRMED',
        error: '回迁切换回执丢失：等待重连对账完成解锁',
      };
    }

    if (!coreCommit.ok) {
      await afterMigrationSettled?.(params.partitionId, 'frozen_unknown');
      return {
        ok: false,
        code: 'TIMEOUT_UNCONFIRMED',
        error: String(coreCommit.error ?? '回迁提交未确认'),
      };
    }

    const coreCommitData = coreCommit.data as { ledger: AuthorityLedgerRecord };

    // Phase 4: Atomically swap staged snapshot into live `extIdb` and unlock `EXT_IDB`!
    const localCommit = await extIdb.commitReverseMigration({
      partitionId: params.partitionId,
      migrationId: params.migrationId,
      newAuthorityEpoch: coreCommitData.ledger.authorityEpoch,
      nowMs,
    });
    if (!localCommit.ok) return localCommit;

    await afterMigrationSettled?.(params.partitionId, 'committed_ext');

    return {
      ok: true,
      authorityEpoch: localCommit.ledger.authorityEpoch,
      restoredBookmarks: staged.stagedBookmarks,
      restoredFootprints: staged.stagedFootprints,
    };
  }

  return {
    preflightMigrationAccess,
    reconcilePendingMigration,
    migratePartitionToSharedCore,
    reverseMigratePartitionToExtensionIdb,
  };
}
