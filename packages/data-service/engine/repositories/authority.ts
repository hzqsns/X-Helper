import { writeGate } from '@xh/domain/partition';
import { randomUUID } from 'node:crypto';
import { handleOf } from '@xh/domain';
import { ALL_PAIRING_CAPABILITIES, isValidPartitionId } from '@xh/contracts';
import { resolveProfilePartitionBinding, verifyPairingAccess } from '@xh/domain';
import type { AuthRequestToken, AuthorityLedgerRecord, MigrationPhase, PairingCapability, PairingGrant } from '@xh/contracts';

import type { SqliteCoreEngine } from '../database';

export function rowToLedger(this: SqliteCoreEngine, row: Record<string, unknown>): AuthorityLedgerRecord {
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
        `INSERT INTO authority_ledger VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  return rows.map(r => ({
    pairingId: String(r.pairing_id),
    profileLabel: String(r.profile_label),
    partitionId: String(r.partition_id),
    stableAccountId: r.stable_account_id ? String(r.stable_account_id) : null,
    displayHandle: String(r.display_handle),
    sessionEpoch: Number(r.session_epoch),
    authRev: Number(r.auth_rev),
    capabilities: JSON.parse(String(r.capabilities_json)) as PairingCapability[],
    createdAtMs: Number(r.created_at_ms),
    revokedAtMs: r.revoked_at_ms !== null ? Number(r.revoked_at_ms) : null,
  }));
}

export function pairProfile(this: SqliteCoreEngine, input: {
  pairingId?: string;
  profileLabel: string;
  incomingHandle: string;
  incomingStableAccountId?: string | null;
  explicitConfirmPartitionId?: string | null;
  requestedPartitionId?: string;
  confirmedMode?: AuthorityLedgerRecord['mode'] | null;
  capabilities?: readonly PairingCapability[];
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
    const binding = resolveProfilePartitionBinding({
      existingPartitions,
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
      if (binding.partitionId !== input.requestedPartitionId || (current?.mode ?? null) !== input.confirmedMode ||
          current && handleOf(current.displayHandle) !== cleanHandle) {
        return { ok: false, code: 'INVALID_INPUT', error: '分区身份或存储模式已变更，请重新核对' };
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
    const grant: PairingGrant = {
      pairingId,
      profileLabel: input.profileLabel,
      partitionId: ledger.partitionId,
      stableAccountId: input.incomingStableAccountId ?? ledger.stableAccountId,
      displayHandle: cleanHandle,
      sessionEpoch: 1,
      authRev: 1,
      capabilities: [...caps],
      createdAtMs: nowMs,
      revokedAtMs: null,
    };

    this.db
      .prepare(
        `INSERT INTO pairings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );

    return { ok: true, grant, ledger };
  });
}

export function revokePairing(this: SqliteCoreEngine, pairingId: string, nowMs = Date.now()): { ok: boolean } {
  return this.inTransaction(() => {
    const res = this.db.prepare('UPDATE pairings SET revoked_at_ms=?, auth_rev=auth_rev+1 WHERE pairing_id=? AND revoked_at_ms IS NULL')
      .run(nowMs, pairingId);
    const sessions = this.db.prepare('SELECT partition_id,migration_id FROM migration_sessions WHERE pairing_id=? AND epoch IS NULL')
      .all(pairingId);
    for (const row of sessions) this.cancelUncommitted(String(row.partition_id), String(row.migration_id));
    return { ok: Number(res.changes) > 0 };
  });
}

export function verifyAuth(this: SqliteCoreEngine, token: AuthRequestToken, capability: PairingCapability) {
  return verifyPairingAccess(this.listPairings(), token, capability);
}

export function checkWritableShared(this: SqliteCoreEngine, partitionId: string, expectedEpoch: number) {
  return writeGate(this.getAuthorityState(partitionId), expectedEpoch, 'SHARED_SQLITE');
}
