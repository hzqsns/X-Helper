import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Batch, type RecallContext } from '@xh/contracts';
import { SqliteCoreEngine } from '../../../engine/database';

function makeEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'xh-recall-transfer-'));
  const engine = new SqliteCoreEngine({
    dbPath: join(dir, 'core.sqlite'),
    mediaDir: join(dir, 'media'),
  });
  return { dir, engine };
}

function makeContext(nowMs: number): RecallContext {
  return {
    nowMs,
    timeZone: 'UTC',
    canManage: true,
    canImport: true,
    canNotify: true,
    permissionGranted: true,
    actorId: 'desktop',
    authRev: 1,
  };
}

function seedLargeBookmarkSet(
  engine: SqliteCoreEngine,
  partitionId: string,
  authorityEpoch: number,
  nowMs: number,
  count: number,
) {
  const padding = 'Synthetic long reading note for chunked transfer verification. '.repeat(8);
  for (let i = 0; i < count; i += 1) {
    const postId = String(700000 + i);
    const res = engine.bookmarkUpsert({
      partitionId,
      authorityEpoch,
      mutationId: `bm_seed_${partitionId}_${i}`,
      requestCreatedAtMs: nowMs + i,
      trigger: 'manual',
      post: {
        postId,
        authorHandle: 'mori',
        authorName: 'Mori',
        publishedDate: '2026-12-30',
        text: `Bookmark #${i}: ${padding}`,
        externalLinks: [],
      },
      nowMs: nowMs + i,
    });
    expect(res.ok).toBe(true);
  }
}

