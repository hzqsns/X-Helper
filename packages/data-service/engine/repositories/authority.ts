import { writeGate } from '@xh/domain/partition';
import { randomUUID } from 'node:crypto';
import { handleOf } from '@xh/domain';
import { ALL_PAIRING_CAPABILITIES, isValidPartitionId, isValidRecallState } from '@xh/contracts';
import { resolveProfilePartitionBinding, verifyPairingAccess } from '@xh/domain';
import type {
  AuthRequestToken,
  AuthorityLedgerRecord,
  MigrationPhase,
  PairingCapability,
  PairingGrant,
  RecallState,
} from '@xh/contracts';

import type { SqliteCoreEngine } from '../database';
import { CORRUPT_RECALL_STATE_SENTINEL } from './recall';

export function rowToLedger(this: SqliteCoreEngine, row: Record<string, unknown>): AuthorityLedgerRecord {
  let recall: RecallState | undefined;
  if (row.recall_json !== null && row.recall_json !== undefined) {
    if (typeof row.recall_json === 'string') {
      try {
        const parsed: unknown = JSON.parse(row.recall_json);
        recall = isValidRecallState(parsed) ? parsed : CORRUPT_RECALL_STATE_SENTINEL;
      } catch {
        recall = CORRUPT_RECALL_STATE_SENTINEL;
      }
    } else {
      recall = CORRUPT_RECALL_STATE_SENTINEL;
    }
  }
  return {
    partitionId: String(row.partition_id),
    displayHandle: String(row.display_handle),
    displayName: String(row.display_name),
    stableAccountId: row.stable_account_id ? String(row.stable_account_id) : null,
    mode: row.mode === 'EXT_IDB' ? 'EXT_IDB' : 'SHARED_SQLITE',
    authorityEpoch: Number(row.authority_epoch),
    activeMigrationId: row.active_migration_id ? String(row.active_migration_id) : null,
    migrationPhase: String(row.migration_phase) as MigrationPhase,
    footprintState: (row.footprint_state as 'off' | 'active' | 'paused') ?? 'off',
    dailyDigestEnabled: Number(row.daily_digest_enabled) === 1,
    clearEpoch: Number(row.clear_epoch),
    footprintMutationRev: Number(row.footprint_mutation_rev),
    ...(recall !== undefined ? { recall } : {}),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export function getAuthorityState(this: SqliteCoreEngine, partitionId: string): AuthorityLedgerRecord | null {
  const row = this.db
    .prepare('SELECT * FROM authority_ledger WHERE partition_id = ?')
    .get(partitionId) as Record<string, unknown> | undefined;
  return row ? this.rowToLedger(row) : null;
}

export function listPartitions(this: SqliteCoreEngine): AuthorityLedgerRecord[] {
  const rows = this.db
    .prepare('SELECT * FROM authority_ledger ORDER BY partition_id ASC')
    .all() as Record<string, unknown>[];
  return rows.map(r => this.rowToLedger(r));
}

export function ensurePartition(this: SqliteCoreEngine, input: {
  partitionId: string;
  displayHandle: string;
  displayName?: string;
  stableAccountId?: string | null;
  mode?: 'EXT_IDB' | 'SHARED_SQLITE';
  authorityEpoch?: number;
  footprintState?: 'off' | 'active' | 'paused';
  dailyDigestEnabled?: boolean;
  nowMs?: number;
}): AuthorityLedgerRecord {
  if (!isValidPartitionId(input.partitionId)) {
    throw new Error(`Invalid partitionId: ${input.partitionId}`);
  }
  const cleanHandle = handleOf(input.displayHandle);
  if (!cleanHandle) {
    throw new Error(`Invalid displayHandle: ${input.displayHandle}`);
  }
  const nowMs = input.nowMs ?? Date.now();

  return this.inTransaction(() => {
    const existing = this.getAuthorityState(input.partitionId);
    if (existing) return existing;

    const created: AuthorityLedgerRecord = {
      partitionId: input.partitionId,
      displayHandle: cleanHandle,
      displayName: input.displayName ?? `@${cleanHandle}`,
      stableAccountId: input.stableAccountId ?? null,
      mode: input.mode ?? 'SHARED_SQLITE',
      authorityEpoch: input.authorityEpoch ?? 2,
      activeMigrationId: null,
      migrationPhase: 'IDLE',
      footprintState: input.footprintState ?? 'off',
      dailyDigestEnabled: input.dailyDigestEnabled ?? true,
      clearEpoch: 1,
      footprintMutationRev: 0,
      updatedAtMs: nowMs,
    };

    this.db
      .prepare(
        `INSERT INTO authority_ledger (
           partition_id, display_handle, display_name, stable_account_id, mode, authority_epoch,
           active_migration_id, migration_phase, footprint_state, daily_digest_enabled,
           clear_epoch, footprint_mutation_rev, updated_at_ms, recall_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        created.partitionId,
        created.displayHandle,
        created.displayName,
        created.stableAccountId,
        created.mode,
        created.authorityEpoch,
        created.activeMigrationId,
        created.migrationPhase,
        created.footprintState,
        created.dailyDigestEnabled ? 1 : 0,
        created.clearEpoch,
        created.footprintMutationRev,
        created.updatedAtMs,
      );
    return created;
  });
}

export function listPairings(this: SqliteCoreEngine): PairingGrant[] {
  const rows = this.db
    .prepare('SELECT * FROM pairings ORDER BY created_at_ms ASC')
    .all() as Record<string, unknown>[];
  return rows.map(r => {
    const capabilities = JSON.parse(String(r.capabilities_json)) as PairingCapability[];
    const recallManagementGranted =
      Number(r.recall_management_granted ?? 0) === 1 &&
      capabilities.includes('read_search') &&
      capabilities.includes('manage_settings');
    return {
      pairingId: String(r.pairing_id),
      profileLabel: String(r.profile_label),
      partitionId: String(r.partition_id),
      stableAccountId: r.stable_account_id ? String(r.stable_account_id) : null,
      displayHandle: String(r.display_handle),
      sessionEpoch: Number(r.session_epoch),
      authRev: Number(r.auth_rev),
      capabilities,
      recallManagementGranted,
      createdAtMs: Number(r.created_at_ms),
      revokedAtMs: r.revoked_at_ms !== null ? Number(r.revoked_at_ms) : null,
    };
  });
}

export function pairProfile(this: SqliteCoreEngine, input: {
  pairingId?: string;
  profileLabel: string;
  incomingHandle: string;
  incomingStableAccountId?: string | null;
  explicitConfirmPartitionId?: string | null;
  requestedPartitionId?: string;
  confirmedMode?: AuthorityLedgerRecord['mode'] | null;
  confirmedPreviousHandle?: string;
  capabilities?: readonly PairingCapability[];
  recallManagementGranted?: boolean;
  nowMs?: number;
}):
  | { ok: true; grant: PairingGrant; ledger: AuthorityLedgerRecord }
  | { ok: false; code: 'CONFIRMATION_REQUIRED' | 'INVALID_INPUT'; candidatePartitionId?: string; error: string } {
  const cleanHandle = handleOf(input.incomingHandle);
  if (!cleanHandle) {
    return { ok: false, code: 'INVALID_INPUT', error: '无效的 @handle' };
  }
  const nowMs = input.nowMs ?? Date.now();

  return this.inTransaction(() => {
    const existingPartitions = this.listPartitions();
    const existingForBinding = existingPartitions.map(p => ({
      partitionId: p.partitionId,
      displayHandle: p.displayHandle,
      stableAccountId:
        p.stableAccountId ??
        (p.recall && isValidRecallState(p.recall) ? p.recall.ownerAccountId : null),
    }));
    const binding = resolveProfilePartitionBinding({
      existingPartitions: existingForBinding,
      incomingHandle: cleanHandle,
      incomingStableAccountId: input.incomingStableAccountId,
      explicitConfirmPartitionId: input.explicitConfirmPartitionId,
      generatePartitionId: () =>
        input.requestedPartitionId && isValidPartitionId(input.requestedPartitionId) &&
        !existingPartitions.some(p => p.partitionId === input.requestedPartitionId)
          ? input.requestedPartitionId
          : `part_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    });

    if (binding.decision === 'require_user_confirm') {
      return {
        ok: false,
        code: 'CONFIRMATION_REQUIRED',
        candidatePartitionId: binding.candidatePartitionId,
        error: `检测到同名账号 @${cleanHandle}（分区 ${binding.candidatePartitionId}），未经稳定账号 ID 核实或用户显式确认禁止自动合并`,
      };
    }

    if (input.confirmedMode !== undefined) {
      const current = existingPartitions.find(item => item.partitionId === input.requestedPartitionId);
      const currentOwnerId =
        current?.stableAccountId ??
        (current?.recall && isValidRecallState(current.recall) ? current.recall.ownerAccountId : null);
      if (
        binding.partitionId !== input.requestedPartitionId ||
        (current?.mode ?? null) !== input.confirmedMode ||
        (input.confirmedPreviousHandle !== undefined ?
          (!current || current.displayHandle !== input.confirmedPreviousHandle || current.migrationPhase !== 'IDLE' ||
            !currentOwnerId || currentOwnerId !== input.incomingStableAccountId) :
          (current && handleOf(current.displayHandle) !== cleanHandle)) ||
        (input.incomingStableAccountId && currentOwnerId && currentOwnerId !== input.incomingStableAccountId)
      ) {
        return { ok: false, code: 'INVALID_INPUT', error: '分区身份或存储模式已变更，请重新核对' };
      }
      if (current && input.confirmedPreviousHandle !== undefined) {
        this.db.prepare('UPDATE authority_ledger SET display_handle=?,display_name=?,updated_at_ms=? WHERE partition_id=?')
          .run(cleanHandle, current.displayName === '@' + current.displayHandle ? '@' + cleanHandle : current.displayName,
            nowMs, current.partitionId);
      }
      if (current && !current.stableAccountId && input.incomingStableAccountId) {
        this.db.prepare('UPDATE authority_ledger SET stable_account_id=? WHERE partition_id=?')
          .run(input.incomingStableAccountId, current.partitionId);
      }
    }
    const ledger = this.ensurePartition({
      partitionId: binding.partitionId,
      displayHandle: cleanHandle,
      stableAccountId: input.incomingStableAccountId ?? null,
      mode: 'EXT_IDB',
      authorityEpoch: 1,
      nowMs,
    });

    const pairingId = 'pair_' + randomUUID();
    const caps = input.capabilities ?? ALL_PAIRING_CAPABILITIES;
    const recallGranted =
      input.recallManagementGranted === true &&
      caps.includes('read_search') &&
      caps.includes('manage_settings');
    const grant: PairingGrant = {
      pairingId,
      profileLabel: input.profileLabel,
      partitionId: ledger.partitionId,
      stableAccountId: input.incomingStableAccountId ?? ledger.stableAccountId,
      displayHandle: cleanHandle,
      sessionEpoch: 1,
      authRev: 1,
      capabilities: [...caps],
      recallManagementGranted: recallGranted,
      createdAtMs: nowMs,
      revokedAtMs: null,
    };

    this.db
      .prepare(
        `INSERT INTO pairings (
           pairing_id, profile_label, partition_id, stable_account_id, display_handle,
           session_epoch, auth_rev, capabilities_json, created_at_ms, revoked_at_ms,
           recall_management_granted
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        grant.pairingId,
        grant.profileLabel,
        grant.partitionId,
        grant.stableAccountId,
        grant.displayHandle,
        grant.sessionEpoch,
        grant.authRev,
        JSON.stringify(grant.capabilities),
        grant.createdAtMs,
        grant.revokedAtMs,
        recallGranted ? 1 : 0,
      );

    return { ok: true, grant, ledger };
  });
}

export function revokePairing(this: SqliteCoreEngine, pairingId: string, nowMs = Date.now()): { ok: boolean } {
  return this.inTransaction(() => {
    const res = this.db
      .prepare(
        'UPDATE pairings SET revoked_at_ms=?, auth_rev=auth_rev+1, recall_management_granted=0 WHERE pairing_id=? AND revoked_at_ms IS NULL',
      )
      .run(nowMs, pairingId);
    const sessions = this.db.prepare('SELECT partition_id,migration_id FROM migration_sessions WHERE pairing_id=? AND epoch IS NULL')
      .all(pairingId);
    for (const row of sessions) this.cancelUncommitted(String(row.partition_id), String(row.migration_id));
    return { ok: Number(res.changes) > 0 };
  });
}

export function grantRecallManagement(
  this: SqliteCoreEngine,
  pairingId: string,
  options?: {
    expectedPartitionId?: string;
    expectedSessionEpoch?: number;
    expectedAuthRev?: number;
  },
):
  | { ok: true; grant: PairingGrant; token: AuthRequestToken }
  | { ok: false; code: 'UNPAIRED' | 'FORBIDDEN'; error: string } {
  return this.inTransaction(() => {
    const current = this.listPairings().find(g => g.pairingId === pairingId);
    if (!current || current.revokedAtMs !== null) {
      return {
        ok: false,
        code: 'UNPAIRED',
        error: '该浏览器配置尚未配对或已被撤销授权',
      };
    }
    if (
      (options?.expectedPartitionId !== undefined &&
        current.partitionId !== options.expectedPartitionId) ||
      (options?.expectedSessionEpoch !== undefined &&
        current.sessionEpoch !== options.expectedSessionEpoch) ||
      (options?.expectedAuthRev !== undefined &&
        current.authRev !== options.expectedAuthRev)
    ) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: '确认期间分区、会话纪元或授权版本已变更，请重新申请',
      };
    }
    if (
      !current.capabilities.includes('read_search') ||
      !current.capabilities.includes('manage_settings')
    ) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: '缺少 read_search 或 manage_settings 基础权限，请在桌面配对管理中检查权限',
      };
    }
    const casAuthRev = options?.expectedAuthRev ?? current.authRev;
    const res = this.db
      .prepare(
        `UPDATE pairings
         SET recall_management_granted = 1, auth_rev = auth_rev + 1
         WHERE pairing_id = ?
           AND revoked_at_ms IS NULL
           AND partition_id = ?
           AND session_epoch = ?
           AND auth_rev = ?`,
      )
      .run(pairingId, current.partitionId, current.sessionEpoch, casAuthRev);
    if (Number(res.changes) !== 1) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: '确认期间授权状态已变化，未授予回顾管理权限',
      };
    }
    const updated = this.listPairings().find(g => g.pairingId === pairingId);
    if (!updated || updated.revokedAtMs !== null) {
      return {
        ok: false,
        code: 'UNPAIRED',
        error: '该浏览器配置已被撤销授权',
      };
    }
    const token: AuthRequestToken = {
      pairingId: updated.pairingId,
      partitionId: updated.partitionId,
      sessionEpoch: updated.sessionEpoch,
      authRev: updated.authRev,
    };
    return { ok: true, grant: updated, token };
  });
}

export function revokeRecallManagement(
  this: SqliteCoreEngine,
  pairingId: string,
):
  | { ok: true; grant: PairingGrant }
  | { ok: false; code: 'UNPAIRED'; error: string } {
  return this.inTransaction(() => {
    const res = this.db
      .prepare(
        'UPDATE pairings SET recall_management_granted = 0, auth_rev = auth_rev + 1 WHERE pairing_id = ? AND revoked_at_ms IS NULL',
      )
      .run(pairingId);
    const updated = this.listPairings().find(g => g.pairingId === pairingId);
    if (Number(res.changes) === 0 || !updated || updated.revokedAtMs !== null) {
      return { ok: false, code: 'UNPAIRED', error: '该浏览器配置尚未配对或已被撤销授权' };
    }
    return { ok: true, grant: updated };
  });
}

export function verifyAuth(this: SqliteCoreEngine, token: AuthRequestToken, capability: PairingCapability) {
  return verifyPairingAccess(this.listPairings(), token, capability);
}

export function checkWritableShared(this: SqliteCoreEngine, partitionId: string, expectedEpoch: number) {
  return writeGate(this.getAuthorityState(partitionId), expectedEpoch, 'SHARED_SQLITE');
}
