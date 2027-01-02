import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('rechecks live read and migration capabilities even on legacy reverse sessions and committed media', () => {
    const ctx = makeEngine();
    active.push(ctx);
    const { engine } = ctx;
    const partitionId = 'part_media_export';
    const session = { partitionId, migrationId: 'rev_media' };
    const pair = engine.pairProfile({
      requestedPartitionId: partitionId, incomingHandle: '@mori', profileLabel: 'Mori',
      capabilities: ['import_delete'],
    });
    if (!pair.ok) throw Error(pair.error);
    const { pairingId } = pair.grant;
    const grant = (...caps: string[]) => engine.db.prepare(
      'UPDATE pairings SET capabilities_json=? WHERE pairing_id=?',
    ).run(JSON.stringify(caps), pairingId);
    engine.db.prepare("UPDATE authority_ledger SET mode='SHARED_SQLITE', authority_epoch=2 WHERE partition_id=?")
      .run(partitionId);
    seedLargeBookmarkSet(engine, partitionId, 2, Date.now(), 1);
    const postId = '700000';
    const saveId = engine.getBookmark(partitionId, postId)!.saveId;
    const data = Buffer.from('synthetic image').toString('base64');
    const asset = engine.storeMediaAsset({
      partitionId, authorityEpoch: 2, postId, saveId, bytesBase64: data, ext: 'png', tier: 'full',
    });
    if (!asset.ok) throw Error(asset.error);
    expect(engine.claimMigration(partitionId, session.migrationId, pairingId, 'reverse', true)).toBe(true);
    const request = { ...session, pairingId, index: 0, data, digest: asset.sha256, sha256: asset.sha256, total: 1 };
    // An import-only legacy client can still finish its forward upload.
    expect(engine.claimMigration(partitionId, 'forward_media', pairingId, 'forward', true)).toBe(true);
    engine.db.prepare('UPDATE migration_sessions SET epoch=2 WHERE partition_id=? AND migration_id=?')
      .run(partitionId, 'forward_media');
    expect(engine.mediaBatch(pairingId, { ...request, migrationId: 'forward_media', postId, saveId, ext: 'png' }))
      .toMatchObject({ ok: true, ready: true });
    const denied = { ok: false, code: 'FORBIDDEN' };
    expect(engine.transfer('core.reverseMigrateFreezeAndExport', request)).toMatchObject(denied);
    grant('read_search', 'import_delete');
    expect(engine.transfer('core.reverseMigrateFreezeAndExport', request)).toMatchObject({ ok: true });
    for (const single of ['import_delete', 'read_search']) {
      grant(single);
      expect(engine.transfer('core.reverseMigrateBatch', request)).toMatchObject(denied);
    }
    grant('read_search', 'import_delete');
    expect(engine.transfer('core.reverseMigrateBatch', request)).toMatchObject({ ok: true });
    expect(engine.commitReverseMigration(partitionId, session.migrationId)).toMatchObject({ ok: true });
    const media = () => engine.mediaBatch(pairingId, { ...request, postId, saveId, ext: 'png' });
    for (const single of ['import_delete', 'read_search']) {
      grant(single);
      expect(media()).toMatchObject(denied);
    }
    grant('read_search', 'import_delete');
    expect(media()).toMatchObject({ ok: true, data });
    engine.revokePairing(pairingId);
    expect(media()).toMatchObject(denied);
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
    // A changed live ledger must never lower the frozen export's scope, including after restart.
    const replay = (reader: SqliteCoreEngine) => {
      const request = {
        partitionId: 'part_01mori', migrationId: 'rev_recall_multi', pairingId: ownerPair.grant.pairingId,
        index: 1, total: 1, data: '', digest: '', sha256: '',
      };
      for (const op of ['core.reverseMigrateFreezeAndExport', 'core.reverseMigrateBatch']) {
        expect(reader.transfer(op, request)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
      }
    };
    engine.db.prepare('UPDATE authority_ledger SET recall_json=NULL WHERE partition_id=?').run('part_01mori');
    replay(engine);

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

    const readAll = (reader: SqliteCoreEngine) => {
      const parse = vi.spyOn(JSON, 'parse');
      try {
        for (let index = 0; index < plainTotal; index += 1) {
          const partRes = reader.transfer('core.reverseMigrateBatch', {
            partitionId: 'part_02alice', migrationId: 'rev_plain_multi', index,
            pairingId: legacyPlainPair.grant.pairingId, canManageRecall: false,
            callerStableAccountId: 'acct_alice_202', total: plainTotal, data: '', digest: '', sha256: '',
          });
          expect(partRes.ok).toBe(true);
        }
        return parse.mock.calls.filter(([text]) => text.includes('"migrationId":"rev_plain_multi"')).length;
      } finally {
        parse.mockRestore();
      }
    };
    expect(readAll(engine)).toBe(0);
    engine.close();
    ctx.engine = new SqliteCoreEngine({ dbPath: join(ctx.dir, 'core.sqlite'), mediaDir: join(ctx.dir, 'media') });
    expect(readAll(ctx.engine)).toBe(1);
    expect(readAll(ctx.engine)).toBe(0);
    replay(ctx.engine);

    // Never return bytes for a damaged part, either cached or recovered from disk.
    const corrupt = (reader: SqliteCoreEngine) => reader.transfer('core.reverseMigrateBatch', {
      partitionId: 'part_02alice', migrationId: 'rev_plain_multi', pairingId: legacyPlainPair.grant.pairingId,
      index: 0, total: plainTotal, data: '', digest: '', sha256: '',
    });
    ctx.engine.db.prepare('UPDATE transfer_parts SET content=? WHERE partition_id=? AND part=0')
      .run(Buffer.from('corrupted'), 'part_02alice');
    expect(corrupt(ctx.engine)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    ctx.engine.close();
    ctx.engine = new SqliteCoreEngine({ dbPath: join(ctx.dir, 'core.sqlite'), mediaDir: join(ctx.dir, 'media') });
    expect(corrupt(ctx.engine)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
  });
});