describe('SQLite transfer repository per-chunk recall sub-scope and session ownership checks', () => {
  const active: Array<{ dir: string; engine: SqliteCoreEngine }> = [];

  afterEach(() => {
    for (const item of active.splice(0)) {
      try {
        item.engine.close();
      } catch {
        /* ignore close error */
      }
      rmSync(item.dir, { recursive: true, force: true });
    }
  });

  it('rejects continuing reverseMigrateBatch after recall sub-scope revocation or foreign pairing hijack, while never falsely rejecting ordinary non-recall migrations', () => {
    const ctx = makeEngine();
    active.push(ctx);
    const { engine } = ctx;
    const nowMs = Date.UTC(2026, 11, 31, 9, 0, 0);

    // --- 1. Recall-bearing partition (`hasRecallState === true`, multi-chunk > 256 KiB) ---
    const ownerPair = engine.pairProfile({
      profileLabel: 'Owner Profile',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_101',
      requestedPartitionId: 'part_01mori',
      capabilities: ['read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
      recallManagementGranted: true,
      nowMs,
    });
    expect(ownerPair.ok).toBe(true);
    if (!ownerPair.ok) return;

    const peerPair = engine.pairProfile({
      profileLabel: 'Peer Profile Same Partition',
      incomingHandle: '@mori',
      incomingStableAccountId: 'acct_mori_101',
      requestedPartitionId: 'part_01mori',
      capabilities: ['read_search', 'write_bookmarks', 'manage_settings', 'import_delete'],
      recallManagementGranted: true,
      nowMs,
    });
    expect(peerPair.ok).toBe(true);
    if (!peerPair.ok) return;

    engine.db
      .prepare("UPDATE authority_ledger SET mode = 'SHARED_SQLITE', authority_epoch = 2 WHERE partition_id = ?")
      .run('part_01mori');

    seedLargeBookmarkSet(engine, 'part_01mori', 2, nowMs, 380);
    const muteRes = engine.recall(
      {
        partitionId: 'part_01mori',
        authorityEpoch: 2,
        querySeq: 1,
        op: 'update',
        action: 'muteDate',
        monthDay: '12-31',
        expectedRev: 0,
        mutationId: 'm_mute_secret_day',
      },
      makeContext(nowMs + 1_000),
    );
    expect(muteRes.ok).toBe(true);

    expect(
      engine.claimMigration('part_01mori', 'rev_recall_multi', ownerPair.grant.pairingId, 'reverse', true),
    ).toBe(true);

    const freezeRes = engine.transfer('core.reverseMigrateFreezeAndExport', {
      partitionId: 'part_01mori',
      migrationId: 'rev_recall_multi',
      pairingId: ownerPair.grant.pairingId,
      canManageRecall: true,
      callerStableAccountId: 'acct_mori_101',
      nowMs: nowMs + 2_000,
    } as unknown as Batch & {
      nowMs: number;
      pairingId: string;
      canManageRecall: boolean;
      callerStableAccountId: string;
    });
    expect(freezeRes.ok).toBe(true);
    if (!freezeRes.ok || !('total' in freezeRes)) return;
    expect(Number(freezeRes.total)).toBeGreaterThanOrEqual(2);

    // Owner reads chunk 0 -> succeeds
    const chunk0 = engine.transfer('core.reverseMigrateBatch', {
      partitionId: 'part_01mori',
      migrationId: 'rev_recall_multi',
      index: 0,
      pairingId: ownerPair.grant.pairingId,
      canManageRecall: true,
      callerStableAccountId: 'acct_mori_101',
    } as unknown as Batch & {
      pairingId: string;
      canManageRecall: boolean;
      callerStableAccountId: string;
    });
    expect(chunk0.ok).toBe(true);

    // Foreign pairing on the same partition trying to read chunk 1 (or chunk 0) of owner's session -> FORBIDDEN
    const hijackedChunk = engine.transfer('core.reverseMigrateBatch', {
      partitionId: 'part_01mori',
      migrationId: 'rev_recall_multi',
      index: 1,
      pairingId: peerPair.grant.pairingId,
      canManageRecall: true,
      callerStableAccountId: 'acct_mori_101',
    } as unknown as Batch & {
      pairingId: string;
      canManageRecall: boolean;
      callerStableAccountId: string;
    });
    expect(hijackedChunk).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Revoke recall management mid-freeze -> Worker `transfer.ts` checks live pairing row & rejects chunk 1 with FORBIDDEN even if caller omitted `canManageRecall: false`!
    const revoked = engine.revokeRecallManagement(ownerPair.grant.pairingId);
    expect(revoked).toMatchObject({
      ok: true,
      grant: { recallManagementGranted: false, authRev: 2 },
    });

    const chunk1AfterRevoke = engine.transfer('core.reverseMigrateBatch', {
      partitionId: 'part_01mori',
      migrationId: 'rev_recall_multi',
      index: 1,
      pairingId: ownerPair.grant.pairingId,
    } as unknown as Batch & { pairingId: string });
    expect(chunk1AfterRevoke).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // --- 2. Ordinary non-recall partition (`hasRecallState === false`, multi-chunk > 256 KiB) ---
    const legacyPlainPair = engine.pairProfile({
      profileLabel: 'Legacy Plain Profile Without Manage Settings',
      incomingHandle: '@alice',
      incomingStableAccountId: 'acct_alice_202',
      requestedPartitionId: 'part_02alice',
      capabilities: ['send_ref_card', 'read_search', 'write_bookmarks', 'import_delete'],
      recallManagementGranted: false,
      nowMs,
    });
    expect(legacyPlainPair.ok).toBe(true);
    if (!legacyPlainPair.ok) return;

    engine.db
      .prepare("UPDATE authority_ledger SET mode = 'SHARED_SQLITE', authority_epoch = 2 WHERE partition_id = ?")
      .run('part_02alice');

    seedLargeBookmarkSet(engine, 'part_02alice', 2, nowMs, 380);

    expect(
      engine.claimMigration(
        'part_02alice',
        'rev_plain_multi',
        legacyPlainPair.grant.pairingId,
        'reverse',
        true,
      ),
    ).toBe(true);

    const plainFreeze = engine.transfer('core.reverseMigrateFreezeAndExport', {
      partitionId: 'part_02alice',
      migrationId: 'rev_plain_multi',
      pairingId: legacyPlainPair.grant.pairingId,
      canManageRecall: false,
      callerStableAccountId: 'acct_alice_202',
      nowMs: nowMs + 5_000,
    } as unknown as Batch & {
      nowMs: number;
      pairingId: string;
      canManageRecall: boolean;
      callerStableAccountId: string;
    });
    expect(plainFreeze.ok).toBe(true);
    if (!plainFreeze.ok || !('total' in plainFreeze)) return;
    const plainTotal = Number(plainFreeze.total);
    expect(plainTotal).toBeGreaterThanOrEqual(2);

    for (let index = 0; index < plainTotal; index += 1) {
      const partRes = engine.transfer('core.reverseMigrateBatch', {
        partitionId: 'part_02alice',
        migrationId: 'rev_plain_multi',
        index,
        pairingId: legacyPlainPair.grant.pairingId,
        canManageRecall: false,
        callerStableAccountId: 'acct_alice_202',
      } as unknown as Batch & {
        pairingId: string;
        canManageRecall: boolean;
        callerStableAccountId: string;
      });
      expect(partRes.ok).toBe(true);
    }
  });
});
